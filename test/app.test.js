import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { createApp } from '../src/app.js';

process.env.MOCK_LINK_MS = '50';
const logger = pino({ level: 'silent' });

async function boot(extra = {}, { login = true, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-app-')) } = {}) {
  const config = {
    driver: 'mock', isDemo: true, host: '127.0.0.1', adminUsername: 'admin', adminPassword: 'test-password-1',
    dataDir: dir, mockFailRate: 0, tickMs: 60000, retryBaseMs: 20, ...extra,
  };
  const paths = { db: path.join(dir, 'db.json'), auth: path.join(dir, 'auth'), uploads: path.join(dir, 'uploads'), secret: path.join(dir, 'secret.key') };
  fs.mkdirSync(paths.uploads, { recursive: true });
  const ctx = await createApp({ config, paths, logger });
  Object.assign(ctx.store.settings, { minDelaySec: 0, maxDelaySec: 0, simulateTyping: false, timezone: 'UTC' });
  await ctx.start();
  const server = await new Promise((resolve) => { const s = ctx.app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const jar = { cookie: '' };
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-App': '1', ...(jar.cookie ? { Cookie: jar.cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) jar.cookie = setCookie.split(';')[0];
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };
  if (login && config.adminPassword) {
    const r = await call('POST', '/login', { username: config.adminUsername, password: config.adminPassword });
    assert.equal(r.status, 200, 'test login failed');
  }
  return { ...ctx, server, call, jar, dir, close: async () => { server.close(); await ctx.stop(); } };
}

async function until(fn, ms = 4000) {
  const start = Date.now();
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

let app;
before(async () => { app = await boot(); });
after(async () => { await app.close(); });

const ANNOUNCE = '1203630100000011@g.us'; // admin -> can post
const NOT_ADMIN = '1203630100000031@g.us'; // announcement group where we are not admin
const GROUP = '1203630100000041@g.us';

test('link with a phone number pairing code, then list communities', async () => {
  const bad = await app.call('POST', '/wa/connect', { method: 'code', phone: '123' });
  assert.equal(bad.status, 400);

  const r = await app.call('POST', '/wa/connect', { method: 'code', phone: '+60 12-345 6789' });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'pairing');
  assert.match(r.body.pairingCode, /^[0-9A-F]{4}-[0-9A-F]{4}$/);

  await until(async () => (await app.call('GET', '/state')).body.wa.status === 'connected');
  const chats = (await app.call('GET', '/chats')).body.chats;
  const types = new Set(chats.map((c) => c.type));
  assert.deepEqual([...types].sort(), ['announcement', 'community', 'group', 'subgroup']);
  assert.equal(chats.find((c) => c.id === NOT_ADMIN).canSend, false);
  assert.equal(chats.find((c) => c.id === ANNOUNCE).canSend, true);
});

test('rejects schedules that cannot work', async () => {
  const base = { name: 'x', message: { text: 'hi' }, targets: [ANNOUNCE], schedule: { type: 'manual' } };
  assert.equal((await app.call('POST', '/campaigns', { ...base, name: '' })).status, 400);
  assert.equal((await app.call('POST', '/campaigns', { ...base, message: { text: ' ' } })).status, 400);
  assert.equal((await app.call('POST', '/campaigns', { ...base, targets: [] })).status, 400);
  const notAdmin = await app.call('POST', '/campaigns', { ...base, targets: [NOT_ADMIN] });
  assert.equal(notAdmin.status, 400);
  assert.match(notAdmin.body.error, /can't post/);
  const past = await app.call('POST', '/campaigns', { ...base, schedule: { type: 'once', date: '2020-01-01', times: ['09:00'] } });
  assert.equal(past.status, 400);
  assert.match(past.body.error, /already passed/);
});

test('create a weekly schedule, send it now, see it in the inbox, resend', async () => {
  const created = await app.call('POST', '/campaigns', {
    name: 'Weekly update',
    message: { text: '*Hello* community' },
    targets: [ANNOUNCE, GROUP],
    schedule: { type: 'weekly', days: [1, 4], times: ['09:00'] },
    sendNow: true,
  });
  assert.equal(created.status, 201);
  const c = created.body;
  assert.equal(c.summary, 'Every Mon & Thu at 09:00');
  assert.ok(new Date(c.nextRunAt) > new Date());
  assert.equal(new Date(c.nextRunAt).getUTCHours(), 9);

  await until(async () => {
    const list = (await app.call('GET', `/deliveries?campaignId=${c.id}`)).body;
    return list.total === 2 && list.items.every((d) => ['sent', 'delivered', 'read'].includes(d.status));
  });
  const items = (await app.call('GET', `/deliveries?campaignId=${c.id}`)).body.items;
  assert.deepEqual(items.map((d) => d.chatId).sort(), [ANNOUNCE, GROUP].sort());

  const resend = await app.call('POST', '/deliveries/resend', { ids: [items[0].id] });
  assert.equal(resend.body.count, 1);
  await until(async () => {
    const d = (await app.call('GET', `/deliveries?campaignId=${c.id}`)).body.items.find((x) => x.id === items[0].id);
    return d.trigger === 'resend' && d.status !== 'queued' && d.status !== 'sending';
  });

  const listed = (await app.call('GET', '/campaigns')).body.campaigns.find((x) => x.id === c.id);
  assert.equal(listed.lastRun.total, 2);
});

test('pause and resume a schedule', async () => {
  const c = (await app.call('POST', '/campaigns', {
    name: 'Daily', message: { text: 'hi' }, targets: [GROUP], schedule: { type: 'daily', times: ['07:00'] },
  })).body;
  const paused = (await app.call('POST', `/campaigns/${c.id}/toggle`, { active: false })).body;
  assert.equal(paused.active, false);
  assert.equal(paused.nextRunAt, null);
  const resumed = (await app.call('POST', `/campaigns/${c.id}/toggle`, { active: true })).body;
  assert.ok(resumed.nextRunAt);
  assert.equal((await app.call('DELETE', `/campaigns/${c.id}`)).status, 200);
});

test('changing the timezone moves upcoming runs', async () => {
  const c = (await app.call('POST', '/campaigns', {
    name: 'TZ', message: { text: 'hi' }, targets: [GROUP], schedule: { type: 'daily', times: ['09:00'] },
  })).body;
  assert.equal(new Date(c.nextRunAt).getUTCHours(), 9);
  assert.equal((await app.call('PUT', '/settings', { timezone: 'Asia/Kuala_Lumpur' })).status, 200);
  const moved = (await app.call('GET', '/campaigns')).body.campaigns.find((x) => x.id === c.id);
  assert.equal(new Date(moved.nextRunAt).getUTCHours(), 1);
  assert.equal((await app.call('PUT', '/settings', { minDelaySec: 30, maxDelaySec: 5 })).status, 400);
  assert.equal((await app.call('PUT', '/settings', { timezone: 'Mars/Olympus' })).status, 400);
  await app.call('PUT', '/settings', { timezone: 'UTC' });
});

test('state-changing requests need the X-App header', async () => {
  const r = await app.call('POST', '/campaigns', {}, { 'X-App': '' });
  assert.equal(r.status, 403);
});

test('login with username and password', async () => {
  const secured = await boot({ adminUsername: 'boss', adminPassword: 'correct horse' }, { login: false });
  try {
    assert.equal((await secured.call('GET', '/state')).status, 401);
    const session = (await secured.call('GET', '/session')).body;
    assert.deepEqual(session, { needsSetup: false, authenticated: false, user: null, demo: true });
    assert.equal((await secured.call('POST', '/login', { username: 'boss', password: 'nope' })).status, 401);
    assert.equal((await secured.call('POST', '/login', { username: 'someone', password: 'correct horse' })).status, 401);
    const ok = await secured.call('POST', '/login', { username: 'BOSS', password: 'correct horse' });
    assert.equal(ok.status, 200);
    assert.equal((await secured.call('GET', '/state')).status, 200);
    assert.equal((await secured.call('GET', '/state', undefined, { Cookie: 'cs_session=u_x.abc.forged' })).status, 401);
    // passwords are stored hashed, never as plain text
    secured.store.flush();
    const saved = fs.readFileSync(path.join(secured.dir, 'db.json'), 'utf8');
    assert.match(saved, /scrypt\$/);
    assert.ok(!saved.includes('correct horse'));
  } finally {
    await secured.close();
  }
});

test('first run on your own computer: create the admin account in the browser', async () => {
  const fresh = await boot({ adminPassword: '' }, { login: false });
  try {
    assert.equal((await fresh.call('GET', '/session')).body.needsSetup, true);
    assert.equal((await fresh.call('GET', '/state')).status, 401);
    assert.equal((await fresh.call('POST', '/setup', { username: 'ab', password: 'longenough' })).status, 400);
    assert.equal((await fresh.call('POST', '/setup', { username: 'owner', password: 'short' })).status, 400);
    const created = await fresh.call('POST', '/setup', { username: 'owner', password: 'longenough' });
    assert.equal(created.status, 200);
    assert.equal((await fresh.call('GET', '/state')).status, 200); // logged in straight away
    const again = await fresh.call('POST', '/setup', { username: 'hacker', password: 'longenough' });
    assert.equal(again.status, 403);
  } finally {
    await fresh.close();
  }
});

test('the first account cannot be claimed over the network', async () => {
  const exposed = await boot({ adminPassword: '', host: '0.0.0.0' }, { login: false });
  try {
    assert.equal((await exposed.call('POST', '/setup', { username: 'owner', password: 'longenough' })).status, 403);
  } finally {
    await exposed.close();
  }
});

test('add a team account, change passwords, remove the account', async () => {
  const added = await app.call('POST', '/users', { username: 'helper', password: 'helper-pass-1' });
  assert.equal(added.status, 201);
  assert.equal((await app.call('POST', '/users', { username: 'HELPER', password: 'another-pass' })).status, 400);

  const users = (await app.call('GET', '/users')).body.users;
  const admin = users.find((u) => u.username === 'admin');
  assert.equal(admin.isYou, true);
  assert.equal(admin.managedByEnv, true);
  assert.ok(users.every((u) => !('passwordHash' in u)));

  // the server-managed admin can't change its password in the dashboard, or be removed
  assert.equal((await app.call('POST', '/account/password', { currentPassword: 'test-password-1', newPassword: 'whatever-123' })).status, 400);
  assert.equal((await app.call('DELETE', `/users/${admin.id}`)).status, 400);

  // the helper logs in and changes their own password
  const helperApp = { jar: { cookie: '' } };
  const asHelper = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${app.server.address().port}/api${url}`, {
      method, headers: { 'Content-Type': 'application/json', 'X-App': '1', Cookie: helperApp.jar.cookie }, body: body && JSON.stringify(body),
    });
    const sc = res.headers.get('set-cookie');
    if (sc) helperApp.jar.cookie = sc.split(';')[0];
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  assert.equal((await asHelper('POST', '/login', { username: 'helper', password: 'helper-pass-1' })).status, 200);
  const oldCookie = helperApp.jar.cookie;
  assert.equal((await asHelper('POST', '/account/password', { currentPassword: 'wrong', newPassword: 'helper-pass-2' })).status, 400);
  assert.equal((await asHelper('POST', '/account/password', { currentPassword: 'helper-pass-1', newPassword: 'helper-pass-2' })).status, 200);
  assert.equal((await asHelper('GET', '/state')).status, 200); // new session issued
  assert.equal((await app.call('GET', '/state', undefined, { Cookie: oldCookie })).status, 401); // old session is dead

  assert.equal((await app.call('DELETE', `/users/${added.body.id}`)).status, 200);
  assert.equal((await asHelper('GET', '/state')).status, 401);
});

test('forgot password: setting ADMIN_PASSWORD and restarting gets you back in', async () => {
  const first = await boot({ adminPassword: '' }, { login: false });
  await first.call('POST', '/setup', { username: 'owner', password: 'forgotten-pass' });
  await first.close();
  const restarted = await boot({ adminUsername: 'owner', adminPassword: 'brand-new-pass' }, { login: false, dir: first.dir });
  try {
    assert.equal((await restarted.call('POST', '/login', { username: 'owner', password: 'forgotten-pass' })).status, 401);
    assert.equal((await restarted.call('POST', '/login', { username: 'owner', password: 'brand-new-pass' })).status, 200);
    assert.equal((await restarted.call('GET', '/users')).body.users.length, 1);
  } finally {
    await restarted.close();
  }
});

const HK_ANNOUNCE = '1203630100000051@g.us'; // only on the second demo number
const SHARED = '1203630100000042@g.us'; // on both numbers

test('link a second number: its own groups, and one message can send from both numbers', async () => {
  const added = await app.call('POST', '/numbers', { label: 'HK team' });
  assert.equal(added.status, 201);
  const hk = added.body.id;
  assert.equal(added.body.status, 'idle');
  assert.equal((await app.call('GET', '/health/whatsapp')).status, 200, 'a number not linked yet does not count as down');

  const linking = await app.call('POST', `/numbers/${hk}/connect`, { method: 'code', phone: '85291234567' });
  assert.equal(linking.body.status, 'pairing');
  await until(async () => (await app.call('GET', '/numbers')).body.numbers.find((n) => n.id === hk).status === 'connected');
  const hkChats = (await app.call('GET', `/numbers/${hk}/chats`)).body.chats;
  assert.ok(hkChats.some((c) => c.id === HK_ANNOUNCE));
  assert.ok(!(await app.call('GET', '/chats')).body.chats.some((c) => c.id === HK_ANNOUNCE), 'the first number does not see it');
  const health = (await app.call('GET', '/health/whatsapp')).body;
  assert.deepEqual(health, { whatsapp: 'connected', connected: 2, numbers: 2 });

  // the same group picked on both numbers is sent once, from the last one picked
  const c = (await app.call('POST', '/campaigns', {
    name: 'Two numbers', message: { text: 'hello both' }, schedule: { type: 'manual' }, sendNow: true,
    targets: [{ id: ANNOUNCE }, { id: SHARED, numberId: 'main' }, { id: HK_ANNOUNCE, numberId: hk }, { id: SHARED, numberId: hk }],
  })).body;
  assert.deepEqual(c.targets.map((t) => [t.id, t.numberId]), [[ANNOUNCE, 'main'], [HK_ANNOUNCE, hk], [SHARED, hk]]);
  await until(async () => (await app.call('GET', `/deliveries?campaignId=${c.id}`)).body.items.filter((d) => d.status !== 'queued' && d.status !== 'sending').length === 3);
  const rows = (await app.call('GET', `/deliveries?campaignId=${c.id}&numberId=${hk}`)).body.items;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((d) => d.fromPhone === '85291234567'));

  const notAdminOnHk = await app.call('POST', '/campaigns', { name: 'x', message: { text: 'x' }, schedule: { type: 'manual' }, targets: [{ id: HK_ANNOUNCE, numberId: 'nope' }] });
  assert.equal(notAdminOnHk.status, 400);

  // a number can't be removed while messages still send from it
  const blocked = await app.call('DELETE', `/numbers/${hk}`);
  assert.equal(blocked.status, 400);
  assert.match(blocked.body.error, /Two numbers/);
  assert.equal((await app.call('DELETE', '/numbers/main')).status, 400);
  await app.call('DELETE', `/campaigns/${c.id}`);
  assert.equal((await app.call('PUT', `/numbers/${hk}`, { label: 'Hong Kong' })).body.label, 'Hong Kong');
  assert.equal((await app.call('DELETE', `/numbers/${hk}`)).status, 200);
  assert.equal((await app.call('GET', '/numbers')).body.numbers.length, 1);
});

test('select messages, put them in a group, choose groups for them, rename and delete', async () => {
  const make = async (name) => (await app.call('POST', '/campaigns', { name, message: { text: name }, schedule: { type: 'manual' }, targets: [], active: false })).body;
  const a = await make('A'); const b = await make('B'); const other = await make('C');
  const grouped = await app.call('POST', '/campaigns/group', { ids: [a.id, b.id], flow: '  Weekly tips ' });
  assert.deepEqual(grouped.body.campaigns.map((x) => x.flow), ['Weekly tips', 'Weekly tips']);

  assert.equal((await app.call('POST', '/campaigns/targets', { ids: [a.id, b.id], targets: [{ id: NOT_ADMIN }] })).status, 400);
  const set = await app.call('POST', '/campaigns/targets', { ids: [a.id, b.id], targets: [{ id: GROUP }, { id: ANNOUNCE, numberId: 'main' }] });
  assert.ok(set.body.campaigns.every((x) => x.targets.length === 2));

  const renamed = await app.call('POST', '/flows/rename', { flow: 'Weekly tips', name: 'Tips' });
  assert.ok(renamed.body.campaigns.every((x) => x.flow === 'Tips'));
  const ungrouped = await app.call('POST', '/campaigns/group', { ids: [b.id], flow: null });
  assert.equal(ungrouped.body.campaigns[0].flow, null);

  assert.equal((await app.call('POST', '/campaigns/group', { ids: [], flow: 'x' })).status, 400);
  const del = await app.call('POST', '/campaigns/delete', { ids: [a.id, b.id, other.id] });
  assert.equal(del.body.count, 3);
  const left = (await app.call('GET', '/campaigns')).body.campaigns.map((x) => x.id);
  assert.ok(![a.id, b.id, other.id].some((id) => left.includes(id)));
});

test('import from a Google Docs link: messages arrive switched off, files download from Drive', async () => {
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const day = new Date(Date.now() + 3 * 86400000);
  const heading = `${day.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][day.getUTCMonth()]} @ 9pm`;
  const doc = `<html><body><h1><span>TEST7 Broadcasts</span></h1>
    <h1><span>${heading}</span></h1>
    <ul><li>Attach image: <a href="https://drive.google.com/file/d/GOOD_FILE_0123456789abcdef/view">poster.png</a></li></ul>
    <table><tr><td><p>First message</p></td></tr></table>
    <p><b>Message #2 @ 10pm</b></p>
    <ul><li>Attach image: <a href="https://drive.google.com/file/d/PRIVATE_FILE_0123456789abc/view">secret.jpg</a></li></ul>
    <table><tr><td><p>Second message</p></td></tr></table></body></html>`;
  const realFetch = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url);
    if (!/google/.test(u.hostname)) return realFetch(url, opts);
    asked.push(u.href);
    if (u.pathname.endsWith('/export')) return new Response(doc, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-disposition': 'attachment; filename="TEST7 Broadcasts.html"' } });
    if (u.searchParams.get('id') === 'GOOD_FILE_0123456789abcdef') return new Response(PNG, { headers: { 'content-type': 'image/png', 'content-disposition': 'attachment; filename="poster.png"' } });
    return new Response(null, { status: 302, headers: { location: 'https://accounts.google.com/ServiceLogin?continue=x' } });
  };
  try {
    assert.equal((await app.call('POST', '/import/parse', { url: 'http://192.168.1.1/admin' })).status, 400);
    const parsed = await app.call('POST', '/import/parse', { url: 'https://docs.google.com/document/d/DOC_ID_0123456789abcdefghij/edit' });
    assert.equal(parsed.status, 200);
    assert.equal(parsed.body.flow, 'TEST7');
    assert.equal(parsed.body.messages.length, 2);
    assert.ok(parsed.body.messages.every((m) => m.include && m.time));

    const created = await app.call('POST', '/import/create', { flow: 'TEST7', messages: parsed.body.messages, targets: [{ id: GROUP }] });
    assert.equal(created.status, 201);
    const [first, second] = created.body.campaigns;
    assert.ok(created.body.campaigns.every((c) => c.active === false && c.flow === 'TEST7' && c.targets.length === 1));
    assert.equal(first.schedule.type, 'once');
    assert.equal(first.pendingMedia, 'poster.png');

    const find = async (id) => (await app.call('GET', '/campaigns')).body.campaigns.find((c) => c.id === id);
    await until(async () => !!(await find(first.id)).media && !!(await find(second.id)).mediaError);
    const done = await find(first.id);
    assert.equal(done.pendingMedia, null);
    assert.equal(done.media.kind, 'image');
    const failed = await find(second.id);
    assert.match(failed.mediaError, /Anyone with the link/);
    assert.equal(failed.pendingMedia, 'secret.jpg');

    // importing the same doc again skips what is already there
    const again = await app.call('POST', '/import/create', { flow: 'TEST7', messages: parsed.body.messages, targets: [] });
    assert.equal(again.body.campaigns.length, 0);
    assert.equal(again.body.skipped.length, 2);

    // turning the flow on skips the one still waiting for its file
    const on = await app.call('POST', '/flows/toggle', { flow: 'TEST7', active: true });
    assert.deepEqual(on.body.skipped.map((s) => s.reason), ['waiting for media']);
    assert.equal((await find(first.id)).active, true);
    assert.equal((await app.call('POST', `/campaigns/${second.id}/fetch-media`)).status, 200);
    await until(async () => (await find(second.id)).mediaStatus === null);

    // private Drive file: upload it yourself, it is matched by name
    const port = app.server.address().port;
    const fd = new FormData();
    fd.append('flow', 'TEST7');
    fd.append('files', new Blob([PNG], { type: 'image/png' }), 'Secret (1).png');
    fd.append('files', new Blob([PNG], { type: 'image/png' }), 'unrelated.png');
    const up = await realFetch(`http://127.0.0.1:${port}/api/flows/media`, { method: 'POST', headers: { 'X-App': '1', Cookie: app.jar.cookie }, body: fd });
    const upBody = await up.json();
    assert.equal(up.status, 200, JSON.stringify(upBody));
    assert.deepEqual(upBody.matched.map((m) => m.campaignId), [second.id]);
    assert.deepEqual(upBody.unmatched, ['unrelated.png']);
    await until(async () => !!(await find(second.id)).media);
    assert.equal((await find(second.id)).pendingMedia, null);
    await app.call('POST', '/campaigns/delete', { ids: [first.id, second.id] });
    assert.ok(asked.every((h) => /^https:\/\/(docs\.google\.com|drive\.usercontent\.google\.com)\//.test(h)));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('plan the next round: the sequence moves with the webinar, switched off, in the same project', async () => {
  const make = async (name, schedule, text = name) => (await app.call('POST', '/campaigns', { name, flow: 'CRW21', message: { text }, schedule, targets: [], active: false })).body;
  const remind = await make('05 · 23 Nov 8pm · 還有 2 日', { type: 'once', date: '2030-11-23', times: ['20:00'] }, '11月25日（星期一）晚上8點見！');
  const live = await make('10 · 25 Nov 7:45pm · LIVE 開始', { type: 'once', date: '2030-11-25', times: ['19:45'] }, 'LIVE 開始！');
  const after = await make('11 · 25 Nov after Zoom ends', { type: 'manual' });

  // nothing given yet: suggestions, and the webinar guessed from the LIVE message
  const first = await app.call('POST', '/flows/next-round', { from: 'CRW21', dryRun: true });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.suggest, { name: 'CRW22', project: 'CRW' });
  assert.deepEqual(first.body.fromWebinar, { date: '2030-11-25', time: '19:45' });
  assert.equal(first.body.guessed, true);
  assert.deepEqual(first.body.rows.map((r) => r.id), [remind.id, live.id, after.id]); // send order
  assert.equal(first.body.rows[0].newDate, undefined);

  // a webinar one week later moves every dated message by 7 days, names and text too
  const preview = await app.call('POST', '/flows/next-round', { from: 'CRW21', dryRun: true, webinarDate: '2030-12-02' });
  assert.equal(preview.body.days, 7);
  const [r0, r1, r2] = preview.body.rows;
  assert.deepEqual([r0.newDate, r0.newTime, r0.newName], ['2030-11-30', '20:00', '05 · 30 Nov 8pm · 還有 2 日']);
  assert.equal(r0.text, '12月2日（星期一）晚上8點見！');
  assert.deepEqual(r0.textChanges, [{ from: '11月25日（星期一）', to: '12月2日（星期一）' }]);
  assert.equal(r1.newDate, '2030-12-02');
  assert.deepEqual([r2.newDate, r2.newName], [null, '11 · 2 Dec after Zoom ends']);
  assert.equal((await app.call('GET', '/campaigns')).body.campaigns.filter((c) => c.flow === 'CRW22').length, 0, 'a preview saves nothing');

  assert.equal((await app.call('POST', '/flows/next-round', { from: 'CRW21' })).status, 400, 'needs the next webinar date');
  assert.equal((await app.call('POST', '/flows/next-round', { from: 'CRW21', webinarDate: '2030-02-30' })).status, 400);
  assert.equal((await app.call('POST', '/flows/next-round', { from: 'CRW21', webinarDate: '2030-12-02', name: 'CRW21' })).status, 400, 'name taken');

  const made = await app.call('POST', '/flows/next-round', {
    from: 'CRW21', webinarDate: '2030-12-02', webinarTime: '20:00',
    targets: [{ id: ANNOUNCE, numberId: 'main' }],
    changes: { [live.id]: { time: '20:00' } }, // moved by hand in the preview
  });
  assert.equal(made.status, 201);
  assert.equal(made.body.flow, 'CRW22');
  const round = made.body.campaigns;
  assert.equal(round.length, 3);
  assert.ok(round.every((c) => c.flow === 'CRW22' && c.active === false && c.targets.length === 1 && c.targets[0].id === ANNOUNCE));
  assert.deepEqual(round.map((c) => c.schedule), [
    { type: 'once', date: '2030-11-30', times: ['20:00'] },
    { type: 'once', date: '2030-12-02', times: ['20:00'] },
    { type: 'manual' },
  ]);
  assert.equal(round[0].review.from, 'CRW21');
  assert.equal(round[1].review, null);
  assert.deepEqual(made.body.flows.CRW22, { ...made.body.flows.CRW22, project: 'CRW', webinarDate: '2030-12-02', webinarTime: '20:00', from: 'CRW21' });
  assert.deepEqual([made.body.flows.CRW21.project, made.body.flows.CRW21.webinarDate], ['CRW', '2030-11-25']);
  // the old round is untouched
  const old = (await app.call('GET', '/campaigns')).body.campaigns.find((c) => c.id === remind.id);
  assert.equal(old.schedule.date, '2030-11-23');

  // checked the text: the note goes
  assert.equal((await app.call('POST', `/campaigns/${round[0].id}/reviewed`)).body.review, null);

  // groups are set: the whole round can be switched on
  const on = await app.call('POST', '/flows/toggle', { flow: 'CRW22', active: true });
  assert.equal(on.body.campaigns.filter((c) => c.active).length, 2);

  // rename, change project and webinar in one go
  const set = await app.call('POST', '/flows/settings', { flow: 'CRW22', name: 'CRW 22', project: 'Couples', webinarDate: '2030-12-03', webinarTime: '' });
  assert.equal(set.status, 200);
  assert.equal(set.body.flows.CRW22, undefined);
  assert.deepEqual([set.body.flows['CRW 22'].project, set.body.flows['CRW 22'].webinarDate, set.body.flows['CRW 22'].webinarTime], ['Couples', '2030-12-03', null]);
  assert.equal((await app.call('POST', '/flows/settings', { flow: 'CRW 22', name: 'CRW21' })).status, 400, 'would merge two rounds');
  assert.equal((await app.call('POST', '/flows/settings', { flow: 'CRW 22', webinarTime: '25:00' })).status, 400);

  const ids = (await app.call('GET', '/campaigns')).body.campaigns.filter((c) => ['CRW21', 'CRW 22'].includes(c.flow)).map((c) => c.id);
  await app.call('POST', '/campaigns/delete', { ids });
});

test('projects: make an empty one, fill it, rename it, delete it without losing messages', async () => {
  assert.equal((await app.call('POST', '/projects', { name: '  ' })).status, 400);
  const made = await app.call('POST', '/projects', { name: 'Launch 2031' });
  assert.equal(made.status, 201);
  assert.ok(made.body.projects.includes('Launch 2031'), 'an empty project is kept');
  assert.equal((await app.call('POST', '/projects', { name: 'Launch 2031' })).status, 400, 'no duplicates');
  assert.ok((await app.call('GET', '/campaigns')).body.projects.includes('Launch 2031'));

  // messages grouped while looking at the project become a round in it
  const msg = (await app.call('POST', '/campaigns', { name: 'Hello', message: { text: 'hi' }, schedule: { type: 'manual' }, targets: [], active: false })).body;
  const grouped = await app.call('POST', '/campaigns/group', { ids: [msg.id], flow: 'L1', project: 'Launch 2031' });
  assert.equal(grouped.body.flows.L1.project, 'Launch 2031');

  const renamed = await app.call('POST', '/projects/rename', { name: 'Launch 2031', to: 'Launch' });
  assert.equal(renamed.status, 200);
  assert.deepEqual([renamed.body.projects.includes('Launch 2031'), renamed.body.projects.includes('Launch'), renamed.body.flows.L1.project], [false, true, 'Launch']);

  const gone = await app.call('POST', '/projects/delete', { name: 'Launch' });
  assert.equal(gone.body.projects.includes('Launch'), false);
  assert.equal(gone.body.flows.L1.project, null);
  assert.ok((await app.call('GET', '/campaigns')).body.campaigns.some((c) => c.id === msg.id), 'messages are kept');
  await app.call('POST', '/campaigns/delete', { ids: [msg.id] });
});

test('folders: projects sit in a folder; rename, move and delete keep everything else', async () => {
  assert.equal((await app.call('POST', '/folders', { name: ' ' })).status, 400);
  await app.call('POST', '/projects', { name: 'CRWx' });
  const made = await app.call('POST', '/folders', { name: 'Hero Ladies', projects: ['CRWx'] });
  assert.equal(made.status, 201);
  assert.ok(made.body.folders.includes('Hero Ladies'));
  assert.equal(made.body.projectFolders.CRWx, 'Hero Ladies');
  assert.equal((await app.call('POST', '/folders', { name: 'hero ladies' })).status, 400, 'no duplicates, any case');
  await app.call('POST', '/folders', { name: 'BCM' });

  // a project made while a folder is open goes into it; a folder that doesn't exist is refused
  assert.equal((await app.call('POST', '/projects', { name: 'Money', folder: 'BCM' })).body.projectFolders.Money, 'BCM');
  assert.equal((await app.call('POST', '/projects', { name: 'Nope', folder: 'Missing' })).status, 404);

  // a new project from "Put in a group" inside a folder lands in that folder
  const msg = (await app.call('POST', '/campaigns', { name: 'Hi', message: { text: 'hi' }, schedule: { type: 'manual' }, targets: [], active: false })).body;
  const grouped = await app.call('POST', '/campaigns/group', { ids: [msg.id], flow: 'W1', project: 'Wealth', folder: 'BCM' });
  assert.equal(grouped.body.projectFolders.Wealth, 'BCM');

  // move a project between folders and out of all of them
  assert.equal((await app.call('POST', '/projects/folder', { project: 'Money', folder: 'Hero Ladies' })).body.projectFolders.Money, 'Hero Ladies');
  assert.equal((await app.call('POST', '/projects/folder', { project: 'Money', folder: '' })).body.projectFolders.Money, undefined);

  // renaming a project keeps its folder; renaming a folder keeps its projects
  assert.equal((await app.call('POST', '/projects/rename', { name: 'CRWx', to: 'CRWy' })).body.projectFolders.CRWy, 'Hero Ladies');
  const renamed = await app.call('POST', '/folders/rename', { name: 'Hero Ladies', to: 'HL' });
  assert.deepEqual([renamed.body.folders.includes('HL'), renamed.body.projectFolders.CRWy], [true, 'HL']);

  // deleting a folder keeps its projects, now in no folder
  const gone = await app.call('POST', '/folders/delete', { name: 'BCM' });
  assert.equal(gone.body.folders.includes('BCM'), false);
  assert.ok(gone.body.projects.includes('Wealth'));
  assert.equal(gone.body.projectFolders.Wealth, undefined);
  assert.equal(gone.body.flows.W1.project, 'Wealth');

  for (const p of ['CRWy', 'Money', 'Wealth']) await app.call('POST', '/projects/delete', { name: p });
  await app.call('POST', '/folders/delete', { name: 'HL' });
  await app.call('POST', '/campaigns/delete', { ids: [msg.id] });
});
