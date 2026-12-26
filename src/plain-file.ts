import fs from 'node:fs';
import { networkPath } from './netpath.js';

/**
 * Files in a git folder that a worker can replace. A pipe or a device in place of one would hold up the whole server
 * when it is read, a very large file would fill the memory, and a link can lead to another computer.
 */

/** More than git takes for a `.git` file, and far more than a path or the first line of HEAD needs. */
const MOST = 1024 * 1024;

/** Whether something else than a file or a folder is there, such as a pipe, or a link that leads to one or to a network folder. */
export function oddFile(file: string): boolean {
  try {
    const s = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!s || s.isFile() || s.isDirectory()) return false;
    if (!s.isSymbolicLink() || networkPath(file)) return true;
    const to = fs.statSync(file, { throwIfNoEntry: false });
    return !!to && !to.isFile() && !to.isDirectory();
  } catch {
    // not readable, for git neither
    return false;
  }
}

/** The start of an ordinary file, all of it unless it is longer than `most`. Throws for anything else, before it is opened. */
export function readStart(file: string, most = MOST): Buffer {
  const odd = () => new Error(`${file} is not an ordinary file`);
  if (oddFile(file)) throw odd();
  // it can be replaced after the look above; without waiting, a pipe opens at once
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw odd();
    const parts: Buffer[] = [];
    // the size is not asked, since some files of the system say 0 and hold text
    for (let left = most; left > 0; left -= parts.at(-1)!.length) {
      const part = Buffer.alloc(Math.min(left, 64 * 1024));
      const n = fs.readSync(fd, part);
      if (!n) break;
      parts.push(part.subarray(0, n));
    }
    return Buffer.concat(parts);
  } finally {
    fs.closeSync(fd);
  }
}
