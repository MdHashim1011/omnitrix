// A worker's answer quotes the lines it rests on, and Claude used to open the files again only to see whether the
// quotes are right. That needs no model: this module finds the quotes that stand beside a place such as
// "src/clean.ts:46" and looks for each in the file. Which files may be read, and whether they are still the version
// the worker read, is decided in engine.ts, as for source lines. The answer is untrusted text, so nothing here takes
// more than linear time on it, and the result repeats neither the quote nor the file.
import { onlyJson } from './collect.js';
import { extractJson } from './schema.js';
import { spotFinder, type Answer, type Place, type Spot } from './source-lines.js';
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
/** A longer range names no place: any quote would stand in it. Then only its first line counts. */
const MAX_RANGE = 50;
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
/** One name or path, or a call without arguments: a mention, not a quote. */
const NAME = /^[\p{L}\p{N}_$.\\/#@:-]*(?:\(\))?$/u;
/**
 * What turns the meaning round when a quote leaves it out: a word, "-" or "!" right before it, or before the name or
 * open bracket that it is taken from, as in "!user.isAllowed(action)".
 */
const TURNED = /(?:^|[^\p{L}\p{N}_])(not|never|no|cannot|\p{L}+n['\u2019]t)[*_`]*\s[\p{L}\p{N}_$.?([]*$|(-)$|(!)(?:[\p{L}\p{N}_$.?([]*|\([^()]*)$/iu;
/** The same at the end of the line before, where a value such as "restart: no" is no part of a sentence. */
const TURNED_ABOVE = /(?<![:=]\s*)(?<![\p{L}\p{N}_])(not|never|no|cannot|\p{L}+n['\u2019]t)[*_`]*$/iu;
/** A mark that can switch off the code after it. An address such as https://host is none. */
const OFF = /(?<!:)\/\/|\/\*|<!--|(?<![^\s;{}()])#|(?<!\S)--(?!\S)/g;
const OFF_ENDS: Record<string, string> = { '/*': '*/', '<!--': '-->' };
/** Text that is code, and a sentence that only names some. */
const CODE = /[;={}<>]|\w\(/;
const SENTENCE = /(?:\p{L}+[,;]? ){2}.*[.?]$/u;
/** A comment that ends with its line. */
const COMMENT = /(?:^|\s)(\/\/|#|--)/;
const LINE_NUMBERS = /^[ \t]*\d{1,7}\|[ \t]?/gm;
/** Between a place and its quote. */
const AFTER = /^(?::\d{1,7})?[\s`*)\]:,>\u2013\u2014-]*(?:(?:the |exact )?(?:quote|code|evidence|text|line|says|reads|has|contains|shows|is)\b[\s:*]*)?$/i;
/** Between a quote and its place. */
const BEFORE = /^[\s*(\[,:\u2013\u2014-]*(?:(?:at|in|from|see)\s)?[\s`*]*$/i;
const NEXT = /^[\s,;&]*(?:and\s)?$/;
const QUOTE_HEADING = /^\W*(?:(?:exact|verbatim|short) )?(?:quote|quotes|quotation|excerpt|snippet)\W*$/i;
const LINE_HEADING = /^\W*lines?(?: (?:no|number))?\W*$/i;
const LINE_CELL = /^\s*(?:L|lines? )?(\d{1,7})(?:[ \t]?[-\u2013][ \t]?(\d{1,7}))?\s*$/i;

type Find = ReturnType<typeof spotFinder>;
interface Span {
  start: number;
  end: number;
}
interface Quote extends Span {
  text: string;
  /** a mark inside it, or after it, leaves open where it ends */
  open?: boolean;
}
interface Candidate {
  place: Place;
  /** more lines named with it, as in "a.ts:30,32" */
  also?: number[];
  text: string;
  /** the column it stands in, when that may hold something else than quotes; decided by what the others there hold */
  column?: string;
  /** a heading says that the column holds quotes */
  headed?: boolean;
  /** a bare number that is a line only if the quotes stand at these numbers */
  bare?: boolean;
  /** nothing shows for certain where the quote ends */
  open?: boolean;
  /** a bar ended it, which can also be a part of code */
  bar?: boolean;
}

/** What is found in an answer. */
interface Finds {
  /** false when there is no room for more */
  add(c: Candidate): boolean;
  /** a place, with a quote or without */
  mention(p: Place): void;
  /** a quoted text near this place that was not taken for its quote */
  extra(p: Place): void;
  /** a line too long to read */
  skip(): void;
  /** whether the time is over */
  late(): boolean;
}

/** After a closing mark: punctuation, then white space or the end. */
const CLOSED = /[.,;:!?)\]*|\u2013\u2014]*(?:\s|$)/y;
const closedAt = (line: string, i: number) => {
  CLOSED.lastIndex = i;
  return CLOSED.test(line);
};

/** The mark at this position: a run of backticks is one mark, which only a run of the same length closes. */
const markAt = (line: string, i: number) => {
  let mark = line[i]!;
  if (mark === '`') while (line[i + mark.length] === '`') mark += '`';
  return mark;
};

/** Where the next one of this closing mark is, or -1. */
function closing(line: string, mark: string, from: number): number {
  let i = line.indexOf(mark, from);
  while (i >= 0 && markAt(line, i) !== mark) i = line.indexOf(mark, i + markAt(line, i).length);
  return i;
}

/** Whether the marks between these positions are quotes or names of their own, each with an opening and a closing one. */
function paired(line: string, kind: string, from: number, to: number): boolean {
  for (let a = line.indexOf(kind, from); a >= 0 && a < to; ) {
    const mark = markAt(line, a);
    const end = closing(line, mark, a + mark.length);
    if (end < 0 || end >= to || /[^\s([*|]/.test(line[a - 1] ?? ' ') || /[,;:+?]/.test(line[a + mark.length]!) || /\s/.test(line[end - 1]!) || !closedAt(line, end + mark.length)) return false;
    a = line.indexOf(kind, end + mark.length);
  }
  return true;
}

/**
 * The parts of a line in quotation marks or backticks. Code can hold the mark itself, as in "log("x", y)", so where
 * the end is not beyond doubt, the part runs on to the next place and is `open`. `places` are the places it names.
 */
function delimited(line: string, places: Span[]): Quote[] {
  const out: Quote[] = [];
  // a mark that nothing closes is looked up once, not again at each of its copies, and so is the rest of a line
  const alone = new Set<string>();
  const good = new Map<string, number>();
  for (let i = 0; i < line.length; i++) {
    const kind = line[i]!;
    if (!PAIRS[kind]) continue;
    const mark = markAt(line, i);
    const close = kind === '`' ? mark : PAIRS[kind]!;
    const from = i + mark.length;
    let end = alone.has(mark) ? -1 : closing(line, close, from);
    if (end < 0) {
      alone.add(mark);
      i = from - 1;
      continue;
    }
    let after = end + close.length;
    let open = false;
    if (!places.some((p) => p.start < end && i < p.end)) {
      let stop = places.find((p) => p.start > end)?.start ?? line.length;
      // the marks around the next place are its own
      while (stop < line.length && stop > after && /["`*(]/.test(line[stop - 1]!)) stop--;
      const text = line.slice(from, end);
      const next = line.indexOf(kind, after);
      const more = next >= 0 && next < stop;
      open = !closedAt(line, after) || /\s$/.test(text) || (mark !== close ? text.includes(mark) : more && (/[=(,:+[]$/.test(text) || (good.get(kind) !== stop && !paired(line, kind, after, stop))));
      good.set(kind, stop);
      if (open) end = after = stop;
    }
    out.push({ start: i, end: after, text: line.slice(from, end), ...(open ? { open } : {}) });
    i = after - 1;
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
function fromText(text: string, find: Find, only: boolean, { add, mention, extra, skip, late }: Finds): boolean {
  const { spots, cut } = find(text, MAX_SPOTS);
  spots.forEach(mention);
  let s = 0;
  let heads: string[] | undefined;
  for (let at = 0; at <= text.length; ) {
    if (late()) return false;
    const end = text.indexOf('\n', at) < 0 ? text.length : text.indexOf('\n', at);
    const from = at;
    at = end + 1;
    const here: (typeof spots)[number][] = [];
    while (s < spots.length && spots[s]!.start < end) here.push(spots[s++]!);
    if (end - from > MAX_LINE) {
      if (here.length || (only && text.slice(from, end).includes('|'))) skip();
      continue;
    }
    const line = text.slice(from, end);
    const bars = line.includes('|');
    if (!bars && line.trim()) heads = undefined;
    if (!here.length && !bars) continue;
    const named = here.map((p) => ({ ...p, start: p.start - from, end: p.end - from }));
    const quotes = delimited(line, named);
    const cells = bars ? cellsOf(line, quotes) : [{ start: 0, end: line.length }];
    // the place itself often stands in backticks
    const free = quotes.filter((q) => !named.some((p) => p.start < q.end && q.start < p.end));
    const within = <T extends Span>(list: T[], c: Span) => list.filter((x) => x.start >= c.start && x.start < c.end);
    if (cells.length > 1 && !named.length && cells.some((c) => QUOTE_HEADING.test(line.slice(c.start, c.end)))) {
      heads = cells.map((c) => line.slice(c.start, c.end));
      continue;
    }
    const used = new Set<string>();
    /** What the cell holds if it is a quote: its marked parts, or all of it. */
    const quotesIn = (n: number): (Pick<Candidate, 'text' | 'open' | 'bar'> & { marked: boolean })[] => {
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
      return marked.length ? marked.map(({ text, open }) => ({ text, open, marked: true })) : [{ text: all, bar: c.end < line.length, marked: false }];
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
        for (const q of found) {
          used.add(q.text);
          if (!add({ ...base, text: q.text, open: q.open })) return false;
        }
        if (found.length || i < places.length - 1) continue;
        const next = quotesIn(n + 1);
        const side = next.length && next[0]!.marked ? n + 1 : quotesIn(n - 1)[0]?.marked && !headed(n + 1) ? n - 1 : n + 1;
        for (const { marked, ...q } of side === n + 1 ? next : quotesIn(side)) {
          used.add(q.text);
          if (!add({ ...base, ...q, ...(marked && side === n + 1 ? {} : { column: `${n}>${side}`, headed: headed(side) }) })) return false;
        }
      }
    }
    for (const q of named.length ? free : []) {
      if (!used.has(q.text) && !NAME.test(q.text) && weight(q.text) >= MIN_QUOTE) extra(named.filter((p) => p.start < q.start).at(-1) ?? named[0]!);
    }
    if (!only || named.length || cells.length < 2) continue;
    for (const [n, cell] of cells.entries()) {
      const m = LINE_CELL.exec(line.slice(cell.start, cell.end));
      if (!m || !Number(m[1])) continue;
      const place = { file: 0, from: Number(m[1]), to: Math.max(Number(m[1]), Number(m[2] ?? 0)) };
      for (const side of [n + 1, n - 1]) {
        for (const { marked: _, ...q } of quotesIn(side)) if (!add({ place, ...q, column: `bare ${n}>${side}`, bare: true, headed: headed(side) && LINE_HEADING.test(heads?.[n] ?? '') })) return false;
      }
    }
  }
  return !cut;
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
function fromValue(value: unknown, find: Find, only: boolean, { add, mention, late }: Finds): string {
  const said: string[] = [];
  const stack: { v: unknown; file?: string }[] = [{ v: value }];
  for (let n = 0; stack.length && n < MAX_VALUES && !late(); n++) {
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
      const spot = file ? find(range ? `${file.trim()}:${range}` : file, 1).spots[0] : undefined;
      const place = spot ? { file: spot.file, from: spot.from, to: spot.to } : only && !file && range ? { file: 0, from: Number(line![1]), to: Math.max(Number(line![1]), Number(line![2] ?? 0)) } : undefined;
      if (place) {
        if (own || range) mention(place);
        for (const k of [...QUOTE_KEYS, ...MAYBE_KEYS].filter(has)) {
          for (const q of [o[k]].flat().slice(0, MAX_QUOTES)) {
            if (typeof q !== 'string') continue;
            if (!add({ place, text: q, ...(MAYBE_KEYS.includes(k) ? { column: `field ${k}` } : {}) })) return said.join('\n');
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

const plain = (text: string) => text.normalize('NFC').replace(/\s+/g, ' ').trim();
const weight = (text: string) => text.replace(/\s/g, '').length;

/** A file with its white space collapsed, and where each of its lines begins in that text. */
class Page {
  readonly text: string;
  private readonly starts: number[] = [];
  private readonly numbers: number[] = [];

  /** `late` says when the time is over; then every search ends in LATE. */
  constructor(content: string, private readonly late: () => boolean) {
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

  /** The index in `starts` of the line at this position. */
  private rowAt(i: number): number {
    return below(this.starts, i + 1);
  }

  lineAt(i: number): number {
    return this.numbers[this.rowAt(i)] ?? 1;
  }

  /** Whether the text from a to b ends no word and no number in the middle. */
  private whole(a: number, b: number): boolean {
    const word = /[\p{L}\p{N}_]/u;
    const { text } = this;
    if (word.test(text[a]!) && (word.test(text[a - 1] ?? '') || (/\d/.test(text[a]!) && /\d[.,]$/.test(text.slice(Math.max(0, a - 2), a))))) return false;
    return !(word.test(text[b - 1]!) && (word.test(text[b] ?? '') || (/\d/.test(text[b - 1]!) && /^[.,]\d/.test(text.slice(b, b + 2)))));
  }

  /** Where the first line with this number or a higher one begins. */
  private startOf(line: number): number {
    return this.starts[below(this.numbers, line) + 1] ?? this.text.length;
  }

  /** What stands before this position and must not be left out by a quote from here to `end`. */
  private turned(i: number, end: number): string | undefined {
    const row = this.rowAt(i);
    const start = this.starts[row]!;
    const before = this.text.slice(start, i);
    if (!before && row && this.numbers[row - 1] === this.numbers[row]! - 1) return TURNED_ABOVE.exec(this.text.slice(this.starts[row - 1]!, start - 1).slice(-80))?.[1];
    const m = TURNED.exec(before.slice(-80));
    if (m) return m[1] ?? m[2] ?? m[3];
    const quote = this.text.slice(i, end);
    if (!CODE.test(quote) || SENTENCE.test(quote)) return undefined;
    // an apostrophe in a word opens no string
    const marks = before.replace(/(?<=\w)'(?=\w)/g, '_');
    return [...before.matchAll(OFF)].find(({ 0: mark, index }) => {
      const inString = [...`"'\``].some((c) => marks.slice(0, index).split(c).length % 2 === 0 && marks.includes(c, index));
      return !inString && !(OFF_ENDS[mark] && before.includes(OFF_ENDS[mark], index));
    })?.[0];
  }

  /**
   * Whether a comment runs from a to b into a line that is none, which reads as commented out when both are one line.
   * `lines` are the lines of the quote: where it breaks as the file does, nothing is joined.
   */
  private joined(a: number, b: number, lines: string[]): boolean {
    for (let row = this.rowAt(a); row < this.rowAt(b - 1); row++) {
      const next = this.starts[row + 1]!;
      const line = this.text.slice(Math.max(a, this.starts[row]!), next - 1);
      const mark = COMMENT.exec(line)?.[1];
      if (mark && !this.text.startsWith(mark, next) && !lines.includes(line)) return true;
    }
    return false;
  }

  /** Where this part begins next, from one position and before another, not inside a word or a number; or -1. */
  private next(part: string, from: number, to: number): number {
    for (let i = from; i < to; i++) {
      if (this.late()) throw LATE;
      const at = this.text.slice(i, to - 1 + part.length).indexOf(part);
      if (at < 0) return -1;
      i += at;
      if (this.whole(i, i + part.length)) return i;
    }
    return -1;
  }

  /**
   * Where these parts stand one after the other: at one of the named lines if they do, else at the nearest line tried.
   * The named lines come first, since a text can stand in a file thousands of times.
   */
  find(parts: string[], named: number[][], lines: string[]): Match | undefined {
    if (parts.some((p) => this.next(p, 0, this.text.length) < 0)) return undefined;
    const near = ([a, b]: number[]) => Math.min(...named.map(([from, to]) => Math.max(0, from! - this.lineAt(b! - 1), this.lineAt(a!) - to!)));
    let best: Match | undefined;
    const search = (from: number, to: number) => {
      let i = from - 1;
      for (let tries = 0; tries < MAX_TRIES && (i = this.next(parts[0]!, i + 1, to)) >= 0; tries++) {
        const spans = [[i, i + parts[0]!.length]];
        for (const part of parts.slice(1)) {
          const end = spans.at(-1)![1]!;
          const at = this.next(part, end, this.startOf(this.lineAt(end) + MAX_GAP + 1));
          if (at < 0) break;
          spans.push([at, at + part.length]);
        }
        if (spans.length < parts.length) continue;
        // the lines between two parts are no part of the quote, so they do not count as its place
        const off = Math.min(...spans.map(near));
        const after = spans.map(([a, b]) => this.turned(a!, b!)).find(Boolean);
        const joined = spans.some(([a, b]) => this.joined(a!, b!, lines));
        const worse = Number(!!after || joined);
        if (!best || off < best.off || (off === best.off && worse > Number(!!best.after || best.joined))) best = { line: this.lineAt(i), off, after, joined, bar: /^ ?\|(?!\|)/.test(this.text.slice(spans.at(-1)![1], spans.at(-1)![1]! + 3)) };
      }
    };
    // a quote can begin before the named line, and reach it
    const length = parts.reduce((sum, p) => sum + p.length + 1, 0);
    for (const [from, to] of named) search(Math.max(0, this.startOf(from! - NEAR - MAX_GAP * (parts.length - 1)) - length), this.startOf(to! + NEAR + 1));
    if (!best || best.off > NEAR) search(0, this.text.length);
    return best;
  }
}

/** Thrown where the time is over in the middle of a search. */
const LATE = new Error('late');

/** Where a quote was found, and what speaks against it there. */
interface Match {
  line: number;
  /** lines between it and the named place */
  off: number;
  /** the word before it that turns its meaning round */
  after?: string;
  joined: boolean;
  /** the file goes on with a bar */
  bar: boolean;
}

/** The index of the last number below this one, or -1. */
function below(sorted: number[], n: number): number {
  let [lo, hi] = [-1, sorted.length - 1];
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sorted[mid]! < n) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** A quote as the parts to look for. */
/** The parts around each "...". Dots as in "...rest" spread a value: they are code, and leave nothing out. */
const partsOf = (quote: string) => quote.split(/\[?(?:(?<![\s([{,]|^)\.{3,}|\.{3,}(?![\p{L}_$([{.])|\u2026)\]?/u).map(plain).filter((p) => /[\p{L}\p{N}]/u.test(p));

type Outcome = true | { line: number; after?: string } | 'nowhere' | keyof typeof UNCHECKED | 'late';

/** Why a quote was not checked, as the result says it. */
const UNCHECKED = {
  short: 'too short to check',
  long: 'too long to check',
  unclear: 'not clear enough to check',
  hidden: 'not checked, since a key may be hidden in it',
  unread: 'not checked, since the file changed or cannot be shown',
};

/** What comes of comparing the quotes of an answer with its files: a short text for the result, and the places compared. */
export function checkQuotes(a: Pick<Answer, 'text' | 'value' | 'files' | 'closed' | 'read'> & { only: boolean; until?: number }): { said?: string; places: QuotedPlace[] } {
  const found = new Map<string, Candidate>();
  const all = [...a.files, ...(a.closed ?? [])];
  const mentioned = new Map<string, Place>();
  const mention = ({ file, from, to }: Place) => void mentioned.set(`${file} ${from}-${to}`, { file, from, to });
  let rest = a.text.length > MAX_TEXT;
  let skipped = false;
  const extras: Place[] = [];
  let over = false;
  const late = () => (over ||= a.until !== undefined && performance.now() > a.until);
  const add = (c: Candidate): boolean => {
    if (NAME.test(unwrapped(c.text.slice(0, MAX_QUOTE + 1)))) return true;
    const key = JSON.stringify([c.place, plain(unwrapped(c.text.slice(0, MAX_QUOTE * 2))), c.column?.startsWith('bare') ? c.column : '']);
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
  const finds: Finds = { add, mention, extra: (p) => void extras.push({ file: p.file, from: p.from, to: p.to }), skip: () => void (skipped = true), late };
  if (!a.files.length) return { places: [] };
  const find = spotFinder(all);
  const text = a.text.slice(0, MAX_TEXT);
  const value = a.value ?? extractJson(text)?.value;
  const inside = value === undefined ? '' : fromValue(value, find, a.only, finds);
  if (!fromText(value !== undefined && onlyJson(text) ? inside : text, find, a.only, finds)) rest = true;

  const pages = new Map<number, Page | undefined>();
  const outcomeOf = (c: Candidate): Outcome => {
    if (late()) return 'late';
    if (!pages.has(c.place.file)) {
      const file = a.files[c.place.file];
      const got = file && a.read(file);
      pages.set(c.place.file, got && 'text' in got ? new Page(got.text, late) : undefined);
    }
    const page = pages.get(c.place.file);
    if (!page) return 'unread';
    const { from, to } = c.place;
    const named = [[from, to - from > MAX_RANGE ? from : to], ...[...new Set(c.also)].filter((n) => n !== from).map((n) => [n, n])];
    const compare = (quote: string): Outcome => {
      if (quote.length > MAX_QUOTE) return 'long';
      const whole = plain(quote);
      // hiding a key can take the text around it along, in the answer and in the file
      if (whole.includes('***')) return 'hidden';
      if (c.open) return 'unclear';
      if (weight(whole) < MIN_QUOTE) return 'short';
      const lines = quote.split('\n').map(plain);
      const parts = partsOf(whole);
      const fit = parts.length <= MAX_PARTS && parts.every((p) => weight(p) >= MIN_QUOTE);
      // code can hold "..." itself, so the quote is looked for as it is first
      const at = page.find([whole], named, lines) ?? (fit && parts.length && parts[0] !== whole ? page.find(parts, named, lines) : undefined);
      if (!at) return fit ? 'nowhere' : parts.length > MAX_PARTS ? 'unclear' : 'short';
      if (at.after) return { line: at.line, after: at.after };
      return at.joined || (c.bar && at.bar) ? 'unclear' : at.off <= NEAR ? true : { line: at.line };
    };
    // as it was written decides, unless it stands without the marks around it, the \ before a bar or the line numbers
    let first: Outcome | undefined;
    const text = c.text.replaceAll('\\|', '|');
    try {
      for (const r of new Set([c.text, unwrapped(c.text), text, text.replace(LINE_NUMBERS, '')])) {
        const is = compare(r);
        if (is === true) return is;
        if (first === undefined || (typeof is === 'object' && typeof first !== 'object')) first = is;
      }
    } catch (err) {
      if (err !== LATE) throw err;
      return 'late';
    }
    return first!;
  };
  const judged = [...found.values()].map((c) => ({ c, is: outcomeOf(c) }));

  // a column without marks or with bare numbers counts when at least half of it stands, or its heading says what it is
  const columns = new Map<string, { of: number; stand: number; headed: boolean }>();
  for (const { c, is } of judged) {
    if (!c.column) continue;
    const col = columns.get(c.column) ?? { of: 0, stand: 0, headed: false };
    if (is !== 'short' && is !== 'late') col.of++;
    if (is === true || (typeof is === 'object' && !c.bare)) col.stand++;
    if (c.headed) col.headed = true;
    columns.set(c.column, col);
  }
  const kept = judged.filter(({ c }) => {
    const col = c.column === undefined ? undefined : columns.get(c.column)!;
    return !col || col.headed || (col.stand > 0 && col.stand * 2 >= col.of);
  });
  const compared = kept.filter((k) => k.is === true || k.is === 'nowhere' || typeof k.is === 'object');
  const stand = compared.filter((k) => k.is === true).length;
  const places = [...kept.filter((k) => k.is !== 'short').map(({ c, is }) => ({ ...c.place, ok: is === true })), ...extras.map((p) => ({ ...p, ok: false }))].filter((p) => p.file < a.files.length);
  // a short text beside a place is most likely no quote
  if (!over && kept.every((k) => k.is === 'short')) return { places };

  let room = MAX_NAMED;
  const nameOf = ({ file, from, to }: Place) => `${shortName(all[file]!.name)}:${from}${to > from ? `-${to}` : ''}`;
  /** The first of these within the room that all exceptions share, and how many more there are. */
  const list = (items: string[]) => {
    const each = [...new Set(items)];
    const shown = each.slice(0, room);
    room -= shown.length;
    return `${shown.join(', ')}${each.length > shown.length ? `${shown.length ? ' and ' : ''}${each.length - shown.length} more` : ''}`;
  };
  const group = (is: Outcome, what: string) => {
    const of = kept.filter((k) => k.is === is).map((k) => nameOf(k.c.place));
    return of.length ? [`${what}: ${list(of)}`] : [];
  };
  const elsewhere = kept.flatMap(({ c, is }) => (typeof is === 'object' ? [`${nameOf(c.place)} ${is.after ? `starts after "${is.after}" at line ${is.line}` : `stands at line ${is.line}`}`] : []));
  const said = [
    compared.length ? `${stand} of ${compared.length} quote${compared.length === 1 ? '' : 's'} beside a place stand${compared.length === 1 ? 's' : ''} there` : 'no quote was checked',
    ...group('nowhere', 'not in the file (wrong, or a suggestion)'),
    ...(elsewhere.length ? [list(elsewhere)] : []),
    ...Object.entries(UNCHECKED).flatMap(([is, what]) => group(is as Outcome, what)),
    ...(extras.length ? [`${extras.length} more quoted text${extras.length === 1 ? '' : 's'} beside a place ${extras.length === 1 ? 'was' : 'were'} not compared`] : []),
    ...(rest || over ? ['later quotes were not checked'] : []),
    ...(skipped ? [`a line over ${MAX_LINE.toLocaleString('en-US')} characters was not read`] : []),
  ];
  for (const { c } of kept) mentioned.delete(`${c.place.file} ${c.place.from}-${c.place.to}`);
  if (mentioned.size) said.push(`${mentioned.size} other place${mentioned.size === 1 ? ' has' : 's have'} no checked quote`);
  return { said: said.join('; '), places };
}
