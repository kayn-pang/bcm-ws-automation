#!/usr/bin/env node
/**
 * Prepare a message flow's media and load it into the app as switched-off drafts.
 *
 *   node scripts/flow.mjs prepare content/crw21
 *     Finds each message's file in content/crw21/original (any sub-folder, e.g. an
 *     unzipped Google Drive download) and writes a WhatsApp-friendly copy to
 *     content/crw21/prepared: photos become JPEG (max 2048 px), videos become
 *     H.264/AAC MP4 that start playing straight away, compressed when over 16 MB.
 *
 *   APP_URL=http://localhost:3001 APP_USER=admin APP_PASSWORD=... \
 *     node scripts/flow.mjs import content/crw21
 *     Uploads the prepared files and creates one message per entry in flow.json.
 *     Everything is created OFF and without groups: choose the groups and press
 *     "Turn on all" in the dashboard. Messages that already exist (same flow and
 *     name) are skipped, so running it twice is safe. Add --replace to update them.
 *
 * Needs ffmpeg/ffprobe for videos and images (brew install ffmpeg).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [cmd, dirArg, ...rest] = process.argv.slice(2);
const replace = rest.includes('--replace');
if (!['prepare', 'import'].includes(cmd) || !dirArg) {
  console.error('Usage: node scripts/flow.mjs prepare|import <content folder> [--replace]');
  process.exit(1);
}
const dir = path.resolve(dirArg);
const flow = JSON.parse(fs.readFileSync(path.join(dir, 'flow.json'), 'utf8'));
const originalDir = path.join(dir, 'original');
const preparedDir = path.join(dir, 'prepared');

const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.3gp', '.webm', '.mkv']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.gif']);
const MAX_VIDEO_MB = 16;

const norm = (s) => s.normalize('NFC').toLowerCase().replace(/[\s_\-()]+/g, '');
function walk(d) {
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(d, e.name);
    if (e.isDirectory()) return walk(p);
    return e.name.startsWith('.') ? [] : [p];
  });
}
/** Match "Special Tool.jpeg" to the downloaded file even if Drive renamed it slightly. */
function findOriginal(name, files) {
  const want = norm(name);
  const stem = norm(path.parse(name).name);
  return files.find((f) => norm(path.basename(f)) === want)
    || files.find((f) => norm(path.parse(f).name) === stem)
    || files.find((f) => norm(path.parse(f).name).includes(stem));
}
const preparedName = (i, name) => {
  const ext = VIDEO_EXT.has(path.extname(name).toLowerCase()) ? '.mp4' : '.jpg';
  return `${String(i + 1).padStart(2, '0')}-${path.parse(name).name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')}${ext}`;
};
const mb = (p) => fs.statSync(p).size / 1048576;
const run = (bin, args) => execFileSync(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });

function isRealMedia(file) {
  const head = fs.readFileSync(file).subarray(0, 64).toString('latin1');
  return !/^\s*<(!doctype|html)/i.test(head); // a Google sign-in page saved as a file
}

function prepareImage(src, out) {
  // JPEG, sRGB, max 2048 px on the long side, transparent areas become white.
  run('ffmpeg', ['-y', '-v', 'error', '-i', src, '-f', 'lavfi', '-i', 'color=white',
    '-filter_complex', "[0:v]scale='min(2048,iw)':'min(2048,ih)':force_original_aspect_ratio=decrease,format=rgba[fg];"
      + '[1:v][fg]scale2ref[bg][fg2];[bg][fg2]overlay=format=auto,format=yuvj420p',
    '-frames:v', '1', '-q:v', '3', out]);
  if (fs.statSync(out).size === 0) throw new Error('empty output');
}

function prepareVideo(src, out) {
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', src]).toString());
  const v = probe.streams.find((s) => s.codec_type === 'video');
  const a = probe.streams.find((s) => s.codec_type === 'audio');
  const seconds = Number(probe.format.duration) || 60;
  const compatible = v?.codec_name === 'h264' && (!a || a.codec_name === 'aac') && mb(src) <= MAX_VIDEO_MB && /mp4/.test(probe.format.format_name);
  if (compatible) {
    // Already fine: only move the index to the front so it plays while downloading.
    run('ffmpeg', ['-y', '-v', 'error', '-i', src, '-c', 'copy', '-movflags', '+faststart', out]);
    return 'kept quality';
  }
  // Re-encode to fit about 15 MB.
  const totalKbps = Math.floor((15 * 8192) / seconds);
  const audioKbps = a ? 96 : 0;
  const videoKbps = Math.max(300, Math.min(2500, totalKbps - audioKbps));
  run('ffmpeg', ['-y', '-v', 'error', '-i', src,
    '-vf', "scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))'",
    '-c:v', 'libx264', '-preset', 'medium', '-profile:v', 'main', '-pix_fmt', 'yuv420p',
    '-b:v', `${videoKbps}k`, '-maxrate', `${Math.round(videoKbps * 1.5)}k`, '-bufsize', `${videoKbps * 2}k`,
    ...(a ? ['-c:a', 'aac', '-b:a', `${audioKbps}k`, '-ac', '2'] : ['-an']),
    '-movflags', '+faststart', out]);
  return `re-encoded at ${videoKbps} kbps`;
}

async function prepare() {
  fs.mkdirSync(preparedDir, { recursive: true });
  const files = walk(originalDir);
  let missing = 0;
  for (const [i, m] of flow.messages.entries()) {
    if (!m.media) continue;
    const src = findOriginal(m.media, files);
    if (!src) { console.log(`✗ ${m.name}: "${m.media}" not found in ${path.relative(process.cwd(), originalDir)}`); missing++; continue; }
    if (!isRealMedia(src)) { console.log(`✗ ${m.name}: ${path.basename(src)} is a Google sign-in page, not the file. Download it again.`); missing++; continue; }
    const out = path.join(preparedDir, preparedName(i, m.media));
    try {
      const isVideo = VIDEO_EXT.has(path.extname(src).toLowerCase());
      const how = isVideo ? prepareVideo(src, out) : (prepareImage(src, out), 'JPEG');
      console.log(`✓ ${path.basename(out)}  ${mb(src).toFixed(1)} MB → ${mb(out).toFixed(1)} MB (${how})`);
    } catch (err) {
      console.log(`✗ ${m.name}: could not convert ${path.basename(src)}: ${String(err.stderr || err.message).trim().split('\n').pop()}`);
      missing++;
    }
  }
  console.log(missing ? `\n${missing} file(s) need attention.` : '\nAll media ready.');
  process.exitCode = missing ? 1 : 0;
}

async function importFlow() {
  const base = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
  const user = process.env.APP_USER;
  const pass = process.env.APP_PASSWORD;
  let cookie = process.env.APP_SESSION ? `cs_session=${process.env.APP_SESSION}` : '';
  if (!cookie && (!user || !pass)) throw new Error('Set APP_USER and APP_PASSWORD (a dashboard login).');
  const call = async (method, url, body) => {
    const headers = { 'X-App': '1', ...(cookie ? { Cookie: cookie } : {}) };
    let payload = body;
    if (body && !(body instanceof FormData)) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + '/api' + url, { method, headers, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${url}: ${data.error || res.status}`);
    return data;
  };

  if (!process.env.APP_SESSION) await call('POST', '/login', { username: user, password: pass });
  const { campaigns: existing } = await call('GET', '/campaigns');
  const byName = new Map(existing.filter((c) => c.flow === flow.flow).map((c) => [c.name, c]));
  const settings = await call('GET', '/settings');
  if (flow.timezone && settings.timezone !== flow.timezone) {
    console.log(`ℹ App timezone is ${settings.timezone}; this flow was written for ${flow.timezone}. Check both are UTC+8 or change it in Settings.`);
  }

  const prepared = walk(preparedDir);
  let made = 0; let skipped = 0;
  for (const [i, m] of flow.messages.entries()) {
    const old = byName.get(m.name);
    if (old && !replace) { console.log(`- ${m.name}: already in the app, skipped`); skipped++; continue; }

    let mediaId = null;
    let pendingMedia = null;
    const file = m.media && prepared.find((f) => path.basename(f) === preparedName(i, m.media));
    if (m.media && !file) {
      if (old?.message?.mediaId) mediaId = old.message.mediaId; // keep the file it already has
      else pendingMedia = m.media; // load it now; it stays locked until the file is attached
    } else if (m.media) {
      const fd = new FormData();
      const type = file.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg';
      fd.append('file', new Blob([fs.readFileSync(file)], { type }), path.basename(file));
      mediaId = (await call('POST', '/media', fd)).id;
    }
    const w = m.when;
    const schedule = w.type === 'once' ? { type: 'once', date: w.date, times: [w.time] } : { type: 'manual' };
    const body = {
      name: m.name,
      flow: flow.flow,
      message: { text: m.text, mediaId, linkPreview: m.linkPreview !== false },
      pendingMedia,
      targets: old?.targets || [],
      schedule,
      active: false,
    };
    if (old) await call('PUT', `/campaigns/${old.id}`, body);
    else await call('POST', '/campaigns', body);
    console.log(`✓ ${m.name}${pendingMedia ? `  (waiting for ${pendingMedia})` : ''}${m.check ? `\n    ⚠ ${m.check}` : ''}`);
    made++;
  }
  console.log(`\n${made} message(s) ${replace ? 'created/updated' : 'created'}, ${skipped} skipped. All are OFF.`);
  console.log('Next: open Messages → ' + flow.flow + ' → "Choose groups for all", then "Turn on all".');
}

(cmd === 'prepare' ? prepare() : importFlow()).catch((err) => { console.error('✗', err.message); process.exit(1); });
