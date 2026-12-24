import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { behind, changedFiles, createWorktree, discardWorktree, finishWorktree, rebaseBranch } from '../src/worktree.js';
import { tempHome } from './helpers.js';

beforeEach(() => {
  tempHome();
});

function git(dir: string, ...args: string[]) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function repo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-wt-audit-')));
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'v1\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

function commitIn(dir: string, file: string, text: string, message: string) {
  fs.writeFileSync(path.join(dir, file), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

describe('finishing a job', () => {
  it('never moves another branch through a job branch the worker made symbolic', () => {
    const dir = repo();
    // a branch that has moved past the commit the job starts from
    git(dir, 'checkout', '-q', '-b', 'other');
    commitIn(dir, 'later.txt', 'later\n', 'later');
    const later = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', '-');
    const job = createWorktree(dir, 'jsymref1');
    // the worker points its own branch at the other one, then edits a file
    git(job.path, 'symbolic-ref', `refs/heads/${job.branch}`, 'refs/heads/other');
    fs.writeFileSync(path.join(job.path, 'tracked.txt'), 'worker\n');
    expect(finishWorktree(job.path, 'job', job.gitDir, { base: job.base, branch: job.branch }).changed).toBe(true);
    expect(git(dir, 'rev-parse', 'refs/heads/other')).toBe(later);
    expect(git(dir, 'rev-parse', `refs/heads/${job.branch}~1`)).toBe(job.base);
    expect(git(dir, 'show', `refs/heads/${job.branch}:tracked.txt`)).toBe('worker');
    discardWorktree(job.root, job.path, job.branch);
  }, 180_000);

  it('commits an edit the worker hid from git with assume-unchanged or skip-worktree', () => {
    const dir = repo();
    commitIn(dir, 'other.txt', 'o1\n', 'other');
    const job = createWorktree(dir, 'jhidden1');
    git(job.path, 'update-index', '--assume-unchanged', 'tracked.txt');
    git(job.path, 'update-index', '--skip-worktree', 'other.txt');
    fs.writeFileSync(path.join(job.path, 'tracked.txt'), 'worker\n');
    fs.writeFileSync(path.join(job.path, 'other.txt'), 'o2\n');
    const done = finishWorktree(job.path, 'job', job.gitDir, { base: job.base, branch: job.branch });
    expect(done.changed).toBe(true);
    expect(changedFiles(job.path, job.gitDir).sort()).toEqual(['other.txt', 'tracked.txt']);
    expect(git(dir, 'show', `refs/heads/${job.branch}:tracked.txt`)).toBe('worker');
    discardWorktree(job.root, job.path, job.branch);
  }, 180_000);

  it('keeps the files a sparse checkout leaves out of the folder', () => {
    const dir = repo();
    commitIn(dir, 'outside.txt', 'x\n', 'outside');
    const job = createWorktree(dir, 'jsparse1');
    // this is how sparse checkout leaves a file out: marked skip-worktree and absent from the folder
    git(job.path, 'update-index', '--skip-worktree', 'outside.txt');
    fs.rmSync(path.join(job.path, 'outside.txt'));
    fs.writeFileSync(path.join(job.path, 'tracked.txt'), 'worker\n');
    const done = finishWorktree(job.path, 'job', job.gitDir, { base: job.base, branch: job.branch });
    expect(done.changed).toBe(true);
    expect(changedFiles(job.path, job.gitDir)).toEqual(['tracked.txt']);
    discardWorktree(job.root, job.path, job.branch);
  }, 180_000);
});

describe('a worker file named like a revision', () => {
  it('does not make the diff of a finished or rebased job ambiguous', () => {
    const dir = repo();
    const job = createWorktree(dir, 'jrevname1');
    fs.writeFileSync(path.join(job.path, 'HEAD'), 'not a revision\n');
    const done = finishWorktree(job.path, 'job', job.gitDir, { base: job.base, branch: job.branch });
    expect(done.diffStat).toContain('HEAD');
    expect(changedFiles(job.path, job.gitDir)).toEqual(['HEAD']);
    commitIn(dir, 'main.txt', 'main\n', 'main moves on');
    const moved = rebaseBranch(dir, 'jrevname1', job.branch, job.path);
    expect(moved.status === 'rebased' && moved.diffStat).toContain('HEAD');
    discardWorktree(job.root, job.path, job.branch);
  }, 180_000);
});

describe('a repository file named like a revision', () => {
  it('does not hide what changed since a job started', () => {
    const dir = repo();
    const job = createWorktree(dir, 'jrevname2');
    fs.writeFileSync(path.join(job.path, 'job.txt'), 'job\n');
    finishWorktree(job.path, 'job', job.gitDir, { base: job.base, branch: job.branch });
    commitIn(dir, 'HEAD', 'theirs\n', 'a file named HEAD in the repository');
    expect(behind(dir, job.branch)).toEqual({ commits: 1, files: ['HEAD'] });
    discardWorktree(job.root, job.path, job.branch);
  }, 180_000);
});

describe('rebasing a job', () => {
  it('moves no other branch, even with rebase.updateRefs set', () => {
    const dir = repo();
    git(dir, 'config', 'rebase.updateRefs', 'true');
    const job = createWorktree(dir, 'jrefs1');
    fs.writeFileSync(path.join(job.path, 'job.txt'), 'job\n');
    finishWorktree(job.path, 'job', job.gitDir, { base: job.base, branch: job.branch });
    // the owner keeps a copy of the job's commit under another name
    git(dir, 'branch', 'keep', job.branch);
    const kept = git(dir, 'rev-parse', 'keep');
    commitIn(dir, 'main.txt', 'main\n', 'main moves on');
    expect(rebaseBranch(dir, 'jrefs1', job.branch, job.path).status).toBe('rebased');
    expect(git(dir, 'rev-parse', 'keep')).toBe(kept);
    discardWorktree(job.root, job.path, job.branch);
  }, 180_000);

  it('reports a conflicting file whose name starts with a space by its whole name', () => {
    const dir = repo();
    commitIn(dir, ' notes.txt', 'one\n', 'notes');
    const job = createWorktree(dir, 'jspace1');
    fs.writeFileSync(path.join(job.path, ' notes.txt'), 'job\n');
    finishWorktree(job.path, 'job', job.gitDir, { base: job.base, branch: job.branch });
    commitIn(dir, ' notes.txt', 'main\n', 'main edits notes');
    expect(rebaseBranch(dir, 'jspace1', job.branch, job.path)).toEqual({ status: 'conflict', files: [' notes.txt'] });
    discardWorktree(job.root, job.path, job.branch);
  }, 180_000);
});
