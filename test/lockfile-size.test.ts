import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkLockfiles, describeLock, diffLock, MAX_LOCKFILE } from '../src/lockfile.js';
import { fileText } from '../src/worktree.js';
import { tempHome } from './helpers.js';

const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8', windowsHide: true });
const small = JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/a': { version: '1.0.0' } } });
// valid, and past the limit
const huge = () => JSON.stringify({ lockfileVersion: 3, pad: 'x'.repeat(MAX_LOCKFILE), packages: {} });
let repo: string;

beforeEach(() => {
  repo = path.join(tempHome(), 'repo');
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
});
afterEach(() => vi.restoreAllMocks());
const write = (text: string) => fs.writeFileSync(path.join(repo, 'package-lock.json'), text);
const commit = (text: string) => {
  write(text);
  git('add', '-A');
  git('commit', '-q', '-m', 'lock');
};

// A worker's lockfile of some hundred MB would take gigabytes of memory to parse, in the process that runs all jobs.
it('does not parse a huge lockfile that a worker committed', () => {
  commit(small);
  commit(huge());
  const before = fileText(repo, 'HEAD~1', 'package-lock.json', undefined, MAX_LOCKFILE);
  const after = fileText(repo, 'HEAD', 'package-lock.json', undefined, MAX_LOCKFILE);
  const parse = vi.spyOn(JSON, 'parse');
  const d = diffLock('package-lock.json', before, after);
  expect(parse.mock.calls.some(([t]) => t.length > MAX_LOCKFILE)).toBe(false);
  // not "1 removed", which an absent file would mean
  expect(d).toMatchObject({ unreadable: true, removed: [] });
  expect(describeLock(d)).toMatch(/too large/);
  expect(fileText(repo, 'HEAD', 'none.json', undefined, MAX_LOCKFILE)).toBeUndefined();
}, 180_000);

// spread into one push call, that many arguments overflow the stack, and the job's paid answer is lost
it('compares a lockfile that lists very many versions of one package', () => {
  const sum = (from: number, n: number) => Array.from({ length: n }, (_, i) => `example.com/m v1.0.${from + i} h1:x=`).join('\n') + '\n';
  const n = 200_000;
  expect(diffLock('go.sum', undefined, sum(0, n)).added).toHaveLength(n);
  expect(diffLock('go.sum', sum(0, n), undefined).removed).toHaveLength(n);
  expect(diffLock('go.sum', sum(0, 1), sum(0, n)).added).toHaveLength(n - 1);
}, 180_000);

it('lockcheck does not parse a huge lockfile on either side', () => {
  commit(small);
  write(huge());
  const parse = vi.spyOn(JSON, 'parse');
  expect(checkLockfiles(repo)).toMatchObject([{ unreadable: true, removed: [] }]);
  git('commit', '-q', '-am', 'huge');
  write(small);
  expect(checkLockfiles(repo)).toMatchObject([{ unreadable: true, added: [] }]);
  expect(parse.mock.calls.some(([t]) => t.length > MAX_LOCKFILE)).toBe(false);
}, 180_000);
