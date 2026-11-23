/**
 * Downloads for the Google Docs import: the doc itself and the photos / videos it links to.
 * Only Google addresses are fetched (checked again on every redirect), so a pasted
 * link can't make the app reach into the local network.
 */

const ALLOWED_HOSTS = [
  /^docs\.google\.com$/,
  /^drive\.google\.com$/,
  /^drive\.usercontent\.google\.com$/,
  /(^|\.)googleusercontent\.com$/,
];
const SIGN_IN = /(^|\.)accounts\.google\.com$/;

export class ImportError extends Error {
  constructor(message, { permanent = true } = {}) {
    super(message);
    this.permanent = permanent;
  }
}

const NOT_SHARED_DOC = 'This Google Doc isn\'t open to people with the link. In the doc click Share → General access → "Anyone with the link" (Viewer), then try again. Or copy everything in the doc and use "Paste the document" instead.';
const NOT_SHARED_FILE = 'This Drive file isn\'t shared with "Anyone with the link", so it couldn\'t be downloaded. Change its sharing in Google Drive and click Retry, or attach it yourself with Edit.';

function checkHost(url) {
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.some((re) => re.test(url.hostname))) {
    throw new ImportError('Only Google Docs and Google Drive links can be read.');
  }
}

async function readLimited(res, maxBytes) {
  const length = Number(res.headers.get('content-length'));
  if (length && length > maxBytes) throw new ImportError(`The file is too big (over ${Math.round(maxBytes / 1048576)} MB).`);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxBytes) throw new ImportError(`The file is too big (over ${Math.round(maxBytes / 1048576)} MB).`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** GET a Google URL, following redirects one at a time. */
export async function fetchGoogle(link, { maxBytes = 20 * 1048576, notShared = NOT_SHARED_FILE, timeoutMs = 120000 } = {}) {
  let url = new URL(link);
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop < 8; hop++) {
    checkHost(url);
    let res;
    try {
      res = await fetch(url, { redirect: 'manual', signal, headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh) CommunityScheduler/1.0', 'Accept-Language': 'en' } });
    } catch (err) {
      throw new ImportError(`Could not reach Google (${err.name === 'TimeoutError' ? 'timed out' : err.cause?.code || err.message}). Check the internet connection and try again.`, { permanent: false });
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = new URL(res.headers.get('location'), url);
      if (SIGN_IN.test(url.hostname)) throw new ImportError(notShared);
      continue;
    }
    if (res.status === 401 || res.status === 403) throw new ImportError(notShared);
    if (res.status === 404) throw new ImportError('Google says this doc or file does not exist. Check the link.');
    if (!res.ok) throw new ImportError(`Google answered with an error (${res.status}). Try again in a minute.`, { permanent: false });
    return {
      buffer: await readLimited(res, maxBytes),
      contentType: res.headers.get('content-type') || '',
      fileName: fileNameFrom(res.headers.get('content-disposition')),
      url: url.href,
    };
  }
  throw new ImportError('Too many redirects from Google.');
}

export function fileNameFrom(disposition = '') {
  if (!disposition) return '';
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(disposition);
  if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* fall through */ } }
  const plain = /filename\s*=\s*"([^"]*)"|filename\s*=\s*([^;]+)/.exec(disposition);
  return (plain?.[1] ?? plain?.[2] ?? '').trim();
}

/** Where to download a Google Doc link from, as HTML. */
export function docExportUrl(link) {
  let url;
  try {
    url = new URL(String(link).trim());
  } catch {
    throw new ImportError('That is not a link. Copy the address of the Google Doc from the browser and paste it here.');
  }
  if (url.hostname === 'docs.google.com') {
    const pub = /\/document\/d\/e\/([\w-]+)\/pub/.exec(url.pathname);
    if (pub) return `https://docs.google.com/document/d/e/${pub[1]}/pub?embedded=true`;
    const doc = /\/document\/(?:u\/\d+\/)?d\/([\w-]{20,})/.exec(url.pathname);
    if (doc) return `https://docs.google.com/document/d/${doc[1]}/export?format=html`;
  }
  if (url.hostname === 'drive.google.com' && /\/file\/d\//.test(url.pathname)) {
    throw new ImportError('This is a file in Google Drive, not a Google Doc. Open it, choose File → Save as Google Docs, and paste the link of that doc.');
  }
  throw new ImportError('Paste the link of a Google Doc (it starts with https://docs.google.com/document/…).');
}

export async function fetchGoogleDoc(link) {
  const r = await fetchGoogle(docExportUrl(link), { maxBytes: 30 * 1048576, notShared: NOT_SHARED_DOC, timeoutMs: 60000 });
  const html = r.buffer.toString('utf8');
  if (!/text\/html/.test(r.contentType) || /<form[^>]+accounts\.google\.com/i.test(html)) throw new ImportError(NOT_SHARED_DOC);
  return { html, title: r.fileName.replace(/\.html?$/i, '') };
}

/** Download a file shared from Google Drive ("Anyone with the link"). */
export async function downloadDriveFile(driveId, { maxBytes }) {
  const url = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(driveId)}&export=download&confirm=t`;
  const r = await fetchGoogle(url, { maxBytes });
  if (/text\/html/.test(r.contentType)) throw new ImportError(NOT_SHARED_FILE);
  return r;
}

/** A picture placed straight into the doc. */
export async function downloadImage(src, { maxBytes }) {
  const data = /^data:([\w/+.-]+);base64,(.*)$/s.exec(src);
  if (data) return { buffer: Buffer.from(data[2], 'base64'), contentType: data[1], fileName: '' };
  const r = await fetchGoogle(src, { maxBytes });
  if (!/^image\//.test(r.contentType)) throw new ImportError('The picture in the doc could not be downloaded. Attach it yourself with Edit.');
  return r;
}
