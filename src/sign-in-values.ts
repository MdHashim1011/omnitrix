// The tokens in the sign-in files of the accounts, to notice and hide them in what a worker sends back. A worker that
// runs commands can open such a file. The values stay in the memory of this process: never saved, logged or hashed.

/** One reading of an account's sign-in file: its values, and each form that they can have in a text. */
interface Reading {
  values: string;
  forms: string[];
}

/** The last two different readings of each account, the newest first: a task can print what the file held before a renewal. */
const kept = new Map<string, Reading[]>();

// a worker can write such a file, so what it holds may cost little time and hide no ordinary text
const MOST_VALUES = 20;

/** Whether a text is random enough for a token, and no name in code, line of dashes, date or address. */
const looksRandom = (value: string) => new Set(value).size >= 12 && /\d/.test(value) && !/^(\d{4}-\d\d-\d\dT|https?:)/.test(value);

/** The tokens in the text of a sign-in file, by the names of their fields, as each tool gives the file its own shape. */
export function tokensIn(json: string): string[] {
  const found = new Set<string>();
  const look = (value: unknown, name: string): void => {
    if (value && typeof value === 'object') return Object.entries(value).forEach(([key, v]) => look(v, key));
    if (found.size >= MOST_VALUES || typeof value !== 'string' || !/token|key|secret|access|refresh/i.test(name) || !/^\S{20,10000}$/.test(value) || !looksRandom(value)) return;
    found.add(value);
    // the last part of a signed token is what makes it usable; the parts before it say only whose it is
    const signature = /^[\w-]+\.[\w-]+\.([\w-]{20,})$/.exec(value)?.[1];
    if (signature && looksRandom(signature)) found.add(signature);
  };
  try {
    look(JSON.parse(json), '');
  } catch {
    // no JSON, or a file that is being written: nothing to compare with
  }
  return [...found];
}

/** A value as it is, in hexadecimal and in base64. */
function formsOf(value: string): string[] {
  const bytes = Buffer.from(value);
  const hex = bytes.toString('hex');
  // what surrounds it moves the value by up to two bytes, and base64 then spells it in three ways; the characters
  // that also hold bits of what surrounds it are left out
  const base64 = [0, 1, 2].map((by) => Buffer.concat([Buffer.alloc(by), bytes]).toString('base64').slice(by && by + 1, Math.floor(((by + bytes.length) * 8) / 6)));
  return [value, hex, hex.toUpperCase(), ...base64, ...base64.map((b) => b.replace(/\+/g, '-').replace(/\//g, '_'))];
}

/** Remember what an account's sign-in file holds now. A file that holds nothing, as while it is written, changes nothing. */
export function keepSignIn(accountId: string, values: string[]): void {
  const now = values.join('\n');
  const old = kept.get(accountId) ?? [];
  if (!now || old[0]?.values === now) return;
  kept.set(accountId, [{ values: now, forms: [...new Set(values.flatMap(formsOf))] }, ...old].slice(0, 2));
}

export function forgetSignIns(): void {
  kept.clear();
}

/** Whether there is anything to look for. */
export const knowsSignIns = () => kept.size > 0;

// Programs wrap long lines, a JSON string holds the breaks as \n, and PowerShell writes files in UTF-16. Two loops and
// not one around both, which would end in a RangeError on millions of them in a row.
const GAPS = /[\s\0]+|(?:\\[nrt])+/g;

const formsKept = () => new Set([...kept.values()].flatMap((readings) => readings.flatMap((r) => r.forms)));

/** The accounts whose sign-in values are in a text. */
export function signInsIn(text: string): string[] {
  if (!kept.size || !text) return [];
  const whole = text.replace(GAPS, '');
  return [...kept].filter(([, readings]) => readings.some((r) => r.forms.some((form) => whole.includes(form)))).map(([id]) => id);
}

/** The same for several texts, where a program ends and no error may get out; 'not_checked' when they could not be looked through. */
export function lookForSignIns(...texts: string[]): string[] | 'not_checked' | undefined {
  try {
    const ids = [...new Set(texts.flatMap((text) => signInsIn(text)))];
    return ids.length ? ids : undefined;
  } catch {
    return 'not_checked';
  }
}

/** How many characters at the start of a text whose own start was cut off are the rest of one of these values. */
export function restOfValue(text: string, values: Iterable<string>): number {
  const all = [...values];
  // The search of Knuth, Morris and Pratt: each value is walked once. A worker can write values that make a plain search
  // take minutes. `back` says for each length of a matched start which shorter start its end is too.
  const start = text.slice(0, all.reduce((longest, v) => Math.max(longest, v.length), 0));
  const back = new Int32Array(start.length);
  for (let i = 1, n = 0; i < start.length; back[i++] = n) {
    while (n && start[i] !== start[n]) n = back[n - 1]!;
    if (start[i] === start[n]) n++;
  }
  let most = 0;
  for (const value of all) {
    // a value that stands there whole is found elsewhere
    const longest = Math.min(text.length, value.length - 1);
    if (longest < 1) continue;
    let n = 0;
    for (let i = 0; i < value.length; i++) {
      const c = value[i];
      if (n === longest) n = back[n - 1]!;
      while (n && c !== start[n]) n = back[n - 1]!;
      if (c === start[n]) n++;
      // the text is a piece from inside the value
      if (n === text.length) return n;
    }
    // three characters or fewer are a match by chance, and give nothing away
    if (n > 3) most = Math.max(most, n);
  }
  return most;
}

/** Hides the values in a text. `cut` says that its start was cut off, so that it can begin with the rest of a value. */
export function hideSignIns(text: string, cut = false): string {
  if (!kept.size || (!cut && !signInsIn(text).length)) return text;
  const whole = text.replace(GAPS, '');
  const found: [from: number, to: number][] = [];
  const rest = cut ? restOfValue(whole, formsKept()) : 0;
  if (rest) found.push([0, rest]);
  for (const form of formsKept()) {
    for (let at = whole.indexOf(form); at >= 0; at = whole.indexOf(form, at + form.length)) found.push([at, at + form.length]);
  }
  found.sort(([a], [b]) => a - b);
  // from a place in the text without its gaps to the one in the text; asked in rising order, so one walk is enough
  const gaps = text.matchAll(GAPS);
  let gap = gaps.next();
  let before = 0;
  const inText = (at: number) => {
    for (; !gap.done && gap.value.index - before <= at; gap = gaps.next()) before += gap.value[0].length;
    return at + before;
  };
  let out = '';
  let shown = 0;
  for (let n = 0; n < found.length; ) {
    const [from, end] = found[n]!;
    let to = end;
    // a token holds its signature, so one place can be found twice
    for (n++; n < found.length && found[n]![0] < to; n++) to = Math.max(to, found[n]![1]);
    out += `${text.slice(shown, inText(from))}***`;
    shown = inText(to - 1) + 1;
  }
  return out + text.slice(shown);
}

/**
 * Hides the values in the names that a worker chose, wherever they stand in a part of a job's record. Each text by
 * itself: a value can hold the quotes and brackets that stand between them.
 */
export const hideInNames = <T>(part: T): T => (kept.size ? (JSON.parse(JSON.stringify(part), (_key, v: unknown) => (typeof v === 'string' ? hideSignIns(v) : v)) as T) : part);

/** What to do after a worker opened a sign-in file. The model that worked on the task has read the text by then. */
export const signInNote = (found: string[] | 'not_checked') =>
  found === 'not_checked'
    ? 'omnitrix could not look for sign-in values in what the worker printed'
    : `the worker, or a test of the job, read the sign-in of ${found.join(', ')}. omnitrix hides it in the answer, but the worker's provider can have received it: tell the user to sign out and in again there`;
