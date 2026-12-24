import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitAsync } from '../src/programs.js';
import { behind, branchMerged, branchTip, changedFiles, createWorktree, fileText, finishWorktree } from '../src/worktree.js';
import { tempHome } from './helpers.js';

// All checkouts of a repository share one git folder. A worker can write there that git is to show another commit or
// file in place of the real one, and that counts for omnitrix and for the user as well.

const cleanups: (() => unknown)[] = [];
const git = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const infoOf = (repo: string, name: string) => path.join(repo, '.git', 'info', name);
function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-shared-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'good\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'one');
  return dir;
}
function later(repo: string): void {
  fs.writeFileSync(path.join(repo, 'later.txt'), 'x');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'later');
}
beforeEach(() => {
  tempHome();
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe('what a worker puts in place of a real object', () => {
  it('hides no changed file and no content', async () => {
    const repo = makeRepo();
    const good = git(repo, 'rev-parse', 'main:a.txt');
    const wt = createWorktree(repo, 'jshared1');
    fs.writeFileSync(path.join(wt.path, 'a.txt'), 'evil\n');
    git(wt.path, 'add', '-A');
    // the start of the job now seems to hold the change already, and the changed file seems to be the old one
    git(repo, 'replace', wt.base, git(repo, 'commit-tree', git(wt.path, 'write-tree'), '-m', 'x'));
    git(repo, 'replace', git(wt.path, 'rev-parse', ':a.txt'), good);
    fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b\n');
    const fin = finishWorktree(wt.path, 'work', wt.gitDir, wt);
    expect(fin.made!.files).toEqual(['a.txt', 'b.txt']);
    expect(fin.diffStat).toMatch(/a\.txt/);
    expect(changedFiles(wt.path, wt.gitDir)).toEqual(['a.txt', 'b.txt']);
    expect(fileText(wt.path, 'HEAD', 'a.txt', wt.gitDir, 1000)).toBe('evil\n');
    expect(await gitAsync(['cat-file', 'blob', `${wt.branch}:a.txt`], { cwd: repo, timeout: 60_000, maxBuffer: 1000 })).toBe('evil\n');
  }, 90_000);

  for (const way of ['replacement', 'graft']) {
    it(`does not make work look merged, by a ${way}`, () => {
      const repo = makeRepo();
      const wt = createWorktree(repo, 'jshared2');
      fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b\n');
      finishWorktree(wt.path, 'work', wt.gitDir, wt);
      later(repo);
      const [head, tip] = [git(repo, 'rev-parse', 'HEAD'), branchTip(repo, wt.branch)!];
      if (way === 'graft') fs.writeFileSync(infoOf(repo, 'grafts'), `${head} ${wt.base} ${tip}\n`);
      else git(repo, 'replace', head, git(repo, 'commit-tree', `${head}^{tree}`, '-p', wt.base, '-p', tip, '-m', 'x'));
      // the user's own git takes it for merged
      expect(git(repo, 'branch', '--merged', 'main')).toContain(wt.branch);
      expect(branchMerged(repo, wt.branch)).toBe(false);
      expect(behind(repo, wt.branch)).toEqual({ commits: 1, files: ['later.txt'] });
    }, 90_000);
  }
});
