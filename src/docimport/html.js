/**
 * A small, forgiving HTML reader. It is enough for the HTML that Google Docs produces
 * (File → Download → Web page, the export link, or what you copy out of a doc),
 * so the app needs no extra dependency for it.
 *
 * Nodes: { tag, attrs, children } for elements, { text } for text.
 */

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style', 'textarea', 'title', 'xmp']);
const CLOSES_P = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'table', 'blockquote', 'pre', 'hr', 'section', 'article']);

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
  times: '×', laquo: '«', raquo: '»', zwj: '\u200d', zwnj: '\u200c', shy: '\u00ad', deg: '°', euro: '€', pound: '£',
};

export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

function parseAttrs(src) {
  const attrs = {};
  const re = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(src))) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  return attrs;
}

export function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [] };
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const open = (tag) => stack.some((n) => n.tag === tag);
  const closeTo = (tag, stopAt = []) => {
    for (let i = stack.length - 1; i > 0; i--) {
      if (stopAt.includes(stack[i].tag)) return;
      if (stack[i].tag === tag) { stack.length = i; return; }
    }
  };
  const text = (t) => { if (t) top().children.push({ text: decodeEntities(t) }); };

  const re = /<!--[\s\S]*?-->|<![^>]*>|<\?[^>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
  let last = 0;
  let m;
  while ((m = re.exec(html))) {
    text(html.slice(last, m.index));
    last = re.lastIndex;
    if (!m[2]) continue; // comment, doctype
    const tag = m[2].toLowerCase();
    if (m[1]) { // closing tag
      if (tag === 'p' && !open('p')) continue;
      closeTo(tag);
      continue;
    }
    // Some tags close an open paragraph / list item / cell on their own.
    if (CLOSES_P.has(tag) && open('p')) closeTo('p', ['td', 'th', 'li', 'table']);
    if (tag === 'li') closeTo('li', ['ul', 'ol']);
    if (tag === 'td' || tag === 'th') { closeTo('td', ['tr', 'table']); closeTo('th', ['tr', 'table']); }
    if (tag === 'tr') closeTo('tr', ['table']);

    const node = { tag, attrs: parseAttrs(m[3] || ''), children: [] };
    top().children.push(node);
    if (RAW.has(tag)) {
      const end = html.toLowerCase().indexOf(`</${tag}`, last);
      const stop = end === -1 ? html.length : end;
      node.children.push({ text: tag === 'title' ? decodeEntities(html.slice(last, stop)) : html.slice(last, stop) });
      const gt = html.indexOf('>', stop);
      last = re.lastIndex = gt === -1 ? html.length : gt + 1;
      continue;
    }
    if (!VOID.has(tag) && !m[4]) stack.push(node);
  }
  text(html.slice(last));
  return root;
}

export function findAll(node, pred, out = []) {
  for (const c of node.children || []) {
    if (c.tag && pred(c)) out.push(c);
    if (c.children) findAll(c, pred, out);
  }
  return out;
}

export const textOf = (node) => (node.text !== undefined ? node.text : (node.children || []).map(textOf).join(''));
