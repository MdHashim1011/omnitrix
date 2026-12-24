import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanOld } from '../src/clean.js';
import { files, writeJson } from '../src/store.js';
import { tempHome } from './helpers.js';

const old = Date.now() - 30 * 24 * 3600_000;
const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
const repos: string[] = [];

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-clean-'));
  repos.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

beforeEach(() => {
  tempHome();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of repos.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('omnitrix clean', () => {
  // A running MCP server removes its own cancel notes and rebase claims, and a read-only copy goes with its job.
  it('carries on when a file it listed is gone by the time it looks at it', () => {
    fs.mkdirSync(files.jobs(), { recursive: true });
    fs.mkdirSync(files.worktrees(), { recursive: true });
    const listed = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike, ...rest: unknown[]) => {
      const names = (listed as (d: fs.PathLike, ...r: unknown[]) => string[])(dir, ...rest);
      if (path.resolve(String(dir)) === path.resolve(files.jobs())) return [...names, 'jgone1.cancel', 'jgone2.rebasing'];
      if (path.resolve(String(dir)) === path.resolve(files.worktrees())) return [...names, 'jgone3-ro-1'];
      return names;
    }) as typeof fs.readdirSync);
    expect(() => cleanOld({ days: 14 })).not.toThrow();
  });

  // The count is what the owner reads to know what was deleted.
  it('counts only the job records it removes, not those it keeps for their branches', () => {
    const r = repo();
    git(r, 'branch', 'omnitrix/jkeep1');
    git(r, 'checkout', '-q', 'omnitrix/jkeep1');
    fs.writeFileSync(path.join(r, 'b.txt'), 'b');
    git(r, 'add', '.');
    git(r, 'commit', '-q', '-m', 'work');
    git(r, 'checkout', '-q', 'main');
    const record = path.join(files.jobs(), 'jkeep1.json');
    writeJson(record, { id: 'jkeep1', task: { title: 't', type: 'code', prompt: 'p', repo: r }, status: 'done', verdict: 'accepted', createdAt: old, updatedAt: old, attempts: [], worktree: { path: path.join(files.worktrees(), 'jkeep1'), branch: 'omnitrix/jkeep1' } });
    expect(cleanOld({ days: 14, branches: true, dryRun: true })).toMatchObject({ jobs: 0, kept: [{ name: 'omnitrix/jkeep1' }] });
    expect(cleanOld({ days: 14, branches: true })).toMatchObject({ jobs: 0, kept: [{ name: 'omnitrix/jkeep1' }] });
    expect(fs.existsSync(record)).toBe(true);
    // without --branches the record goes, and is counted
    expect(cleanOld({ days: 14, dryRun: true }).jobs).toBe(1);
    expect(cleanOld({ days: 14 }).jobs).toBe(1);
    expect(fs.existsSync(record)).toBe(false);
  }, 180_000);

  it('has git forget a read-only copy that a crash left behind', () => {
    const r = repo();
    const tree = path.join(files.worktrees(), 'jcrash1-ro-abc');
    fs.mkdirSync(files.worktrees(), { recursive: true });
    git(r, 'worktree', 'add', '-q', '--detach', tree);
    fs.utimesSync(tree, old / 1000, old / 1000);
    writeJson(path.join(files.jobs(), 'jcrash1.json'), { id: 'jcrash1', task: { title: 't', type: 'review', prompt: 'p', repo: r }, status: 'failed', createdAt: old, updatedAt: old, attempts: [] });
    const listed = () => git(r, 'worktree', 'list', '--porcelain').stdout.includes('jcrash1-ro-abc');
    expect(cleanOld({ days: 14, dryRun: true })).toMatchObject({ jobs: 1, trees: 1 });
    expect(listed()).toBe(true);
    expect(cleanOld({ days: 14 })).toMatchObject({ jobs: 1, trees: 1 });
    expect(fs.existsSync(tree)).toBe(false);
    expect(listed()).toBe(false);
    // one whose job record is gone is only deleted
    git(r, 'worktree', 'add', '-q', '--detach', tree);
    fs.utimesSync(tree, old / 1000, old / 1000);
    expect(cleanOld({ days: 14 }).trees).toBe(1);
    expect(fs.existsSync(tree)).toBe(false);
  }, 180_000);

  // The worker can rewrite its checkout's .git file to name any other repository on the computer.
  it('asks git in the job\'s own repository, not in the one the checkout\'s .git file names', () => {
    const mine = repo();
    const other = repo();
    // a checkout of the other repository whose folder is gone, which "git worktree prune" there would forget
    const lost = path.join(os.tmpdir(), `omnitrix-lost-${process.pid}-${Date.now()}`);
    git(other, 'worktree', 'add', '-q', '--detach', lost);
    fs.rmSync(lost, { recursive: true, force: true });
    const listed = () => git(other, 'worktree', 'list', '--porcelain').stdout.split('\n').filter((l) => l.startsWith('worktree ')).length;
    expect(listed()).toBe(2);
    const tree = path.join(files.worktrees(), 'jplanted1');
    fs.mkdirSync(tree, { recursive: true });
    fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${path.join(other, '.git').replace(/\\/g, '/')}\n`);
    writeJson(path.join(files.jobs(), 'jplanted1.json'), { id: 'jplanted1', task: { title: 't', type: 'code', prompt: 'p', repo: mine }, status: 'done', createdAt: old, updatedAt: old, attempts: [{ accountId: 'a', model: 'm', startedAt: old, endedAt: Date.now() + 60_000, ok: true }], worktree: { path: tree, branch: 'omnitrix/jplanted1' } });
    expect(cleanOld({ days: 14 })).toMatchObject({ jobs: 1, trees: 1 });
    expect(fs.existsSync(tree)).toBe(false);
    expect(listed()).toBe(2);
  }, 180_000);
});
