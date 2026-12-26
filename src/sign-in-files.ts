// Reads files that a worker can have put in place, to compare them with the values in sign-in-values.ts.
import fs from 'node:fs';
import path from 'node:path';
import { networkPath } from './netpath.js';
import { knowsSignIns, signInsIn } from './sign-in-values.js';

/** What a file holds; undefined when it is no ordinary file or has more than `most` bytes: reading a pipe or a device may never end. */
function readPlain(file: string, most: number): Buffer | undefined {
  // without this flag, opening a pipe waits for a program that writes to it; Windows has none
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > most) return undefined;
    const bytes = Buffer.alloc(stat.size);
    return bytes.subarray(0, fs.readSync(fd, bytes, 0, stat.size, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/** The text of a sign-in file, or nothing. It can be a link; one to a network folder is not followed. */
export const readSignInFile = (file: string): string => (networkPath(file) ? '' : readPlain(file, 1_000_000)?.toString('utf8') ?? '');

// looking through this much takes about as long as the start of a few programs
const MOST_BYTES = 20_000_000;

/**
 * The accounts whose sign-in values are in the changed files of a job, or in their names; undefined when not all of
 * them could be looked at. The files are read in the checkout right after omnitrix committed them, which needs no git.
 */
export async function signInInFiles(dir: string, names: string[], signal?: AbortSignal): Promise<string[] | undefined> {
  if (!knowsSignIns()) return [];
  const found = new Set(signInsIn(names.join('|')));
  let left = MOST_BYTES;
  let all = true;
  for (const name of names) {
    if (signal?.aborted) return undefined;
    const file = path.join(dir, name);
    try {
      const stat = fs.lstatSync(file);
      // the folder of a submodule, whose files are in no commit of this repository
      if (stat.isDirectory()) continue;
      const bytes = stat.isSymbolicLink() ? Buffer.from(fs.readlinkSync(file)) : readPlain(file, left);
      if (bytes) {
        left -= bytes.length;
        for (const id of signInsIn(bytes.toString('latin1'))) found.add(id);
      } else all = false;
    } catch (err) {
      // a deleted file is among the changed ones, also one whose folder is a file now; a name that is no UTF-8 is not found under this one
      if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '') || name.includes('\ufffd')) all = false;
    }
    // the server answers others between two files
    await new Promise((next) => setImmediate(next));
  }
  return found.size ? [...found] : all ? [] : undefined;
}
