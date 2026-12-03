import { spawnSync, type SpawnSyncOptions, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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

/** A program from Windows' own System32 folder, such as where.exe or taskkill.exe. */
export function systemProgram(name: string): string {
  const root = fullPath(process.env.SystemRoot) ? process.env.SystemRoot : 'C:\\Windows';
  return path.join(root, 'System32', `${name}.exe`);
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

const same = (a: string, b: string) => folderKey(a) === folderKey(b);

/**
 * The PATH folders a program may come from: full paths only, without the current folder, because a
 * relative entry or the current folder depends on where omnitrix happens to run.
 */
export function trustedPathDirs(): string[] {
  // with no PATH at all, Node's own lookup on Unix searches the system folders
  const PATH = process.env.PATH ?? (win() ? '' : '/usr/bin:/bin');
  const cwd = path.resolve(process.cwd());
  const dirs: string[] = [];
  for (const raw of PATH.split(path.delimiter)) {
    // Windows allows a PATH folder in quotes; on Unix quotes and spaces belong to the name
    const dir = win() ? raw.trim().replace(/^"(.*)"$/, '$1') : raw;
    if (fullPath(dir) && !same(path.resolve(dir), cwd)) dirs.push(path.resolve(dir));
  }
  return dirs;
}

function runnable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!win()) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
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

/** spawnSync for git. Without a trusted git it fails the way a missing program does, instead of searching. */
export function gitSync(args: string[], options: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string>;
export function gitSync(args: string[], options?: SpawnSyncOptions): SpawnSyncReturns<string | Buffer>;
export function gitSync(args: string[], options: SpawnSyncOptions = {}): SpawnSyncReturns<string | Buffer> {
  const git = gitProgram();
  if (git) return spawnSync(git, args, options);
  const message = 'git was not found in any trusted PATH folder';
  const text = !!options.encoding && options.encoding !== 'buffer';
  const stdout = text ? '' : Buffer.alloc(0);
  const stderr = text ? message : Buffer.from(message);
  const error = Object.assign(new Error(message), { code: 'ENOENT' });
  return { pid: 0, output: [null, stdout, stderr], stdout, stderr, status: null, signal: null, error };
}
