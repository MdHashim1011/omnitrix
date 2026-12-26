import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { compareRunning } from './git-watch.js';
import { networkPath } from './netpath.js';
import { oddFile, readStart } from './plain-file.js';
import { homeDir, readJson, withLock, writeJson } from './store.js';

/**
 * What keeps git from starting a program that a worker named. The settings of a repository are one file for all its
 * checkouts, and git runs what they say: hooks, filters, merge drivers, signing programs. No git that omnitrix starts
 * runs a hook or a file monitor. A setting that changed while a job ran is held: omnitrix goes on with the value
 * from before until the user allows the new one. The files in the repository are never changed.
 */

/** The hooks that git can start in the commands omnitrix uses. Newer versions of git also read hooks from settings. */
const HOOKS = ['reference-transaction', 'post-index-change', 'post-checkout', 'pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-rebase', 'post-rewrite', 'pre-merge-commit', 'post-merge', 'pre-auto-gc', 'pre-applypatch', 'applypatch-msg', 'post-applypatch'];

// a name in the middle can be empty: git takes [filter ""] too, for files with "filter=" in their attributes
const OF_FILTER = /^filter\.(.*)\.(clean|smudge|process|required)$/s;
const OF_MERGE = /^merge\.(.*)\.driver$/s;
const OF_HOOK = /^hook\.(.*)\.[^.]+$/s;
const OF_SIGNING = /^(gpg\.|commit\.gpgsign$|tag\.gpgsign$|log\.showsignature$)/;
// Git LFS writes other settings itself, such as lfs.<address>.access after a sign-in; only these name a program
const OF_LFS = /^lfs\.(customtransfer\..*\.(path|args)|extension\..*\.(clean|smudge)|(.*\.)?standalonetransferagent)$/s;
const OF_SIGN_IN = /^(core\.(sshcommand|askpass)$|credential\.)/;
const OF_NETWORK = /^(core\.(sshcommand|gitproxy|askpass)$|(credential|url|https?|protocol)\.|remote\..*\.(url|pushurl|vcs|uploadpack|receivepack|promisor|partialclonefilter|proxy|proxyauthmethod)$|extensions\.partialclone$)/;

/** Whether a git command of omnitrix could start a program, or reach a server, because of this setting. */
export const canRun = (key: string): boolean => [OF_FILTER, OF_MERGE, OF_HOOK, OF_SIGNING, OF_LFS, OF_NETWORK].some((r) => r.test(key));

/** Settings with which git, or a program of its own such as `git mergetool` or `git send-email`, starts another program. */
const NAMES_PROGRAM = [
  OF_FILTER, OF_MERGE, OF_HOOK, OF_LFS,
  /^(alias|annex|browser|guitool|include|includeif|instaweb|man|pager|protocol|sendemail|url)\./,
  /^core\.(alternaterefscommand|askpass|attributesfile|editor|fsmonitor|gitproxy|hookspath|pager|sshcommand|worktree)$/,
  /^(credential\.(.*\.)?helper|gpg\.(.*\.)?(program|defaultkeycommand)|diff\.(external|.*\.(command|textconv))|(diff|merge)tool\..*\.(cmd|path)|remote\..*\.(url|pushurl|vcs|uploadpack|receivepack|annex-.*)|submodule\..*\.(update|url)|tar\..*\.command|trailer\..*\.(cmd|command))$/s,
  /^(gc\.recentobjectshook|help\.browser|imap\.tunnel|init\.templatedir|interactive\.difffilter|sequence\.editor|uploadpack\.packobjectshook|web\.browser)$/,
];
/** Whether any git command, also one of the user, can start a program that this setting names or leads to. */
export const namesProgram = (key: string): boolean => NAMES_PROGRAM.some((r) => r.test(key));

/** Whether the value from before is needed later. The others can hold a password, so theirs is never saved. */
export const keepsValue = (key: string): boolean => OF_FILTER.test(key) || OF_MERGE.test(key);

/**
 * The settings held for one repository, each with the value omnitrix uses in its place, and the submodules with changed
 * settings. `allowed` has marks of the values that the user allowed, `seen` of those that `git-settings` has listed, and `restored` says that the list was taken away.
 */
export type HeldSettings = { keys: Record<string, string | null>; modules: string[]; salt?: string; allowed?: string[]; seen?: string[]; restored?: boolean };
type HeldFile = Record<string, HeldSettings>;

/**
 * Held, and named, in place of settings that omnitrix did not get to, since it reads only so many. As long as it is held,
 * no git starts in the repository or its submodules.
 */
export const NOT_READ = '.git/config (not all settings could be read)';
export const WHY_NOT_READ = `not all settings of the repository could be read: it has more settings files or submodules than omnitrix looks at, or one with too much in it, so omnitrix starts no git there. Take out what does not belong in .git, then run "omnitrix git-settings" and "omnitrix git-settings --allow" there`;

/** A mark of some text that does not show the text. */
export const markOf = (salt: string, ...parts: (string | Buffer)[]): string => {
  const hash = createHash('sha256').update(salt);
  for (const part of parts) hash.update(`\0${part.length}\0`).update(part);
  return hash.digest('base64url');
};

const heldFile = () => path.join(homeDir(), 'held-git-settings.json');
/** What this process knows to be held, by the file it is in. Only `git-settings --allow` ends a hold, so it is put back when it goes in another way. */
const known = new Map<string, HeldFile>();

/**
 * An entry as it is in the file, where anything can be wrong. What can be read stays held, a setting without a usable
 * value has none, and the marks of a damaged entry do not count, so that nothing in it is taken as allowed or seen.
 */
function readEntry(h: unknown): HeldSettings | undefined {
  if (!h || typeof h !== 'object' || Array.isArray(h)) return undefined;
  const { keys, modules, salt, allowed, seen, restored } = h as Record<keyof HeldSettings, unknown>;
  const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((t) => typeof t === 'string');
  const values = keys && typeof keys === 'object' && !Array.isArray(keys) ? Object.entries(keys) : undefined;
  const usable = (v: unknown): v is string | null => v === null || typeof v === 'string';
  const entry: HeldSettings = {
    keys: Object.fromEntries((values ?? []).map(([key, v]) => [key, usable(v) ? v : null])),
    modules: Array.isArray(modules) ? modules.filter((m) => typeof m === 'string') : [],
    ...(restored === true && { restored }),
  };
  const whole = values?.every(([, v]) => usable(v)) && texts(modules) && (allowed === undefined || texts(allowed)) && (seen === undefined || texts(seen));
  return whole && salt && typeof salt === 'string' ? { ...entry, salt, ...(allowed && { allowed }), ...(seen && { seen }) } : entry;
}

function readHeld(): HeldFile {
  const file = heldFile();
  const all: HeldFile = {};
  const disk = fs.existsSync(file) ? readJson<HeldFile>(file, {}) : {};
  for (const [name, h] of Object.entries(disk ?? {})) {
    const entry = readEntry(h);
    if (entry) all[name] = entry;
  }
  let lost = false;
  for (const [name, h] of Object.entries(known.get(file) ?? {})) {
    const now = all[name];
    // an entry that the user allowed has another list of allowed values
    if ((now?.allowed?.length ?? 0) > (h.allowed?.length ?? 0)) continue;
    if (now && Object.keys(h.keys).every((k) => k in now.keys) && h.modules.every((m) => now.modules.includes(m))) continue;
    if (!now && !Object.keys(h.keys).length && !h.modules.length) continue;
    all[name] = { ...h, keys: { ...now?.keys, ...h.keys }, modules: [...new Set([...(now?.modules ?? []), ...h.modules])], restored: true };
    lost = true;
  }
  known.set(file, all);
  if (lost) save(all);
  return all;
}

function save(all: HeldFile): void {
  known.set(heldFile(), all);
  try {
    writeJson(heldFile(), all, 0o600);
  } catch {
    // this process still knows it
  }
}

/** Where a folder really is, without links and short names. */
export function realPath(dir: string): string {
  const full = path.resolve(dir);
  try {
    return fs.realpathSync.native(full);
  } catch {
    // gone; its name as given
    return full;
  }
}

/** One name for a folder, however it is spelled. */
export function sameName(dir: string): string {
  const real = realPath(dir);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

const anyHeld = (h: HeldSettings | undefined) => !!h && (Object.keys(h.keys).length > 0 || h.modules.length > 0);
export const heldSettings = (common: string): HeldSettings | undefined => {
  const held = readHeld()[sameName(common)];
  return anyHeld(held) ? held : undefined;
};

/** Why no git starts for the repository of a folder, or undefined when git can. */
export function notRead(dir: string, gitDir?: string, all = readHeld()): string | undefined {
  const outer = Object.keys(all).filter((name) => NOT_READ in all[name]!.keys);
  const common = outer.length ? sharedFolder(dir, gitDir) : undefined;
  const name = common && sameName(common);
  return name && outer.some((o) => name === o || name.startsWith(o + path.sep)) ? WHY_NOT_READ : undefined;
}

/** Changes what is held for a repository, whatever another process does with the list meanwhile. */
function change(common: string, to: (old: HeldSettings) => HeldSettings): void {
  const run = () => {
    const all = { ...readHeld() };
    all[sameName(common)] = to(all[sameName(common)] ?? { keys: {}, modules: [] });
    save(all);
  };
  try {
    fs.mkdirSync(homeDir(), { recursive: true });
    withLock(heldFile(), run);
  } catch {
    // a lock that somebody keeps must not let a changed setting through
    run();
  }
}

/** Held settings with their values, and the settings files of held submodules. */
export type AsTheyAre = [string, ...(string | Buffer)[]][];

/** Holds more settings of a repository, each with the value to use in its place. */
export function hold(common: string, keys: Record<string, string | null>, modules: string[]): void {
  change(common, (old) => ({ ...old, keys: { ...keys, ...old.keys }, modules: [...new Set([...old.modules, ...modules])] }));
}

/** Notes that the user was shown these settings, so that --allow takes them as they are now. */
export function showHeld(common: string, now: AsTheyAre): void {
  change(common, (old) => {
    const salt = old.salt ?? randomUUID();
    return { ...old, salt, seen: now.map((n) => markOf(salt, ...n)) };
  });
}

/** The names of what no list has shown to the user as it is now. */
export function notSeen({ salt, seen }: HeldSettings, now: AsTheyAre): string[] {
  return now.filter((n) => !salt || !seen?.includes(markOf(salt, ...n))).map(([name]) => name);
}

/** Ends the hold of these settings. A job that still runs does not make omnitrix hold them again as long as they stay as they are in `now`. */
export function allowHeld(common: string, now: AsTheyAre, held?: HeldSettings): void {
  change(common, (old) => {
    const salt = old.salt ?? randomUUID();
    // what another process has held in this very moment stays
    const keys = Object.fromEntries(Object.entries(old.keys).filter(([key]) => held && !(key in held.keys)));
    return { keys, modules: old.modules.filter((m) => held && !held.modules.includes(m)), salt, allowed: [...(old.allowed ?? []), ...now.map((n) => markOf(salt, ...n)), markOf(randomUUID())] };
  });
}

export function isAllowed(common: string, ...setting: (string | Buffer)[]): boolean {
  const { salt, allowed } = readHeld()[sameName(common)] ?? {};
  return !!salt && !!allowed?.includes(markOf(salt, ...setting));
}

/** Every repository in which something is held. */
export const allHeld = (): [string, HeldSettings][] => Object.entries(readHeld()).filter(([, h]) => anyHeld(h));

/**
 * Whether git takes a folder for the git folder of a repository. It passes over one that lacks any of this, and goes on
 * up. One with a pipe or the like in it counts, so that its settings are looked at; no git starts there (see sharedFolder).
 */
export function isGitFolder(dir: string): boolean {
  try {
    const head = path.join(dir, 'HEAD');
    const link = path.join(dir, 'commondir');
    if (oddFile(head) || oddFile(link)) return true;
    if (!(fs.lstatSync(head).isSymbolicLink() ? /^refs\//.test(fs.readlinkSync(head)) : /^(ref:\s*refs\/|[0-9a-f]{40})/i.test(readStart(head).toString('latin1')))) return false;
    const common = fs.existsSync(link) ? path.resolve(dir, readStart(link).toString('utf8').trim()) : dir;
    if (networkPath(common)) return true;
    for (const name of ['objects', 'refs']) fs.accessSync(path.join(common, name), fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The git folder that all checkouts of a repository share, found from a folder in one of them, or from its git folder. Git goes up from where a folder really is, so a link to a folder in a repository counts as that folder. Throws when a file on the way is a pipe or the like, or leads to a network folder: git would wait for it, or log in there, so none is started. */
export function sharedFolder(from: string, gitDir?: string): string | undefined {
  if (!gitDir) mustBeNear(from);
  let dir = gitDir;
  for (let at = dir ? '' : realPath(from); !dir; at = path.dirname(at)) {
    const dot = path.join(at, '.git');
    mustBePlain(dot);
    const s = fs.statSync(dot, { throwIfNoEntry: false });
    if (s?.isFile()) dir = path.resolve(at, /^gitdir: ([^\r\n]+)/.exec(readStart(dot).toString('utf8'))?.[1] ?? '.git');
    else if (s && isGitFolder(dot)) dir = dot;
    else if (isGitFolder(at)) dir = at;
    else if (path.dirname(at) === at) return undefined;
  }
  mustBeNear(dir);
  dir = realPath(dir);
  const link = path.join(dir, 'commondir');
  for (const file of [path.join(dir, 'HEAD'), link]) mustBePlain(file);
  let common: string;
  try {
    common = path.resolve(dir, readStart(link).toString('utf8').trim());
  } catch {
    return dir;
  }
  mustBeNear(common);
  return realPath(common);
}

function mustBePlain(file: string): void {
  if (oddFile(file)) throw new Error(`${file} is not an ordinary file`);
}

function mustBeNear(dir: string): void {
  if (networkPath(dir)) throw new Error('omnitrix does not look into a network folder');
}

/**
 * The filters that do not run because of a held setting although the settings now name them. `get` gives the value of a
 * setting. What a filter was before the change counts: one that already had a program goes on with it.
 */
export function filtersOff({ keys }: HeldSettings, get: (key: string) => string | undefined): string[] {
  const off = new Set<string>();
  for (const [key, before] of Object.entries(keys)) {
    if (OF_LFS.test(key)) off.add('lfs');
    const filter = OF_FILTER.exec(key);
    if (!filter || before !== null || !get(key)) continue;
    const process = `filter.${filter[1]}.process`;
    // git takes an empty "process" for one that is there, and then starts no "clean" either
    if (filter[2] === 'process' || (filter[2] === 'clean' && !(process in keys ? keys[process] : get(process)))) off.add(filter[1]!);
  }
  return [...off];
}

/** Settings that put the held ones out of use, each with its value. */
function without({ keys, modules }: HeldSettings): [string, string][] {
  const out: [string, string][] = [];
  for (const [key, before] of Object.entries(keys)) {
    const filter = OF_FILTER.exec(key);
    const hook = OF_HOOK.exec(key);
    if (filter) out.push([key, before ?? (filter[2] === 'required' ? 'false' : '')]);
    // a driver that fails leaves a conflict, so the user decides
    else if (OF_MERGE.test(key)) out.push([key, before ?? 'exit 1']);
    else if (hook) out.push([`hook.${hook[1]}.enabled`, 'false']);
    else if (OF_SIGNING.test(key)) out.push(['commit.gpgsign', 'false'], ['log.showsignature', 'false']);
  }
  // Git LFS reads settings of its own, some of which name programs, so it is not started at all
  if (Object.keys(keys).some((key) => OF_LFS.test(key))) out.push(['filter.lfs.clean', ''], ['filter.lfs.smudge', ''], ['filter.lfs.process', ''], ['filter.lfs.required', 'false']);
  // Git LFS asks for a sign-in itself, and for that git starts these; an empty helper takes back all that are named
  if (Object.keys(keys).some((key) => OF_SIGN_IN.test(key))) out.push(['credential.helper', ''], ['core.askpass', '']);
  // git looks for edits in a submodule with a git of its own, which reads the settings of the submodule
  if (modules.length) out.push(['diff.ignoresubmodules', 'dirty'], ...modules.map((m): [string, string] => [`submodule.${m}.ignore`, 'dirty']));
  return out;
}

/**
 * Git finds the settings of a checkout through a file named commondir in its git folder. When a worker made it name
 * another repository, and omnitrix could not put it right, git would follow the settings there, which nobody compared.
 */
function ownRepository(gitDir: string): void {
  const own = path.resolve(gitDir);
  if (path.basename(path.dirname(own)) !== 'worktrees' || !fs.existsSync(path.join(own, 'commondir'))) return;
  if (sameName(sharedFolder(own, own)!) !== sameName(path.dirname(path.dirname(own)))) throw new Error('the git folder of this checkout names another repository');
}

/**
 * The variables that keep a git command in `cwd` from starting what a worker named. They count as `-c` does, but come
 * before it, and take names with "=" in them. `args` are the arguments of the command, for the git folder they name.
 */
export function guardEnv(args: string[], cwd: string | undefined): Record<string, string> {
  const set: [string, string][] = [['core.fsmonitor', 'false'], ['core.hooksPath', emptyHooks()], ...HOOKS.map((h): [string, string] => [`hook.${h}.enabled`, 'false'])];
  const env: Record<string, string> = {};
  // it also puts right a checkout that names another repository, where it can
  compareRunning(args, cwd);
  const at = args.indexOf('--git-dir');
  const gitDir = at < 0 ? undefined : args[at + 1];
  if (gitDir) ownRepository(gitDir);
  const all = readHeld();
  const why = notRead(cwd ?? process.cwd(), gitDir, all);
  if (why) throw new Error(why);
  if (Object.keys(all).length) {
    const common = sharedFolder(cwd ?? process.cwd(), gitDir);
    const held = common && all[sameName(common)];
    if (held) {
      set.push(...without(held));
      // a name that is no protocol, so none is allowed
      if (Object.keys(held.keys).some((k) => OF_NETWORK.test(k))) Object.assign(env, { GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1' });
      if (Object.keys(held.keys).some((k) => OF_SIGN_IN.test(k))) Object.assign(env, { GIT_SSH_COMMAND: 'false', GIT_ASKPASS: '', GIT_TERMINAL_PROMPT: '0' });
    }
  }
  set.forEach(([key, value], n) => Object.assign(env, { [`GIT_CONFIG_KEY_${n}`]: key, [`GIT_CONFIG_VALUE_${n}`]: value }));
  return { ...env, GIT_CONFIG_COUNT: String(set.length) };
}

/**
 * The empty folder git is pointed at for hooks. It lives in omnitrix's own folder, not beside the checkouts,
 * where a worker could reach it as "../" and plant a post-commit hook that omnitrix would then run as the user.
 * It is checked before every use and made empty again if anything was put in it or put in its place.
 */
export function emptyHooks(): string {
  const dir = path.join(homeDir(), 'no-hooks');
  let fine = false;
  try {
    fine = fs.lstatSync(dir).isDirectory() && fs.readdirSync(dir).length === 0;
  } catch {
    // not there yet
  }
  if (!fine) {
    // rmSync removes a link itself, never what it points to
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    // mkdir accepts a link someone put back in the moment between
    if (!fs.lstatSync(dir).isDirectory() || fs.readdirSync(dir).length) throw new Error(`omnitrix could not make an empty folder for git hooks at ${dir}`);
  }
  return dir;
}
