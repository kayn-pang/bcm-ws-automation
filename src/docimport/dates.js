/**
 * Find a date and a time in a heading such as "19 Nov (Thu) @ 1pm",
 * "Message #2 @ 7:45pm", "2026-11-19 13:00" or "11月19日（星期四）下午1點".
 * Day/month order is day first (Hong Kong, Malaysia), unless the year comes first.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const monthIndex = (s) => MONTHS.indexOf(s.slice(0, 3).toLowerCase());

const EN_DAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const ZH_DAYS = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };

const DATE_PATTERNS = [
  // 2026-11-19, 2026/11/19
  { re: /\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/, get: (m) => ({ year: +m[1], month: +m[2] - 1, day: +m[3] }) },
  // 2026年11月19日, 11月19日, 11 月 19 號
  { re: /(?:(20\d{2})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*(?:日|號|号)?/, get: (m) => ({ year: m[1] ? +m[1] : null, month: +m[2] - 1, day: +m[3] }) },
  // 19 Nov, 19th November 2026, 19 Nov (Thu)
  { re: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?${MONTH}\\b\\.?,?(?:\\s+(20\\d{2})\\b)?`, 'i'), get: (m) => ({ year: m[3] ? +m[3] : null, month: monthIndex(m[2]), day: +m[1] }) },
  // Nov 19, November 19th, 2026
  { re: new RegExp(`\\b${MONTH}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(20\\d{2})\\b)?`, 'i'), get: (m) => ({ year: m[3] ? +m[3] : null, month: monthIndex(m[1]), day: +m[2] }) },
  // 19/11, 19/11/2026
  { re: /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?\b/, get: (m) => ({ year: m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null, month: +m[2] - 1, day: +m[1] }) },
];

/** The first date in the text, or null. */
export function findDate(text) {
  let best = null;
  for (const p of DATE_PATTERNS) {
    const m = p.re.exec(text);
    if (!m) continue;
    const d = p.get(m);
    if (d.month < 0 || d.month > 11 || d.day < 1 || d.day > 31) continue;
    if (!best || m.index < best.index) best = { ...d, index: m.index, length: m[0].length };
  }
  if (!best) return null;
  const wd = /\b(sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)\b/i.exec(text)
    || /(?:星期|週|周|禮拜|礼拜)([日天一二三四五六])/.exec(text);
  if (wd) best.weekday = wd[1] in ZH_DAYS ? ZH_DAYS[wd[1]] : EN_DAYS[wd[1].slice(0, 3).toLowerCase()];
  return best;
}

const pad = (n) => String(n).padStart(2, '0');
const toTime = (h, m) => (h >= 0 && h < 24 && m >= 0 && m < 60 ? `${pad(h)}:${pad(m)}` : null);

/**
 * The send time in the text as "HH:MM", or null. When the text has an "@", only what
 * follows it counts ("26 Nov @ 12pm (1 Day After)").
 */
export function findTime(text, skip = null) {
  let s = String(text);
  if (skip) s = s.slice(0, skip.index) + ' '.repeat(skip.length) + s.slice(skip.index + skip.length);
  const at = s.indexOf('@');
  if (at !== -1) s = s.slice(at + 1);

  let m = /(\d{1,2})(?:\s*[:.：]\s*(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/i.exec(s);
  if (m) {
    let h = +m[1] % 12;
    if (/p/i.test(m[3])) h += 12;
    return toTime(h, m[2] ? +m[2] : 0);
  }
  if (/\b(12\s*)?(noon|nn)\b/i.test(s)) return '12:00';
  if (/\bmidnight\b/i.test(s)) return '00:00';
  m = /(上午|早上|朝早|中午|下午|晏晝|晚上|夜晚|傍晚|晚|夜|凌晨)?\s*(\d{1,2})\s*(?:點|点|時|时)(?:\s*(\d{1,2})\s*分|\s*(半))?/.exec(s);
  if (m) {
    let h = +m[2];
    const part = m[1] || '';
    if (/下午|晏晝|晚|夜|傍晚/.test(part) && h < 12) h += 12;
    if (part === '中午' && h < 11) h += 12;
    if (/上午|早上|朝早|凌晨/.test(part) && h === 12) h = 0;
    return toTime(h, m[4] ? 30 : m[3] ? +m[3] : 0);
  }
  m = /(?<![\d/.-])(\d{1,2})\s*[:：]\s*(\d{2})(?!\d)/.exec(s);
  if (m) return toTime(+m[1], +m[2]);
  return null;
}

/**
 * Pick the year for a date written without one. Prefers a year whose weekday matches
 * what the doc says ("19 Nov (Thu)"), then the date closest to today, leaning towards
 * the future (an announcement plan is usually for the coming weeks).
 */
export function resolveYear({ year, month, day, weekday }, now = new Date()) {
  const build = (y) => {
    const d = new Date(Date.UTC(y, month, day));
    return d.getUTCMonth() === month ? d : null; // 31 Feb etc.
  };
  if (year) {
    const d = build(year);
    return d ? { date: d, weekdayMismatch: weekday !== undefined && d.getUTCDay() !== weekday } : null;
  }
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const options = [-1, 0, 1].map((k) => build(now.getUTCFullYear() + k)).filter(Boolean);
  const score = (d) => {
    const days = (d - today) / 86400000;
    return days >= 0 ? days : -days * 2;
  };
  const matching = weekday === undefined ? [] : options.filter((d) => d.getUTCDay() === weekday);
  const pool = matching.length ? matching : options;
  pool.sort((a, b) => score(a) - score(b));
  if (!pool.length) return null;
  return { date: pool[0], weekdayMismatch: weekday !== undefined && !matching.length };
}

export const isoDate = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const shortDate = (iso) => { const [, m, d] = iso.split('-').map(Number); return `${d} ${MON[m - 1]}`; };
export const weekdayName = (d) => DAY[d.getUTCDay()];
/** "13:00" -> "1pm", "19:45" -> "7:45pm" */
export function shortTime(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const suffix = h < 12 ? 'am' : 'pm';
  const h12 = h % 12 || 12;
  return `${h12}${m ? `:${pad(m)}` : ''}${suffix}`;
}
