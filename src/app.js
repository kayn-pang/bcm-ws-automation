import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import express from 'express';
import multer from 'multer';
import { ROOT_DIR, isLocalHost } from './config.js';
import { Store, newId } from './store.js';
import { Accounts, AccountError, SESSION_DAYS } from './auth.js';
import { Sender } from './sender.js';
import { Scheduler } from './scheduler.js';
import { computeNextRun, computeNextRuns, describeSchedule, normalizeSchedule, validateSchedule } from './schedule.js';
import { BaileysDriver } from './whatsapp/baileys.js';
import { MockDriver } from './whatsapp/mock.js';
import { WhatsAppHub, MAIN_NUMBER } from './whatsapp/hub.js';
import { parseDocument } from './docimport/parse.js';
import { ImportError, fetchGoogleDoc, downloadDriveFile, downloadImage } from './docimport/fetch.js';
import { prepareForWhatsApp } from './media/prepare.js';
import { TIME_RE, isValidDate, daysBetween, addDays, shiftNameDates, shiftTextDates, nextRoundName, projectFromName, guessWebinar } from './rounds.js';

const SESSION_COOKIE = 'cs_session';
const MAX_UPLOAD_MB = 64;
const STATUSES = ['queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'missed', 'cancelled'];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (message) => new HttpError(400, message);

function loadSecret(file) {
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((p) => p.trim().split('=')).filter(([k, v]) => k && v).map(([k, v]) => [k, decodeURIComponent(v)]));
}

function isValidTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const cleanFlow = (s) => String(s || '').trim().slice(0, 60);

const EXT_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.heic': 'image/heic',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.3gp': 'video/3gpp', '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};
const typeFromName = (name = '') => EXT_TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';

function mediaKind(mimetype = '') {
  if (/^image\/(jpeg|png|webp)$/.test(mimetype)) return 'image';
  if (/^video\/(mp4|3gpp|quicktime)$/.test(mimetype)) return 'video';
  return 'document';
}

export async function createApp({ config, paths, logger }) {
  const bus = new EventEmitter();
  bus.setMaxListeners(100);
  const store = new Store(paths.db);
  if (!store.settings.timezone) {
    store.settings.timezone = process.env.TZ && isValidTimezone(process.env.TZ)
      ? process.env.TZ
      : Intl.DateTimeFormat().resolvedOptions().timeZone;
    store.touch();
  }

  // One WhatsApp login per number. The first number keeps data/whatsapp-auth.
  const authDirOf = (id) => (id === MAIN_NUMBER ? paths.auth : path.join(config.dataDir, `whatsapp-auth-${id}`));
  const makeDriver = (number) => {
    const log = logger.child({ number: number.id });
    return config.driver === 'mock'
      ? new MockDriver({ dataDir: config.dataDir, logger: log, failRate: config.mockFailRate, numberId: number.id })
      : new BaileysDriver({ authDir: authDirOf(number.id), logger: log });
  };
  const wa = new WhatsAppHub({ store, makeDriver, logger });
  const sender = new Sender({ store, wa, bus, logger, uploadsDir: paths.uploads, retryBaseMs: config.retryBaseMs });
  const scheduler = new Scheduler({ store, sender, bus, logger, tickMs: config.tickMs, uploadsDir: paths.uploads });

  // Remember the last known list of groups per number so messages can be edited while offline.
  if (!store.data.chatsByNumber) {
    store.data.chatsByNumber = store.data.chatsCache ? { [MAIN_NUMBER]: store.data.chatsCache } : {};
    store.touch();
  }
  // Per flow (one round of a campaign): its project and webinar date. Keyed by the flow's name.
  if (!store.data.flows) {
    store.data.flows = {};
    store.touch();
  }
  // Projects made on their own, so one can exist before it has any rounds.
  if (!store.data.projects) {
    store.data.projects = [];
    store.touch();
  }
  // Folders: the big groups (e.g. BCM, Hero Ladies). A project sits in one folder or none.
  if (!store.data.folders) {
    store.data.folders = [];
    store.touch();
  }
  if (!store.data.projectFolders) {
    store.data.projectFolders = {};
    store.touch();
  }
  const numberOf = (t) => t.numberId || MAIN_NUMBER;
  wa.on('state', (state) => bus.emit('wa', state));
  wa.on('numbers', (list) => bus.emit('numbers', list));
  wa.on('chats', ({ numberId, chats }) => {
    if (chats.length) {
      store.data.chatsByNumber[numberId] = chats;
      // keep stored target names in sync with renamed groups
      const byId = new Map(chats.map((c) => [c.id, c.name]));
      for (const c of store.campaigns) {
        for (const t of c.targets) if (numberOf(t) === numberId && byId.has(t.id)) t.name = byId.get(t.id);
      }
      store.touch();
    }
    bus.emit('chats', { numberId, chats: chats.length ? chats : store.data.chatsByNumber[numberId] || [] });
  });

  const listChats = (numberId = MAIN_NUMBER) => {
    const live = wa.isConnected(numberId) ? wa.listChats(numberId) : [];
    return live.length ? live : store.data.chatsByNumber[numberId] || [];
  };

  // ---------- accounts & login ----------
  const accounts = new Accounts({
    store,
    secret: loadSecret(paths.secret),
    envAdmin: { username: config.adminUsername, password: config.adminPassword },
  });
  const currentUser = (req) => accounts.userFromToken(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
  const setSession = (req, res, user) => {
    const secure = req.secure ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${accounts.makeToken(user)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`);
  };
  const accountError = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof AccountError) throw bad(err.message);
      throw err;
    }
  };

  const loginAttempts = new Map();
  const throttle = (req) => {
    const now = Date.now();
    const recent = (loginAttempts.get(req.ip) || []).filter((t) => now - t < 15 * 60000);
    if (recent.length >= 10) throw new HttpError(429, 'Too many attempts. Wait 15 minutes and try again.');
    return () => loginAttempts.set(req.ip, [...recent, now]);
  };

  // ---------- express ----------
  const app = express();
  app.set('trust proxy', 'loopback, linklocal, uniquelocal');
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });
  // A pasted Google Doc can be large (pictures included), so its route takes more.
  const jsonSmall = express.json({ limit: '2mb' });
  const jsonLarge = express.json({ limit: '25mb' });
  app.use((req, res, next) => (req.path === '/api/import/parse' ? jsonLarge : jsonSmall)(req, res, next));
  app.use(express.static(path.join(ROOT_DIR, 'public'), { index: 'index.html' }));

  const api = express.Router();

  // State-changing requests must carry the X-App header, which a form on another
  // website can't add (simple protection against cross-site request forgery).
  api.use((req, res, next) => {
    if (req.method !== 'GET' && req.headers['x-app'] !== '1') return next(new HttpError(403, 'Missing X-App header.'));
    next();
  });

  api.get('/health', (req, res) => res.json({ ok: true }));
  // For uptime monitors / the disconnect alert: 200 when WhatsApp is connected, 503 when not.
  // Public on purpose, so it reveals only the connection status (no number, no names).
  // With several numbers: 200 only when every number that has been linked is connected.
  api.get('/health/whatsapp', (req, res) => {
    const watched = wa.list().filter((n) => n.status !== 'idle');
    const connected = watched.filter((n) => n.status === 'connected').length;
    const ok = watched.length > 0 && connected === watched.length;
    res.status(ok ? 200 : 503).json({ whatsapp: ok ? 'connected' : 'not_connected', connected, numbers: watched.length });
  });

  api.get('/session', (req, res) => {
    const user = currentUser(req);
    res.json({
      needsSetup: accounts.needsSetup,
      authenticated: !!user,
      user: user ? { username: user.username } : null,
      demo: config.isDemo,
    });
  });

  // First run on your own computer: create the first admin account in the browser.
  // (On a server the first admin comes from ADMIN_USERNAME / ADMIN_PASSWORD instead.)
  api.post('/setup', (req, res) => {
    if (!accounts.needsSetup) throw new HttpError(403, 'An admin account already exists. Please log in.');
    if (!isLocalHost(config.host)) throw new HttpError(403, 'Set ADMIN_USERNAME and ADMIN_PASSWORD on the server to create the first account.');
    const user = accountError(() => accounts.create(req.body?.username, req.body?.password));
    logger.info({ username: user.username }, 'admin account created');
    setSession(req, res, user);
    res.json({ ok: true, user: { username: user.username } });
  });

  api.post('/login', (req, res) => {
    const fail = throttle(req);
    const user = accounts.authenticate(req.body?.username, req.body?.password);
    if (!user) {
      fail();
      throw new HttpError(401, 'Wrong username or password.');
    }
    loginAttempts.delete(req.ip);
    setSession(req, res, user);
    res.json({ ok: true, user: { username: user.username } });
  });

  api.post('/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.json({ ok: true });
  });

  // Everything below needs a login.
  api.use((req, res, next) => {
    req.user = currentUser(req);
    if (!req.user) return next(new HttpError(401, 'Please log in.'));
    next();
  });

  api.get('/users', (req, res) => {
    res.json({ users: accounts.users.map((u) => accounts.publicUser(u, req.user)) });
  });

  api.post('/users', (req, res) => {
    const user = accountError(() => accounts.create(req.body?.username, req.body?.password));
    logger.info({ username: user.username, by: req.user.username }, 'account added');
    res.status(201).json(accounts.publicUser(user, req.user));
  });

  api.delete('/users/:id', (req, res) => {
    if (req.params.id === req.user.id) throw bad("You can't remove your own account while logged in with it.");
    const target = accounts.find(req.params.id);
    accountError(() => accounts.remove(req.params.id));
    logger.info({ username: target?.username, by: req.user.username }, 'account removed');
    res.json({ ok: true });
  });

  api.post('/account/password', (req, res) => {
    const fail = throttle(req);
    try {
      accountError(() => accounts.changePassword(req.user, req.body?.currentPassword, req.body?.newPassword));
    } catch (err) {
      fail();
      throw err;
    }
    setSession(req, res, req.user); // the old session ended with the old password
    res.json({ ok: true });
  });

  // ---------- live updates (Server-Sent Events) ----------
  api.get('/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const send = (type) => (data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    const handlers = {
      wa: send('wa'),
      numbers: send('numbers'),
      chats: send('chats'),
      delivery: send('delivery'),
      campaign: (c) => send('campaign')(serializeCampaign(c)),
      campaignDeleted: send('campaignDeleted'),
      flows: send('flows'),
      projects: send('projects'),
      folders: send('folders'),
    };
    for (const [event, fn] of Object.entries(handlers)) bus.on(event, fn);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      for (const [event, fn] of Object.entries(handlers)) bus.off(event, fn);
    });
  });

  // ---------- overview ----------
  function stats() {
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    const dayAgo = new Date(Date.now() - 86400000).toISOString();
    let sent24h = 0;
    for (const d of store.deliveries) {
      counts[d.status] = (counts[d.status] || 0) + 1;
      if (d.sentAt && d.sentAt >= dayAgo) sent24h++;
    }
    const upcoming = store.campaigns
      .filter((c) => c.active && c.nextRunAt)
      .sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt))[0];
    return { counts, sent24h, nextRun: upcoming ? { campaignId: upcoming.id, name: upcoming.name, at: upcoming.nextRunAt } : null };
  }

  api.get('/state', (req, res) => {
    res.json({ wa: wa.getState(MAIN_NUMBER), numbers: wa.list(), settings: store.settings, stats: stats(), demo: config.isDemo, dataDir: config.dataDir });
  });

  // ---------- WhatsApp numbers ----------
  const numberParam = (req) => {
    const id = req.params.id || MAIN_NUMBER;
    if (!wa.has(id)) throw new HttpError(404, 'That WhatsApp number was removed.');
    return id;
  };
  const numberState = (id) => ({ ...wa.list().find((n) => n.id === id) });

  api.get('/numbers', (req, res) => res.json({ numbers: wa.list() }));

  api.post('/numbers', (req, res) => {
    if (wa.ids().length >= 10) throw bad('You can link up to 10 numbers.');
    const number = wa.add(req.body?.label);
    logger.info({ number: number.id, by: req.user.username }, 'WhatsApp number added');
    res.status(201).json(number);
  });

  api.put('/numbers/:id', (req, res) => res.json(wa.rename(numberParam(req), req.body?.label)));

  api.delete('/numbers/:id', async (req, res) => {
    const id = numberParam(req);
    if (id === MAIN_NUMBER) throw bad('The first number can be unlinked, but not removed.');
    const using = store.campaigns.filter((c) => c.targets.some((t) => numberOf(t) === id));
    if (using.length) {
      throw bad(`${plural(using.length, 'message')} still send from this number (${using.slice(0, 3).map((c) => `"${c.name}"`).join(', ')}${using.length > 3 ? '…' : ''}). Choose groups on another number for them first.`);
    }
    logger.warn({ number: id, by: req.user.username }, 'WhatsApp number removed; its saved login was deleted');
    await wa.remove(id);
    delete store.data.chatsByNumber[id];
    store.touch();
    res.json({ ok: true });
  });

  const connectNumber = async (req, res) => {
    const id = numberParam(req);
    const method = req.body?.method === 'code' ? 'code' : 'qr';
    logger.info({ by: req.user.username, method, number: id }, 'WhatsApp link started from the dashboard');
    try {
      await wa.driver(id).connect({ method, phone: req.body?.phone });
    } catch (err) {
      throw bad(err.message);
    }
    res.json(numberState(id));
  };
  const cancelNumber = (req, res) => {
    const id = numberParam(req);
    wa.driver(id).cancel();
    res.json(numberState(id));
  };
  const logoutNumber = async (req, res) => {
    const id = numberParam(req);
    logger.warn({ by: req.user.username, number: id }, 'WhatsApp unlinked from the dashboard; saved login deleted');
    await wa.driver(id).logout();
    res.json(numberState(id));
  };
  const refreshNumber = async (req, res) => {
    const id = numberParam(req);
    try {
      const chats = await wa.driver(id).refreshChats();
      res.json({ chats, live: true });
    } catch (err) {
      throw bad(err.message);
    }
  };
  api.post('/numbers/:id/connect', connectNumber);
  api.post('/numbers/:id/cancel', cancelNumber);
  api.post('/numbers/:id/logout', logoutNumber);
  api.get('/numbers/:id/chats', (req, res) => {
    const id = numberParam(req);
    res.json({ chats: listChats(id), live: wa.isConnected(id) });
  });
  api.post('/numbers/:id/chats/refresh', refreshNumber);
  // The first number, under the original addresses.
  api.post('/wa/connect', connectNumber);
  api.post('/wa/cancel', cancelNumber);
  api.post('/wa/logout', logoutNumber);
  api.post('/chats/refresh', refreshNumber);
  api.get('/chats', (req, res) => {
    const byNumber = Object.fromEntries(wa.ids().map((id) => [id, { chats: listChats(id), live: wa.isConnected(id) }]));
    res.json({ chats: byNumber[MAIN_NUMBER].chats, live: byNumber[MAIN_NUMBER].live, byNumber });
  });

  // ---------- media ----------
  const upload = multer({
    storage: multer.diskStorage({
      destination: paths.uploads,
      filename: (req, file, cb) => cb(null, `${newId('f_')}${path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '')}`),
    }),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  });

  api.post('/media', (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err) return next(bad(err.code === 'LIMIT_FILE_SIZE' ? `File is too big (max ${MAX_UPLOAD_MB} MB).` : err.message));
      if (!req.file) return next(bad('No file received.'));
      const fileName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      const media = {
        id: newId('m_'),
        file: req.file.filename,
        fileName,
        mimetype: req.file.mimetype,
        size: req.file.size,
        kind: mediaKind(req.file.mimetype),
        createdAt: new Date().toISOString(),
      };
      store.media.push(media);
      store.touch();
      res.json(media);
    });
  });

  api.get('/media/:id', (req, res) => {
    const media = store.media.find((m) => m.id === req.params.id);
    if (!media) throw new HttpError(404, 'File not found.');
    res.setHeader('Content-Type', media.mimetype);
    res.setHeader('Content-Security-Policy', 'sandbox'); // never run an uploaded file as a page
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(media.fileName)}`);
    res.sendFile(media.file, { root: paths.uploads }); // root: works even if the app folder is inside a hidden folder
  });

  // ---------- campaigns (saved, scheduled messages) ----------
  function serializeCampaign(c) {
    const runRows = c.lastRunId ? store.deliveries.filter((d) => d.runId === c.lastRunId) : [];
    const lastRun = runRows.length ? Object.fromEntries(STATUSES.map((s) => [s, runRows.filter((d) => d.status === s).length])) : null;
    if (lastRun) lastRun.total = runRows.length;
    const media = c.message.mediaId ? store.media.find((m) => m.id === c.message.mediaId) || null : null;
    return { ...c, summary: describeSchedule(c.schedule), lastRun, media };
  }

  function parseCampaign(body) {
    const name = String(body?.name || '').trim();
    if (!name) throw bad('Give this schedule a name.');
    if (name.length > 120) throw bad('Name is too long (max 120 characters).');

    const text = String(body?.message?.text ?? '').replace(/\r\n/g, '\n');
    const mediaId = body?.message?.mediaId || null;
    if (mediaId && !store.media.some((m) => m.id === mediaId)) throw bad('The attachment was not found. Please upload it again.');
    // A flow can be loaded before its files are downloaded: the message then waits for its media.
    const pendingMedia = mediaId ? null : String(body?.pendingMedia || '').trim().slice(0, 200) || null;
    if (!text.trim() && !mediaId) throw bad('Write a message or attach a file.');
    if (text.length > 60000) throw bad('Message is too long.');

    const draft = body?.active === false;
    const targets = resolveTargets(body?.targets);
    if (!targets.length && !draft) throw bad('Choose at least one community or group to send to.');

    const scheduleError = validateSchedule(body?.schedule);
    if (scheduleError) throw bad(scheduleError);
    const schedule = normalizeSchedule(body.schedule);

    const flow = cleanFlow(body?.flow) || null;
    const note = String(body?.note ?? '').trim().slice(0, 1000) || null;
    const linkPreview = body?.message?.linkPreview !== false;
    if (pendingMedia && !draft) throw bad(`This message is waiting for its file (${pendingMedia}). Attach it first.`);
    return { name, flow, note, pendingMedia, message: { text, mediaId, linkPreview }, targets, schedule, active: !draft };
  }

  /**
   * Targets are { id: group id, numberId: which WhatsApp number sends to it }.
   * A plain id (or no numberId) means the first number. Each group gets one sender:
   * if the same group is picked on two numbers, the last one wins.
   */
  function resolveTargets(raw) {
    const picked = new Map();
    for (const t of Array.isArray(raw) ? raw : []) {
      const id = typeof t === 'string' ? t : t?.id;
      if (!id || typeof id !== 'string') continue;
      const numberId = (typeof t === 'object' && t.numberId) || MAIN_NUMBER;
      if (!wa.has(numberId)) throw bad('One of the chosen WhatsApp numbers was removed. Choose the groups again.');
      picked.delete(id);
      picked.set(id, { id, numberId, given: typeof t === 'object' ? t.name : null });
    }
    const known = new Map(wa.ids().map((n) => [n, new Map(listChats(n).map((c) => [c.id, c]))]));
    const notAllowed = [];
    const targets = [...picked.values()].map(({ id, numberId, given }) => {
      const chat = known.get(numberId).get(id);
      if (chat && !chat.canSend) notAllowed.push(chat);
      return { id, numberId, name: chat?.name || String(given || '').slice(0, 200) || id };
    });
    if (notAllowed.length) throw bad(`You can't post in: ${notAllowed.map((c) => c.name).join(', ')}. ${notAllowed[0].reason}`);
    return targets;
  }

  /** Project and webinar of every flow that still has messages. */
  const flowsInfo = () => {
    const names = new Set(store.campaigns.map((c) => c.flow).filter(Boolean));
    return Object.fromEntries([...names].map((n) => [n, store.data.flows[n] || {}]));
  };
  /** Every project: the ones made on their own and the ones rounds are in. */
  const projectsInfo = () => [...new Set([
    ...store.data.projects,
    ...Object.values(flowsInfo()).map((f) => f.project).filter(Boolean),
  ])].sort((a, b) => a.localeCompare(b));
  const rememberProject = (name) => {
    if (name && !store.data.projects.includes(name)) store.data.projects.push(name);
  };
  const foldersInfo = () => ({
    folders: [...store.data.folders].sort((a, b) => a.localeCompare(b)),
    // which folder each project is in; projects in none are left out
    projectFolders: Object.fromEntries(Object.entries(store.data.projectFolders)
      .filter(([p, f]) => projectsInfo().includes(p) && store.data.folders.includes(f))),
  });
  /** A project made while a folder was open goes into it, unless it is already in one. */
  const placeProject = (project, folder) => {
    if (project && folder && store.data.folders.includes(folder) && !store.data.projectFolders[project]) {
      store.data.projectFolders[project] = folder;
    }
  };
  const flowsChanged = () => {
    store.touch();
    bus.emit('flows', flowsInfo());
    bus.emit('projects', projectsInfo());
    bus.emit('folders', foldersInfo());
  };
  const setFlowProject = (flow, project) => {
    store.data.flows[flow] = { ...(store.data.flows[flow] || {}), project, updatedAt: new Date().toISOString() };
    rememberProject(project);
  };

  api.get('/campaigns', (req, res) => {
    const list = [...store.campaigns].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json({ campaigns: list.map(serializeCampaign), flows: flowsInfo(), projects: projectsInfo(), ...foldersInfo() });
  });

  // ---------- projects: the rounds of one webinar series ----------
  const projectName = (v) => {
    const name = cleanFlow(v);
    if (!name) throw bad('Give the project a name, e.g. CRW.');
    return name;
  };
  const projectReply = () => ({ projects: projectsInfo(), flows: flowsInfo(), ...foldersInfo() });
  /** '' for "no folder", else a folder that exists. */
  const existingFolder = (v) => {
    const name = cleanFlow(v);
    if (name && !store.data.folders.includes(name)) throw new HttpError(404, `There is no folder called ${name}.`);
    return name;
  };

  api.post('/projects', (req, res) => {
    const name = projectName(req.body?.name);
    if (projectsInfo().includes(name)) throw bad(`There is already a project called ${name}.`);
    const folder = existingFolder(req.body?.folder);
    rememberProject(name);
    placeProject(name, folder);
    flowsChanged();
    logger.info({ project: name, by: req.user.username }, 'project created');
    res.status(201).json(projectReply());
  });

  api.post('/projects/rename', (req, res) => {
    const from = projectName(req.body?.name);
    const to = projectName(req.body?.to);
    if (!projectsInfo().includes(from)) throw new HttpError(404, 'Project not found.');
    if (to !== from && projectsInfo().includes(to)) throw bad(`There is already a project called ${to}.`);
    store.data.projects = store.data.projects.map((p) => (p === from ? to : p));
    rememberProject(to);
    for (const meta of Object.values(store.data.flows)) if (meta.project === from) meta.project = to;
    if (to !== from && store.data.projectFolders[from]) {
      store.data.projectFolders[to] = store.data.projectFolders[from];
      delete store.data.projectFolders[from];
    }
    flowsChanged();
    res.json(projectReply());
  });

  // Move a project into a folder, or out of every folder (folder: '').
  api.post('/projects/folder', (req, res) => {
    const name = projectName(req.body?.project);
    if (!projectsInfo().includes(name)) throw new HttpError(404, 'Project not found.');
    const folder = existingFolder(req.body?.folder);
    if (folder) store.data.projectFolders[name] = folder;
    else delete store.data.projectFolders[name];
    flowsChanged();
    res.json(projectReply());
  });

  // Deleting a project keeps its rounds and messages: they are just no longer in a project.
  api.post('/projects/delete', (req, res) => {
    const name = projectName(req.body?.name);
    store.data.projects = store.data.projects.filter((p) => p !== name);
    delete store.data.projectFolders[name];
    let rounds = 0;
    for (const meta of Object.values(store.data.flows)) if (meta.project === name) { meta.project = null; rounds += 1; }
    flowsChanged();
    logger.info({ project: name, rounds, by: req.user.username }, 'project deleted');
    res.json(projectReply());
  });

  // ---------- folders: the big groups projects sit in (e.g. BCM, Hero Ladies) ----------
  const folderName = (v) => {
    const name = cleanFlow(v);
    if (!name) throw bad('Give the folder a name, e.g. Hero Ladies.');
    return name;
  };
  const folderTaken = (name, except) => store.data.folders.some((f) => f !== except && f.toLowerCase() === name.toLowerCase());

  api.post('/folders', (req, res) => {
    const name = folderName(req.body?.name);
    if (folderTaken(name)) throw bad(`There is already a folder called ${name}.`);
    store.data.folders.push(name);
    const known = projectsInfo();
    for (const p of Array.isArray(req.body?.projects) ? req.body.projects : []) {
      if (known.includes(p)) store.data.projectFolders[p] = name;
    }
    flowsChanged();
    logger.info({ folder: name, by: req.user.username }, 'folder created');
    res.status(201).json(projectReply());
  });

  api.post('/folders/rename', (req, res) => {
    const from = folderName(req.body?.name);
    const to = folderName(req.body?.to);
    if (!store.data.folders.includes(from)) throw new HttpError(404, 'Folder not found.');
    if (folderTaken(to, from)) throw bad(`There is already a folder called ${to}.`);
    store.data.folders = store.data.folders.map((f) => (f === from ? to : f));
    for (const [p, f] of Object.entries(store.data.projectFolders)) if (f === from) store.data.projectFolders[p] = to;
    flowsChanged();
    res.json(projectReply());
  });

  // Deleting a folder keeps its projects, rounds and messages: the projects are just in no folder.
  api.post('/folders/delete', (req, res) => {
    const name = folderName(req.body?.name);
    store.data.folders = store.data.folders.filter((f) => f !== name);
    for (const [p, f] of Object.entries(store.data.projectFolders)) if (f === name) delete store.data.projectFolders[p];
    flowsChanged();
    logger.info({ folder: name, by: req.user.username }, 'folder deleted');
    res.json(projectReply());
  });

  api.post('/schedule/preview', (req, res) => {
    const error = validateSchedule(req.body?.schedule);
    if (error) return res.json({ error, runs: [] });
    const schedule = normalizeSchedule(req.body.schedule);
    const runs = computeNextRuns(schedule, scheduler.timezone, 5).map((d) => d.toISOString());
    res.json({ error: null, runs, summary: describeSchedule(schedule), timezone: scheduler.timezone });
  });

  function assertHasGroups(campaign) {
    if (campaign.pendingMedia) throw bad(`"${campaign.name}" is still waiting for its file (${campaign.pendingMedia}). Attach it first.`);
    if (!campaign.targets.length) throw bad(`"${campaign.name}" has no groups yet. Edit it and choose where to send it first.`);
  }

  function assertHasFutureRun(campaign) {
    if (campaign.active && campaign.schedule.type === 'once' && !computeNextRun(campaign.schedule, scheduler.timezone)) {
      throw bad(`That date and time has already passed (times are in ${scheduler.timezone}).`);
    }
  }

  api.post('/campaigns', (req, res) => {
    const input = parseCampaign(req.body);
    const now = new Date().toISOString();
    const campaign = { id: newId('c_'), ...input, nextRunAt: null, lastRunAt: null, lastRunId: null, runCount: 0, createdAt: now, updatedAt: now };
    assertHasFutureRun(campaign);
    store.campaigns.push(campaign);
    scheduler.reschedule(campaign);
    if (req.body?.sendNow) { assertHasGroups(campaign); scheduler.runNow(campaign); }
    res.status(201).json(serializeCampaign(campaign));
  });

  const findCampaign = (id) => {
    const c = store.campaigns.find((x) => x.id === id);
    if (!c) throw new HttpError(404, 'Schedule not found.');
    return c;
  };

  api.put('/campaigns/:id', (req, res) => {
    const campaign = findCampaign(req.params.id);
    const input = parseCampaign(req.body);
    const candidate = { ...campaign, ...input };
    assertHasFutureRun(candidate);
    // Saving a message from the editor means someone looked at it: its "check the dates" note goes.
    Object.assign(campaign, input, { review: null, updatedAt: new Date().toISOString() });
    if (campaign.message.mediaId) Object.assign(campaign, { mediaSource: null, mediaStatus: null, mediaError: null });
    scheduler.reschedule(campaign);
    if (req.body?.sendNow) { assertHasGroups(campaign); scheduler.runNow(campaign); }
    res.json(serializeCampaign(campaign));
  });

  api.post('/campaigns/:id/toggle', (req, res) => {
    const campaign = findCampaign(req.params.id);
    const active = typeof req.body?.active === 'boolean' ? req.body.active : !campaign.active;
    if (active) { assertHasGroups(campaign); assertHasFutureRun({ ...campaign, active }); }
    campaign.active = active;
    campaign.updatedAt = new Date().toISOString();
    scheduler.reschedule(campaign);
    res.json(serializeCampaign(campaign));
  });

  api.post('/campaigns/:id/run', (req, res) => {
    const campaign = findCampaign(req.params.id);
    assertHasGroups(campaign);
    const run = scheduler.runNow(campaign);
    res.json({ ...run, connected: campaign.targets.every((t) => wa.isConnected(numberOf(t))) });
  });

  // ---------- flows: a named set of messages (e.g. one webinar campaign) ----------
  const flowCampaigns = (flow) => {
    const list = store.campaigns.filter((c) => c.flow && c.flow === String(flow || ''));
    if (!list.length) throw new HttpError(404, 'Flow not found.');
    return list;
  };

  const setTargets = (list, targets) => {
    for (const c of list) {
      c.targets = structuredClone(targets);
      c.updatedAt = new Date().toISOString();
      bus.emit('campaign', c);
    }
    store.touch();
  };
  const describeTargets = (targets) => {
    const numbers = new Set(targets.map(numberOf));
    return { groups: targets.length, numbers: numbers.size };
  };

  // Send every message of the flow to the same groups. Already-sent messages are left alone.
  api.post('/flows/targets', (req, res) => {
    const list = flowCampaigns(req.body?.flow);
    const targets = resolveTargets(req.body?.targets);
    if (!targets.length) throw bad('Choose at least one community or group.');
    setTargets(list, targets);
    logger.info({ flow: list[0].flow, ...describeTargets(targets), by: req.user.username }, 'flow groups set');
    res.json({ campaigns: list.map(serializeCampaign) });
  });

  const renameFlow = (list, name) => {
    const old = list[0].flow;
    if (name === old) return;
    // its project and webinar move along, unless it is joining a group that has its own
    if (store.data.flows[old] && !store.data.flows[name]) store.data.flows[name] = store.data.flows[old];
    delete store.data.flows[old];
    for (const c of list) {
      c.flow = name;
      c.updatedAt = new Date().toISOString();
      bus.emit('campaign', c);
    }
  };

  api.post('/flows/rename', (req, res) => {
    const list = flowCampaigns(req.body?.flow);
    const name = cleanFlow(req.body?.name);
    if (!name) throw bad('Give the group a name.');
    renameFlow(list, name);
    flowsChanged();
    res.json({ campaigns: list.map(serializeCampaign), flows: flowsInfo() });
  });

  // ---------- rounds: a flow's project and webinar, and planning the next round ----------
  const optDate = (v, label) => {
    if (v == null || v === '') return null;
    if (!isValidDate(String(v))) throw bad(`${label} is not a valid date.`);
    return String(v);
  };
  const optTime = (v, label) => {
    if (v == null || v === '') return null;
    if (!TIME_RE.test(String(v))) throw bad(`${label} is not a valid time (use HH:MM, 24-hour).`);
    return String(v);
  };
  // send order: dated messages by date and time, repeating ones after, "Send now only" last
  const sendKey = (c) => (c.schedule.type === 'once' ? `${c.schedule.date} ${c.schedule.times[0]}` : c.schedule.type === 'manual' ? `9999 ${c.createdAt}` : `5000 ${c.createdAt}`);

  // Name, project and webinar of one round.
  api.post('/flows/settings', (req, res) => {
    const body = req.body || {};
    const list = flowCampaigns(body.flow);
    const old = list[0].flow;
    const name = cleanFlow(body.name) || old;
    if (name !== old && store.campaigns.some((c) => c.flow === name)) throw bad(`There is already a group called ${name}. Pick another name.`);
    const meta = { ...(store.data.flows[old] || {}) };
    if ('project' in body) {
      meta.project = cleanFlow(body.project) || null;
      rememberProject(meta.project);
    }
    if ('webinarDate' in body) meta.webinarDate = optDate(body.webinarDate, 'The webinar date');
    if ('webinarTime' in body) meta.webinarTime = optTime(body.webinarTime, 'The webinar time');
    meta.updatedAt = new Date().toISOString();
    renameFlow(list, name);
    store.data.flows[name] = meta;
    flowsChanged();
    logger.info({ flow: name, renamedFrom: name !== old ? old : undefined, project: meta.project, webinar: meta.webinarDate, by: req.user.username }, 'round settings saved');
    res.json({ flow: name, flows: flowsInfo(), campaigns: list.map(serializeCampaign) });
  });

  /**
   * Copy a round for the next webinar. Every message moves by as many days as the webinar
   * moves, keeping its clock time, so the sequence stays the same. With dryRun nothing is
   * saved: it returns what would be created, for the preview.
   */
  api.post('/flows/next-round', (req, res) => {
    const body = req.body || {};
    const src = [...flowCampaigns(body.from)].sort((a, b) => sendKey(a).localeCompare(sendKey(b)));
    const from = src[0].flow;
    const meta = store.data.flows[from] || {};
    const taken = new Set(store.campaigns.map((c) => c.flow).filter(Boolean));
    const guess = meta.webinarDate ? null : guessWebinar(src);
    const fromWebinar = {
      date: optDate(body.fromWebinarDate, `The webinar date of ${from}`) || meta.webinarDate || guess?.date || null,
      time: optTime(body.fromWebinarTime, `The webinar time of ${from}`) || meta.webinarTime || guess?.time || null,
    };
    const webinarDate = optDate(body.webinarDate, 'The next webinar date');
    const webinarTime = optTime(body.webinarTime, 'The next webinar time') || fromWebinar.time;
    const suggest = { name: nextRoundName(from, taken), project: meta.project || projectFromName(from) };
    const days = fromWebinar.date && webinarDate ? daysBetween(fromWebinar.date, webinarDate) : null;
    const own = body.changes && typeof body.changes === 'object' ? body.changes : {};

    const rows = src.map((c) => {
      const row = {
        id: c.id, name: c.name, type: c.schedule.type,
        date: c.schedule.date || null, time: c.schedule.times?.[0] || null,
        hasMedia: !!c.message.mediaId, pendingMedia: c.pendingMedia || null,
      };
      if (days === null) return row;
      const text = shiftTextDates(c.message.text, fromWebinar.date, days);
      const once = c.schedule.type === 'once';
      return {
        ...row,
        newName: shiftNameDates(c.name, fromWebinar.date, days).slice(0, 120),
        newDate: once ? optDate(own[c.id]?.date, `The date of ${c.name}`) || addDays(c.schedule.date, days) : null,
        newTime: once ? optTime(own[c.id]?.time, `The time of ${c.name}`) || row.time : null,
        text: text.text, textChanges: text.changes, unsure: text.unsure,
      };
    });
    if (body.dryRun) return res.json({ from, fromWebinar, guessed: !!guess, suggest, days, rows });

    if (!fromWebinar.date) throw bad(`Set the webinar date of ${from} first, so each message moves by the right number of days.`);
    if (!webinarDate) throw bad('Pick the date of the next webinar.');
    const name = cleanFlow(body.name) || suggest.name;
    if (taken.has(name)) throw bad(`There is already a group called ${name}. Pick another name.`);
    const project = 'project' in body ? cleanFlow(body.project) || null : suggest.project;
    const targets = resolveTargets(body.targets);
    const now = new Date().toISOString();

    const created = src.map((c, i) => {
      const r = rows[i];
      const copy = {
        ...structuredClone(c),
        id: newId('c_'), name: r.newName, flow: name, active: false,
        message: { ...structuredClone(c.message), text: r.text },
        schedule: c.schedule.type === 'once' ? { type: 'once', date: r.newDate, times: [r.newTime] } : structuredClone(c.schedule),
        targets: structuredClone(targets),
        review: r.textChanges.length || r.unsure.length ? { from, changes: r.textChanges, unsure: r.unsure } : null,
        nextRunAt: null, lastRunAt: null, lastRunId: null, runCount: 0, createdAt: now, updatedAt: now,
        mediaStatus: null,
        // a file still being prepared belongs to the original only
        mediaSource: c.mediaSource?.type === 'file' ? null : structuredClone(c.mediaSource ?? null),
      };
      store.campaigns.push(copy);
      bus.emit('campaign', copy);
      return copy;
    });
    store.data.flows[name] = { project, webinarDate, webinarTime, from, createdAt: now, updatedAt: now };
    rememberProject(project);
    // keep both rounds in one project, and remember the webinar date used for the old round
    store.data.flows[from] = {
      ...meta,
      project: meta.project || project,
      webinarDate: meta.webinarDate || fromWebinar.date,
      webinarTime: meta.webinarTime || fromWebinar.time,
    };
    flowsChanged();
    logger.info({ from, flow: name, days, messages: created.length, ...describeTargets(targets), by: req.user.username }, 'next round planned');
    res.status(201).json({ flow: name, flows: flowsInfo(), campaigns: created.map(serializeCampaign) });
  });

  // "I checked the dates in this message."
  api.post('/campaigns/:id/reviewed', (req, res) => {
    const campaign = findCampaign(req.params.id);
    campaign.review = null;
    campaign.updatedAt = new Date().toISOString();
    store.touch();
    bus.emit('campaign', campaign);
    res.json(serializeCampaign(campaign));
  });

  // ---------- several selected messages at once ----------
  const pickCampaigns = (ids) => {
    const wanted = new Set(Array.isArray(ids) ? ids : []);
    const list = store.campaigns.filter((c) => wanted.has(c.id));
    if (!list.length) throw bad('Select at least one message.');
    return list;
  };

  // Put the selected messages in a group (a "flow"), or take them out of it (flow: null).
  api.post('/campaigns/group', (req, res) => {
    const list = pickCampaigns(req.body?.ids);
    const flow = cleanFlow(req.body?.flow) || null;
    for (const c of list) {
      c.flow = flow;
      c.updatedAt = new Date().toISOString();
      bus.emit('campaign', c);
    }
    // grouped while looking at a project: a new round goes into that project
    const project = cleanFlow(req.body?.project) || null;
    if (flow && project && !store.data.flows[flow]?.project) setFlowProject(flow, project);
    placeProject(project, cleanFlow(req.body?.folder));
    flowsChanged();
    logger.info({ flow, messages: list.length, by: req.user.username }, flow ? 'messages grouped' : 'messages ungrouped');
    res.json({ campaigns: list.map(serializeCampaign), flows: flowsInfo(), projects: projectsInfo(), ...foldersInfo() });
  });

  api.post('/campaigns/targets', (req, res) => {
    const list = pickCampaigns(req.body?.ids);
    const targets = resolveTargets(req.body?.targets);
    if (!targets.length) throw bad('Choose at least one community or group.');
    setTargets(list, targets);
    logger.info({ messages: list.length, ...describeTargets(targets), by: req.user.username }, 'groups set for selected messages');
    res.json({ campaigns: list.map(serializeCampaign) });
  });

  api.post('/campaigns/delete', (req, res) => {
    const list = pickCampaigns(req.body?.ids);
    for (const c of list) removeCampaign(c);
    logger.info({ messages: list.length, by: req.user.username }, 'messages deleted');
    res.json({ count: list.length });
  });

  // Switch on (or off) every scheduled message in the flow. Manual ones and dates
  // that have already passed are skipped and reported back.
  api.post('/flows/toggle', (req, res) => {
    const list = flowCampaigns(req.body?.flow);
    const active = req.body?.active !== false;
    const skipped = [];
    for (const c of list) {
      if (c.schedule.type === 'manual') continue;
      if (active) {
        if (c.pendingMedia) { skipped.push({ name: c.name, reason: 'waiting for media' }); continue; }
        if (!c.targets.length) { skipped.push({ name: c.name, reason: 'no groups' }); continue; }
        if (c.schedule.type === 'once' && !computeNextRun(c.schedule, scheduler.timezone)) { skipped.push({ name: c.name, reason: 'time has passed' }); continue; }
      }
      c.active = active;
      c.updatedAt = new Date().toISOString();
      scheduler.reschedule(c);
    }
    store.touch();
    logger.info({ flow: list[0].flow, active, skipped: skipped.length, by: req.user.username }, 'flow switched');
    res.json({ campaigns: list.map(serializeCampaign), skipped });
  });

  api.post('/campaigns/:id/duplicate', (req, res) => {
    const src = findCampaign(req.params.id);
    const now = new Date().toISOString();
    const copy = {
      ...structuredClone(src),
      id: newId('c_'), name: `${src.name} (copy)`, active: false,
      nextRunAt: null, lastRunAt: null, lastRunId: null, runCount: 0, createdAt: now, updatedAt: now,
      mediaStatus: null,
      // a file still being prepared belongs to the original only
      mediaSource: src.mediaSource?.type === 'file' ? null : structuredClone(src.mediaSource ?? null),
    };
    store.campaigns.push(copy);
    store.touch();
    bus.emit('campaign', copy);
    res.status(201).json(serializeCampaign(copy));
  });

  function removeCampaign(campaign) {
    store.data.campaigns = store.campaigns.filter((c) => c.id !== campaign.id);
    // stop anything of this schedule that hasn't gone out yet
    sender.cancel(store.deliveries.filter((d) => d.campaignId === campaign.id && d.status === 'queued').map((d) => d.id));
    store.touch();
    bus.emit('campaignDeleted', { id: campaign.id });
  }

  api.delete('/campaigns/:id', (req, res) => {
    removeCampaign(findCampaign(req.params.id));
    res.json({ ok: true });
  });

  // ---------- import a campaign plan from Google Docs ----------
  const importError = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ImportError) throw bad(err.message);
      throw err;
    }
  };

  /** Save a picture that came inside a pasted doc (data: URL) as an attachment. */
  function saveDataImage(dataUrl, name) {
    const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/s.exec(dataUrl);
    if (!m) return null;
    const buffer = Buffer.from(m[2], 'base64');
    if (!buffer.length || buffer.length > MAX_UPLOAD_MB * 1048576) return null;
    const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' }[m[1]];
    const media = {
      id: newId('m_'), file: `${newId('f_')}${ext}`, fileName: name || `picture${ext}`, mimetype: m[1],
      size: buffer.length, kind: mediaKind(m[1]), createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(paths.uploads, media.file), buffer);
    store.media.push(media);
    store.touch();
    return media;
  }

  api.post('/import/parse', async (req, res) => {
    const { url, html, text } = req.body || {};
    let source;
    if (url) source = await importError(() => fetchGoogleDoc(url));
    else if (typeof html === 'string' || typeof text === 'string') source = { html, text };
    else throw bad('Paste the link of a Google Doc, or paste the document itself.');
    const result = parseDocument(source, { timezone: scheduler.timezone });
    for (const m of result.messages) {
      if (m.media?.source === 'image' && /^data:/.test(m.media.url || '')) {
        const saved = saveDataImage(m.media.url, m.media.fileName);
        m.media = saved ? { source: 'upload', mediaId: saved.id, fileName: saved.fileName, kind: saved.kind } : null;
      }
    }
    if (!result.messages.length) {
      throw bad('No messages found. Each message needs a heading with its date and time, like "19 Nov (Thu) @ 1pm", with the text under it.');
    }
    const flows = [...new Set(store.campaigns.map((c) => c.flow).filter(Boolean))];
    logger.info({ messages: result.messages.length, from: url ? 'link' : 'paste', by: req.user.username }, 'Google Doc read for import');
    res.json({ ...result, timezone: scheduler.timezone, flows });
  });

  // Create the messages, switched off. Their files download in the background.
  api.post('/import/create', (req, res) => {
    const flow = cleanFlow(req.body?.flow);
    if (!flow) throw bad('Give this group of messages a name, e.g. CRW21.');
    const items = (Array.isArray(req.body?.messages) ? req.body.messages : []).filter((m) => m && typeof m === 'object');
    if (!items.length) throw bad('Tick at least one message to import.');
    if (items.length > 200) throw bad('Import at most 200 messages at a time.');
    const targets = resolveTargets(req.body?.targets);
    const existing = new Set(store.campaigns.filter((c) => c.flow === flow).map((c) => c.name));
    const created = [];
    const skipped = [];
    const now = new Date().toISOString();
    for (const m of items) {
      const name = String(m.name || '').trim().slice(0, 120) || 'Message';
      if (existing.has(name)) { skipped.push({ name, reason: 'already in this group' }); continue; }
      let schedule = !m.manual && m.date && m.time ? { type: 'once', date: String(m.date), times: [String(m.time)] } : { type: 'manual' };
      const scheduleError = validateSchedule(schedule);
      if (scheduleError) throw bad(`${name}: ${scheduleError}`);
      schedule = normalizeSchedule(schedule);
      if (schedule.type === 'once' && !computeNextRun(schedule, scheduler.timezone)) schedule = { type: 'manual' };

      const text = String(m.text ?? '').replace(/\r\n/g, '\n').slice(0, 60000);
      const media = m.media && typeof m.media === 'object' ? m.media : null;
      let mediaId = null;
      let mediaSource = null;
      if (media?.source === 'upload' && store.media.some((x) => x.id === media.mediaId)) mediaId = media.mediaId;
      else if (media?.source === 'drive' && /^[\w-]{20,200}$/.test(media.driveId || '')) {
        mediaSource = { type: 'drive', driveId: media.driveId, fileName: String(media.fileName || '').slice(0, 200) };
      } else if (media?.source === 'image' && /^https:\/\//.test(media.url || '') && media.url.length < 4000) {
        mediaSource = { type: 'image', url: media.url, fileName: String(media.fileName || '').slice(0, 200) };
      }
      if (!text.trim() && !mediaId && !mediaSource) { skipped.push({ name, reason: 'no text or file' }); continue; }
      const notes = (Array.isArray(m.notes) ? m.notes : []).map((n) => String(n).trim()).filter(Boolean);
      const campaign = {
        id: newId('c_'), name, flow,
        note: notes.join(' · ').slice(0, 1000) || null,
        pendingMedia: mediaSource ? (mediaSource.fileName || (mediaSource.type === 'drive' ? 'a file from Google Drive' : 'a picture from the doc')) : null,
        mediaSource, mediaStatus: mediaSource ? 'waiting' : null, mediaError: null,
        message: { text, mediaId, linkPreview: m.linkPreview !== false },
        targets: structuredClone(targets), schedule, active: false,
        nextRunAt: null, lastRunAt: null, lastRunId: null, runCount: 0, createdAt: now, updatedAt: now,
      };
      store.campaigns.push(campaign);
      existing.add(name);
      created.push(campaign);
      scheduler.reschedule(campaign);
    }
    // imported into a project: the round joins it (a round already in another project stays there)
    const project = cleanFlow(req.body?.project) || null;
    if (project && created.length && !store.data.flows[flow]?.project) setFlowProject(flow, project);
    if (created.length) placeProject(project, cleanFlow(req.body?.folder));
    flowsChanged();
    queueMedia(created.filter((c) => c.mediaSource).map((c) => c.id));
    logger.info({ flow, project, created: created.length, skipped: skipped.length, ...describeTargets(targets), by: req.user.username }, 'messages imported from Google Docs');
    res.status(201).json({ campaigns: created.map(serializeCampaign), skipped, ...projectReply() });
  });

  api.post('/campaigns/:id/fetch-media', (req, res) => {
    const campaign = findCampaign(req.params.id);
    if (!campaign.mediaSource) throw bad('This message has no file to download.');
    Object.assign(campaign, { mediaStatus: 'waiting', mediaError: null });
    store.touch();
    bus.emit('campaign', campaign);
    queueMedia([campaign.id]);
    res.json(serializeCampaign(campaign));
  });

  // Files you have yourself (e.g. the Drive folder, downloaded): each one goes to the
  // message of this flow that waits for a file with the same name.
  const normName = (s) => String(s).normalize('NFC').toLowerCase().replace(/[\s_\-()]+/g, '');
  api.post('/flows/media', (req, res, next) => {
    upload.array('files', 60)(req, res, (err) => {
      if (err) return next(bad(err.code === 'LIMIT_FILE_SIZE' ? `A file is too big (max ${MAX_UPLOAD_MB} MB).` : err.message));
      const files = (req.files || []).map((f) => ({ ...f, name: Buffer.from(f.originalname, 'latin1').toString('utf8') }));
      const cleanup = (list) => list.forEach((f) => fs.rm(f.path, { force: true }, () => {}));
      let waiting;
      try {
        waiting = flowCampaigns(req.body?.flow).filter((c) => c.pendingMedia && !c.message.mediaId && c.mediaStatus !== 'downloading');
      } catch (e) {
        cleanup(files);
        return next(e);
      }
      const matched = [];
      const unmatched = [];
      for (const f of files) {
        const want = normName(f.name);
        const stem = normName(path.parse(f.name).name);
        const fits = (c) => [c.pendingMedia, c.mediaSource?.fileName].filter(Boolean).map((n) => [normName(n), normName(path.parse(n).name)]);
        const c = waiting.find((x) => fits(x).some(([full]) => full === want))
          || waiting.find((x) => fits(x).some(([, st]) => st === stem))
          || waiting.find((x) => fits(x).some(([, st]) => st.length >= 3 && stem.length >= 3 && (st.includes(stem) || stem.includes(st))));
        if (!c) { unmatched.push(f.name); cleanup([f]); continue; }
        waiting = waiting.filter((x) => x !== c);
        Object.assign(c, { mediaSource: { type: 'file', path: f.path, fileName: f.name, mimetype: f.mimetype }, mediaStatus: 'waiting', mediaError: null });
        bus.emit('campaign', c);
        matched.push({ file: f.name, campaignId: c.id, name: c.name });
      }
      store.touch();
      queueMedia(matched.map((m) => m.campaignId));
      logger.info({ flow: req.body?.flow, matched: matched.length, unmatched: unmatched.length, by: req.user.username }, 'files uploaded for a flow');
      res.json({ matched, unmatched, stillWaiting: waiting.map((c) => ({ name: c.name, file: c.pendingMedia })) });
    });
  });

  // One download at a time, so a big video doesn't slow sending down.
  const mediaQueue = [];
  let mediaBusy = false;
  function queueMedia(ids) {
    for (const id of ids) if (!mediaQueue.includes(id)) mediaQueue.push(id);
    pumpMedia();
  }
  async function pumpMedia() {
    if (mediaBusy) return;
    mediaBusy = true;
    try {
      while (mediaQueue.length) {
        const c = store.campaigns.find((x) => x.id === mediaQueue[0]);
        if (c?.mediaSource && !c.message.mediaId) await fetchMediaFor(c);
        mediaQueue.shift();
      }
    } finally {
      mediaBusy = false;
    }
  }
  async function fetchMediaFor(c) {
    const update = (patch) => { Object.assign(c, patch); store.touch(); bus.emit('campaign', c); };
    update({ mediaStatus: 'downloading', mediaError: null });
    const tmp = path.join(paths.uploads, `${newId('tmp_')}.part`);
    const src = c.mediaSource;
    try {
      const maxBytes = MAX_UPLOAD_MB * 1048576;
      let got;
      if (src.type === 'file') { // uploaded with "Upload files" and matched by name
        fs.renameSync(src.path, tmp);
        got = { contentType: src.mimetype, fileName: src.fileName };
      } else {
        got = src.type === 'drive' ? await downloadDriveFile(src.driveId, { maxBytes }) : await downloadImage(src.url, { maxBytes });
        fs.writeFileSync(tmp, got.buffer);
      }
      const fileName = got.fileName || src.fileName || (src.type === 'image' ? 'picture.jpg' : 'file');
      let mimetype = got.contentType.split(';')[0].trim().toLowerCase();
      if (!mimetype || mimetype === 'application/octet-stream') mimetype = typeFromName(fileName);
      const out = await prepareForWhatsApp(tmp, { fileName, mimetype, outBase: path.join(paths.uploads, newId('f_')) });
      const media = {
        id: newId('m_'), file: path.basename(out.file), fileName: out.fileName, mimetype: out.mimetype,
        size: fs.statSync(out.file).size, kind: out.kind, createdAt: new Date().toISOString(),
      };
      store.media.push(media);
      if (!store.campaigns.includes(c) || c.message.mediaId) return; // deleted, or a file was attached meanwhile
      c.message.mediaId = media.id;
      update({ pendingMedia: null, mediaSource: null, mediaStatus: null, mediaError: null });
      logger.info({ campaign: c.name, file: media.fileName, size: media.size, how: out.note }, 'file from the doc attached');
    } catch (err) {
      logger.warn({ campaign: c.name, err: err.message }, 'could not download a file from the doc');
      update({ mediaStatus: null, mediaError: err.message, ...(src.type === 'file' ? { mediaSource: null } : {}) });
    } finally {
      fs.rm(tmp, { force: true }, () => {});
      if (c.mediaStatus === 'downloading') update({ mediaStatus: null });
    }
  }

  // ---------- inbox (every message to every community, with status) ----------
  api.get('/deliveries', (req, res) => {
    const { status, campaignId, chatId, numberId, q } = req.query;
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Number(req.query.offset) || 0;
    const statuses = status ? String(status).split(',') : null;
    const needle = q ? String(q).toLowerCase() : null;
    const matches = store.deliveries.filter((d) =>
      (!statuses || statuses.includes(d.status))
      && (!campaignId || d.campaignId === campaignId)
      && (!chatId || d.chatId === chatId)
      && (!numberId || numberOf(d) === numberId)
      && (!needle || `${d.chatName} ${d.campaignName} ${d.text}`.toLowerCase().includes(needle)));
    matches.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    res.json({ total: matches.length, items: matches.slice(offset, offset + limit), stats: stats() });
  });

  api.post('/deliveries/resend', (req, res) => {
    let ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (req.body?.allFailed) {
      ids = store.deliveries
        .filter((d) => ['failed', 'missed'].includes(d.status) && (!req.body.campaignId || d.campaignId === req.body.campaignId))
        .map((d) => d.id);
    }
    const count = sender.resend(ids);
    const waiting = new Set(store.deliveries.filter((d) => d.status === 'queued').map(numberOf));
    res.json({ count, connected: [...waiting].every((id) => wa.isConnected(id)) });
  });

  api.post('/deliveries/cancel', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    res.json({ count: sender.cancel(ids) });
  });

  // ---------- settings ----------
  api.get('/settings', (req, res) => res.json(store.settings));

  api.put('/settings', (req, res) => {
    const b = req.body || {};
    const s = { ...store.settings };
    const num = (key, min, max, label) => {
      if (b[key] === undefined) return;
      const v = Number(b[key]);
      if (!Number.isFinite(v) || v < min || v > max) throw bad(`${label} must be between ${min} and ${max}.`);
      s[key] = Math.round(v);
    };
    num('minDelaySec', 3, 600, 'Minimum pause');
    num('maxDelaySec', 3, 1800, 'Maximum pause');
    num('graceMinutes', 0, 1440, 'Late-send window');
    num('maxRetries', 0, 5, 'Automatic retries');
    num('retentionDays', 7, 3650, 'History');
    if (s.maxDelaySec < s.minDelaySec) throw bad('Maximum pause must be at least the minimum pause.');
    if (b.simulateTyping !== undefined) s.simulateTyping = !!b.simulateTyping;
    const tzChanged = b.timezone !== undefined && b.timezone !== s.timezone;
    if (tzChanged) {
      if (!isValidTimezone(b.timezone)) throw bad('Unknown timezone.');
      s.timezone = b.timezone;
    }
    store.data.settings = s;
    store.touch();
    if (tzChanged) scheduler.rescheduleAll();
    res.json(s);
  });

  app.use('/api', api);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) logger.error({ err: err.message, stack: err.stack }, 'request failed');
    res.status(status).json({ error: status >= 500 && !(err instanceof HttpError) ? 'Something went wrong. Check the app logs.' : err.message });
  });

  async function start() {
    sender.start();
    scheduler.start();
    // downloads that were waiting (or running) when the app stopped
    for (const c of store.campaigns) {
      if (c.mediaSource?.type === 'file' && !fs.existsSync(c.mediaSource.path)) Object.assign(c, { mediaSource: null, mediaStatus: null, mediaError: 'The upload was interrupted. Upload the file again.' });
    }
    queueMedia(store.campaigns.filter((c) => c.mediaSource && !c.message.mediaId && c.mediaStatus).map((c) => c.id));
    await wa.init();
  }

  async function stop() {
    scheduler.stop();
    sender.stop();
    await wa.stop();
    store.flush();
  }

  return { app, start, stop, store, wa, sender, scheduler, bus, accounts };
}
