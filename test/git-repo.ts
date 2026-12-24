import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Starting git takes a tenth of a second on Windows, and most of a test's time went into the same five starts that
// make its repository. These helpers make the same repositories and commits with one start each.

function git(cwd: string, args: string[], input?: string): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8', input });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.error}`);
  return r.stdout.trim();
}

/**
 * Returns a function that makes a new folder with a repository of one commit that holds these files. The repository
 * is made once for the test file, and every later call copies it, so no test sees what another one did to its own.
 */
export function preparedRepo(files: Record<string, string>, o: { branch?: string; autocrlf?: false } = {}): (prefix: string) => string {
  let ready: string | undefined;
  return (prefix) => {
    if (!ready) {
      const first = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-prepared-'));
      git(first, ['init', '-q', ...(o.branch ? ['-b', o.branch] : [])]);
      if (o.autocrlf === false) git(first, ['config', 'core.autocrlf', 'false']);
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(first, file)), { recursive: true });
        fs.writeFileSync(path.join(first, file), text);
      }
      git(first, ['add', '-A']);
      git(first, ['commit', '-q', '-m', 'init']);
      // examples that git itself never runs, and more files than all the rest
      for (const f of fs.readdirSync(path.join(first, '.git', 'hooks'))) if (f.endsWith('.sample')) fs.rmSync(path.join(first, '.git', 'hooks', f));
      ready = first;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.cpSync(ready, dir, { recursive: true });
    // the index holds the times of the first files; without this, git would call the copies changed
    git(dir, ['update-index', '-q', '--refresh']);
    return dir;
  };
}

/**
 * Commits these changes on top of `from`, on the new branch omnitrix/<id>, and returns the commit; null deletes a file.
 * All of it happens inside git, because Windows cannot write some of the names, so the checkout stays as it is.
 */
export function commitOnBranch(dir: string, id: string, changes: Record<string, string | null>, from: string): string {
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const lines = [`commit refs/heads/omnitrix/${id}\nmark :1\ncommitter t <t@t> ${Math.floor(Date.now() / 1000)} +0000\n`, data(id), `from ${from}\n`];
  for (const [file, text] of Object.entries(changes)) lines.push(text === null ? `D ${file}\n` : `M 100644 inline ${file}\n${data(text)}`);
  const plain = ['-c', 'core.protectNTFS=false', '-c', 'core.protectHFS=false', '-c', 'core.ignorecase=false'];
  // "done" makes git refuse a stream that was cut off
  const tip = git(dir, [...plain, '-c', 'fastimport.unpackLimit=0', 'fast-import', '--quiet', '--done'], `${lines.join('')}\nget-mark :1\ndone\n`);
  if (!/^[0-9a-f]{40,64}$/.test(tip)) throw new Error(`git fast-import made no commit: ${tip}`);
  return tip;
}
