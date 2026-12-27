// A review names places such as "src/clean.ts:46", and Claude checks each one in the source before it believes it.
// Opening the files takes a request of its own, which reads the whole conversation again, and brings far more than the
// few lines in question. So omnitrix puts those lines beside the results. This module finds the places in an answer
// and lays out the lines; which files may be read, and whether they are still the same, is decided in engine.ts.
import { createHash } from 'node:crypto';
import { findingsOf } from './agreement.js';
import type { QuotedPlace } from './quote-check.js';
import { extractJson } from './schema.js';

/** The most that one call adds, in characters of JSON: about 1,300 tokens. */
export const SOURCE_CHARS = 4000;
/** Lines shown before and after a place. */
const AROUND = 4;
/** Lines of a range, such as "46-90", that are shown. */
const MAX_RANGE = 16;
const MAX_LINE = 200;
/** Places looked at in one call; more would only cost time, since the room ends long before. */
const MAX_PLACES = 200;

export interface SourceLines {
  files: { file: string; lines: string }[];
  /** places that found no room */
  more?: number;
  /** places whose lines are not shown, with the reason */
  not_shown?: string[];
}

/** A file of a task: its name there, its full path, and the version the worker read. */
export interface GivenFile {
  name: string;
  full: string;
  seen: string;
}

export interface Answer {
  text: string;
  value?: unknown;
  files: GivenFile[];
  /** the task's other files, whose text cannot be shown: a name that fits one of them too is no place in `files` */
  closed?: Pick<GivenFile, 'name' | 'full'>[];
  /** the places whose quotes were compared with the file (quote-check.ts) */
  places?: QuotedPlace[];
  /** the text of a file, or why it cannot be shown */
  read(file: GivenFile): { text: string } | { why: string };
}

/** What identifies the version of a file that a worker read. */
export const fingerprint = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

const slashes = (p: string) => p.replace(/\\+/g, '/');
/** A character that can belong to a longer path or name, so that "my-clean.ts" and "other/clean.ts" are not "clean.ts". */
const IN_PATH = /[\p{L}\p{N}_./~@$+%-]/u;
// after the file: ":46", ":46-60", "#L46", " L46", "`, line 46", ": line 46", " (lines 46-60)"
const LINE = /[`*]{0,3}(?::L?|#L|[ \t]L|[,:]?[ \t]{0,3}\(?(?:at )?lines?[ \t]{1,3})(\d{1,7})(?:[ \t]?[-\u2013][ \t]?L?(\d{1,7}))?(?!\w)/iy;
// before the file: "line 46 of ", "**Lines 46-60** in `"
const LINE_BEFORE = /\blines?[ \t]{1,3}(\d{1,7})(?:[ \t]?[-\u2013][ \t]?(\d{1,7}))?[`*]{0,3}[ \t]{1,3}(?:of|in)[ \t]{1,3}[`*"']{0,3}(?:\.\/)?$/i;

/** Whether the name that ends at `end` in the text is this file's path or an end of it; the length of the name if so. */
function namedHere(text: string, end: number, full: string): number | undefined {
  let n = 0;
  while (n < full.length && n < end && text[end - 1 - n] === full[full.length - 1 - n]) n++;
  // an end of the path starts at a folder or file name
  if (n < full.length && full[full.length - 1 - n] !== '/') {
    const cut = full.indexOf('/', full.length - n);
    if (cut < 0) return undefined;
    n = full.length - cut - 1;
  }
  const before = text.slice(Math.max(0, end - n - 3), end - n).replace(/\.\/$/, '');
  return IN_PATH.test(before.slice(-1)) ? undefined : n;
}

export interface Place {
  file: number;
  from: number;
  to: number;
}

type Named = Pick<GivenFile, 'name' | 'full'>;
/** A place, and where it stands in the text: its file name and line number included. */
export type Spot = Place & { start: number; end: number };

/** File names looked at in one text, whether a line follows or not. Few answers hold more than a hundred. */
const MAX_HITS = 20_000;

/** The places in a text that name a line of one of these files, in the order of the text. */
export const placesIn = (text: string, files: Named[]): Place[] => spotFinder(files)(text).spots.map(({ file, from, to }) => ({ file, from, to }));

/** A search for the places that name a line of one of these files. `cut` says that the text may hold more of them. */
export function spotFinder(files: Named[]): (text: string, most?: number) => { spots: Spot[]; cut: boolean } {
  // files with one base name are looked up together, since a text can hold that name very often
  const bases = new Map<string, { file: number; full: string; name: string }[]>();
  files.forEach((f, file) => {
    const full = slashes(f.full);
    const base = full.slice(full.lastIndexOf('/') + 1);
    if (base) bases.set(base, [...(bases.get(base) ?? []), { file, full, name: slashes(f.name).replace(/^(?:\.\/)+/, '') }]);
  });
  return (text, most = MAX_PLACES) => {
    const said = slashes(text);
    // several backslashes became one slash, so a position in `said` can lie further on in the text
    const longer = said.length === text.length ? [] : [...text.matchAll(/\\{2,}/g)].map((m) => ({ at: m.index, by: m[0].length - 1 }));
    let [next, moved] = [0, 0];
    const inText = (i: number) => {
      while (next < longer.length && longer[next]!.at - moved < i) moved += longer[next++]!.by;
      return i + moved;
    };
    const spots: Spot[] = [];
    let ahead = [...bases].map(([base, of]) => ({ base, of, end: said.indexOf(base) + base.length })).filter((b) => b.end >= b.base.length);
    for (let hits = 0; ahead.length; hits++) {
      if (hits >= MAX_HITS || spots.length >= most) return { spots, cut: true };
      const end = ahead.reduce((least, b) => Math.min(least, b.end), Infinity);
      const found: { file: number; exact: boolean; start: number }[] = [];
      let done = false;
      for (const b of ahead) {
        if (b.end !== end) continue;
        for (const f of b.of) {
          const n = namedHere(said, end, f.full);
          if (n !== undefined) found.push({ file: f.file, exact: n === f.full.length || n === f.name.length, start: end - n });
        }
        const at = said.indexOf(b.base, end - b.base.length + 1);
        b.end = at < 0 ? -1 : at + b.base.length;
        done ||= at < 0;
      }
      if (done) ahead = ahead.filter((b) => b.end >= 0);
      // "index.ts:5" says nothing when the task has two files of that name in folders
      const exact = found.filter((f) => f.exact);
      const one = found.length === 1 ? found[0] : exact.length === 1 ? exact[0] : undefined;
      if (!one) continue;
      LINE.lastIndex = end;
      const after = LINE.exec(said);
      const m = after ?? LINE_BEFORE.exec(said.slice(Math.max(0, one.start - 50), one.start));
      const from = Number(m?.[1] ?? 0);
      if (m && from) spots.push({ file: one.file, from, to: Math.max(from, Number(m[2] ?? 0)), start: inText(after ? one.start : one.start - m[0].length), end: inText(after ? end + m[0].length : end) });
    }
    return { spots, cut: false };
  };
}

/** Every text inside a parsed value. */
const texts = (v: unknown): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(texts) : []);

/** The lines at the places these answers name, once each, within SOURCE_CHARS; undefined when there is nothing to show. */
export function sourceLines(answers: Answer[]): SourceLines | undefined {
  // by version too: two jobs can have read the same file before and after a change
  const files = new Map<string, { name: string; open: () => ReturnType<Answer['read']>; got?: ReturnType<Answer['read']>; lines: string[]; show: Set<number> }>();
  const places = new Map<string, { at: string; from: number; to: number; nth: number; wrong: boolean }>();
  for (const a of answers) {
    const found = findingsOf(a.value ?? extractJson(a.text)?.value) ?? [];
    const said = [...found.flatMap((f) => (f.file && f.line ? [`${f.file}:${f.line}`] : [])), a.text, ...texts(a.value)].join('\n');
    // a quote that stands says what the lines would say; one that does not is the first thing to look at
    const quoted = new Map<string, boolean>();
    for (const p of a.places ?? []) quoted.set(`${p.file} ${p.from}-${p.to}`, p.ok && quoted.get(`${p.file} ${p.from}-${p.to}`) !== false);
    const failed = (p: Place) => quoted.get(`${p.file} ${p.from}-${p.to}`) === false;
    [...(a.places ?? []).filter(failed), ...placesIn(said, [...a.files, ...(a.closed ?? [])]).filter((p) => p.file < a.files.length)].forEach((p, nth) => {
      if (quoted.get(`${p.file} ${p.from}-${p.to}`)) return;
      const file = a.files[p.file]!;
      const at = `${file.seen} ${file.full}`;
      if (!files.has(at)) files.set(at, { name: file.name, open: () => a.read(file), lines: [], show: new Set() });
      const key = `${p.from}-${p.to} ${at}`;
      if (!places.has(key)) places.set(key, { at, from: p.from, to: p.to, nth, wrong: failed(p) });
      else if (failed(p)) places.get(key)!.wrong = true;
    });
  }
  const notShown: string[] = [];
  const skip = (why: string) => {
    if (!notShown.includes(why)) notShown.push(why);
  };
  const out = (more: number): SourceLines => ({
    files: [...files.values()].filter((f) => f.show.size).map((f) => ({ file: f.name, lines: layOut(f.lines, f.show) })),
    ...(more ? { more } : {}),
    ...(notShown.length ? { not_shown: notShown } : {}),
  });
  const size = () => JSON.stringify(out(MAX_PLACES)).length;
  let more = 0;
  // wrong quotes first, then the first findings of every answer before the later ones of any
  for (const p of [...places.values()].sort((x, y) => Number(y.wrong) - Number(x.wrong) || x.nth - y.nth)) {
    const f = files.get(p.at)!;
    if (!f.got) {
      f.got = f.open();
      if ('text' in f.got) f.lines = f.got.text.replace(/\n$/, '').split('\n');
    }
    const noted = notShown.length;
    const added: number[] = [];
    if ('why' in f.got) skip(`${f.name}: ${f.got.why}`);
    else if (p.from > f.lines.length) skip(`${f.name}:${p.from}: the file ends at line ${f.lines.length}`);
    else {
      const last = Math.min(f.lines.length, Math.min(p.to, p.from + MAX_RANGE - 1) + AROUND);
      if (Math.min(p.to, f.lines.length) > last) skip(`${f.name}:${p.from}-${p.to}: only the start is shown`);
      for (let n = Math.max(1, p.from - AROUND); n <= last; n++) if (!f.show.has(n)) added.push(n);
    }
    for (const n of added) f.show.add(n);
    if (size() <= SOURCE_CHARS) continue;
    for (const n of added) f.show.delete(n);
    notShown.length = noted;
    more++;
  }
  const result = out(more);
  return result.files.length || notShown.length ? result : undefined;
}

/** "46| text" on each line, with "..." where lines are left out. */
function layOut(lines: string[], show: Set<number>): string {
  let last = 0;
  return [...show].sort((a, b) => a - b).flatMap((n) => {
    const gap = last && n > last + 1 ? ['...'] : [];
    last = n;
    const line = lines[n - 1]!;
    return [...gap, `${n}| ${line.length > MAX_LINE ? `${line.slice(0, MAX_LINE).replace(/[\ud800-\udbff]$/, '')} [...]` : line}`];
  }).join('\n');
}
