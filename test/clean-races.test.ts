import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tempHome } from './helpers.js';

// What another process does while clean is between two of its steps.
const during = vi.hoisted(() => ({ prune: undefined as (() => void) | undefined, merged: undefined as (() => void) | undefined, delete: undefined as (() => void) | undefined }));
vi.mock('../src/worktree.js', async (original) => {
  const real = await original<typeof import('../src/worktree.js')>();
  return {
    ...real,
    pruneWorktree: (...args: Parameters<typeof real.pruneWorktree>) => {
      const r = real.pruneWorktree(...args);
      during.prune?.();
      return r;
    },
    branchMerged: (...args: Parameters<typeof real.branchMerged>) => {
      const r = real.branchMerged(...args);
      during.merged?.();
      return r;
    },
    deleteBranch: (...args: Parameters<typeof real.deleteBranch>) => {
      during.delete?.();
      return real.deleteBranch(...args);
    },
  };
});
const { cleanOld } = await import('../src/clean.js');
const { files, readJson, writeJson } = await import('../src/store.js');
const { branchTip, createWorktree, finishWorktree } = await import('../src/worktree.js');

const old = Date.now() - 20 * 24 * 3600_000;
const id = 'jraces001';
const record = () => path.join(files.jobs(), `${id}.json`);
let repo = '';
const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8', windowsHide: true }).stdout.trim();

beforeEach(async () => {
  repo = path.join(tempHome(), 'repo');
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const w = createWorktree(repo, id);
  fs.writeFileSync(path.join(w.path, 'a.txt'), 'worker');
  finishWorktree(w.path, 'work', w.gitDir, { base: w.base, branch: w.branch });
  await new Promise((r) => setTimeout(r, 30));
  const now = Date.now();
  writeJson(record(), {
    id, status: 'done', verdict: 'rejected', createdAt: old, updatedAt: old, attempts: [{ accountId: 'a', model: 'm', startedAt: now, endedAt: now, ok: true }],
    task: { title: 't', type: 'code', prompt: 'p', repo }, worktree: { path: w.path, branch: w.branch, gitDir: w.gitDir }, verify: { files: ['a.txt'], commit: branchTip(repo, w.branch) },
  });
});
afterEach(() => {
  during.prune = during.merged = during.delete = undefined;
});

const branch = `omnitrix/${id}`;

it('deletes the branch of rejected work when nothing happens in between', () => {
  expect(cleanOld({ days: 14, branches: true })).toMatchObject({ jobs: 1, trees: 1, deleted: [{ name: branch }] });
});

it('keeps the branch of work that is accepted while its checkout is removed', () => {
  during.prune = () => writeJson(record(), { ...readJson(record(), {}), verdict: 'accepted', updatedAt: Date.now() });
  expect(cleanOld({ days: 14, branches: true })).toMatchObject({ jobs: 0, deleted: [] });
  expect(branchTip(repo, branch)).toBeTruthy();
  expect(fs.existsSync(record())).toBe(true);
});

it('keeps the branch of work that is accepted while clean looks at the branch', () => {
  during.merged = () => writeJson(record(), { ...readJson(record(), {}), verdict: 'accepted', updatedAt: Date.now() });
  expect(cleanOld({ days: 14, branches: true })).toMatchObject({ jobs: 0, deleted: [], kept: [] });
  expect(branchTip(repo, branch)).toBeTruthy();
  expect(readJson(record(), {})).toMatchObject({ verdict: 'accepted' });
});

it('says in a dry run that a branch checked out in another folder cannot be deleted', () => {
  const dry = () => cleanOld({ days: 14, branches: true, dryRun: true });
  // the checkout of the job itself is removed first, so it is not in the way
  expect(dry()).toMatchObject({ jobs: 1, deleted: [{ name: branch }], stuck: 0 });
  git('worktree', 'add', '-f', path.join(repo, '..', 'other'), branch);
  expect(dry()).toMatchObject({ jobs: 0, trees: 1, deleted: [], kept: [], stuck: 1 });
  expect(cleanOld({ days: 14, branches: true })).toMatchObject({ jobs: 0, trees: 1, deleted: [], kept: [], stuck: 1 });
});

it('holds the lock of the job record while it deletes the branch, so that no verdict is saved in between', () => {
  let locked = false;
  during.delete = () => (locked = fs.existsSync(`${record()}.lock`));
  expect(cleanOld({ days: 14, branches: true })).toMatchObject({ jobs: 1, deleted: [{ name: branch }] });
  expect(locked).toBe(true);
});

it('keeps a branch that gets a commit while clean looks at it', () => {
  let added = '';
  during.merged = () => {
    added = git('commit-tree', `${branch}^{tree}`, '-p', branch, '-m', 'mine');
    git('update-ref', `refs/heads/${branch}`, added);
    during.merged = undefined;
  };
  git('merge', '-q', '--no-edit', branch); // merged work goes without a look at who made it
  expect(cleanOld({ days: 14, branches: true })).toMatchObject({ jobs: 0, deleted: [], kept: [{ name: branch }] });
  expect(branchTip(repo, branch)).toBe(added);
  expect(fs.existsSync(record())).toBe(true);
});
