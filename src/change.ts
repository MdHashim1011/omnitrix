// The change of a finished code job, for its result. Claude opened every change itself, in one to five more requests,
// and each request reads its whole conversation again.
import { isLockfile } from './lockfile.js';
import { redact, sayName } from './store.js';

/** One file of a commit as git prints it: from "diff --git" up to the next file, twice that where its kind changed. */
export interface FileChange { name: string; patch: string }

/** Room for the changes in one answer, in characters as they are sent, so with each line break as two. */
export const DIFF_CHARS = 38_000;

/** Room for what omnitrix says before the changes, in one answer: with less room it names fewer files, then only counts them. */
const SAID_CHARS = 4_000;
const NAMES = [20, 5, 0];
/** After this many files that do not fit, the larger ones are not looked at: each look at a text costs time. */
const MAX_MISSES = 20;
const PRIVATE_KEY = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY( BLOCK)?-----/;
// an edit inside a key shows lines of it without the first or the last one
const KEY_LINES = /(?:^[ +-][ \t]{0,40}["'`]?[A-Za-z0-9+/]{60,76}={0,2}(?:\\r)?(?:\\n)?["'`]?[ \t]?[+,;]?\r?(?:\n|$)){3}/m;
// a build writes these; a folder such as build/ or vendor/ can hold code that people write
const BUILT = /(^|\/)(node_modules|dist)\/|\.min\.(js|css|mjs)$|\.(js|css|mjs)\.map$|\.snap$/i;
const SAYS_BUILT = /^\+.*(@generated\b|\bcode generated\b.*\bdo not edit\b)/i;
// what breaks, hides or reverses text; the sign that makes an emoji coloured is in many documents and hides nothing
const HIDING = /(?![\n\t\ufe0f])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu;

const sizeOf = (text: string) => JSON.stringify(text).length - 2;

/** The lines of git's own head of a file that say something; a name with a line break in it is quoted there. */
function shortHead(head: string[]): string[] {
  const named = head.some((l) => l.startsWith('+++ ') || l.startsWith('rename to '));
  // the kind of a link that was a link before stands in the index line alone
  const link = head.some((l) => /^index .* 120000$/.test(l)) ? ['mode 120000'] : [];
  return [...link, ...head.filter((l) => !/^(index|similarity index) /.test(l) && !(named && (l.startsWith('diff --git ') || l === 'new file mode 100644')))];
}

/** Why a file is only named, or undefined. */
function onlyNamed({ name, patch }: FileChange): string | undefined {
  if (isLockfile(name)) return 'lockfile';
  const lines = patch.split('\n', 20);
  const body = lines.findIndex((l) => l.startsWith('@@ '));
  if (lines.slice(0, body < 0 ? undefined : body).some((l) => l.startsWith('Binary files '))) return 'binary';
  if (BUILT.test(name) || (body >= 0 && lines.slice(body).some((l) => SAYS_BUILT.test(l.slice(0, 300))))) return 'generated';
  if (PRIVATE_KEY.test(patch)) return 'private key';
  return KEY_LINES.test(patch) ? 'perhaps a private key' : undefined;
}

/** A file's change as Claude gets it, and in which ways that is not the text of the branch. */
function shown(patch: string): { text: string; noCr: boolean; keys: boolean; marks: boolean; bytes: boolean } {
  const out: string[] = [];
  let noCr = false;
  // a file whose kind changed is one deleted and one added
  for (const part of patch.split(/\n(?=diff --git )/)) {
    const lines = part.split('\n');
    const at = lines.findIndex((l) => l.startsWith('@@ '));
    const head = shortHead(at < 0 ? lines : lines.slice(0, at));
    let body = at < 0 ? [] : lines.slice(at);
    // in a file with CRLF line ends a sign at the end of each line would say nothing; one in some lines is a finding
    const text = body.filter((l, i) => !/^(@@ |\\)/.test(l) && !body[i + 1]?.startsWith('\\'));
    if (text.length && text.every((l) => l.endsWith('\r'))) {
      noCr = true;
      body = body.map((l) => l.replace(/\r$/, ''));
    }
    out.push(...head, ...body);
  }
  const plain = out.join('\n');
  const safe = redact(plain);
  const text = safe.replace(HIDING, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
  return { text, noCr, keys: safe !== plain, marks: text !== safe, bytes: text.includes('\ufffd') };
}

/**
 * The changes of these jobs as text, whole files only. The smallest files come first into the room that all of them
 * share, so that most files are shown; each other file is named with its size or the reason. What omnitrix says stands
 * before the first line of the diff, where no line of a file can stand.
 */
export function showChanges(jobs: Map<string, FileChange[]>, room = DIFF_CHARS): Map<string, string> {
  const why = new Map<FileChange, string>();
  const views = new Map<FileChange, ReturnType<typeof shown>>();
  const open: FileChange[] = [];
  for (const file of [...jobs.values()].flat()) {
    const reason = onlyNamed(file);
    if (reason) why.set(file, reason);
    else open.push(file);
  }
  let misses = 0;
  for (const file of open.sort((a, b) => a.patch.length - b.patch.length)) {
    // the head that is left out makes a file at most this much smaller; a larger one need not be read
    const view = misses >= MAX_MISSES || file.patch.length - 2000 > room ? undefined : shown(file.patch);
    // with the line break between two files
    const size = view ? sizeOf(view.text) + (views.size ? 2 : 0) : Infinity;
    if (size > room) {
      misses++;
      why.set(file, `${file.patch.length.toLocaleString('en-US')} characters`);
      continue;
    }
    room -= size;
    views.set(file, view!);
  }
  // a key can stand in a name too
  const saidOf = (list: FileChange[], max: number) => [
    ['not shown', list.filter((f) => why.has(f)), (f: FileChange) => ` (${why.get(f)})`] as const,
    ...([
      ['keys hidden as ***, so not the text of the branch', 'keys'],
      ['hidden characters written as \\u{...}', 'marks'],
      ['bytes that are not UTF-8 shown as \ufffd', 'bytes'],
      ['shown without the CR at the end of each line', 'noCr'],
    ] as const).map(([what, key]) => [what, list.filter((f) => views.get(f)?.[key]), () => ''] as const),
  ].filter(([, files]) => files.length).map(([what, files, more]) => {
    const named = files.slice(0, max).map((f) => redact(sayName(f.name)) + more(f)).join(', ');
    const rest = files.length - max;
    return `${what}: ${!max ? `${files.length} file${files.length === 1 ? '' : 's'}` : rest > 0 ? `${named} and ${rest} more` : named}`;
  }).join('\n');
  let said = new Map<string, string>();
  for (const max of NAMES) {
    said = new Map([...jobs].map(([id, list]) => [id, saidOf(list, max)]));
    if ([...said.values()].reduce((n, s) => n + sizeOf(s), 0) <= SAID_CHARS) break;
  }
  return new Map([...jobs].flatMap(([id, list]): [string, string][] => {
    const text = [said.get(id)!, list.flatMap((f) => views.get(f)?.text ?? []).join('\n')].filter(Boolean).join('\n\n');
    return text ? [[id, text]] : [];
  }));
}
