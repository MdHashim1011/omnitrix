// The part of YAML that pnpm and yarn write into their lockfiles, read strictly: anything else (anchors, tags, text over
// several lines, a key given twice) is an error, so that the lockfile is reported as not checked rather than misread.
import type { Table } from './toml.js';

const bad = (why: string): never => {
  throw new Error(`not YAML as lockfiles use it: ${why}`);
};

const QUOTED = /'((?:[^']|'')*)'|("(?:[^"\\]|\\.)*")/y;
// how text without quotes may begin; the other signs mean something in YAML
const PLAIN = /^(?:[^\s\-?:,[\]{}#&*!|>'"%@`]|[-?:](?=[^\s,[\]{}]))/;

/** The text without the spaces around it. trim() would also take signs that belong to a value in YAML. */
function bare(s: string): string {
  let from = 0;
  let to = s.length;
  while (s[from] === ' ') from++;
  while (to > from && s[to - 1] === ' ') to--;
  return s.slice(from, to);
}

/** One value on one line: text, a [list] or a {map}. Text is never turned into a number or a yes or no. */
function inline(text: string): unknown {
  let at = 0;
  const quoted = (): string | undefined => {
    QUOTED.lastIndex = at;
    const m = QUOTED.exec(text);
    if (!m) return undefined;
    at = QUOTED.lastIndex;
    return m[1] !== undefined ? m[1].replaceAll("''", "'") : (JSON.parse(m[2]!) as string);
  };
  const blank = () => {
    while (text[at] === ' ') at++;
  };
  const plain = (end: RegExp): string => {
    end.lastIndex = at;
    const from = at;
    at = end.exec(text)?.index ?? text.length;
    const s = bare(text.slice(from, at));
    return PLAIN.test(s) && !/\s#|:\s|:$|\t/.test(s) ? s : bad('text');
  };
  const inner = (depth: number): unknown => {
    blank();
    const open = text[at];
    if (open !== '[' && open !== '{') return quoted() ?? plain(/[,[\]{}]|:(?=\s)/g);
    if (depth > 20) bad('too deep');
    at++;
    const list: unknown[] = [];
    const map = Object.create(null) as Table;
    const close = open === '[' ? ']' : '}';
    for (;;) {
      blank();
      if (text[at] === close) break;
      const v = inner(depth + 1);
      blank();
      if (open === '[') list.push(v);
      else {
        if (typeof v !== 'string' || v in map || text[at++] !== ':' || text[at] !== ' ') return bad('map');
        map[v] = inner(depth + 1);
        blank();
      }
      if (text[at] === ',') at++;
      else if (text[at] !== close) bad('list');
    }
    at++;
    return open === '[' ? list : map;
  };
  const value = /^[[{]/.test(text) ? inner(0) : (quoted() ?? plain(/$/g));
  return /^ *$/.test(text.slice(at)) ? value : bad('the end of a line');
}

/** The key at the start of a line and what follows its colon. */
function keyOf(line: string): [string, string] {
  QUOTED.lastIndex = 0;
  const end = QUOTED.exec(line) ? QUOTED.lastIndex : line.search(/:(?: |$)/);
  if (end < 0 || !/^:(?: |$)/.test(line.slice(end, end + 2))) return bad('a line without a key');
  return [inline(line.slice(0, end)) as string, bare(line.slice(end + 1))];
}

/** Reads one document whose top level is a map. Every value is text, a list or a map without a prototype. */
export function parseYaml(text: string): Table {
  const lines = text.split(/\r?\n/);
  let n = 0;
  /** the next line that says something, with its indentation; -1 at the end */
  const peek = (): number => {
    while (n < lines.length && /^ *(?:#|$)/.test(lines[n]!)) n++;
    return n < lines.length ? lines[n]!.search(/[^ ]/) : -1;
  };
  const after = (rest: string, indent: number): unknown => {
    if (/^[|>][+-]?$/.test(rest)) {
      // text over several lines, such as a deprecation notice; nothing in it says what is installed
      while (n < lines.length && (!bare(lines[n]!) || lines[n]!.search(/[^ ]/) > indent)) n++;
      return '';
    }
    if (rest) return inline(rest);
    const next = peek();
    return next > indent ? block(next) : '';
  };
  /** The lines at this indentation; one that fits no block is left over, which the end of the file does not allow. */
  const block = (indent: number): unknown => {
    if (lines[n]!.startsWith('- ', indent)) {
      const list: unknown[] = [];
      for (let at = indent; at === indent; at = peek()) {
        const line = lines[n++]!.slice(indent);
        if (!line.startsWith('- ')) bad('a list');
        list.push(inline(bare(line.slice(2))));
      }
      return list;
    }
    const map = Object.create(null) as Table;
    for (let at = indent; at === indent; at = peek()) {
      const line = lines[n++]!.slice(indent);
      let key: string;
      let rest: string;
      if (line.startsWith('? ')) {
        // a key of more than 1024 characters stands on a line of its own
        key = inline(bare(line.slice(2))) as string;
        if (typeof key !== 'string' || peek() !== indent || lines[n]![indent] !== ':') return bad('a long key');
        rest = bare(lines[n++]!.slice(indent + 1));
      } else [key, rest] = keyOf(line);
      // "<<" takes over the keys of another map
      if (key in map || key === '<<') bad('a key given twice');
      map[key] = after(rest, indent);
    }
    return map;
  };
  if (/\r(?!\n)|^(?:---|\.\.\.)(?:\s|$)/m.test(text)) bad('a line break or a second document');
  const first = peek();
  if (first < 0) return Object.create(null) as Table;
  const top = first === 0 ? block(0) : bad('indentation');
  return peek() < 0 && !Array.isArray(top) ? (top as Table) : bad('the end');
}
