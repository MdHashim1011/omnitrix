// Network paths on Windows. Even a look at one (a stat, a realpath, git started in it) makes Windows log in to
// that server with the user's login hash, so they are refused before anything is opened.
import fs from 'node:fs';
import path from 'node:path';

const UNC = /^[\\/]{2}/;
const REMOTE = Symbol('remote');

/**
 * True for a Windows network path (\\host\share, //host/share, \\?\UNC\..., and the \\.\ device paths), or a path
 * that leads to one through a link in any of its folders. The links are read one at a time with lstat and
 * readlink, which never open the target: realpath would follow a link to a network share and send the login
 * hash there.
 */
export function networkPath(p: string): boolean {
  if (process.platform !== 'win32') return false;
  if (UNC.test(p)) return true;
  let rest = path.resolve(p);
  // a relative path is on the share when the current folder is
  if (UNC.test(rest)) return true;
  for (let links = 0; links <= 40; links++) {
    const target = firstLink(rest);
    if (target === undefined) return false;
    if (target === REMOTE) return true;
    rest = target;
  }
  // a chain this long is refused too: it could only have been made to hide where it ends
  return true;
}

/**
 * The path with its first link replaced by that link's target, REMOTE when that target may be on another
 * computer or cannot be read, or undefined when no folder on the way is a link.
 */
function firstLink(full: string): string | typeof REMOTE | undefined {
  const root = path.parse(full).root;
  const parts = full.slice(root.length).split(path.sep).filter(Boolean);
  let at = root;
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part);
    let target: string;
    try {
      if (!fs.lstatSync(at).isSymbolicLink()) continue;
    } catch {
      // missing from here on, so nothing further down can be a link
      return undefined;
    }
    try {
      target = fs.readlinkSync(at);
    } catch (err) {
      // a link that is there but does not say where it leads can lead to a share
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : REMOTE;
    }
    // Only a drive path or a relative one is followed. A target that starts with a slash is a network path or an
    // NT path such as \??\GLOBALROOT\Device\Mup\host\share, which can name a share as well.
    if (/^[\\/]/.test(target)) return REMOTE;
    const base = path.isAbsolute(target) ? target : path.resolve(path.dirname(at), target);
    const rest = parts.slice(i + 1);
    return rest.length ? path.join(base, ...rest) : base;
  }
  return undefined;
}
