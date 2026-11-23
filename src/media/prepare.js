/**
 * Make photos and videos WhatsApp-friendly with ffmpeg (brew install ffmpeg):
 * photos become JPEG (max 2048 px), videos become H.264/AAC MP4 that start playing
 * straight away, compressed when over 16 MB. Runs ffmpeg in the background so the
 * app keeps sending while a video converts. Without ffmpeg, files are used as they are.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.3gp', '.webm', '.mkv']);
export const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.gif']);
const MAX_VIDEO_MB = 16;
const mb = (p) => fs.statSync(p).size / 1048576;

let ffmpegChecked = null;
export function hasFfmpeg() {
  ffmpegChecked ||= run('ffmpeg', ['-version']).then(() => true, () => false);
  return ffmpegChecked;
}

export async function prepareImage(src, out) {
  // JPEG, sRGB, max 2048 px on the long side, transparent areas become white.
  await run('ffmpeg', ['-y', '-v', 'error', '-i', src, '-f', 'lavfi', '-i', 'color=white',
    '-filter_complex', "[0:v]scale='min(2048,iw)':'min(2048,ih)':force_original_aspect_ratio=decrease,format=rgba[fg];"
      + '[1:v][fg]scale2ref[bg][fg2];[bg][fg2]overlay=format=auto,format=yuvj420p',
    '-frames:v', '1', '-q:v', '3', out]);
  if (!fs.existsSync(out) || fs.statSync(out).size === 0) throw new Error('empty output');
  return 'JPEG';
}

export async function prepareVideo(src, out) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', src]);
  const probe = JSON.parse(stdout);
  const v = probe.streams.find((s) => s.codec_type === 'video');
  const a = probe.streams.find((s) => s.codec_type === 'audio');
  const seconds = Number(probe.format.duration) || 60;
  const compatible = v?.codec_name === 'h264' && (!a || a.codec_name === 'aac') && mb(src) <= MAX_VIDEO_MB && /mp4/.test(probe.format.format_name);
  if (compatible) {
    // Already fine: only move the index to the front so it plays while downloading.
    await run('ffmpeg', ['-y', '-v', 'error', '-i', src, '-c', 'copy', '-movflags', '+faststart', out]);
    return 'kept quality';
  }
  // Re-encode to fit about 15 MB.
  const totalKbps = Math.floor((15 * 8192) / seconds);
  const audioKbps = a ? 96 : 0;
  const videoKbps = Math.max(300, Math.min(2500, totalKbps - audioKbps));
  await run('ffmpeg', ['-y', '-v', 'error', '-i', src,
    '-vf', "scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))'",
    '-c:v', 'libx264', '-preset', 'medium', '-profile:v', 'main', '-pix_fmt', 'yuv420p',
    '-b:v', `${videoKbps}k`, '-maxrate', `${Math.round(videoKbps * 1.5)}k`, '-bufsize', `${videoKbps * 2}k`,
    ...(a ? ['-c:a', 'aac', '-b:a', `${audioKbps}k`, '-ac', '2'] : ['-an']),
    '-movflags', '+faststart', out], { maxBuffer: 1 << 24 });
  return `re-encoded at ${videoKbps} kbps`;
}

const SENDABLE_IMAGE = /^image\/(jpeg|png|webp)$/;
const SENDABLE_VIDEO = /^video\/(mp4|3gpp|quicktime)$/;

/**
 * Turn a downloaded file into what the app sends. The result is written to `outBase`
 * plus an extension; `src` is left for the caller to delete.
 * Returns { file, fileName, mimetype, kind, note }.
 */
export async function prepareForWhatsApp(src, { fileName, mimetype, outBase }) {
  const ext = path.extname(fileName || '').toLowerCase();
  const isVideo = /^video\//.test(mimetype) || VIDEO_EXT.has(ext);
  const isImage = !isVideo && (/^image\//.test(mimetype) || IMAGE_EXT.has(ext));
  const stem = path.parse(fileName || 'file').name || 'file';
  const ffmpeg = (isVideo || isImage) && await hasFfmpeg();
  try {
    if (ffmpeg && isImage) {
      const out = `${outBase}.jpg`;
      const note = await prepareImage(src, out);
      return { file: out, fileName: `${stem}.jpg`, mimetype: 'image/jpeg', kind: 'image', note };
    }
    if (ffmpeg && isVideo) {
      const out = `${outBase}.mp4`;
      const note = await prepareVideo(src, out);
      return { file: out, fileName: `${stem}.mp4`, mimetype: 'video/mp4', kind: 'video', note };
    }
  } catch (err) {
    // ffmpeg could not read it: fall back to sending the file as it is
    if (!SENDABLE_IMAGE.test(mimetype) && !SENDABLE_VIDEO.test(mimetype)) {
      throw new Error(`Could not convert ${fileName || 'the file'} (${String(err.stderr || err.message).trim().split('\n').pop()}).`);
    }
  }
  const kind = SENDABLE_IMAGE.test(mimetype) ? 'image' : SENDABLE_VIDEO.test(mimetype) ? 'video' : 'document';
  const out = `${outBase}${ext.replace(/[^.a-z0-9]/g, '') || ''}`;
  fs.copyFileSync(src, out);
  return { file: out, fileName: fileName || `file${ext}`, mimetype: mimetype || 'application/octet-stream', kind, note: ffmpeg ? 'used as it is' : 'no ffmpeg, used as it is' };
}
