import { execFile, spawnSync, type SpawnSyncOptions, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { guardEnv } from './git-guard.js';
import { networkPath } from './netpath.js';

/**
 * Absolute paths for the programs omnitrix starts itself. On Windows, Node looks for a bare program name
 * in the working folder before PATH, so `git` run inside a cloned repository could start a git.exe that
 * the repository ships. These helpers never hand Node a bare name there.
 */

const win = () => process.platform === 'win32';

/**
 * An absolute path that names its drive or share. Windows also calls `\tools` absolute, but that means
 * "on the current drive", which can differ between the check here and the folder a program starts in.
 */
export function fullPath(p: string | undefined): p is string {
  if (!p) return false;
  return win() ? /^([a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(p) : path.isAbsolute(p);
}

/** A program from Windows' own System32 folder, such as taskkill.exe or cmd.exe. */
export function systemProgram(name: string): string {
  return path.join(systemRoot(), 'System32', `${name}.exe`);
}

/** The Windows folder: the one SystemRoot names when that is a full path, else C:\Windows. */
export function systemRoot(): string {
  return fullPath(process.env.SystemRoot) ? process.env.SystemRoot : 'C:\\Windows';
}

/** cmd.exe: the one ComSpec names when that is a full path, else the one in System32. */
export function cmdProgram(): string {
  const comspec = process.env.ComSpec;
  return fullPath(comspec) ? comspec : systemProgram('cmd');
}

/**
 * One spelling for a folder, so two names for it compare equal: Windows short names (C:\Users\RUNNER~1),
 * letter case on Windows, and links. A folder that does not exist keeps its plain absolute spelling.
 */
export function folderKey(dir: string): string {
  let real = path.resolve(dir);
  try {
    real = fs.realpathSync.native(real);
  } catch {
    // missing: compare the name as written
  }
  return win() ? real.toLowerCase() : real;
}


/**
 * The PATH folders a program may come from: full paths only, without the current folder, because a
 * relative entry or the current folder depends on where omnitrix happens to run.
 */
export function trustedPathDirs(): string[] {
  // with no PATH at all, Node's own lookup on Unix searches the system folders
  const PATH = process.env.PATH ?? (win() ? '' : '/usr/bin:/bin');
  // the current folder's key once, since finding it reads the disk
  const cwd = folderKey(path.resolve(process.cwd()));
  const dirs: string[] = [];
  for (const raw of PATH.split(path.delimiter)) {
    // Windows allows a PATH folder in quotes; on Unix quotes and spaces belong to the name
    const dir = win() ? raw.trim().replace(/^"(.*)"$/, '$1') : raw;
    if (fullPath(dir) && folderKey(path.resolve(dir)) !== cwd) dirs.push(path.resolve(dir));
  }
  return dirs;
}

function runnable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!win()) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (e) {
    // An app execution alias (as for Microsoft Store Python, in WindowsApps) cannot be opened for stat, but it
    // starts like a program, and where.exe lists it. A link to a missing file fails with ENOENT instead.
    if (!win() || (e as NodeJS.ErrnoException).code !== 'EACCES') return false;
    try {
      return !fs.lstatSync(file).isDirectory();
    } catch {
      return false;
    }
  }
}

/**
 * Every file with one of these names in the trusted PATH folders, folder by folder in PATH order and, within a
 * folder, in the order given. Looked up here rather than with where.exe, which can take most of a second.
 */
export function pathMatches(names: string[]): string[] {
  const hits: string[] = [];
  for (const dir of trustedPathDirs()) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (runnable(file)) hits.push(file);
    }
  }
  return hits;
}

const found = new Map<string, string>();

/**
 * git, from the first trusted PATH folder that has it. A hit is kept per PATH and folder and checked again
 * before each use; a miss is not kept, so git installed while omnitrix runs is found at the next call.
 */
export function gitProgram(): string | undefined {
  const key = `${process.env.PATH ?? ''}\0${path.resolve(process.cwd())}`;
  const kept = found.get(key);
  if (kept && runnable(kept)) return kept;
  found.delete(key);
  const name = win() ? 'git.exe' : 'git';
  for (const dir of trustedPathDirs()) {
    const file = path.join(dir, name);
    if (runnable(file)) {
      found.set(key, file);
      return file;
    }
  }
  return undefined;
}

/**
 * Variables that tell git which repository, index or settings to use. Git sets them for its hooks, so an
 * omnitrix started from a hook would otherwise run every git command against that hook's repository.
 */
export const GIT_LOCATION = /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i;

/**
 * Git shows another object in place of a real one where refs/replace says so, and other parents of a commit where
 * info/grafts does. Every checkout shares both with the repository, so a worker could hide a changed file with them,
 * or make work look merged. omnitrix reads what is really there. Git turns /dev/null into its own name on Windows.
 */
const REAL_OBJECTS = { GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null' };

function gitEnv(env: NodeJS.ProcessEnv, args: string[], cwd: string | undefined): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([k]) => !GIT_LOCATION.test(k))),
    ...REAL_OBJECTS,
    // `git config` runs nothing, and is asked for what the user has set
    ...(args[0] === 'config' ? {} : guardEnv(args, cwd)),
  };
}

/**
 * To look for edits in a submodule, git starts a git of its own there, which reads the settings of the submodule. A worker
 * can put a repository in any folder and name a program in it, so omnitrix never has git look; a new commit still counts.
 */
function notInside(args: string[]): string[] {
  let at = 0;
  while (args[at]?.startsWith('-')) at += ['-c', '--git-dir', '--work-tree', '-C'].includes(args[at]!) ? 2 : 1;
  if (!['status', 'diff', 'diff-files'].includes(args[at]!) || args.some((a) => a.startsWith('--ignore-submodules'))) return args;
  return [...args.slice(0, at + 1), '--ignore-submodules=dirty', ...args.slice(at + 1)];
}

/**
 * spawnSync for git. Without a trusted git it fails the way a missing program does, instead of searching. When the
 * guard cannot be set up, git is not started, and that is a failed call too: most callers go on without an answer.
 */
/** `index` names the index file that git uses in place of the repository's own. */
type GitIndex = { index?: string };

export function gitSync(args: string[], options: SpawnSyncOptionsWithStringEncoding & GitIndex): SpawnSyncReturns<string>;
export function gitSync(args: string[], options?: SpawnSyncOptions & GitIndex): SpawnSyncReturns<string | Buffer>;
export function gitSync(args: string[], { index, ...options }: SpawnSyncOptions & GitIndex = {}): SpawnSyncReturns<string | Buffer> {
  // A folder from a job record, or one a link turns into a network share, would have git log in to that server
  // with the user's login hash. git is never started there.
  const remote = options.cwd !== undefined && networkPath(String(options.cwd));
  const git = remote ? undefined : gitProgram();
  let error = Object.assign(new Error(remote ? 'git is not run in a network folder' : 'git was not found in any trusted PATH folder'), { code: 'ENOENT' });
  if (git) {
    let env: NodeJS.ProcessEnv | undefined;
    try {
      env = gitEnv(options.env ?? process.env, args, options.cwd === undefined ? undefined : String(options.cwd));
    } catch (err) {
      error = Object.assign(new Error(`git was not started: ${err instanceof Error ? err.message : String(err)}`), { code: 'EGUARD' });
    }
    if (env) return spawnSync(git, notInside(args), { ...options, env: { ...env, ...(index ? { GIT_INDEX_FILE: index } : {}) } });
  }
  const text = !!options.encoding && options.encoding !== 'buffer';
  const stdout = text ? '' : Buffer.alloc(0);
  const stderr = text ? error.message : Buffer.from(error.message);
  return { pid: 0, output: [null, stdout, stderr], stdout, stderr, status: null, signal: null, error };
}

/**
 * git without holding up this process: while it runs, heartbeats and other tool calls go on. It follows the same
 * rules as gitSync, and answers undefined when git could not be started, failed or ran out of time.
 */
export function gitAsync(args: string[], options: { cwd: string; timeout: number; maxBuffer: number }): Promise<string | undefined> {
  const git = networkPath(options.cwd) ? undefined : gitProgram();
  if (!git) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    try {
      execFile(git, notInside(args), { ...options, encoding: 'utf8', windowsHide: true, env: gitEnv(process.env, args, options.cwd) }, (err, stdout) => resolve(err ? undefined : stdout));
    } catch {
      resolve(undefined);
    }
  });
}
