// A worker's answer quotes the lines it rests on, and Claude used to open the files again only to see whether the
// quotes are right. That needs no model: this module finds the quotes that stand beside a place such as
// "src/clean.ts:46" and looks for each in the file. Which files may be read, and whether they are still the version
// the worker read, is decided in engine.ts, as for source lines. The answer is untrusted text, so nothing here takes
// more than linear time on it, and the result repeats neither the quote nor the file.
import { onlyJson } from './collect.js';
import { extractJson } from './schema.js';
import { spotsIn, type Answer, type Place } from './source-lines.js';
import { shortName } from './store.js';

/** A place with a quote that was compared, and whether it stands there. */
export interface QuotedPlace extends Place {
  ok: boolean;
}

/** How far from its line a quote may begin or end. */
const NEAR = 2;
/**
 * The least that a quote must hold, in characters that are no white space. In the source and docs of this project 94%
 * of the lines with fewer than 8 and 36% of those with 8 to 11 stand more than once in their file, such as "return x;".
 */
const MIN_QUOTE = 12;
const MAX_QUOTE = 2000;
/** Parts of a quote with "...", and the lines that may lie between two of them. */
const MAX_PARTS = 10;
const MAX_GAP = 40;
/** Places in the file tried for one quote; a real quote needs a few. */
const MAX_TRIES = 2000;
/** A longer line of an answer is data, not a finding. */
const MAX_LINE = 5000;
const MAX_TEXT = 1_000_000;
const MAX_VALUES = 50_000;
const MAX_QUOTES = 200;
/** Places looked at for quotes; most answers name a few dozen. */
const MAX_SPOTS = 1000;
/** Exceptions named in the result. */
const MAX_NAMED = 10;

const PAIRS: Record<string, string> = { '"': '"', '\u201c': '\u201d', '`': '`' };
/** One word, such as a name or a call without arguments: a mention, not a quote. */
const NAME = /^[^\s()]*(?:\(\))?$/;
/** Between a place and its quote. */
const AFTER = /^(?::\d{1,7})?[\s`*)\]:,>\u2013\u2014-]*(?:(?:the |exact )?(?:quote|code|evidence|text|line|says|reads|has|contains|shows|is)\b[\s:*]*)?$/i;
/** Between a quote and its place. */
const BEFORE = /^[\s*(\[,:\u2013\u2014-]*(?:(?:at|in|from|see)\s)?[\s`*]*$/i;
const NEXT = /^[\s,;&]*(?:and\s)?$/;
const QUOTE_HEADING = /^\W*(?:(?:exact|verbatim|short) )?(?:quote|quotes|quotation|excerpt|snippet)\W*$/i;
const LINE_HEADING = /^\W*lines?(?: (?:no|number))?\W*$/i;
const LINE_CELL = /^\s*(?:L|lines? )?(\d{1,7})(?:[ \t]?[-\u2013][ \t]?(\d{1,7}))?\s*$/i;

interface Span {
  start: number;
  end: number;
}
interface Quote extends Span {
  text: string;
}
interface Candidate {
  place: Place;
  /** more lines named with it, as in "a.ts:30,32" */
  also?: number[];
  /** how the quote may have been meant, the likeliest first */
  readings: string[];
  /** the column it stands in, when that may hold something else than quotes; decided by what the others there hold */
  column?: string;
  /** a heading says that the column holds quotes */
  headed?: boolean;
  /** a bare number that is a line only if the quotes stand at these numbers */
  bare?: boolean;
}

/** The parts of a line in quotation marks or backticks. */
function delimited(line: string): Quote[] {
  const out: Quote[] = [];
  // a mark that nothing closes is looked up once, not again at each of its copies
  const open = new Set<string>();
  for (let i = 0; i < line.length; i++) {
    let mark = line[i]!;
    if (!PAIRS[mark]) continue;
    if (mark === '`') while (line[i + mark.length] === '`') mark += '`';
    const close = mark[0] === '`' ? mark : PAIRS[mark]!;
    const from = i + mark.length;
    const end = open.has(mark) ? -1 : line.indexOf(close, from);
    if (end < 0) {
      open.add(mark);
      i = from - 1;
      continue;
    }
    out.push({ start: i, end: end + close.length, text: line.slice(from, end) });
    i = end + close.length - 1;
  }
  return out;
}

/** The cells of a table row, with or without bars at its ends. "||" and "\|" are text. */
function cellsOf(line: string, quotes: Quote[]): Span[] {
  const cells: Span[] = [];
  let [start, q] = [0, 0];
  for (let i = line.indexOf('|'); i >= 0; i = line.indexOf('|', i + 1)) {
    while (q < quotes.length && quotes[q]!.end <= i) q++;
    if (quotes[q] && quotes[q]!.start < i) continue;
    if (line[i - 1] === '\\' || line[i - 1] === '|' || line[i + 1] === '|') continue;
    cells.push({ start, end: i });
    start = i + 1;
  }
  cells.push({ start, end: line.length });
  return cells;
}

/** A text without the marks around the whole of it. */
function unwrapped(text: string): string {
  const t = text.trim();
  const mark = /^`+/.exec(t)?.[0] ?? t[0] ?? '';
  const close = mark[0] === '`' ? mark : PAIRS[mark];
  return close && t.length > mark.length + close.length && t.endsWith(close) ? t.slice(mark.length, -close.length) : t;
}

/** The quotes in the lines of an answer that belong to a place; false when it holds more than are looked at. */
function fromText(text: string, files: Answer['files'], only: boolean, add: (c: Candidate) => boolean): boolean {
  const spots = spotsIn(text, files, MAX_SPOTS);
  let s = 0;
  let heads: string[] | undefined;
  for (let at = 0; at <= text.length; ) {
    const end = text.indexOf('\n', at) < 0 ? text.length : text.indexOf('\n', at);
    const from = at;
    at = end + 1;
    const here: (typeof spots)[number][] = [];
    while (s < spots.length && spots[s]!.start < end) here.push(spots[s++]!);
    if (end - from > MAX_LINE) continue;
    const line = text.slice(from, end);
    const bars = line.includes('|');
    if (!bars && line.trim()) heads = undefined;
    if (!here.length && !bars) continue;
    const named = here.map((p) => ({ ...p, start: p.start - from, end: p.end - from }));
    const quotes = delimited(line);
    const cells = bars ? cellsOf(line, quotes) : [{ start: 0, end: line.length }];
    // the place itself often stands in backticks
    const free = quotes.filter((q) => !named.some((p) => p.start < q.end && q.start < p.end));
    const within = <T extends Span>(list: T[], c: Span) => list.filter((x) => x.start >= c.start && x.start < c.end);
    if (cells.length > 1 && !named.length && cells.some((c) => QUOTE_HEADING.test(line.slice(c.start, c.end)))) {
      heads = cells.map((c) => line.slice(c.start, c.end));
      continue;
    }
    /** What the cell holds if it is a quote: its marked parts, or all of it. */
    const quotesIn = (n: number): { readings: string[]; marked: boolean }[] => {
      const c = cells[n];
      if (!c || within(named, c).length) return [];
      const all = line.slice(c.start, c.end);
      if (LINE_CELL.test(all) || NAME.test(unwrapped(all))) return [];
      // the marked parts that the cell begins with; a remark can follow them
      const marked: Quote[] = [];
      for (const q of within(free, c)) {
        if (!NEXT.test(line.slice(marked.at(-1)?.end ?? c.start, q.start))) break;
        marked.push(q);
      }
      if (!marked.length) return [{ readings: [unwrapped(all)], marked: false }];
      // code in backticks can hold backticks itself, and then only the whole cell is the quote
      return marked.map((q) => ({ readings: [q.text, unwrapped(all)], marked: true }));
    };
    const headed = (n: number) => !!heads && QUOTE_HEADING.test(heads[n] ?? '');
    for (const [n, cell] of cells.entries()) {
      const places = within(named, cell);
      if (!places.length) continue;
      const near = beside(line, cell, places, within(free, cell));
      for (const [i, p] of places.entries()) {
        const found = near[i]!;
        const more = /^(?:,\d{1,7}(?:-\d{1,7})?(?![\w.]))+/.exec(line.slice(p.end, p.end + 200))?.[0];
        const base = { place: { file: p.file, from: p.from, to: p.to }, ...(more ? { also: more.slice(1).split(',').map((x) => parseInt(x, 10)) } : {}) };
        for (const q of found) if (!add({ ...base, readings: [q.text] })) return false;
        if (found.length || i < places.length - 1) continue;
        const next = quotesIn(n + 1);
        const side = next.length && next[0]!.marked ? n + 1 : quotesIn(n - 1)[0]?.marked && !headed(n + 1) ? n - 1 : n + 1;
        for (const q of side === n + 1 ? next : quotesIn(side)) {
          const sure = q.marked && side === n + 1;
          if (!add({ ...base, readings: q.readings, ...(sure ? {} : { column: `${n}>${side}`, headed: headed(side) }) })) return false;
        }
      }
    }
    if (!only || named.length || cells.length < 2) continue;
    for (const [n, cell] of cells.entries()) {
      const m = LINE_CELL.exec(line.slice(cell.start, cell.end));
      if (!m || !Number(m[1])) continue;
      const place = { file: 0, from: Number(m[1]), to: Math.max(Number(m[1]), Number(m[2] ?? 0)) };
      for (const side of [n + 1, n - 1]) {
        for (const q of quotesIn(side)) if (!add({ place, readings: q.readings, column: `bare ${n}>${side}`, bare: true, headed: headed(side) && LINE_HEADING.test(heads?.[n] ?? '') })) return false;
      }
    }
  }
  return spots.length < MAX_SPOTS;
}

/** For each place in this part of a line, the quotes right after it, or right before it where the line begins with one. */
function beside(line: string, part: Span, places: Span[], quotes: Quote[]): Quote[][] {
  const between = (a: number, b: number) => (b - a <= 60 ? line.slice(a, b) : '#');
  const before = (p: Span) => quotes.filter((q) => q.end <= p.start).at(-1);
  const first = before(places[0]!);
  if (first && BEFORE.test(between(first.end, places[0]!.start))) {
    return places.map((p, i) => {
      const q = before(p);
      return q && q.start >= (places[i - 1]?.end ?? part.start) && BEFORE.test(between(q.end, p.start)) ? [q] : [];
    });
  }
  return places.map((p, i) => {
    const until = places[i + 1]?.start ?? part.end;
    const out: Quote[] = [];
    for (const q of quotes) {
      if (q.start < p.end) continue;
      const last = out.at(-1);
      if (q.end > until || !(last ? NEXT.test(between(last.end, q.start)) : AFTER.test(between(p.end, q.start).replace(/^(?:,\d{1,7}(?:-\d{1,7})?)+/, '')))) break;
      out.push(q);
    }
    return out;
  });
}

const FILE_KEYS = ['file', 'path', 'filename', 'place', 'location'];
const LINE_KEYS = ['line', 'lines', 'line_number', 'lineNumber'];
const QUOTE_KEYS = ['quote', 'quotes', 'quotation', 'excerpt', 'snippet', 'code_snippet'];
/** These hold a quote in one answer and a sentence in another. */
const MAYBE_KEYS = ['evidence', 'code', 'text', 'source_line'];

/** The quotes in fields beside a file and a line, and every text in the value for a look of its own. */
function fromValue(value: unknown, files: Answer['files'], only: boolean, add: (c: Candidate) => boolean): string {
  const said: string[] = [];
  const stack: { v: unknown; file?: string }[] = [{ v: value }];
  for (let n = 0; stack.length && n < MAX_VALUES; n++) {
    const { v, file: above } = stack.pop()!;
    if (typeof v === 'string') said.push(v);
    if (!v || typeof v !== 'object') continue;
    const o = v as Record<string, unknown>;
    const has = (k: string) => Object.hasOwn(o, k);
    const own = FILE_KEYS.filter(has).map((k) => o[k]).find((x): x is string => typeof x === 'string' && !!x.trim() && x.length <= 2000);
    const file = own ?? above;
    if (!Array.isArray(v)) {
      const line = LINE_CELL.exec(String(LINE_KEYS.filter(has).map((k) => o[k]).find((x) => typeof x === 'number' || (typeof x === 'string' && x.length < 40)) ?? ''));
      const range = line && Number(line[1]) ? `${Number(line[1])}${line[2] ? `-${Number(line[2])}` : ''}` : undefined;
      const spot = file ? spotsIn(range ? `${file.trim()}:${range}` : file, files)[0] : undefined;
      const place = spot ? { file: spot.file, from: spot.from, to: spot.to } : only && !file && range ? { file: 0, from: Number(line![1]), to: Math.max(Number(line![1]), Number(line![2] ?? 0)) } : undefined;
      if (place) {
        for (const k of [...QUOTE_KEYS, ...MAYBE_KEYS].filter(has)) {
          for (const q of [o[k]].flat().slice(0, MAX_QUOTES)) {
            if (typeof q !== 'string') continue;
            if (!add({ place, readings: [unwrapped(q), q], ...(MAYBE_KEYS.includes(k) ? { column: `field ${k}` } : {}) })) return said.join('\n');
          }
        }
      }
    }
    // last to first, so that the values are looked at in their order
    const inside = Object.values(o);
    for (let i = Math.min(inside.length, MAX_VALUES) - 1; i >= 0; i--) stack.push({ v: inside[i], file });
  }
  return said.join('\n');
}

const plain = (text: string) => text.replace(/\s+/g, ' ').trim();
const weight = (text: string) => text.replace(/\s/g, '').length;

/** A file with its white space collapsed, and where each of its lines begins in that text. */
class Page {
  readonly text: string;
  private readonly starts: number[] = [];
  private readonly numbers: number[] = [];

  constructor(content: string) {
    const lines = content.split('\n');
    const kept: string[] = [];
    let at = 0;
    lines.forEach((l, i) => {
      const line = plain(l);
      if (!line) return;
      this.starts.push(at);
      this.numbers.push(i + 1);
      kept.push(line);
      at += line.length + 1;
    });
    this.text = kept.join(' ');
  }

  lineAt(i: number): number {
    let [lo, hi] = [0, this.starts.length - 1];
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid]! <= i) lo = mid;
      else hi = mid - 1;
    }
    return this.numbers[lo] ?? 1;
  }

  /** Whether the text from a to b ends no word and no number in the middle. */
  private whole(a: number, b: number): boolean {
    const word = /[\p{L}\p{N}_]/u;
    const { text } = this;
    if (word.test(text[a]!) && (word.test(text[a - 1] ?? '') || (/\d/.test(text[a]!) && /\d[.,]$/.test(text.slice(Math.max(0, a - 2), a))))) return false;
    return !(word.test(text[b - 1]!) && (word.test(text[b] ?? '') || (/\d/.test(text[b - 1]!) && /^[.,]\d/.test(text.slice(b, b + 2)))));
  }

  /** Where these parts stand one after the other: true at one of the lines, else the nearest line, or undefined. */
  find(parts: string[], near: (first: number, last: number) => number): true | number | undefined {
    let best: { line: number; off: number } | undefined;
    let tries = 0;
    for (let i = this.text.indexOf(parts[0]!); i >= 0 && tries < MAX_TRIES; i = this.text.indexOf(parts[0]!, i + 1)) {
      tries++;
      let end = i + parts[0]!.length;
      if (!this.whole(i, end)) continue;
      let ok = true;
      for (const part of parts.slice(1)) {
        const stop = this.lineAt(end) + MAX_GAP;
        let j = this.text.indexOf(part, end);
        while (j >= 0 && !this.whole(j, j + part.length) && tries++ < MAX_TRIES) j = this.text.indexOf(part, j + 1);
        if (j < 0) return best?.line;
        if (!this.whole(j, j + part.length) || this.lineAt(j) > stop) {
          ok = false;
          break;
        }
        end = j + part.length;
      }
      if (!ok) continue;
      const line = this.lineAt(i);
      const off = near(line, this.lineAt(end - 1));
      if (off <= NEAR) return true;
      if (!best || off < best.off) best = { line, off };
    }
    return best?.line;
  }
}

/** A quote as the parts to look for, or undefined when a part is too short to show anything. */
function partsOf(quote: string): string[] | undefined {
  const parts = quote.split(/\[?(?:\.{3,}|\u2026)\]?/).map(plain).filter((p) => /[\p{L}\p{N}]/u.test(p));
  return parts.length && parts.length <= MAX_PARTS && parts.every((p) => weight(p) >= MIN_QUOTE) ? parts : undefined;
}

type Outcome = true | number | 'nowhere' | 'short' | 'long' | 'unread' | 'late';

/** What comes of comparing the quotes of an answer with its files: a short text for the result, and the places compared. */
export function checkQuotes(a: Pick<Answer, 'text' | 'value' | 'files' | 'read'> & { only: boolean; until?: number }): { said?: string; places: QuotedPlace[] } {
  const found = new Map<string, Candidate>();
  let rest = a.text.length > MAX_TEXT;
  const add = (c: Candidate): boolean => {
    if (NAME.test(unwrapped(c.readings[0]!.slice(0, MAX_QUOTE + 1)))) return true;
    const key = JSON.stringify([c.place, plain(c.readings[0]!.slice(0, MAX_QUOTE * 2)), c.column?.startsWith('bare') ? c.column : '']);
    const old = found.get(key);
    // the same quote can be found as data and in the text of that data
    if (old) {
      if (!c.column) delete old.column;
      return true;
    }
    if (found.size >= MAX_QUOTES) {
      rest = true;
      return false;
    }
    found.set(key, c);
    return true;
  };
  if (!a.files.length) return { places: [] };
  const text = a.text.slice(0, MAX_TEXT);
  const value = a.value ?? extractJson(text)?.value;
  const inside = value === undefined ? '' : fromValue(value, a.files, a.only, add);
  if (!fromText(value !== undefined && onlyJson(text) ? inside : text, a.files, a.only, add)) rest = true;

  const pages = new Map<number, Page | undefined>();
  const outcomeOf = (c: Candidate): Outcome => {
    if (a.until !== undefined && performance.now() > a.until) return 'late';
    if (!pages.has(c.place.file)) {
      const got = a.read(a.files[c.place.file]!);
      pages.set(c.place.file, 'text' in got ? new Page(got.text) : undefined);
    }
    const page = pages.get(c.place.file);
    if (!page) return 'unread';
    const near = (first: number, last: number) => Math.min(...[[c.place.from, c.place.to], ...(c.also ?? []).map((n) => [n, n])].map(([from, to]) => Math.max(0, from! - last, first - to!)));
    const compare = (quote: string): Outcome => {
      if (quote.length > MAX_QUOTE) return 'long';
      const whole = plain(quote);
      if (weight(whole) < MIN_QUOTE) return 'short';
      const parts = partsOf(whole);
      // code can hold "..." itself, so the quote is looked for as it is first
      return page.find([whole], near) ?? (!parts ? 'short' : (parts.join() === whole ? undefined : page.find(parts, near)) ?? 'nowhere');
    };
    // the first reading decides, unless another one stands
    let first: Outcome | undefined;
    for (const r of new Set(c.readings.flatMap((t) => (t.includes('\\|') ? [t, t.replaceAll('\\|', '|')] : [t])))) {
      const is = compare(r);
      if (is === true) return true;
      if (first === undefined || (typeof is === 'number' && typeof first !== 'number')) first = is;
    }
    return first!;
  };
  const judged = [...found.values()].map((c) => ({ c, is: outcomeOf(c) }));

  // a column without marks or with bare numbers counts when at least half of it stands, or its heading says what it is
  const columns = new Map<string, { of: number; stand: number; headed: boolean }>();
  for (const { c, is } of judged) {
    if (!c.column) continue;
    const col = columns.get(c.column) ?? { of: 0, stand: 0, headed: false };
    if (is !== 'short') col.of++;
    if (is === true || (typeof is === 'number' && !c.bare)) col.stand++;
    if (c.headed) col.headed = true;
    columns.set(c.column, col);
  }
  const counts = ({ c }: { c: Candidate }) => {
    const col = c.column === undefined ? undefined : columns.get(c.column)!;
    return !col || col.headed || (col.stand > 0 && col.stand * 2 >= col.of);
  };
  const kept = judged.filter(counts);
  const compared = kept.filter((k) => k.is === true || k.is === 'nowhere' || typeof k.is === 'number');
  const count = (is: Outcome) => kept.filter((k) => k.is === is).length;
  const [short, long, unread] = [count('short'), count('long'), count('unread')];
  if (count('late')) rest = true;
  const stand = compared.filter((k) => k.is === true).length;
  const places = kept.filter((k) => k.is !== 'short').map(({ c, is }) => ({ ...c.place, ok: is === true }));
  // a short text beside a place is most likely no quote
  if (compared.length + long + unread + count('late') === 0) return { places };
  const named = new Set(compared.filter((k) => k.is !== true).map(({ c, is }) => {
    const { file, from, to } = c.place;
    return `${shortName(a.files[file]!.name)}:${from}${to > from ? `-${to}` : ''} ${is === 'nowhere' ? 'is not in the file' : `stands at line ${is}`}`;
  }));
  const said = [
    ...(compared.length ? [`${stand} of ${compared.length} ${stand === 1 && compared.length === 1 ? 'stands at its line' : 'stand at their lines'}`] : []),
    ...[...named].slice(0, MAX_NAMED),
    ...(named.size > MAX_NAMED ? [`and ${named.size - MAX_NAMED} more`] : []),
    ...(short ? [`${short} too short to check`] : []),
    ...(long ? [`${long} too long to check`] : []),
    ...(unread ? [`${unread} not checked, since the file changed or cannot be shown`] : []),
    ...(rest ? ['later quotes were not checked'] : []),
  ];
  return { said: said.join('; '), places };
}
