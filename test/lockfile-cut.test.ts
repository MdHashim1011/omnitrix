import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { checkLockfiles } from '../src/lockfile.js';
import { tempHome } from './helpers.js';

// git may finish in the moment its output passes the limit: it then reports success beside the error
vi.mock('../src/programs.js', async (original) => {
  const real = await original<typeof import('../src/programs.js')>();
  return {
    ...real,
    gitSync: (args: string[], options: object) => {
      const r = real.gitSync(args, options);
      // whole lines, so nothing but the error shows that the rest is missing
      return args.includes('cat-file') ? { ...r, status: 0, stdout: 'example.com/first v1.0.0 h1:x=\n', error: Object.assign(new Error('cut'), { code: 'ENOBUFS' }) } : r;
    },
  };
});

it('does not compare with the part of a lockfile that git handed over before the limit', () => {
  const repo = path.join(tempHome(), 'repo');
  fs.mkdirSync(repo);
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, windowsHide: true });
  const lock = (version: string) => fs.writeFileSync(path.join(repo, 'go.sum'), `example.com/m ${version} h1:x=\n`);
  git('init', '-q', '-b', 'main');
  lock('v1.0.0');
  git('add', '-A');
  git('commit', '-q', '-m', 'lock');
  lock('v1.0.1');
  expect(checkLockfiles(repo)).toMatchObject([{ file: 'go.sum', unreadable: true, added: [] }]);
});
