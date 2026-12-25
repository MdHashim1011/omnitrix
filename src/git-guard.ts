import fs from 'node:fs';
import path from 'node:path';
import { homeDir, readJson, writeJson } from './store.js';

/**
 * What keeps git from starting a program that a worker named. The settings of a repository are one file for all its
 * checkouts, and git runs what they say: hooks, filters, merge drivers, signing programs. No git that omnitrix starts
 * runs a hook or a file monitor. A setting that changed while a job ran is held: omnitrix goes on with the value
 * from before until the user allows the new one. The files in the repository are never changed.
 */

/** The hooks that git can start in the commands omnitrix uses. Newer versions of git also read hooks from settings. */
const HOOKS = ['reference-transaction', 'post-index-change', 'post-checkout', 'pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-rebase', 'post-rewrite', 'pre-merge-commit', 'post-merge', 'pre-auto-gc', 'pre-applypatch', 'applypatch-msg', 'post-applypatch'];

const OF_FILTER = /^filter\.(.+)\.(clean|smudge|process|required)$/s;
const OF_MERGE = /^merge\.(.+)\.driver$/s;
const OF_HOOK = /^hook\.(.+)\.[^.]+$/s;
const OF_SIGNING = /^(gpg\.|commit\.gpgsign$|tag\.gpgsign$|log\.showsignature$)/;
const OF_LFS = /^lfs\./;
const OF_NETWORK = /^(core\.(sshcommand|gitproxy|askpass)$|(credential|remote|url|https?|protocol)\.|extensions\.partialclone$)/;

/** Whether a git command of omnitrix could start a program, or reach a server, because of this setting. */
export const canRun = (key: string): boolean => [OF_FILTER, OF_MERGE, OF_HOOK, OF_SIGNING, OF_LFS, OF_NETWORK].some((r) => r.test(key));

/** Whether the value from before is needed later. The others can hold a password, so theirs is never saved. */
export const keepsValue = (key: string): boolean => OF_FILTER.test(key) || OF_MERGE.test(key);

/** The settings held for one repository, each with the value omnitrix uses in its place, and the submodules with changed settings. */
export type HeldSettings = { keys: Record<string, string | null>; modules: string[] };
type HeldFile = Record<string, HeldSettings>;

const heldFile = () => path.join(homeDir(), 'held-git-settings.json');
const readHeld = (): HeldFile => (fs.existsSync(heldFile()) ? readJson<HeldFile>(heldFile(), {}) : {});

/** One name for a folder, however it is spelled. */
function sameName(dir: string): string {
  let real = path.resolve(dir);
  try {
    real = fs.realpathSync.native(real);
  } catch {
    // gone; its name as given
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export const heldSettings = (common: string): HeldSettings | undefined => readHeld()[sameName(common)];

/** Saves what is held for a repository; nothing left to hold removes it. */
export function saveHeld(common: string, held: HeldSettings | undefined): void {
  const all = readHeld();
  const name = sameName(common);
  if (held && (Object.keys(held.keys).length || held.modules.length)) all[name] = held;
  else if (all[name]) delete all[name];
  else return;
  writeJson(heldFile(), all, 0o600);
}

/** The git folder that all checkouts of a repository share, found from a folder in one of them, or from its git folder. */
export function sharedFolder(from: string, gitDir?: string): string | undefined {
  let dir = gitDir;
  for (let at = path.resolve(from); !dir; at = path.dirname(at)) {
    const dot = path.join(at, '.git');
    const s = fs.statSync(dot, { throwIfNoEntry: false });
    if (s?.isDirectory()) dir = dot;
    else if (s) dir = path.resolve(at, /^gitdir: ([^\r\n]+)/.exec(fs.readFileSync(dot, 'utf8'))?.[1] ?? '.git');
    else if (fs.existsSync(path.join(at, 'HEAD')) && fs.existsSync(path.join(at, 'objects'))) dir = at;
    else if (path.dirname(at) === at) return undefined;
  }
  try {
    return path.resolve(dir, fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim());
  } catch {
    return dir;
  }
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
  const at = args.indexOf('--git-dir');
  const gitDir = at < 0 ? undefined : args[at + 1];
  if (gitDir) ownRepository(gitDir);
  const all = readHeld();
  if (Object.keys(all).length) {
    const common = sharedFolder(cwd ?? process.cwd(), gitDir);
    const held = common && all[sameName(common)];
    if (held) {
      set.push(...without(held));
      // a name that is no protocol, so none is allowed
      if (Object.keys(held.keys).some((k) => OF_NETWORK.test(k))) Object.assign(env, { GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1' });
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
