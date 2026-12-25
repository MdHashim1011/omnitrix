import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyJobs } from '../src/apply.js';
import type { Job } from '../src/types.js';
import { behind, branchTip, changedFiles, createWorktree, finishWorktree, GitFacts, headKept, openRepo, rawAndStat, repoProblem, sinceCheck } from '../src/worktree.js';
import { tempHome } from './helpers.js';

// One git call often answers several questions. These tests hold what each answer has to say all the same.

const cleanups: (() => unknown)[] = [];
const gitIn = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-answers-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  gitIn(dir, 'init', '-q', '-b', 'main');
  gitIn(dir, 'config', 'core.autocrlf', 'false');
  fs.mkdirSync(path.join(dir, 'folder'));
  fs.writeFileSync(path.join(dir, 'folder', 'a b.txt'), 'one\ntwo\nthree\nfour\n');
  fs.writeFileSync(path.join(dir, 'z.txt'), 'z\n');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-q', '-m', 'one');
  return dir;
}
beforeEach(() => tempHome());
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe('the repository a task names', () => {
  it('is found from a folder inside it, with the commit it is at', () => {
    const repo = makeRepo();
    expect(openRepo(path.join(repo, 'folder'))).toEqual({ root: gitIn(repo, 'rev-parse', '--show-toplevel'), head: gitIn(repo, 'rev-parse', 'HEAD') });
  }, 60_000);

  it('is one without commits too, and neither its .git folder nor a plain folder is one', () => {
    const repo = makeRepo();
    gitIn(repo, 'checkout', '-q', '--orphan', 'empty');
    expect(openRepo(repo)).toEqual({ root: gitIn(repo, 'rev-parse', '--show-toplevel') });
    expect(repoProblem(repo)).toBeUndefined();
    expect(() => createWorktree(repo, 'jempty1')).toThrow(/worktree add.*failed/);
    expect(repoProblem(path.join(repo, '.git'))).toMatch(/not a git repository/);
    expect(() => createWorktree(path.join(repo, '.git'), 'jempty2')).toThrow(/not a git repository/);
  }, 60_000);

  it('gives the git folder of a new checkout, also when git writes it relative to the checkout', () => {
    const repo = makeRepo();
    gitIn(repo, 'config', 'worktree.useRelativePaths', 'true');
    const wt = createWorktree(repo, 'jrel1');
    expect(fs.realpathSync.native(wt.gitDir)).toBe(fs.realpathSync.native(gitIn(wt.path, 'rev-parse', '--absolute-git-dir')));
    expect(path.isAbsolute(wt.gitDir)).toBe(true);
    expect(wt.base).toBe(gitIn(wt.path, 'rev-parse', 'HEAD'));
  }, 60_000);
});

describe('what a job changed', () => {
  for (const renames of ['true', 'copies', 'false']) {
    it(`names both ends of a move, in git's order, with diff.renames=${renames}`, () => {
      const repo = makeRepo();
      gitIn(repo, 'config', 'diff.renames', renames);
      const wt = createWorktree(repo, 'jmove1');
      fs.copyFileSync(path.join(wt.path, 'folder', 'a b.txt'), path.join(wt.path, 'copy.txt'));
      fs.appendFileSync(path.join(wt.path, 'folder', 'a b.txt'), 'five\n');
      fs.renameSync(path.join(wt.path, 'z.txt'), path.join(wt.path, 'folder', 'ü.txt'));
      const fin = finishWorktree(wt.path, 'work', wt.gitDir, { ...wt, root: wt.root });
      expect(fin.made!.files).toEqual(['copy.txt', 'folder/a b.txt', 'folder/ü.txt', 'z.txt']);
      expect(fin.made!.files).toEqual(changedFiles(wt.path, wt.gitDir));
      expect(fin.made!.commit).toBe(branchTip(repo, wt.branch));
      expect(fin.diffStat).toBe(gitIn(wt.path, 'diff', '--stat', 'HEAD~1', 'HEAD', '--'));
    }, 60_000);
  }

  it('is not read from a commit that does not stand on the start of the job', () => {
    const repo = makeRepo();
    const wt = createWorktree(repo, 'jother1');
    // the same branch name in another repository, on another commit
    const other = makeRepo();
    fs.writeFileSync(path.join(other, 'theirs.txt'), 'x');
    gitIn(other, 'add', '-A');
    gitIn(other, 'commit', '-q', '-m', 'two');
    fs.writeFileSync(path.join(other, 'theirs.txt'), 'y');
    gitIn(other, 'commit', '-q', '-a', '-m', 'three');
    gitIn(other, 'branch', wt.branch);
    fs.writeFileSync(path.join(wt.path, 'mine.txt'), 'x');
    const fin = finishWorktree(wt.path, 'work', wt.gitDir, { ...wt, root: other });
    expect(fin.made).toBeUndefined();
    expect(fin.diffStat).toMatch(/mine\.txt/);
  }, 60_000);

  it('does not hold agent settings that omnitrix took out, alone or beside other work', () => {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, '.claude'));
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), '{}');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'settings');
    const one = createWorktree(repo, 'jagent1');
    expect(finishWorktree(one.path, 'work', one.gitDir, one)).toEqual({ diffStat: 'no changes', changed: false });
    expect(gitIn(one.path, 'diff', '--cached', '--name-only')).toBe('');
    const two = createWorktree(repo, 'jagent2');
    fs.writeFileSync(path.join(two.path, 'new.txt'), 'x');
    expect(finishWorktree(two.path, 'work', two.gitDir, two).made!.files).toEqual(['new.txt']);
    expect(gitIn(repo, 'ls-tree', '-r', '--name-only', two.branch, '.claude')).toBe('.claude/settings.json');
  }, 60_000);

  it('is refused when the list is cut short', () => {
    expect(() => rawAndStat(':100644 100644 a b M\0name without an end')).toThrow(/unexpected/);
  });
});

describe('the branch a job is committed on', () => {
  const branchIs = (wt: ReturnType<typeof createWorktree>) => {
    fs.writeFileSync(path.join(wt.path, 'mine.txt'), 'x');
    const fin = finishWorktree(wt.path, 'work', wt.gitDir, wt);
    expect(fin.made!.files).toEqual(['mine.txt']);
    expect(gitIn(wt.root, 'rev-parse', `${wt.branch}~1`)).toBe(wt.base);
  };
  it('is the one of the job after the worker switched, detached HEAD, committed or made it symbolic', () => {
    const repo = makeRepo();
    const switched = createWorktree(repo, 'jhead1');
    gitIn(switched.path, 'switch', '-q', '-c', 'theirs');
    branchIs(switched);
    expect(gitIn(repo, 'rev-parse', 'theirs')).toBe(switched.base);
    const detached = createWorktree(repo, 'jhead2');
    gitIn(detached.path, 'switch', '-q', '--detach');
    branchIs(detached);
    const committed = createWorktree(repo, 'jhead3');
    gitIn(committed.path, 'commit', '-q', '--allow-empty', '-m', 'own');
    branchIs(committed);
    const symbolic = createWorktree(repo, 'jhead4');
    gitIn(repo, 'branch', 'victim');
    gitIn(repo, 'symbolic-ref', `refs/heads/${symbolic.branch}`, 'refs/heads/victim');
    branchIs(symbolic);
    expect(gitIn(repo, 'rev-parse', 'victim')).toBe(symbolic.base);
  }, 120_000);

  it('is named by HEAD itself afterwards, not through another branch that can be pointed elsewhere', () => {
    const repo = makeRepo();
    const wt = createWorktree(repo, 'jhead5');
    gitIn(repo, 'symbolic-ref', 'refs/heads/between', `refs/heads/${wt.branch}`);
    gitIn(wt.path, 'symbolic-ref', 'HEAD', 'refs/heads/between');
    branchIs(wt);
    expect(fs.readFileSync(path.join(wt.gitDir, 'HEAD'), 'utf8')).toBe(`ref: refs/heads/${wt.branch}\n`);
  }, 60_000);
});

describe('the state of a checkout', () => {
  function finished(id: string) {
    const repo = makeRepo();
    const wt = createWorktree(repo, id);
    fs.writeFileSync(path.join(wt.path, 'mine.txt'), 'x');
    const { commit } = finishWorktree(wt.path, 'work', wt.gitDir, wt).made!;
    return { repo, wt, commit };
  }

  it('names edited files whole, with spaces, and files in conflict', () => {
    const { repo, wt, commit } = finished('jstate1');
    fs.appendFileSync(path.join(wt.path, 'folder', 'a b.txt'), 'edit\n');
    fs.rmSync(path.join(wt.path, 'z.txt'));
    const blob = gitIn(repo, 'rev-parse', 'HEAD:z.txt');
    const zero = '0'.repeat(blob.length);
    spawnSync('git', ['update-index', '--index-info'], { cwd: wt.path, input: `0 ${zero}\tmine.txt\n100644 ${blob} 1\tmine.txt\n100644 ${blob} 2\tmine.txt\n` });
    expect(sinceCheck(repo, wt.branch, commit, wt.path, wt.gitDir)!.uncommitted.sort()).toEqual(['folder/a b.txt', 'mine.txt', 'z.txt']);
  }, 60_000);

  it('tells a commit that only the checkout holds from one that a branch holds', () => {
    const { repo, wt, commit } = finished('jstate2');
    const kept = () => {
      const facts = new GitFacts(repo);
      sinceCheck(repo, wt.branch, commit, wt.path, wt.gitDir, facts);
      return [headKept(repo, wt.branch, wt.path, wt.gitDir, facts), headKept(repo, wt.branch, wt.path, wt.gitDir)];
    };
    expect(kept()).toEqual([true, true]);
    gitIn(wt.path, 'switch', '-q', '--detach');
    gitIn(wt.path, 'commit', '-q', '--allow-empty', '-m', 'only here');
    expect(kept()).toEqual([false, false]);
    gitIn(wt.path, 'branch', 'saved');
    expect(kept()).toEqual([true, true]);
  }, 60_000);

  it('sees a commit on no branch that was made after the state was read', () => {
    const { repo, wt, commit } = finished('jstate5');
    const facts = new GitFacts(repo);
    sinceCheck(repo, wt.branch, commit, wt.path, wt.gitDir, facts);
    gitIn(wt.path, 'switch', '-q', '--detach');
    gitIn(wt.path, 'commit', '-q', '--allow-empty', '-m', 'only here');
    expect(headKept(repo, wt.branch, wt.path, wt.gitDir, facts)).toBe(false);
  }, 60_000);

  it('is read without a comparison to an upstream branch, which can take long or fail', () => {
    const { repo, wt, commit } = finished('jstate6');
    const lost = spawnSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: repo, encoding: 'utf8', input: `tree ${gitIn(repo, 'rev-parse', 'HEAD^{tree}')}\nparent ${'1'.repeat(40)}\nauthor t <t@t> 1700000000 +0000\ncommitter t <t@t> 1700000000 +0000\n\nx\n` }).stdout.trim();
    fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'far'), `${lost}\n`);
    gitIn(repo, 'config', `branch.${wt.branch}.remote`, '.');
    gitIn(repo, 'config', `branch.${wt.branch}.merge`, 'refs/heads/far');
    expect(sinceCheck(repo, wt.branch, commit, wt.path, wt.gitDir)).toEqual({ branchMoved: false, uncommitted: [] });
  }, 60_000);

  it('knows how far the repository moved, and nothing once the branch is merged', () => {
    const { repo, wt } = finished('jstate3');
    expect(behind(repo, wt.branch)).toEqual({ commits: 0, files: [] });
    fs.writeFileSync(path.join(repo, 'later.txt'), 'x');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'later');
    expect(behind(repo, wt.branch)).toEqual({ commits: 1, files: ['later.txt'] });
    gitIn(repo, 'merge', '-q', '--no-edit', wt.branch);
    expect(behind(repo, wt.branch)).toBeUndefined();
  }, 60_000);

  it('stops an apply while a merge is under way, also when the task names a folder inside the repository', () => {
    const { repo, wt, commit } = finished('jstate4');
    const job = { id: 'jstate4', status: 'done', createdAt: 1, updatedAt: 1, attempts: [], task: { title: 't', type: 'code', prompt: 'x', repo: path.join(repo, 'folder') }, worktree: { path: wt.path, branch: wt.branch }, verify: { files: ['mine.txt'], commit } } as unknown as Job;
    const run = () => applyJobs([job], () => ({ branchMoved: false, uncommitted: [] }));
    fs.writeFileSync(path.join(repo, '.git', 'MERGE_HEAD'), `${commit}\n`);
    expect(run()).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/under way/) });
    fs.rmSync(path.join(repo, '.git', 'MERGE_HEAD'));
    expect(run()).toMatchObject({ status: 'applied', files: ['mine.txt'] });
  }, 60_000);

  // Windows allows no line break in a name
  it.skipIf(process.platform === 'win32')('is applied to a repository whose folder has a line break in its name', () => {
    const { repo, wt, commit } = finished('jstate7');
    const odd = `${repo}\nodd`;
    fs.renameSync(repo, odd);
    cleanups.push(() => fs.rmSync(odd, { recursive: true, force: true, maxRetries: 3 }));
    const job = { id: 'jstate7', status: 'done', createdAt: 1, updatedAt: 1, attempts: [], task: { title: 't', type: 'code', prompt: 'x', repo: odd }, worktree: { path: wt.path, branch: wt.branch }, verify: { files: ['mine.txt'], commit } } as unknown as Job;
    expect(applyJobs([job], () => ({ branchMoved: false, uncommitted: [] }))).toMatchObject({ status: 'applied', files: ['mine.txt'] });
  }, 60_000);
});
