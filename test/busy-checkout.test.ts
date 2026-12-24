import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanOld } from '../src/clean.js';
import { files, writeJson } from '../src/store.js';
import { createScratch, createWorktree, discardWorktree, rebaseBranch } from '../src/worktree.js';
import { tempHome } from './helpers.js';

const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', windowsHide: true });
const old = Date.now() - 30 * 24 * 3600_000;
let home = '';
let repo = '';
const held: (() => Promise<void>)[] = [];

beforeEach(() => {
  home = tempHome();
  repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'one');
});
afterEach(async () => {
  vi.restoreAllMocks();
  while (held.length) await held.pop()!();
});

/** A program whose current folder is this one, as a terminal open in it. Returns what closes it. */
async function standIn(dir: string): Promise<() => Promise<void>> {
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("in");setTimeout(()=>{},120000)'], { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const gone = new Promise<void>((r) => child.on('exit', () => r()));
  await new Promise<void>((r) => child.stdout.once('data', () => r()));
  const close = async () => {
    child.kill();
    await gone;
  };
  held.push(close);
  return close;
}

function job(id: string) {
  const wt = createWorktree(repo, id);
  fs.writeFileSync(path.join(wt.path, 'b.txt'), id);
  git(wt.path, 'add', '-A');
  git(wt.path, 'commit', '-q', '-m', 'work');
  const commit = git(wt.path, 'rev-parse', 'HEAD').stdout.trim();
  // the work ended a little later than the files were written
  writeJson(path.join(files.jobs(), `${id}.json`), { id, task: { title: 't', type: 'code', prompt: 'p', repo }, status: 'done', verdict: 'rejected', createdAt: old, updatedAt: old, attempts: [{ accountId: 'a', model: 'm', startedAt: old, endedAt: Date.now() + 60_000, ok: true }], worktree: { path: wt.path, branch: wt.branch, gitDir: wt.gitDir }, verify: { files: ['b.txt'], commit } });
  return wt;
}
const hasRecord = (id: string) => fs.existsSync(path.join(files.jobs(), `${id}.json`));

// only Windows refuses to delete a folder that is the current folder of a program
describe.runIf(process.platform === 'win32')('a checkout that a program uses', () => {
  it('does not stop clean, which keeps that job whole and removes the others', async () => {
    const one = job('jbusy1');
    const two = job('jbusy2');
    const close = await standIn(one.path);
    const out = cleanOld({ days: 14, branches: true });
    expect(out).toMatchObject({ jobs: 1, trees: 1, held: [{ path: one.path, busy: true, reason: expect.stringMatching(/^a program uses this folder/) }], deleted: [{ name: two.branch }] });
    expect([hasRecord('jbusy1'), hasRecord('jbusy2')]).toEqual([true, false]);
    expect(git(repo, 'branch', '--list', one.branch).stdout).toContain(one.branch);
    expect(fs.readdirSync(one.path).sort()).toEqual(['.git', 'a.txt', 'b.txt']);
    await close();
    expect(cleanOld({ days: 14, branches: true })).toMatchObject({ jobs: 1, trees: 1, held: [], deleted: [{ name: one.branch }] });
  }, 180_000);

  it('does not stop clean when it is a read-only copy, whose job record stays to name the repository', async () => {
    const copy = createScratch(repo, 'jbusy3');
    fs.utimesSync(copy.path, old / 1000, old / 1000);
    writeJson(path.join(files.jobs(), 'jbusy3.json'), { id: 'jbusy3', task: { title: 't', type: 'review', prompt: 'p', repo }, status: 'failed', createdAt: old, updatedAt: old, attempts: [] });
    const close = await standIn(copy.path);
    expect(cleanOld({ days: 14 })).toMatchObject({ jobs: 0, trees: 0, held: [{ path: copy.path, busy: true }] });
    expect(hasRecord('jbusy3')).toBe(true);
    await close();
    expect(cleanOld({ days: 14 })).toMatchObject({ jobs: 1, trees: 1, held: [] });
    expect(git(repo, 'worktree', 'list').stdout).not.toContain('jbusy3');
  }, 180_000);

  it('is left complete by a refused rebase, and the next rebase works once the program is closed', async () => {
    const wt = job('jbusy4');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
    const tip = git(repo, 'rev-parse', wt.branch).stdout;
    const close = await standIn(wt.path);
    const refused = rebaseBranch(repo, 'jbusy4', wt.branch, wt.path);
    expect(refused).toMatchObject({ status: 'not_possible', reason: expect.stringContaining('a program uses this folder') });
    expect(fs.readdirSync(wt.path).sort()).toEqual(['.git', 'a.txt', 'b.txt']);
    expect(git(wt.path, 'status', '--porcelain').stdout).toBe('');
    expect(git(repo, 'rev-parse', wt.branch).stdout).toBe(tip);
    expect(fs.readdirSync(files.worktrees())).toEqual(['jbusy4']);
    await close();
    expect(rebaseBranch(repo, 'jbusy4', wt.branch, wt.path)).toMatchObject({ status: 'rebased', path: wt.path });
    expect(fs.readdirSync(wt.path).sort()).toEqual(['.git', 'a.txt', 'b.txt']);
  }, 180_000);

  it('is named where it is when it was moved aside and cannot be moved back, and nothing in it is deleted', () => {
    const wt = job('jbusy6');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).includes('.moving-')) throw new Error('in use');
      rename(from, to);
    });
    const out = rebaseBranch(repo, 'jbusy6', wt.branch, wt.path);
    const aside = path.join(files.worktrees(), fs.readdirSync(files.worktrees()).find((n) => n.startsWith('jbusy6.moving-'))!);
    expect(out).toMatchObject({ status: 'not_possible', reason: expect.stringContaining(`the folder is now at ${aside}`) });
    expect(fs.readdirSync(aside).sort()).toEqual(['.git', 'a.txt', 'b.txt']);
  }, 180_000);

  it('still lets a job start again on another account, in the emptied folder', async () => {
    const wt = createWorktree(repo, 'jbusy5');
    await standIn(wt.path);
    discardWorktree(repo, wt.path, wt.branch);
    expect(createWorktree(repo, 'jbusy5').path).toBe(wt.path);
  }, 180_000);
});
