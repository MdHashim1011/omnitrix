import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyJobs, describeApply } from '../src/apply.js';
import { files } from '../src/store.js';
import type { Job } from '../src/types.js';
import { branchTip } from '../src/worktree.js';
import { tempHome } from './helpers.js';

// Accepted code jobs come into the user's checkout in one step: all of them, staged, or none of them.

const cleanups: (() => unknown)[] = [];
let home = '';
let dir = '';
beforeEach(() => {
  home = tempHome();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix apply & co-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  write('a.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
  write('b.txt', 'b\n');
  commit('init');
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const git = (...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
const read = (file: string) => fs.readFileSync(path.join(dir, file), 'utf8');
const commit = (message: string) => {
  git('add', '-A');
  git('commit', '-q', '-m', message);
};

/** A finished code job whose one commit makes these changes; null deletes a file. Leaves the checkout as it was. */
function job(id: string, changes: Record<string, string | null>, more: Partial<Job> = {}): Job {
  const from = git('rev-parse', '--abbrev-ref', 'HEAD');
  git('switch', '-q', '-c', `omnitrix/${id}`);
  for (const [file, text] of Object.entries(changes)) {
    if (text === null) fs.rmSync(path.join(dir, file));
    else write(file, text);
  }
  commit(`work of ${id}`);
  const tip = git('rev-parse', 'HEAD');
  git('switch', '-q', from);
  return {
    id, status: 'done', createdAt: 1, updatedAt: 1, attempts: [], task: { title: id, type: 'code', prompt: 'x', repo: dir },
    worktree: { path: path.join(files.worktrees(), id), branch: `omnitrix/${id}` },
    verify: { files: Object.keys(changes), commit: tip, test: { command: 'npm test', status: 'passed' } },
    ...more,
  } as unknown as Job;
}
const since = (j: Job) => {
  const tip = branchTip(dir, j.worktree!.branch);
  return tip ? { branchMoved: tip !== j.verify!.commit, uncommitted: [] as string[] } : undefined;
};
const state = () => ({ status: git('status', '--porcelain'), head: git('rev-parse', 'HEAD') });

/** The jobs are refused for this reason, and the checkout, the index and HEAD stay as they were. */
function refused(jobs: Job[], why: RegExp, look = since) {
  const before = state();
  const out = applyJobs(jobs, look);
  expect(out.status).toBe('not_possible');
  expect(describeApply(out)).toMatch(why);
  expect(state()).toEqual(before);
}

describe('omnitrix apply', () => {
  it('stages the changes of several jobs together, also in one file, and commits nothing', () => {
    const one = job('jaaaa1', { 'a.txt': read('a.txt').replace('one', 'ONE'), 'new/c.txt': 'c\n' });
    const two = job('jaaaa2', { 'a.txt': read('a.txt').replace('seven', 'SEVEN'), 'b.txt': null });
    const head = git('rev-parse', 'HEAD');
    const out = applyJobs([one, two], since);
    expect(out).toMatchObject({ status: 'applied', files: ['a.txt', 'b.txt', 'new/c.txt'] });
    expect(read('a.txt')).toBe('ONE\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n');
    expect(read('new/c.txt')).toBe('c\n');
    expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(false);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('diff', '--name-only')).toBe('');
    expect(git('diff', '--cached', '--name-only').split('\n')).toEqual(['a.txt', 'b.txt', 'new/c.txt']);
    expect(describeApply(out)).toContain('no test has run on the combination');
  });

  it('prints an undo command that puts everything back, and keeps what was staged before', () => {
    const one = job('jaaaa1', { 'a.txt': 'changed\n', 'c.txt': 'c\n' });
    write('b.txt', 'staged by the user\n');
    git('add', 'b.txt');
    const before = state();
    const out = applyJobs([one], since);
    expect(read('b.txt')).toBe('staged by the user\n');
    if (out.status !== 'applied') throw new Error(describeApply(out));
    git(...out.undo!.split(' ').slice(1));
    expect(state()).toEqual(before);
    expect(fs.existsSync(path.join(dir, 'c.txt'))).toBe(false);
    expect(read('b.txt')).toBe('staged by the user\n');
  });

  it('adds to what is staged in the same file, and puts a new file into an existing folder', () => {
    write('folder/old.txt', 'old\n');
    commit('folder');
    const one = job('jaaaa1', { 'a.txt': read('a.txt').replace('one', 'ONE'), 'folder/new.txt': 'n\n' });
    write('a.txt', read('a.txt').replace('seven', 'staged'));
    git('add', 'a.txt');
    expect(applyJobs([one], since)).toMatchObject({ status: 'applied', files: ['a.txt', 'folder/new.txt'] });
    expect(read('a.txt')).toBe('ONE\ntwo\nthree\nfour\nfive\nsix\nstaged\n');
    expect(read('folder/new.txt')).toBe('n\n');
  });

  it('changes nothing when one of the jobs conflicts, and names that job and the file', () => {
    const one = job('jaaaa1', { 'a.txt': read('a.txt').replace('one', 'uno') });
    const two = job('jaaaa2', { 'a.txt': read('a.txt').replace('one', 'eins') });
    const before = state();
    expect(applyJobs([one, two], since)).toEqual({ status: 'conflict', job: 'jaaaa2', files: ['a.txt'] });
    expect(state()).toEqual(before);
  });

  it('takes only the commit of the job when HEAD is on a branch without the work it started from', () => {
    git('switch', '-q', '-c', 'feature');
    write('feature.txt', 'f\n');
    commit('feature');
    const one = job('jaaaa1', { 'b.txt': 'B\n' });
    git('switch', '-q', 'main');
    expect(applyJobs([one], since)).toMatchObject({ status: 'applied', files: ['b.txt'] });
    expect(fs.existsSync(path.join(dir, 'feature.txt'))).toBe(false);
  });

  it('never overwrites an edit that is not staged, a new file or an ignored file, and leaves other edits alone', () => {
    const one = job('jaaaa1', { 'b.txt': 'B\n', 'c.txt': 'c\n' });
    write('b.txt', 'my edit\n');
    refused([one], /b\.txt.*Nothing was changed/s);
    expect(read('b.txt')).toBe('my edit\n');
    git('restore', 'b.txt');
    write('c.txt', 'mine\n');
    refused([one], /c\.txt.*Nothing was changed/s);
    fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), 'c.txt\n');
    refused([one], /c\.txt.*Nothing was changed/s);
    expect(read('c.txt')).toBe('mine\n');
    fs.rmSync(path.join(dir, 'c.txt'));
    write('a.txt', 'my other edit\n');
    expect(applyJobs([one], since).status).toBe('applied');
    expect(read('a.txt')).toBe('my other edit\n');
  });

  it('keeps an ignored file or folder that stands where a folder or file of the job would go', () => {
    const one = job('jaaaa1', { 'x/new.txt': 'n\n' });
    const two = job('jaaaa2', { y: 'n\n' });
    fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), 'x\ny\n');
    write('x', 'mine\n');
    write('y/mine.txt', 'mine\n');
    refused([one], /cannot apply: x would be replaced/);
    refused([two], /cannot apply: y would be replaced/);
    expect(read('x')).toBe('mine\n');
    expect(read('y/mine.txt')).toBe('mine\n');
  });

  it('lets a job turn a tracked file into a folder', () => {
    const one = job('jaaaa1', { 'b.txt': null, 'b.txt/inner.txt': 'i\n' });
    expect(applyJobs([one], since).status).toBe('applied');
    expect(read('b.txt/inner.txt')).toBe('i\n');
  });

  it('says so when the changes are already there', () => {
    const one = job('jaaaa1', { 'b.txt': 'B\n' });
    expect(applyJobs([one], since).status).toBe('applied');
    expect(applyJobs([one], since).status).toBe('nothing');
  });

  it('does not take a file whose time alone changed for an edited one', () => {
    const one = job('jaaaa1', { 'b.txt': 'B\n' });
    fs.utimesSync(path.join(dir, 'b.txt'), new Date(1e12), new Date(1e12));
    expect(applyJobs([one], since).status).toBe('applied');
  });

  it('refuses a job whose record names another repository, and touches neither', () => {
    const one = job('jaaaa1', { 'b.txt': 'B\n' });
    const mine = dir;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix apply & other-'));
    const other = dir;
    cleanups.push(() => fs.rmSync(other, { recursive: true, force: true, maxRetries: 3 }));
    git('init', '-q', '-b', 'main');
    write('b.txt', 'b\n');
    commit('init');
    const wrong = { ...one, task: { ...one.task, repo: other } };
    refused([wrong], /branch is gone/);
    // a branch of that name there, at another commit
    git('branch', 'omnitrix/jaaaa1');
    refused([wrong], /changed after omnitrix checked it/);
    // even a lookup that says all is well does not get it through
    refused([wrong], /Nothing was changed|changed just now|could not/, () => ({ branchMoved: false, uncommitted: [] }));
    expect(read('b.txt')).toBe('b\n');
    dir = mine;
    expect(state().status).toBe('');
    expect(read('b.txt')).toBe('b\n');
  });

  it('refuses jobs of different checkouts in one call', () => {
    const one = job('jaaaa1', { 'b.txt': 'B\n' });
    const other = `${dir}-other`;
    cleanups.push(() => fs.rmSync(other, { recursive: true, force: true, maxRetries: 3 }));
    git('worktree', 'add', '-q', '--detach', other);
    const two = job('jaaaa2', { 'a.txt': 'A\n' });
    refused([one, { ...two, task: { ...two.task, repo: other } }], /different checkouts/);
  });

  it('changes nothing in a dry run', () => {
    const one = job('jaaaa1', { 'b.txt': 'B\n' });
    const before = state();
    expect(applyJobs([one], since, true)).toMatchObject({ status: 'would_apply', files: ['b.txt'] });
    expect(state()).toEqual(before);
  });

  it('refuses work that was rejected, failed its test, is empty or changed after the check', () => {
    const one = job('jaaaa1', { 'b.txt': 'B\n' });
    const with_ = (more: Partial<Job>) => [{ ...one, ...more } as Job];
    refused(with_({ status: 'failed' }), /not a finished code job/);
    refused(with_({ verdict: 'rejected' }), /was rejected/);
    refused(with_({ verify: { ...one.verify!, files: [] } }), /changed no files/);
    refused(with_({ verify: { ...one.verify!, commit: undefined } }), /no record of which commit/);
    refused(with_({ verify: { ...one.verify!, test: { command: 'x', status: 'failed' } } }), /test did not pass \(failed\)/);
    refused(with_({ verify: { ...one.verify!, test: { command: 'x', status: 'running' } } }), /still running/);
    refused([one], /edits that are on no commit \(b\.txt\)/, () => ({ branchMoved: false, uncommitted: ['b.txt'] }));
    refused([one], /changed after omnitrix checked it/, () => ({ branchMoved: true, uncommitted: [] }));
    refused([one], /branch is gone/, () => undefined);
    // the branch moves between the check and the write
    git('branch', '-f', 'omnitrix/jaaaa1', 'main');
    refused([one], /changed just now/, () => ({ branchMoved: false, uncommitted: [] }));
  });

  it('refuses files that git or a coding agent acts on by itself, in any folder and letter case', () => {
    let n = 0;
    for (const file of ['.claude/settings.json', '.MCP.json', 'sub/.gitattributes', '.lfsconfig']) {
      refused([job(`jbbbb${n++}`, { [file]: '{}\n' })], /acts on by itself/);
    }
  });

  it('refuses while a merge is under way', () => {
    const one = job('jaaaa1', { 'b.txt': 'B\n' });
    git('switch', '-q', '-c', 'side');
    write('side.txt', 's\n');
    commit('side');
    git('switch', '-q', 'main');
    git('merge', '--no-ff', '--no-commit', 'side');
    refused([one], /merge.*under way/);
  });

  it('says that no test ran for a job without one, and that a lockfile changed', () => {
    const one = job('jaaaa1', { 'b.txt': 'B\n' });
    one.verify = { ...one.verify!, test: undefined, lockfiles: [{ file: 'package-lock.json' } as never] };
    const text = describeApply(applyJobs([one], since));
    expect(text).toContain('no test ran for jaaaa1');
    expect(text).toContain('omnitrix lockcheck');
    expect(text).not.toContain('combination');
  });

  it('runs no hook of the repository', () => {
    const one = job('jaaaa1', { 'b.txt': 'B\n' });
    const mark = path.join(dir, '.git', 'ran');
    fs.mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'hooks', 'post-index-change'), '#!/bin/sh\necho ran > "$(git rev-parse --git-dir)/ran"\n', { mode: 0o755 });
    expect(applyJobs([one], since).status).toBe('applied');
    expect(fs.existsSync(mark)).toBe(false);
  });

  it('works as a command: exit 0 and one staged change, exit 1 on a conflict or an unknown job', async () => {
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
    const run = (...args: string[]) => new Promise<{ out: string; code: number }>((resolve) =>
      execFile(process.execPath, [cli, 'apply', ...args], { env: { ...process.env, OMNITRIX_HOME: home } }, (e, so, se) => resolve({ out: so + se, code: e ? Number(e.code) : 0 })));
    fs.mkdirSync(files.jobs(), { recursive: true });
    const save = (j: Job) => fs.writeFileSync(path.join(files.jobs(), `${j.id}.json`), JSON.stringify(j));
    save(job('jaaaa1', { 'b.txt': 'B\n' }));
    save(job('jaaaa2', { 'b.txt': 'other\n' }));
    expect(await run('jaaaa1', 'jaaaa2')).toMatchObject({ code: 1, out: expect.stringContaining('conflict: job jaaaa2') });
    expect(await run('jzzzz9')).toMatchObject({ code: 1, out: expect.stringContaining('no job') });
    expect(await run('jaaaa1', 'jaaaa1')).toMatchObject({ code: 0, out: expect.stringContaining('1 file, staged and not committed') });
    expect(read('b.txt')).toBe('B\n');
  }, 60_000);
});
