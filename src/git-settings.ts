import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canRun, heldSettings, keepsValue, saveHeld, type HeldSettings } from './git-guard.js';
import { gitSync } from './programs.js';
import { homeDir, redact } from './store.js';

/**
 * Finds the settings and hooks that changed in a repository while a job ran. A worker that can write to its checkout
 * can often write there too, and what stands there runs as the user, with the next git command in the repository.
 * Only names are given, never values, because settings can hold passwords.
 */

type SettingsFile = { text: Buffer | undefined; file: string; module?: string };
export type GitSettings = {
  /** the git folder that all checkouts share, and the one of the job's own checkout */
  common: string;
  gitDir: string;
  /** what the checkout's git folder says about where the shared one is */
  commonDir: string | undefined;
  /** settings files by the name that a warning gives them */
  files: Map<string, SettingsFile>;
  hookFolders: string[];
  /** hook files, each with a mark of its content */
  hooks: Map<string, string>;
};

const MAX_NAMES = 100;
const MAX_FILES = 1000;
const MAX_HOOK = 5 * 1024 * 1024;

const read = (file: string): Buffer | undefined => {
  try {
    return fs.readFileSync(file);
  } catch {
    return undefined;
  }
};
const inside = (dir: string, folder: string) => {
  const rel = path.relative(folder, dir);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};
const slashes = (file: string) => file.split(path.sep).join('/');

/** The settings in a text, as git reads them, or undefined when git cannot. It starts a git, which runs nothing. */
function settingsIn(text: Buffer | undefined): Map<string, string[]> | undefined {
  const found = new Map<string, string[]>();
  if (!text?.length) return found;
  // away from any repository, whose own settings git would read first and might not be able to
  const cwd = fs.existsSync(homeDir()) ? homeDir() : os.tmpdir();
  return entriesOf(gitSync(['config', '--file', '-', '--list', '-z', '--no-includes'], { cwd, input: text, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }), found);
}

function entriesOf(r: { status: number | null; error?: Error; stdout: string }, found = new Map<string, string[]>()): Map<string, string[]> | undefined {
  if (r.status !== 0 || r.error) return undefined;
  for (const entry of r.stdout.split('\0').filter(Boolean)) {
    const end = entry.indexOf('\n');
    const key = end < 0 ? entry : entry.slice(0, end);
    // a name without a value counts as true
    found.set(key, [...(found.get(key) ?? []), end < 0 ? 'true' : entry.slice(end + 1)]);
  }
  return found;
}

/** The git folders of the submodules, below `modules`, each with the name of the submodule. */
function moduleFolders(modules: string): [string, string][] {
  const found: [string, string][] = [];
  const left: { dir: string; name: string }[] = [{ dir: modules, name: '' }];
  for (let looked = 0; left.length && looked < MAX_FILES; looked++) {
    const { dir, name } = left.pop()!;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // most repositories have none
    }
    const isGit = !!name && entries.some((e) => e.name === 'HEAD') && entries.some((e) => e.name === 'objects');
    if (isGit) found.push([name, dir]);
    for (const e of entries) {
      if (!e.isDirectory() || (isGit && e.name !== 'modules')) continue;
      left.push({ dir: path.join(dir, e.name), name: name ? `${name}/${e.name}` : e.name });
    }
  }
  return found;
}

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
        else into.set(file, s.size > MAX_HOOK ? `${s.mode} ${s.size} ${s.mtimeMs}` : `${s.mode} ${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`);
      } catch {
        into.set(file, 'not readable');
      }
    }
  }
}

/** Files that a settings file includes, and theirs. Conditions are not looked at, since they hold in some checkout or other. */
function addIncluded(files: Map<string, SettingsFile>): void {
  const left = [...files.values()];
  while (left.length && files.size < MAX_FILES) {
    const { text, file } = left.pop()!;
    if (!text || !/\[\s*include/i.test(text.toString('latin1'))) continue;
    for (const [key, values] of settingsIn(text) ?? []) {
      if (!/^include(if\..*)?\.path$/s.test(key)) continue;
      for (const value of values) {
        const full = path.resolve(path.dirname(file), value.replace(/^~(?=[\\/])/, () => os.homedir()));
        const name = `included file ${slashes(full)}`;
        if (files.has(name) || [...files.values()].some((f) => f.file === full)) continue;
        const next = { text: read(full), file: full };
        files.set(name, next);
        left.push(next);
      }
    }
  }
}

/** Reads the settings and hooks of a repository. `gitDir` is the git folder of a job's checkout. */
export function gitSettings(gitDir: string, folders: string[] = []): GitSettings {
  const own = path.resolve(gitDir);
  const common = path.dirname(path.dirname(own));
  const files = new Map<string, SettingsFile>();
  const add = (file: string, module?: string) => files.set(`.git/${slashes(path.relative(common, file))}`, { text: read(file), file, ...(module ? { module } : {}) });
  add(path.join(common, 'config'));
  add(path.join(common, 'config.worktree'));
  add(path.join(own, 'config.worktree'));
  const hookFolders = new Set([...folders, path.join(common, 'hooks')]);
  for (const [name, dir] of moduleFolders(path.join(common, 'modules'))) {
    add(path.join(dir, 'config'), name);
    hookFolders.add(path.join(dir, 'hooks'));
  }
  addIncluded(files);
  for (const { text } of files.values()) {
    for (const [, set] of (text?.toString('utf8') ?? '').matchAll(/hookspath\s*=\s*([^\r\n]+)/gi)) {
      const named = path.resolve(path.dirname(common), set!.trim().replace(/^"(.*)"$/, '$1').replace(/\\\\/g, '\\'));
      // a folder in the checkout is part of the project, and its changes show there
      if (inside(named, common)) hookFolders.add(named);
    }
  }
  const hooks = new Map<string, string>();
  for (const folder of hookFolders) readHooks(folder, hooks);
  return { common, gitDir: own, commonDir: read(path.join(own, 'commondir'))?.toString('utf8'), files, hookFolders: [...hookFolders], hooks };
}

/** A setting's name without a password in an address, which some names hold. */
export const settingName = (key: string) => redact(key.replace(/\/\/[^/@]*@/g, '//***@'));

/** The value the user's own settings give, outside any repository. */
function usersOwn(): (key: string) => string | undefined {
  let all: Map<string, string[]>[] | undefined;
  return (key) => {
    all ??= ['--global', '--system'].map((where) => entriesOf(gitSync(['config', where, '--includes', '--list', '-z'], { cwd: homeDir(), encoding: 'utf8', windowsHide: true })) ?? new Map<string, string[]>());
    return all.map((m) => m.get(key)?.at(-1)).find((v) => v !== undefined);
  };
}

/**
 * The names of the settings and hooks that came, went or changed since `before`, those that can run a program first.
 * Settings that a git of omnitrix would act on are held from here on (see git-guard.ts), so this comes before any
 * other git command after a worker had its turn.
 */
export function settingsChanges(before: GitSettings): string[] {
  const risky: string[] = [];
  const others: string[] = [];
  // the file is omnitrix's own, made with the checkout, and through another one git would read other settings
  const link = path.join(before.gitDir, 'commondir');
  if (before.commonDir !== undefined && fs.existsSync(before.gitDir) && read(link)?.toString('utf8') !== before.commonDir) {
    try {
      fs.rmSync(link, { recursive: true, force: true, maxRetries: 3 });
      fs.writeFileSync(link, before.commonDir);
    } catch {
      // held or locked; the rest is still compared, and no git starts with this folder (see ownRepository)
    }
    risky.push(`.git/${slashes(path.relative(before.common, link))}`);
  }
  const now = gitSettings(before.gitDir, before.hookFolders);
  const held: HeldSettings = heldSettings(before.common) ?? { keys: {}, modules: [] };
  const own = usersOwn();
  for (const name of new Set([...before.files.keys(), ...now.files.keys()])) {
    const [was, is] = [before.files.get(name), now.files.get(name)];
    if ((was?.text ?? Buffer.alloc(0)).equals(is?.text ?? Buffer.alloc(0))) continue;
    const [old, fresh] = [settingsIn(was?.text), settingsIn(is?.text)];
    if (!old || !fresh) {
      risky.push(`${name} (git cannot read it)`);
      continue;
    }
    const module = (is ?? was)?.module;
    for (const key of new Set([...old.keys(), ...fresh.keys()])) {
      if (old.get(key)?.join('\0') === fresh.get(key)?.join('\0')) continue;
      // git keeps these for the branches omnitrix makes and deletes
      if (/^branch\.omnitrix\//.test(key)) continue;
      const runs = canRun(key) || /^(include|includeif|alias|diff|difftool|mergetool|pager|sequence)\.|^core\.(fsmonitor|hookspath|pager|editor|worktree|attributesfile)$/.test(key);
      (runs ? risky : others).push(`${name}: ${settingName(key)}`);
      if (module !== undefined) {
        if (!held.modules.includes(module)) held.modules.push(module);
      } else if (canRun(key) && !(key in held.keys)) held.keys[key] = keepsValue(key) ? old.get(key)?.at(-1) ?? own(key) ?? null : null;
    }
  }
  for (const file of new Set([...before.hooks.keys(), ...now.hooks.keys()])) {
    if (before.hooks.get(file) !== now.hooks.get(file)) risky.push(`.git/${slashes(path.relative(before.common, file))}`);
  }
  saveHeld(before.common, held);
  return [...risky.sort(), ...others.sort()].slice(0, MAX_NAMES);
}

/** Whether a name in a job's record is one of these settings, rather than something else in the shared git folder. */
export const isSetting = (name: string): boolean => name.startsWith('.git/') || name.startsWith('included file ');
