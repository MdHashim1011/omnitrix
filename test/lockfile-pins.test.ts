import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkLockfiles, MAX_LOCKFILE } from '../src/lockfile.js';
import { fileText } from '../src/worktree.js';
import { tempHome } from './helpers.js';

const npm = (packages: Record<string, unknown>, more: Record<string, unknown> = {}) => JSON.stringify({ lockfileVersion: 3, packages, ...more });

function repo(file: string, text: string): { dir: string; git: (...args: string[]) => string } {
  const dir = path.join(tempHome(), 'repo');
  fs.mkdirSync(dir);
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout.trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, file), text);
  git('add', '-A');
  git('commit', '-q', '-m', 'lock');
  return { dir, git };
}

// "1.0.0 to 2.0.0" was shown as "1 added, nothing changed or removed"
describe('an earlier lockfile that git cannot read', () => {
  const broken = () => {
    const r = repo('package-lock.json', npm({ 'node_modules/a': { version: '1.0.0' } }));
    const id = r.git('rev-parse', 'HEAD:package-lock.json');
    fs.rmSync(path.join(r.dir, '.git', 'objects', id.slice(0, 2), id.slice(2)), { force: true });
    fs.writeFileSync(path.join(r.dir, 'package-lock.json'), npm({ 'node_modules/a': { version: '2.0.0' } }));
    return r.dir;
  };

  it('is said by lockcheck, not taken for one that was not there', () => {
    const d = checkLockfiles(broken(), 'HEAD', ['package-lock.json'])[0]!;
    expect(d).toMatchObject({ unreadable: true, added: [] });
    expect(d.additiveOnly).toBeUndefined();
  });

  it('is said for a job, and a file that was not there is still told apart', () => {
    const dir = broken();
    expect(fileText(dir, 'HEAD', 'package-lock.json', undefined, MAX_LOCKFILE)).toBeNull();
    expect(fileText(dir, 'no-such-revision', 'package-lock.json', undefined, MAX_LOCKFILE)).toBeNull();
    expect(fileText(dir, 'HEAD', 'web/go.sum', undefined, MAX_LOCKFILE)).toBeUndefined();
  });

  it('is empty when the lockfile is new', () => {
    const { dir } = repo('a.txt', 'a');
    fs.writeFileSync(path.join(dir, 'go.sum'), 'example.com/m v1.0.0 h1:a=\n');
    expect(checkLockfiles(dir)).toMatchObject([{ added: ['example.com/m@v1.0.0'], additiveOnly: true }]);
  });
});
