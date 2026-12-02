/**
 * Rounds: running the same webinar campaign again. Every message of a round is moved by the
 * same number of days as the webinar, so the sequence (order, spacing, clock times) stays the same.
 * Dates are plain 'YYYY-MM-DD' strings in the app's timezone, so day maths is done in UTC.
 */

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ZH_WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const DAY_MS = 86400000;
/** Dates further than this from the old webinar are probably not part of the round: left alone. */
const WINDOW_DAYS = 75;

const toUtc = (date) => {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
};
const fromUtc = (ms) => new Date(ms).toISOString().slice(0, 10);

export const isValidDate = (date) => DATE_RE.test(date || '') && fromUtc(toUtc(date)) === date;
export const daysBetween = (from, to) => Math.round((toUtc(to) - toUtc(from)) / DAY_MS);
export const addDays = (date, days) => fromUtc(toUtc(date) + days * DAY_MS);
const weekday = (date) => new Date(toUtc(date)).getUTCDay();

/** The full date of "25 Nov" (no year) that lies closest to the anchor date, or null if it is far away. */
function nearDate(anchor, month, day) {
  const year = Number(anchor.slice(0, 4));
  let best = null;
  for (const y of [year - 1, year, year + 1]) {
    const date = `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (!isValidDate(date)) continue;
    const dist = Math.abs(daysBetween(anchor, date));
    if (!best || dist < best.dist) best = { date, dist };
  }
  return best && best.dist <= WINDOW_DAYS ? best.date : null;
}

const monthIndex = (mon) => MONTHS.findIndex((m) => m.toLowerCase() === mon.slice(0, 3).toLowerCase());
const englishDay = (date) => `${Number(date.slice(8, 10))} ${MONTHS[Number(date.slice(5, 7)) - 1]}`;

// "25 Nov", "25 November"
const EN_DATE = /\b(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/gi;
// "11 月 25 日", "11月25號"
const ZH_DATE = /(\d{1,2})(\s*)月(\s*)(\d{1,2})(\s*)(日|號|号)/g;
// The weekday written right after it: "（星期三）", "(週三)", "(三)", " 星期三"
const WD_AFTER = /^(\s*[（(]\s*(?:星期|週|周|禮拜|礼拜)?\s*)([一二三四五六日天])(\s*[）)])|^(\s*(?:星期|週|周|禮拜|礼拜)\s*)([一二三四五六日天])/;
// Things that look like dates but can't be moved safely: they are reported so a person checks them.
const UNSURE = [
  /[一二三四五六七八九十]{1,3}月[一二三四五六七八九十廿卅]{1,3}[日號号]/g, // 十一月二十五日
  /(?<![\d/])\d{1,2}\/\d{1,2}(?![\d/])/g, // 25/11
  /[０-９]{1,2}\s*月\s*[０-９]{1,2}\s*[日號号]/g, // full-width digits
];
const LONE_WEEKDAY = /(星期|週|周|禮拜|礼拜)[一二三四五六日天]/g;

/** Move every date in a message name ("25 Nov", "11月25日") by `days`. */
export function shiftNameDates(name, anchor, days) {
  return shiftTextDates(name, anchor, days).text;
}

/**
 * Move the dates written in a message by `days`, weekday included.
 * Returns the new text, what was changed, and snippets a person should check.
 */
export function shiftTextDates(text, anchor, days) {
  const changes = [];
  const unsure = [];
  const src = String(text ?? '');

  let out = '';
  let last = 0;
  for (const m of src.matchAll(ZH_DATE)) {
    const [match, mo, s1, s2, d, s3, suffix] = m;
    const end = m.index + match.length;
    out += src.slice(last, m.index);
    last = end;
    const date = nearDate(anchor, Number(mo), Number(d));
    if (!date) {
      unsure.push(match.trim());
      out += match;
      continue;
    }
    const moved = addDays(date, days);
    let result = `${Number(moved.slice(5, 7))}${s1}月${s2}${Number(moved.slice(8, 10))}${s3}${suffix}`;
    let original = match;
    const wd = WD_AFTER.exec(src.slice(end));
    if (wd) {
      const prefix = wd[1] ?? wd[4];
      const was = wd[2] ?? wd[5];
      const close = wd[3] ?? '';
      const n = weekday(moved);
      result += `${prefix}${n === 0 && was === '天' ? '天' : ZH_WEEKDAYS[n]}${close}`;
      original += prefix + was + close;
      last = end + prefix.length + was.length + close.length;
    }
    if (result !== original) changes.push({ from: original.trim(), to: result.trim() });
    out += result;
  }
  out += src.slice(last);

  out = out.replace(EN_DATE, (match, d, mon) => {
    const date = nearDate(anchor, monthIndex(mon) + 1, Number(d));
    if (!date) return match;
    const result = englishDay(addDays(date, days));
    if (result !== match) changes.push({ from: match, to: result });
    return result;
  });

  for (const re of UNSURE) for (const m of out.matchAll(re)) unsure.push(m[0]);
  // A weekday on its own ("this 星期三") is only wrong when the weekday changes.
  // One written right after a date was moved with that date.
  if (days % 7 !== 0) {
    for (const m of out.matchAll(LONE_WEEKDAY)) {
      const before = out.slice(Math.max(0, m.index - 4), m.index);
      if (!/[日號号][\s（(]*$/.test(before)) unsure.push(m[0]);
    }
  }
  return { text: out, changes, unsure: [...new Set(unsure)] };
}

/** "CRW21" -> "CRW22", "Webinar" -> "Webinar 2"; skips names already taken. */
export function nextRoundName(name, taken = new Set()) {
  const m = /^(.*?)(\d+)(\D*)$/.exec(name);
  let candidate;
  let n = m ? Number(m[2]) : 1;
  do {
    n += 1;
    candidate = m ? `${m[1]}${String(n).padStart(m[2].length, '0')}${m[3]}` : `${name} ${n}`;
  } while (taken.has(candidate));
  return candidate;
}

/** "CRW21" -> "CRW": the part of a round's name that stays the same between rounds. */
export function projectFromName(name) {
  return String(name).replace(/[\s\-_#·]*\d+\D*$/, '').trim() || String(name);
}

/** Best guess at a round's webinar: the message called LIVE / 直播, else none. */
export function guessWebinar(campaigns) {
  const live = campaigns.find((c) => c.schedule?.type === 'once' && /\blive\b|直播/i.test(c.name));
  return live ? { date: live.schedule.date, time: live.schedule.times[0] } : null;
}
