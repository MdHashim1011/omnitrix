// The part of TOML that lockfiles use, read strictly: anything else is an error, so that a lockfile written in an
// unusual way is reported as unreadable rather than as one without packages.

export type Table = { [key: string]: unknown };

const isTable = (v: unknown): v is Table => !!v && typeof v === 'object' && !Array.isArray(v);

const ESCAPES: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

/** A basic string without its quotes; an escape that TOML does not have is an error. */
function unescaped(raw: string): string {
  return raw.replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([^\S\n]*\r?\n\s*)|([\s\S]))/g, (_all, u, U, fold, one) => {
    if (fold !== undefined) return ''; // a backslash at the end of a line joins it with the next
    if (one !== undefined) {
      if (!Object.hasOwn(ESCAPES, one)) throw new Error('unknown escape in a TOML string');
      return ESCAPES[one]!;
    }
    return String.fromCodePoint(parseInt(u ?? U, 16));
  });
}

// Limits what a hostile file can cost: "9.9.9" makes a table with every two characters, and a table with a number as its
// key takes up to 4 KB. Every table and every value counts. A real lockfile of 8 MB holds some 300,000 of them, and
// package names that are numbers are rare.
const MAX_ROOM = 1_000_000;
const NUMBER_KEY = 20;

/** Reads TOML into plain objects without a prototype. Numbers, dates and true or false stay as they are written. */
export function parseToml(text: string): Table {
  let at = 0;
  let room = MAX_ROOM;
  const use = (n: number): void => {
    if ((room -= n) < 0) throw new Error('the TOML holds more than a lockfile does');
  };
  const table = (): Table => {
    use(1);
    return Object.create(null) as Table;
  };
  const bad = (): never => {
    throw new Error(`not valid TOML at character ${at}`);
  };
  /** the match of a sticky pattern at this place, or undefined */
  const take = (re: RegExp): RegExpExecArray | undefined => {
    re.lastIndex = at;
    const m = re.exec(text);
    if (m) at = re.lastIndex;
    return m ?? undefined;
  };
  const blank = () => take(/[ \t]*/y);
  const anySpace = () => take(/(?:\s+|#[^\n]*)*/y);
  const lineEnd = () => take(/[ \t]*(?:#[^\n]*)?(?:\r?\n|$)/y) ?? bad();

  const string = (): string | undefined => {
    let m = take(/"""(?:\r?\n)?((?:[^\\"]|\\[\s\S]|"{1,2}(?!"))*"{0,2})"""/y);
    if (m) return unescaped(m[1]!);
    if ((m = take(/'''(?:\r?\n)?((?:[^']|'{1,2}(?!'))*'{0,2})'''/y))) return m[1]!;
    if (text.startsWith('"""', at) || text.startsWith("'''", at)) return bad();
    if ((m = take(/"((?:[^"\\\r\n]|\\[^\r\n])*)"/y))) return unescaped(m[1]!);
    return take(/'([^'\r\n]*)'/y)?.[1];
  };

  const keys = (): string[] => {
    const path: string[] = [];
    do {
      blank();
      const key = take(/[A-Za-z0-9_-]+/y)?.[0] ?? string() ?? bad();
      if (/^\d{1,10}$/.test(key)) use(NUMBER_KEY);
      path.push(key);
      blank();
    } while (take(/\./y));
    return path;
  };

  /** The table a dotted name leads to, made when it is not there; in a list of tables, the last one. */
  const into = (from: Table, path: string[]): Table => {
    let t = from;
    for (const key of path) {
      let next = t[key] ??= table();
      if (Array.isArray(next)) next = next.at(-1);
      t = isTable(next) ? next : bad();
    }
    return t;
  };

  const assign = (t: Table): void => {
    const path = keys();
    take(/=/y) ?? bad();
    blank();
    const owner = into(t, path.slice(0, -1));
    const key = path.at(-1)!;
    if (key in owner) bad(); // given twice: which of the two counts would be a guess
    owner[key] = value();
  };

  const value = (): unknown => {
    use(1);
    const s = string();
    if (s !== undefined) return s;
    if (take(/\[/y)) {
      const list: unknown[] = [];
      for (;;) {
        anySpace();
        if (take(/\]/y)) return list;
        list.push(value());
        anySpace();
        if (!take(/,/y)) {
          take(/\]/y) ?? bad();
          return list;
        }
      }
    }
    if (take(/\{/y)) {
      const t = table();
      for (;;) {
        anySpace();
        if (take(/\}/y)) return t;
        assign(t);
        anySpace();
        if (!take(/,/y)) {
          take(/\}/y) ?? bad();
          return t;
        }
      }
    }
    return take(/[+-]?[A-Za-z0-9](?:[\w.:+-]| (?=\d))*/y)?.[0] ?? bad();
  };

  const root = table();
  const headers = new Set<Table>();
  let current = root;
  for (;;) {
    anySpace();
    if (at >= text.length) return root;
    if (take(/\[\[/y)) {
      const path = keys();
      take(/\]\]/y) ?? bad();
      const owner = into(root, path.slice(0, -1));
      const list = (owner[path.at(-1)!] ??= []);
      if (!Array.isArray(list)) return bad();
      list.push((current = table()));
      lineEnd();
    } else if (take(/\[/y)) {
      current = into(root, keys());
      if (headers.has(current)) bad();
      headers.add(current);
      take(/\]/y) ?? bad();
      lineEnd();
    } else {
      assign(current);
      lineEnd();
    }
  }
}
