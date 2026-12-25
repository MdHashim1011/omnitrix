// A solution, so that the tests can be tested. It is never copied into a run.
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const FIELDS = [
  { name: 'minute', min: 0, max: 59 }, { name: 'hour', min: 0, max: 23 }, { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS, base: 1 }, { name: 'day of week', min: 0, max: 7, top: 6, names: DAYS, base: 0 },
];
const SHORT = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *' };

function field(text, f) {
  const fail = () => { throw new Error(`${f.name}: "${text}" is not valid`); };
  const value = (s) => {
    const named = f.names?.indexOf(s.toUpperCase()) ?? -1;
    if (named >= 0) return named + f.base;
    if (!/^\d+$/.test(s) || Number(s) < f.min || Number(s) > f.max) fail();
    return Number(s);
  };
  const set = new Set();
  let last = false;
  for (const part of text.split(',')) {
    if (f.name === 'day of month' && part.toUpperCase() === 'L') { last = true; continue; }
    const m = /^(?:(\*)|([^-/]+)(?:-([^-/]+))?)(?:\/(\d+))?$/.exec(part);
    if (!m || m[4] !== undefined && Number(m[4]) === 0) fail();
    const from = m[1] ? f.min : value(m[2]);
    const to = m[1] ? f.top ?? f.max : m[3] !== undefined ? value(m[3]) : m[4] !== undefined ? f.top ?? f.max : from;
    if (to < from) fail();
    for (let v = from; v <= to; v += Number(m[4] ?? 1)) set.add(f.top && v === 7 ? 0 : v);
  }
  return { set, last, star: text.startsWith('*') };
}

export function parse(expression) {
  const text = expression.trim();
  const parts = (SHORT[text.toLowerCase()] ?? text).split(/[ \t]+/);
  if (parts.length !== 5) throw new Error('a schedule has five fields');
  const [minute, hour, dom, month, dow] = parts.map((p, i) => field(p, FIELDS[i]));
  return { minute, hour, dom, month, dow };
}

const read = (e) => (typeof e === 'string' ? parse(e) : e);

function dayFits(s, t) {
  if (!s.month.set.has(t.getUTCMonth() + 1)) return false;
  const end = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  const a = s.dom.set.has(t.getUTCDate()) || (s.dom.last && t.getUTCDate() === end);
  const b = s.dow.set.has(t.getUTCDay());
  return !s.dom.star && !s.dow.star ? a || b : a && b;
}

export function matches(expression, date) {
  const s = read(expression);
  return dayFits(s, date) && s.hour.set.has(date.getUTCHours()) && s.minute.set.has(date.getUTCMinutes());
}

export function next(expression, from, count = 1) {
  const s = read(expression);
  const out = [];
  const end = new Date(from);
  end.setUTCFullYear(end.getUTCFullYear() + 30);
  const day = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  while (out.length < count) {
    if (day > end) throw new Error('this schedule never comes round');
    if (dayFits(s, day)) {
      for (let h = 0; h < 24; h++) for (let m = 0; s.hour.set.has(h) && m < 60; m++) {
        const t = new Date(day.getTime() + (h * 60 + m) * 60_000);
        if (s.minute.set.has(m) && t > from && out.length < count) out.push(t);
      }
    }
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return out;
}
