import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { files } from '../src/store.js';
import { createScratch, createWorktree, discardWorktree, pruneWorktree, rebaseBranch, removeScratch } from '../src/worktree.js';
import { tempHome } from './helpers.js';

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
};
const list = () => git(repo, 'worktree', 'list', '--porcelain');

let home: string;
let repo: string;

// The user's own worktree is on a drive that is not connected now, which to git looks like a deleted folder.
beforeEach(() => {
  home = tempHome();
  repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'one');
  const away = path.join(home, 'on-a-usb-stick');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', away);
  fs.renameSync(away, path.join(home, 'unplugged'));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));

function job(id: string) {
  const wt = createWorktree(repo, id);
  fs.writeFileSync(path.join(wt.path, 'b.txt'), id);
  git(wt.path, 'add', '-A');
  git(wt.path, 'commit', '-q', '-m', 'work');
  return wt;
}

it('a review job leaves the worktrees of the user registered', () => {
  const s = createScratch(repo, 'jread1');
  removeScratch(s.root, s.path);
  expect(list()).toContain('on-a-usb-stick');
  expect(list()).not.toContain('jread1');
}, 180_000);

it('a rebase leaves the worktrees of the user registered', () => {
  const wt = job('jreb1');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
  expect(rebaseBranch(repo, 'jreb1', wt.branch, wt.path).status).toBe('rebased');
  expect(list()).toContain('on-a-usb-stick');
}, 180_000);

it('a clean leaves the worktrees of the user registered', () => {
  const wt = job('jcln1');
  expect(pruneWorktree(wt.path, repo)).toBe(true);
  expect(list()).toContain('on-a-usb-stick');
  expect(list()).not.toContain('jcln1');
}, 180_000);

it('a checkout whose .git file the worker removed is still forgotten, and its branch can go', () => {
  const wt = job('jbad1');
  fs.rmSync(path.join(wt.path, '.git'));
  discardWorktree(repo, wt.path, wt.branch);
  expect(fs.existsSync(wt.path)).toBe(false);
  expect(list()).not.toContain('jbad1');
  expect(git(repo, 'branch', '--list', wt.branch)).toBe('');
  const two = job('jbad2');
  fs.rmSync(path.join(two.path, '.git'));
  expect(pruneWorktree(two.path, repo)).toBe(true);
  expect(list()).not.toContain('jbad2');
}, 180_000);

it('a checkout deleted by hand is forgotten by the next clean, so its branch can go', () => {
  const wt = job('jgone1');
  fs.rmSync(path.join(files.worktrees(), 'jgone1'), { recursive: true, force: true });
  expect(pruneWorktree(wt.path, repo)).toBe(false);
  expect(list()).not.toContain('jgone1');
}, 180_000);
