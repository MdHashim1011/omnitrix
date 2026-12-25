import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyJobs } from '../src/apply.js';
import { gitBefore, gitChanges } from '../src/git-before.js';
import { allowHeld, heldSettings, sharedFolder } from '../src/git-guard.js';
import { asTheyAre } from '../src/git-watch.js';
import { gitState } from '../src/handover.js';
import type { Job } from '../src/types.js';
import { branchTip, createWorktree, discardWorktree, finishWorktree, rebaseBranch } from '../src/worktree.js';
import { tempHome } from './helpers.js';

// Every program planted here only adds a line to a file and passes on what it reads.

const cleanups: (() => unknown)[] = [];
let home = '';
let box = '';
let marks = '';
const slash = (p: string) => p.replaceAll('\\', '/');
const git = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'maintenance.auto=false', '-c', 'core.hooksPath=/none', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const started = () => (fs.existsSync(marks) ? [...new Set(fs.readFileSync(marks, 'utf8').trim().split('\n'))] : []);
const run = (name: string) => `sh '${slash(path.join(box, 'mark.sh'))}' ${name}`;
const POINTER = "sed 's/^raw/pointer/'";
const CONTENT = "sed 's/^pointer/raw/'";

/** A repository whose *.bin files go through a filter called lfs, which stands in for Git LFS. */
function makeRepo(filter = 'lfs'): string {
  const dir = fs.mkdtempSync(path.join(box, 'repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['core.autocrlf', 'false'], ['user.name', 't'], ['user.email', 't@t'], ['filter.lfs.clean', POINTER], ['filter.lfs.smudge', CONTENT], ['filter.lfs.required', 'true']]) git(dir, 'config', k!, v!);
  fs.writeFileSync(path.join(dir, '.gitattributes'), `*.bin filter=${filter} -text\n`);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(dir, `p${i}.bin`), `raw${i}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'one');
  return dir;
}
/** What a job of its own did in the repository: a finished one, with a commit that changes a.txt. */
function finished(repo: string, id: string): Job {
  const wt = createWorktree(repo, id);
  fs.writeFileSync(path.join(wt.path, 'a.txt'), `${id}\n`);
  finishWorktree(wt.path, 'work', wt.gitDir, wt);
  return { id, status: 'done', createdAt: 1, updatedAt: 1, attempts: [], task: { title: 't', type: 'code', prompt: 'x', repo }, worktree: { path: wt.path, branch: wt.branch }, verify: { files: ['a.txt'], commit: branchTip(repo, wt.branch) } } as Job;
}
/** A job that runs: its checkout, and what omnitrix noted before. */
function running(repo: string, id: string) {
  const wt = createWorktree(repo, id);
  const before = gitBefore(wt.gitDir);
  cleanups.push(before.stop);
  return { wt, before };
}
const apply = (job: Job, dry = false) => applyJobs([job], () => ({ branchMoved: false, uncommitted: [] }), dry);
const heldKeys = (repo: string) => Object.keys(heldSettings(sharedFolder(repo)!)?.keys ?? {}).sort();
const allow = (repo: string) => {
  const common = sharedFolder(repo)!;
  allowHeld(common, asTheyAre(common, heldSettings(common)!));
};
const heldFile = () => path.join(home, 'held-git-settings.json');

beforeEach(() => {
  home = tempHome();
  // the computer may have a real Git LFS
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(home, 'gitconfig'));
  cleanups.push(() => vi.unstubAllEnvs());
  box = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-guard-'));
  marks = path.join(box, 'marks.txt');
  fs.writeFileSync(path.join(box, 'mark.sh'), `echo "$1" >> '${slash(marks)}'\ncase "$1" in clean|smudge) cat;; esac\n`);
  cleanups.push(() => fs.rmSync(box, { recursive: true, force: true, maxRetries: 3 }));
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe('a program that a job plants while it still runs', () => {
  const plant = (repo: string) => {
    for (const k of ['clean', 'smudge']) git(repo, 'config', `filter.lfs.${k}`, run(k));
  };

  it('is not started by a second job, apply, a rebase or a look at the repository', () => {
    const repo = makeRepo();
    const old = finished(repo, 'jold');
    const other = running(repo, 'jother');
    const { before } = running(repo, 'jplant');
    plant(repo);
    expect(apply(old, true).status).toBe('would_apply');
    fs.writeFileSync(path.join(other.wt.path, 'p1.bin'), 'raw other\n');
    finishWorktree(other.wt.path, 'work', other.wt.gitDir, other.wt);
    // it goes on with the filter from before
    expect(git(repo, 'show', `${other.wt.branch}:p1.bin`)).toBe('pointer other');
    const next = createWorktree(repo, 'jnext');
    expect(fs.readFileSync(path.join(next.path, 'p0.bin'), 'utf8')).toBe('raw0\n');
    discardWorktree(repo, next.path, next.branch);
    fs.writeFileSync(path.join(repo, 'c.txt'), 'c');
    git(repo, 'add', 'c.txt');
    fs.utimesSync(path.join(repo, 'p1.bin'), 1e9, 1e9);
    gitState(repo);
    expect(apply(old).status).toBe('applied');
    git(repo, '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.required=false', 'commit', '-q', '-m', 'two');
    expect(started()).toEqual([]);
    const later = { ...finished(repo, 'jlater') };
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'three');
    expect(rebaseBranch(repo, 'jlater', later.worktree!.branch, later.worktree!.path).status).toBe('rebased');
    expect(started()).toEqual([]);
    expect(gitChanges(before)).toEqual(['.git/config: filter.lfs.clean', '.git/config: filter.lfs.smudge']);
  }, 240_000);

  it('is not started by another process of omnitrix either, which finds the notes of the first', async () => {
    const repo = makeRepo();
    const { wt, before } = running(repo, 'jplant');
    vi.resetModules();
    const theirs = await import('../src/worktree.js');
    plant(repo);
    // the settings of another folder, through the link in the checkout of the job that runs
    const link = path.join(wt.gitDir, 'commondir');
    const was = fs.readFileSync(link, 'utf8');
    fs.writeFileSync(link, `${slash(box)}\n`);
    const next = theirs.createWorktree(repo, 'jnext');
    fs.writeFileSync(path.join(next.path, 'p1.bin'), 'raw next\n');
    theirs.finishWorktree(next.path, 'work', next.gitDir, next);
    expect(started()).toEqual([]);
    expect(git(repo, 'show', `${next.branch}:p1.bin`)).toBe('pointer next');
    expect(fs.readFileSync(link, 'utf8')).toBe(was);
    expect(gitChanges(before)).toContain('.git/worktrees/jplant/commondir');
    const notes = path.join(home, 'git-before');
    expect(fs.readdirSync(notes)).toHaveLength(1);
    expect(fs.readFileSync(path.join(notes, fs.readdirSync(notes)[0]!), 'utf8')).not.toContain('mark.sh');
    before.stop();
    expect(fs.readdirSync(notes)).toEqual([]);
  }, 120_000);

  it('leaves alone what changed in another repository, and notes of a process that is gone', () => {
    const [repo, other] = [makeRepo(), makeRepo()];
    const { before } = running(repo, 'jhere');
    const notes = path.join(home, 'git-before');
    const file = path.join(notes, fs.readdirSync(notes)[0]!);
    const gone = path.join(notes, 'gone.json');
    fs.writeFileSync(gone, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), id: 'gone', owner: '999999999.x' }));
    git(other, 'config', 'filter.lfs.clean', run('clean'));
    createWorktree(other, 'jthere');
    expect(heldKeys(other)).toEqual([]);
    expect(heldKeys(repo)).toEqual([]);
    expect(fs.existsSync(gone)).toBe(false);
    before.stop();
    git(repo, 'config', 'filter.lfs.clean', run('clean'));
    createWorktree(repo, 'jafter');
    expect(heldKeys(repo)).toEqual([]);
  }, 120_000);

  it('keeps no value of a setting that can hold a password in its notes', () => {
    const repo = makeRepo();
    git(repo, 'config', 'http.extraHeader', 'token-one');
    git(repo, 'config', 'url.https://me:token-two@example.com/.insteadOf', 'x:');
    running(repo, 'jsecret');
    const notes = path.join(home, 'git-before');
    expect(fs.readFileSync(path.join(notes, fs.readdirSync(notes)[0]!), 'utf8')).not.toMatch(/token/);
  }, 60_000);
});

describe('settings that are held', () => {
  it('are used again once allowed, also while the job that changed them runs, but not a change after that', () => {
    const repo = makeRepo();
    running(repo, 'jrun');
    git(repo, 'config', 'filter.lfs.clean', "sed 's/^raw/mine/'");
    gitState(repo);
    expect(heldKeys(repo)).toEqual(['filter.lfs.clean']);
    allow(repo);
    gitState(repo);
    expect(heldKeys(repo)).toEqual([]);
    git(repo, 'config', 'filter.lfs.clean', run('clean'));
    gitState(repo);
    expect(heldKeys(repo)).toEqual(['filter.lfs.clean']);
  }, 60_000);

  it('stay held when the list is deleted or emptied without --allow, and the list says so', () => {
    const repo = makeRepo();
    const { before } = running(repo, 'jrun');
    git(repo, 'config', 'filter.lfs.clean', run('clean'));
    gitChanges(before);
    before.stop();
    for (const text of [undefined, '{}', '[broken', '{"x":1}']) {
      if (text === undefined) fs.rmSync(heldFile());
      else fs.writeFileSync(heldFile(), text);
      expect(heldKeys(repo)).toEqual(['filter.lfs.clean']);
      expect(heldSettings(sharedFolder(repo)!)!.restored).toBe(true);
    }
    expect(fs.readFileSync(heldFile(), 'utf8')).toContain('filter.lfs.clean');
    allow(repo);
    expect(heldKeys(repo)).toEqual([]);
  }, 60_000);
});
