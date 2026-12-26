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

// Programs wrap long lines, a JSON string holds the breaks as \n, and PowerShell writes files in UTF-16.
const GAPS = /(?:[\s\0]|\\[nrt])+/g;

/** The accounts whose sign-in values are in a text. */
export function signInsIn(text: string): string[] {
  if (!kept.size || !text) return [];
  const whole = text.replace(GAPS, '');
  return [...kept].filter(([, readings]) => readings.some((r) => r.forms.some((form) => whole.includes(form)))).map(([id]) => id);
}

export function hideSignIns(text: string): string {
  if (!signInsIn(text).length) return text;
  // the text without its gaps, where each piece of it begins there, and how much was left out before that piece
  let whole = '';
  const pieces: [begin: number, before: number][] = [[0, 0]];
  let last = 0;
  for (const gap of text.matchAll(GAPS)) {
    whole += text.slice(last, gap.index);
    last = gap.index + gap[0].length;
    pieces.push([whole.length, last - whole.length]);
  }
  whole += text.slice(last);
  const found: [from: number, to: number][] = [];
  for (const form of new Set([...kept.values()].flatMap((readings) => readings.flatMap((r) => r.forms)))) {
    for (let at = whole.indexOf(form); at >= 0; at = whole.indexOf(form, at + form.length)) found.push([at, at + form.length]);
  }
  found.sort(([a], [b]) => a - b);
  let piece = 0;
  const inText = (at: number) => {
    while (piece + 1 < pieces.length && pieces[piece + 1]![0] <= at) piece++;
    return at + pieces[piece]![1];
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

/** What to do after a worker opened a sign-in file. The model that worked on the task has read the text by then. */
export const signInNote = (ids: string[]) => `the worker read the sign-in of ${ids.join(', ')}. omnitrix hides it in the answer, but the worker's provider can have received it: tell the user to sign out and in again there`;
