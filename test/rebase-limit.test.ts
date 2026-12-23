import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createWorktree, finishWorktree, rebaseBranch } from '../src/worktree.js';
import { tempHome } from './helpers.js';

// Every program that is started, with its options; git itself still runs.
const started = vi.hoisted(() => [] as { args: string[]; timeout: unknown }[]);
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  const spy = (file: string, args: string[], options: { timeout?: number }) => {
    if (Array.isArray(args)) started.push({ args, timeout: options?.timeout });
    return real.spawnSync(file, args, options);
  };
  return { ...real, spawnSync: spy };
});

let repo = '';
const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8' });
const commit = (name: string) => {
  fs.writeFileSync(path.join(repo, name), name);
  git('add', '.');
  git('commit', '-q', '-m', name);
};

beforeEach(() => {
  tempHome();
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-limit-'));
  git('init', '-q', '-b', 'main');
  commit('a.txt');
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
});

// Stopped half way, that step would leave the branch locked, or moved while the rebase says that it was not. A test
// that waits for the limit would take a minute, so this one looks at the limit git was started with.
it('moves the branch of a rebased job without a time limit', () => {
  const w = createWorktree(repo, 'jlimit001');
  fs.writeFileSync(path.join(w.path, 'b.txt'), 'b');
  finishWorktree(w.path, 'work', w.gitDir, w);
  commit('c.txt');
  started.length = 0;
  expect(rebaseBranch(repo, 'jlimit001', w.branch, w.path).status).toBe('rebased');
  const moves = started.filter((s) => s.args.includes('update-ref'));
  expect(moves).toHaveLength(1);
  expect(moves[0]!.timeout ?? 0).toBe(0);
  // the other questions to git keep theirs
  expect(started.filter((s) => s.args.includes('--absolute-git-dir')).map((s) => s.timeout)).toEqual([60_000]);
});
