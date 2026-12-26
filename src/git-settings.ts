import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { namesProgram, NOT_READ, realPath } from './git-guard.js';
import { holdChanges, isGone, moduleFolders, noteSettings, read, relink, settingsFiles, settingsIn, slashes, wasRelinked, type Noted, type SettingsFile } from './git-watch.js';
import { networkPath } from './netpath.js';
import { gitSync } from './programs.js';
import { redact } from './store.js';

/**
 * Finds the settings and hooks that changed in a repository while a job ran. A worker that can write to its checkout
 * can often write there too, and what stands there runs as the user, with the next git command in the repository.
 * Only names are given, never values, because settings can hold passwords.
 */

export type GitSettings = {
  /** what is compared while the job runs, and the folders: the git folder that all checkouts share, and that of the job's own */
  noted: Noted;
  /** settings files by the name that a warning gives them */
  files: Map<string, SettingsFile>;
  hookFolders: string[];
  /** hook files, each with a mark of its content */
  hooks: Map<string, string>;
};

const MAX_NAMES = 100;
const MAX_FILES = 1000;
const MAX_HOOK = 5 * 1024 * 1024;

const inside = (dir: string, folder: string) => {
  const rel = path.relative(folder, dir);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/** Marks every file in a hooks folder with its content and rights. */
function readHooks(folder: string, into: Map<string, string>): void {
  const left = [folder];
  while (left.length && into.size < MAX_FILES) {
    const dir = left.pop()!;
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      // no hooks folder
    }
    for (const name of entries) {
      const file = path.join(dir, name);
      try {
        const s = fs.statSync(file);
        if (s.isDirectory()) left.push(file);
        else into.set(file, !s.isFile() || s.size > MAX_HOOK ? `${s.mode} ${s.size} ${s.mtimeMs}` : `${s.mode} ${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`);
      } catch {
        into.set(file, 'not readable');
      }
    }
  }
}

/** Reads the settings and hooks of a repository. `gitDir` is the git folder of a job's checkout. */
export function gitSettings(gitDir: string, folders: string[] = []): GitSettings {
  // by its real name, as for every git command later
  const own = realPath(gitDir);
  const common = path.dirname(path.dirname(own));
  const files = settingsFiles(common);
  const hookFolders = new Set([...folders, path.join(common, 'hooks'), ...moduleFolders(path.join(common, 'modules')).map(([, dir]) => path.join(dir, 'hooks'))]);
  for (const { text } of files.values()) {
    for (const [, set] of (text?.toString('utf8') ?? '').matchAll(/hookspath\s*=\s*([^\r\n]+)/gi)) {
      const named = path.resolve(path.dirname(common), set!.trim().replace(/^"(.*)"$/, '$1').replace(/\\\\/g, '\\'));
      // a folder in the checkout is part of the project, and its changes show there
      if (inside(named, common)) hookFolders.add(named);
    }
  }
  const hooks = new Map<string, string>();
  for (const folder of hookFolders) readHooks(folder, hooks);
  return { noted: noteSettings(common, own, files), files, hookFolders: [...hookFolders], hooks };
}

/** A setting's name without a password in an address, which some names hold. */
export const settingName = (key: string) => redact(key.replace(/\/\/[^/@]*@/g, '//***@'));

/** The address that git makes of one in .gitmodules: one that starts with "./" or "../" counts from the address of the remote. */
export function fullAddress(url: string, from: string): string {
  const seps = process.platform === 'win32' ? ['/', '\\'] : ['/'];
  let left = url;
  let at = seps.includes(from.at(-1)!) ? from.slice(0, -1) : from;
  let join = '/';
  for (let step; (step = /^\.\.?[\\/]/.exec(left)?.[0]); left = left.slice(step.length)) {
    if (step.length === 2) continue;
    const slash = Math.max(...seps.map((s) => at.lastIndexOf(s)));
    const cut = slash < 0 ? at.lastIndexOf(':') : slash;
    // as in "git@host:project"
    if (slash < 0 && cut >= 0) join = ':';
    at = cut < 0 ? '.' : at.slice(0, cut);
  }
  return left === url ? url : `${at}${join}${left}`.replace(/\/$/, '').replace(/^\.\//, '');
}

/** Whether .gitmodules in the job's checkout gives a submodule this address. The remotes are those from before the job. */
function inGitmodules({ noted, files }: GitSettings, checkout: string, name: string, address: string): boolean {
  const file = path.join(checkout, '.gitmodules');
  if (networkPath(file)) return false;
  // a sparse checkout can leave the file out, and git then reads the one in the index
  const text = fs.existsSync(file) ? read(file) : gitSync(['--git-dir', noted.gitDir, 'cat-file', 'blob', ':.gitmodules'], { cwd: noted.gitDir, windowsHide: true }).stdout as Buffer;
  const url = settingsIn(text)?.get(`submodule.${name}.url`)?.at(-1);
  if (url === undefined || url === address) return url === address;
  const remotes = [...files.values()].filter((f) => f.of.has(noted.common)).flatMap((f) => [...(settingsIn(f.text) ?? [])]).filter(([key]) => /^remote\..+\.url$/s.test(key)).flatMap(([, urls]) => urls);
  return remotes.some((from) => fullAddress(url, from) === address);
}

/**
 * Whether git wrote a setting when somebody fetched a submodule in the job's own checkout: where its files are and where
 * it came from. That starts nothing, so it needs no warning. It is held all the same. In the user's own settings git only
 * adds the address that .gitmodules gives the submodule; another one, one that was there, or that of a remote, is what the
 * user fetches from or pushes to.
 */
function gitWrote(before: GitSettings, files: Map<string, SettingsFile>, name: string, key: string, value: string, isNew: boolean): boolean {
  const { common, gitDir } = before.noted;
  const modules = `.git/${slashes(path.relative(common, gitDir))}/modules/`;
  // "ext::<command>" and the like start a program
  const address = /^(remote|submodule)\.(.+)\.url$/.exec(value.includes('::') ? '' : key);
  const checkout = path.dirname(read(path.join(gitDir, 'gitdir'))?.toString('utf8') ?? '');
  if (!name.startsWith(modules)) return isNew && name === '.git/config' && address?.[1] === 'submodule' && settingsIn(files.get(`${modules}${address[2]}/config`)?.text)?.get('remote.origin.url')?.at(-1) === value && inGitmodules(before, checkout, address[2]!, value);
  if (key !== 'core.worktree') return !!address;
  const top = path.resolve(path.dirname(files.get(name)!.file), value);
  // a look at a network folder would log in there
  return !networkPath(top) && !networkPath(checkout) && inside(realPath(top), realPath(checkout));
}

/**
 * The names of the settings and hooks that came, went or changed since `before`, those that can run a program first.
 * Settings that a git of omnitrix would act on are held from here on (see git-guard.ts), so this comes before any
 * other git command after a worker had its turn.
 */
export function settingsChanges(before: GitSettings): string[] {
  const risky: string[] = [];
  const others: string[] = [];
  const { common, gitDir } = before.noted;
  if (relink(before.noted) || wasRelinked(before.noted)) risky.push(`.git/${slashes(path.relative(common, path.join(gitDir, 'commondir')))}`);
  holdChanges(before.noted);
  const now = gitSettings(gitDir, before.hookFolders);
  for (const name of new Set([...before.files.keys(), ...now.files.keys()])) {
    if (name === NOT_READ) {
      risky.push(name);
      continue;
    }
    const [was, is] = [before.files.get(name), now.files.get(name)];
    if ((was?.text ?? Buffer.alloc(0)).equals(is?.text ?? Buffer.alloc(0)) || isGone(name, is)) continue;
    const [old, fresh] = [settingsIn(was?.text), settingsIn(is?.text)];
    if (!old || !fresh) {
      risky.push(`${name} (git cannot read it)`);
      continue;
    }
    for (const key of new Set([...old.keys(), ...fresh.keys()])) {
      const value = fresh.get(key)?.join('\0');
      if (old.get(key)?.join('\0') === value) continue;
      // git copies the settings of a checkout into a new one
      if (!was && [...before.files.values()].some((f) => settingsIn(f.text)?.get(key)?.join('\0') === value)) continue;
      if (value !== undefined && gitWrote(before, now.files, name, key, value, !old.has(key))) continue;
      // git keeps these for the branches omnitrix makes and deletes
      if (/^branch\.omnitrix\//.test(key)) continue;
      (namesProgram(key) ? risky : others).push(`${name}: ${settingName(key)}`);
    }
  }
  for (const file of new Set([...before.hooks.keys(), ...now.hooks.keys()])) {
    if (before.hooks.get(file) !== now.hooks.get(file)) risky.push(`.git/${slashes(path.relative(common, file))}`);
  }
  return [...risky.sort(), ...others.sort()].slice(0, MAX_NAMES);
}

/** Whether a name in a job's record is one of these settings, rather than something else in the shared git folder. */
export const isSetting = (name: string): boolean => name.startsWith('.git/') || name.startsWith('included file ') || name.startsWith(MOVED) || name.startsWith(CHECKOUT);

/** How the name of a submodule with its git folder in an unusual place starts (see movedGitFolders in worktree.ts). */
export const MOVED = 'submodule ';
/** The same for the checkout of the job itself (see movedCheckout there). */
export const CHECKOUT = 'the checkout (';

/** Whether such a name stands for something with which git can start a program: a hook, a file that cannot be read, or a setting that names one. */
export function isRisky(name: string): boolean {
  if (name.startsWith(MOVED) || name.startsWith(CHECKOUT)) return true;
  // the name of the file or of the setting can hold ": " too, so every reading counts
  const keys = name.split(': ').map((_, n, parts) => parts.slice(n).join(': ')).slice(1);
  return !keys.length || keys.some(namesProgram);
}
