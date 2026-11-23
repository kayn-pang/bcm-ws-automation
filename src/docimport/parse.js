/**
 * Turn a campaign plan written in Google Docs into messages for the scheduler.
 *
 * The doc is read as a list of blocks (headings, paragraphs, bullet points, tables).
 * A heading (or a bold line) with a date starts a day; a time on it, or on a line like
 * "Message #2 @ 8pm" under it, starts a message. A table under it is the message text
 * (the caption), a Google Drive link or a picture is the file to attach, and other
 * bullet points are kept as notes. Crossed-out headings are skipped.
 */
import { parseHtml, findAll, textOf } from './html.js';
import { findDate, findTime, resolveYear, isoDate, shortDate, shortTime, weekdayName } from './dates.js';
import { computeNextRun } from '../schedule.js';

const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'table', 'ul', 'ol', 'div', 'section', 'article', 'blockquote', 'pre', 'hr', 'body', 'main', 'header', 'footer', 'center']);
const LEAF_BLOCKS = new Set(['p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'div', 'pre', 'blockquote']);
const DRIVE_FILE = /(?:drive|docs)\.google\.com\/(?:file\/(?:u\/\d+\/)?d\/|open\?id=|uc\?(?:[^#]*&)?id=)([\w-]{20,})/;
const MEDIA_EXT = /\.(jpe?g|png|webp|gif|heic|heif|mp4|mov|m4v|3gp|webm|mkv|pdf|docx?|xlsx?|pptx?)\b/i;
const MEDIA_WORD = /attach|image|photo|picture|poster|video|file|圖|相片|照片|影片|視頻|视频|海報/i;
const EXAMPLE_WORD = /make sure|like this|example|e\.g\.|thumbnail|preview|seo|meta ?data|social image|screenshot|refer|如下|例子/i;
const LABEL_ONLY = /^(?:[•*\-–]\s*)?(?:attach(?:ed)?|caption|send|message|text|文字|內容|圖片|相片|影片)?\s*(?:image|photo|picture|video|file|message|caption|text|圖片|相片|影片)?\s*[:：]?\s*$/i;

// ---------------------------------------------------------------- HTML -> blocks

/** Bold / strikethrough per CSS class, from the <style> of a Google Docs export. */
function classStyles(root) {
  const css = findAll(root, (n) => n.tag === 'style').map(textOf).join('\n');
  const map = new Map();
  for (const m of css.matchAll(/\.([\w-]+)\s*\{([^}]*)\}/g)) map.set(m[1], styleFlags(m[2]));
  return map;
}

function styleFlags(style = '') {
  const flags = {};
  if (/text-decoration[^;]*line-through/i.test(style)) flags.strike = true;
  const fw = /font-weight\s*:\s*(\w+)/i.exec(style);
  if (fw) flags.bold = fw[1] === 'bold' || Number(fw[1]) >= 600;
  return flags;
}

/** Google wraps every link as https://www.google.com/url?q=<real link>&sa=… */
function realHref(href = '') {
  try {
    const u = new URL(href);
    if (/(^|\.)google\.[a-z.]+$/.test(u.hostname) && u.pathname === '/url' && u.searchParams.get('q')) return u.searchParams.get('q');
  } catch { /* relative or broken link */ }
  return href;
}

function makeReader(root) {
  const classes = classStyles(root);
  const flagsOf = (node) => {
    const out = {};
    for (const c of (node.attrs?.class || '').split(/\s+/)) Object.assign(out, classes.get(c));
    Object.assign(out, styleFlags(node.attrs?.style));
    if (['s', 'strike', 'del'].includes(node.tag)) out.strike = true;
    if (['b', 'strong'].includes(node.tag) && out.bold !== false) out.bold = true;
    if (/^h[1-6]$/.test(node.tag) && out.bold === undefined) out.bold = true;
    return out;
  };

  /** Text, links and pictures of inline content, with how much of it is bold / crossed out. */
  function inline(node, ctx = { strike: false, bold: false }, acc = { text: '', links: [], images: [], chars: 0, strikeChars: 0, boldChars: 0 }) {
    if (node.text !== undefined) {
      const t = node.text.replace(/[\t\n\r ]+/g, ' ').replace(/\v/g, '\n');
      acc.text += t;
      const n = t.replace(/\s/g, '').length;
      acc.chars += n;
      if (ctx.strike) acc.strikeChars += n;
      if (ctx.bold) acc.boldChars += n;
      return acc;
    }
    if (['style', 'script', 'title', 'head', 'meta'].includes(node.tag)) return acc;
    if (node.tag === 'br') { acc.text += '\n'; return acc; }
    if (node.tag === 'img') {
      if (node.attrs.src) acc.images.push({ src: node.attrs.src, alt: node.attrs.alt || '' });
      return acc;
    }
    const f = flagsOf(node);
    const next = { strike: f.strike ?? ctx.strike, bold: f.bold ?? ctx.bold };
    const start = acc.text.length;
    if (node.tag === 'p' && acc.text && !acc.text.endsWith('\n')) acc.text += '\n';
    for (const c of node.children || []) inline(c, next, acc);
    if (node.tag === 'a' && node.attrs.href) acc.links.push({ href: realHref(node.attrs.href), text: acc.text.slice(start).trim() });
    return acc;
  }

  const hasBlocks = (node) => (node.children || []).some((c) => c.tag && (BLOCK_TAGS.has(c.tag) || hasBlocks(c)));

  /** A table cell: one line per paragraph, so the caption keeps its line breaks. */
  function cellText(td) {
    const lines = [];
    const links = [];
    const images = [];
    let run = null;
    const add = (r) => { lines.push(r.text); links.push(...r.links); images.push(...r.images); };
    const flush = () => { if (run && (run.text.trim() || run.images.length)) add(run); run = null; };
    const walkCell = (node) => {
      for (const c of node.children || []) {
        if (c.tag && LEAF_BLOCKS.has(c.tag) && !hasBlocks(c)) { flush(); add(inline(c)); } else if (c.tag && hasBlocks(c)) { flush(); walkCell(c); } else run = inline(c, undefined, run || undefined);
      }
    };
    walkCell(td);
    flush();
    return { text: lines.join('\n'), links, images };
  }

  const blocks = [];
  const push = (type, r, extra = {}) => {
    const text = r.text.replace(/[ \u00a0]+\n/g, '\n').trim();
    if (!text && !r.images.length) return;
    blocks.push({
      type, text, links: r.links, images: r.images,
      strike: r.chars > 0 && r.strikeChars / r.chars > 0.6,
      bold: r.chars > 0 && r.boldChars / r.chars > 0.8,
      ...extra,
    });
  };

  function walk(node) {
    let run = null; // inline content sitting directly in a container
    const flush = () => { if (run) push('p', run); run = null; };
    for (const c of node.children || []) {
      const tag = c.tag;
      if (tag && /^h[1-6]$/.test(tag)) { flush(); push('heading', inline(c), { level: +tag[1] }); continue; }
      if (tag === 'table') {
        flush();
        const cells = findAll(c, (n) => n.tag === 'td' || n.tag === 'th').map(cellText).filter((x) => x.text.trim() || x.images.length);
        if (cells.length) {
          blocks.push({
            type: 'table',
            text: cells.map((x) => x.text).join('\n\n'),
            cells: cells.map((x) => x.text),
            links: cells.flatMap((x) => x.links),
            images: cells.flatMap((x) => x.images),
          });
        }
        continue;
      }
      if (tag === 'li') {
        flush();
        if (hasBlocks(c) && findAll(c, (n) => n.tag === 'ul' || n.tag === 'ol' || n.tag === 'table').length) {
          // list item with a nested list or table: its own text, then the rest
          const own = { tag: 'span', attrs: {}, children: c.children.filter((x) => !['ul', 'ol', 'table'].includes(x.tag)) };
          push('li', inline(own));
          walk({ children: c.children.filter((x) => ['ul', 'ol', 'table'].includes(x.tag)) });
        } else push('li', inline(c));
        continue;
      }
      if (tag === 'p' && !hasBlocks(c)) { flush(); push('p', inline(c)); continue; }
      if (tag && hasBlocks(c)) { flush(); walk(c); continue; }
      if (tag && ['style', 'script', 'title', 'head', 'meta', 'link'].includes(tag)) continue;
      run = inline(c, undefined, run || undefined);
    }
    flush();
  }

  return { walk, blocks };
}

export function htmlToBlocks(html) {
  const root = parseHtml(String(html));
  const reader = makeReader(root);
  const body = findAll(root, (n) => n.tag === 'body')[0] || root;
  reader.walk(body);
  const title = textOf(findAll(root, (n) => n.tag === 'title')[0] || { text: '' }).trim();
  return { title, blocks: reader.blocks };
}

// ---------------------------------------------------------------- Markdown / plain text -> blocks

function mdInline(src) {
  const links = [];
  const images = [];
  let strikeChars = 0;
  let text = src
    .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, alt, url) => { images.push({ src: url, alt }); return ''; })
    .replace(/\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, t, url) => { links.push({ href: url.replace(/\\(.)/g, '$1'), text: t.replace(/\\(.)/g, '$1') }); return t; })
    .replace(/~~([^~]+)~~/g, (_, t) => { strikeChars += t.replace(/\s/g, '').length; return t; });
  const boldMatch = /^\s*(\*\*|__)(.+)\1\s*$/.exec(text);
  text = text.replace(/(\*\*|__)(.+?)\1/g, '$2').replace(/\\([\\`*_{}[\]()#+\-.!:|>~])/g, '$1');
  for (const m of text.matchAll(/https?:\/\/[^\s<>()]+/g)) if (!links.some((l) => l.href === m[0])) links.push({ href: m[0], text: m[0] });
  const chars = text.replace(/\s/g, '').length;
  return { text: text.trim(), links, images, strike: chars > 0 && strikeChars / chars > 0.6, bold: !!boldMatch };
}

export function textToBlocks(src) {
  const blocks = [];
  let table = null;
  let para = null;
  const endPara = () => { if (para) blocks.push(para); para = null; };
  const endTable = () => {
    if (table && table.cells.length) blocks.push({ ...table, text: table.cells.join('\n\n') });
    table = null;
  };
  for (const raw of String(src).replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (/^\|.*\|$/.test(line)) {
      endPara();
      if (/^\|[\s:|-]+\|$/.test(line)) continue; // | ----- |
      const cells = line.slice(1, -1).split(/(?<!\\)\|/).map((c) => mdInline(c));
      table ||= { type: 'table', cells: [], links: [], images: [] };
      for (const c of cells) {
        if (!c.text && !c.images.length) continue;
        table.cells.push(c.text);
        table.links.push(...c.links);
        table.images.push(...c.images);
      }
      continue;
    }
    endTable();
    if (!line) { endPara(); continue; }
    let m;
    if ((m = /^(#{1,6})\s*(.*)$/.exec(line))) {
      endPara();
      const r = mdInline(m[2]);
      if (r.text) blocks.push({ type: 'heading', level: m[1].length, ...r, bold: true });
    } else if ((m = /^(?:[*\-+•]|\d+[.)])\s+(.*)$/.exec(line))) {
      endPara();
      para = { type: 'li', ...mdInline(m[1]) };
    } else if (para && para.type === 'li' && /^\s{2,}/.test(raw)) {
      const r = mdInline(line); // continuation of a bullet point
      para.text = `${para.text}\n${r.text}`.trim();
      para.links.push(...r.links);
      para.images.push(...r.images);
    } else {
      endPara();
      blocks.push({ type: 'p', ...mdInline(line) });
    }
  }
  endPara();
  endTable();
  return { title: '', blocks };
}

// ---------------------------------------------------------------- blocks -> messages

const isTitleLike = (b) => b.type === 'heading'
  || (b.type === 'p' && b.bold && b.text.length <= 100)
  || (b.type === 'p' && b.text.length <= 60 && !/\n/.test(b.text) && /^\W{0,3}\d/.test(b.text) && !!findDate(b.text) && !!findTime(b.text, findDate(b.text)));

const cleanText = (s) => s
  .replace(/\v/g, '\n')
  .replace(/\u200b|\u200e|\u200f|\ufeff/g, '')
  .replace(/\u00a0/g, ' ')
  .split('\n').map((l) => l.replace(/\s+$/, '')).join('\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

function mediaKindOf(name = '') {
  if (/\.(jpe?g|png|webp|gif|heic|heif)$/i.test(name)) return 'image';
  if (/\.(mp4|mov|m4v|3gp|webm|mkv)$/i.test(name)) return 'video';
  return MEDIA_EXT.test(name) ? 'document' : 'image';
}

/** Words left on a heading once the date, weekday, time and "Message #2" are taken out. */
function headingLabel(text, date) {
  let s = text;
  if (date) s = s.slice(0, date.index) + s.slice(date.index + date.length);
  return s
    .replace(/message\s*#?\s*\d+/i, '')
    .replace(/\((?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?\)/i, '')
    .replace(/[（(](?:星期|週|周|禮拜)[日天一二三四五六][)）]/, '')
    .replace(/@\s*(\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)|\d{1,2}[:：]\d{2})/i, '')
    .replace(/^\W+|[\s–—\-:|·]+$/g, '')
    .replace(/[()]/g, '')
    .replace(/^[\s–—\-:|·@]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Cut to about `width` columns; Chinese characters and emoji count double. */
function clip(text, width) {
  let used = 0;
  let out = '';
  for (const ch of text) {
    used += /[\u1100-\uffff]|[\u{1f000}-\u{1faff}]/u.test(ch) ? 2 : 1;
    if (used > width) return `${out.trim()}…`;
    out += ch;
  }
  return out.trim();
}
const snippet = (text) => clip((text.split(/\n|\v/).find((l) => l.trim()) || '').replace(/https?:\/\/\S+/g, '').replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim(), 26);

/**
 * @param {{title:string, blocks:object[]}} doc
 * @param {{timezone:string, now?:Date}} opts
 */
export function blocksToMessages(doc, { timezone, now = new Date() } = {}) {
  const sections = [];
  const docNotes = [];
  let day = null; // { date, text, strike, label }
  let current = null;
  let loose = null; // a heading without a date, once the schedule has started ("Webinar Zoom End")

  const startMessage = (heading, { date, time, struck }) => {
    current = { heading: heading.text, date, time, struck, dayLabel: day?.label || '', ownLabel: '', blocks: [] };
    sections.push(current);
    return current;
  };

  for (const b of doc.blocks) {
    if (isTitleLike(b)) {
      const d = findDate(b.text);
      const time = findTime(b.text, d);
      if (d) {
        const resolved = resolveYear(d, now);
        day = { date: resolved, text: b.text, strike: b.strike, label: headingLabel(b.text, d) };
        loose = null;
        if (time) {
          const s = startMessage(b, { date: resolved, time, struck: b.strike });
          s.ownLabel = day.label;
        } else current = null; // wait for "Message #1 @ 1pm", or content for a message without a time
        continue;
      }
      if (day && (time || /message\s*#?\s*\d+|訊息|信息|第\s*\d+\s*[則条條]/i.test(b.text))) {
        const s = startMessage(b, { date: day.date, time, struck: b.strike || day.strike });
        s.ownLabel = time ? '' : headingLabel(b.text, null);
        continue;
      }
      if (b.type === 'heading') {
        // A heading without a date ("Schedule", the doc title) ends the current day.
        // After the first dated message it may still head a message box of its own.
        loose = sections.length ? b : null;
        day = null;
        current = null;
        continue;
      }
    }
    if (!current && !day && loose && b.type === 'table') {
      // "Webinar Zoom End" + a message box: a message with no date or time, sent by hand.
      current = { heading: loose.text, date: null, time: null, struck: loose.strike, dayLabel: '', ownLabel: headingLabel(loose.text, null), blocks: [] };
      sections.push(current);
      loose = null;
    }
    if (!current && day) {
      // A day with content but no time of its own: one message you send by hand.
      current = { heading: day.text, date: day.date, time: null, struck: day.strike, dayLabel: day.label, ownLabel: day.label, blocks: [] };
      sections.push(current);
    }
    if (current) current.blocks.push(b);
    else if (b.text) docNotes.push(b.text);
  }

  let n = 0;
  const messages = sections.map((s) => buildMessage(s, s.struck ? null : ++n, { timezone, now }));
  return {
    title: doc.title || '',
    flow: suggestFlow(doc),
    messages: messages.filter((m) => m.text || m.media),
    docNotes: docNotes.slice(0, 20),
  };
}

function buildMessage(s, number, { timezone, now }) {
  const texts = [];
  const notes = [];
  const media = [];
  const exampleImages = [];
  const plain = [];
  for (const b of s.blocks) {
    if (b.type === 'table') {
      if (!b.strike) texts.push(b.text);
      for (const img of b.images) media.push({ source: 'image', url: img.src, fileName: img.alt || '', kind: 'image', inCaption: true });
      continue;
    }
    const driveLinks = b.links.filter((l) => DRIVE_FILE.test(l.href));
    const looksLikeFile = (l) => MEDIA_EXT.test(l.text) || MEDIA_WORD.test(b.text);
    const fileLinks = driveLinks.filter(looksLikeFile);
    for (const l of fileLinks) {
      const name = MEDIA_EXT.test(l.text) ? l.text.replace(/\\(.)/g, '$1').trim() : '';
      media.push({ source: 'drive', driveId: DRIVE_FILE.exec(l.href)[1], fileName: name, kind: mediaKindOf(name) });
    }
    if (b.images.length) {
      const isExample = EXAMPLE_WORD.test(b.text);
      for (const img of b.images) (isExample ? exampleImages : media).push({ source: 'image', url: img.src, fileName: img.alt || '', kind: 'image' });
    }
    // What is left once file links and labels like "Attach image:" are taken out.
    let rest = b.text;
    for (const l of fileLinks) rest = rest.split(l.text).join('');
    rest = rest.replace(/\s+/g, ' ').trim();
    if (!rest || LABEL_ONLY.test(rest)) continue;
    if (b.strike) continue;
    if (b.type === 'li' || fileLinks.length) notes.push(rest.replace(/[:：]\s*$/, ''));
    else plain.push(b.text);
  }
  // No table: the plain paragraphs are the message (a doc written without caption boxes).
  let text = cleanText(texts.length ? texts.join('\n\n') : plain.join('\n\n'));
  if (texts.length && plain.length) notes.push(...plain.map((p) => p.replace(/\s+/g, ' ').trim()));

  const warnings = [];
  const picked = media.find((m) => m.source === 'drive') || media.find((m) => !m.inCaption) || media[0] || null;
  if (media.length > 1) warnings.push(`${media.length} files found. Only the first is attached, because WhatsApp sends one file per message.`);
  if (exampleImages.length && !picked) notes.push(`${exampleImages.length === 1 ? 'An example picture' : `${exampleImages.length} example pictures`} in the doc (not attached)`);

  const date = s.date ? isoDate(s.date.date) : null;
  if (s.date?.weekdayMismatch) warnings.push(`The doc's weekday doesn't match ${shortDate(date)} ${s.date.date.getUTCFullYear()} (a ${weekdayName(s.date.date)}). Check the date.`);
  const manual = !s.time;
  const past = !!(date && s.time && !computeNextRun({ type: 'once', date, times: [s.time] }, timezone, now));
  if (manual) warnings.push(`No time in the doc ("${s.heading.replace(/\s+/g, ' ').slice(0, 60)}"). It's saved as "Send now" only.`);
  if (past) warnings.push('This time has already passed.');
  if (s.struck) warnings.push('Crossed out in the doc.');
  if (!text && !picked) warnings.push('No message text found.');
  if (/\n/.test(text) === false && text.length > 600) warnings.push('The text has no line breaks. Check its layout.');

  const notesText = notes.join(' ');
  let linkPreview = true;
  if (/\bno\s+(image|picture|photo|seo)\b|remove\s+(the\s+)?(seo|meta|link preview|preview)/i.test(notesText)) linkPreview = false;

  const label = s.ownLabel || snippet(text) || picked?.fileName || 'Message';
  const when = date ? `${shortDate(date)}${s.time ? ` ${shortTime(s.time)}` : ''}` : '';
  return {
    key: `m${Math.random().toString(36).slice(2, 10)}`,
    include: !s.struck && !past && !!(text || picked),
    name: [number ? String(number).padStart(2, '0') : '', when, label].filter(Boolean).join(' · ').slice(0, 120),
    heading: s.heading,
    date,
    time: s.time,
    manual,
    past,
    struck: !!s.struck,
    text,
    media: picked ? { source: picked.source, driveId: picked.driveId, url: picked.url, fileName: picked.fileName, kind: picked.kind } : null,
    notes: notes.slice(0, 10),
    warnings,
    linkPreview,
  };
}

function suggestFlow(doc) {
  const title = doc.title || doc.blocks.find((b) => b.type === 'heading')?.text || '';
  const code = /^\W*\[?([A-Z]{2,}[-_ ]?\d+[A-Z\d]*)\]?/.exec(title);
  return (code ? code[1] : title.replace(/whatsapp|broadcasts?|schedule|messages?/gi, '').replace(/\s{2,}/g, ' ').trim() || title).slice(0, 60);
}

/** Read a doc given as HTML (preferred) or as plain text / Markdown. */
export function parseDocument({ html, text, title }, opts) {
  const doc = html && /<[a-z][\s\S]*>/i.test(html) ? htmlToBlocks(html) : textToBlocks(text || html || '');
  if (title) doc.title = title;
  return blocksToMessages(doc, opts);
}
