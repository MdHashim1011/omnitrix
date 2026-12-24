import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { files, writeJson } from '../src/store.js';
import { branchTip, createWorktree, filledSubmodules, finishWorktree, GitFacts, objectIds, readCheckouts, sinceCheck } from '../src/worktree.js';
import { tempHome, writeConfig } from './helpers.js';

const cleanups: (() => unknown)[] = [];
beforeEach(() => tempHome());
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const git = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const temp = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
};

/** A repository, with a submodule "sub" that is recorded but not fetched when `link` is set. */
function makeRepo(link: boolean): string {
  const dir = temp('omnitrix-nested-');
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'README.md'), 'v1');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'one');
  if (link) {
    git(dir, 'update-index', '--add', '--cacheinfo', `160000,${git(dir, 'rev-parse', 'HEAD')},sub`);
    git(dir, 'commit', '-q', '-m', 'link');
  }
  return dir;
}

/** Makes a folder of the checkout, "sub" by default, a repository whose own settings run a command that leaves a mark; returns the mark. */
function plantRepo(checkout: string, name = 'sub'): string {
  const mark = path.join(temp('omnitrix-mark-'), 'ran');
  const sub = path.join(checkout, name);
  fs.mkdirSync(sub, { recursive: true });
  git(sub, 'init', '-q');
  fs.writeFileSync(path.join(sub, 'f'), 'hi');
  fs.writeFileSync(path.join(sub, '.gitattributes'), '* filter=x\n');
  git(sub, 'add', '-A');
  git(sub, 'commit', '-q', '-m', 'sub');
  git(sub, 'config', 'filter.x.clean', `touch '${mark.replaceAll('\\', '/')}'; cat`);
  touch(sub);
  return mark;
}

/** Same text, another time: git has to read the file again, through the filter, to know whether it changed. */
function touch(sub: string): void {
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(sub, 'f'), later, later);
}

describe('a repository a worker makes inside its checkout', () => {
  it('runs none of its commands when the work is committed or looked at later', () => {
    const repo = makeRepo(false);
    const wt = createWorktree(repo, 'jnest1');
    const mark = plantRepo(wt.path);
    finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(git(repo, 'ls-tree', wt.branch, 'sub')).toMatch(/^160000 commit/);
    expect(fs.existsSync(mark)).toBe(false);
    const tip = branchTip(repo, wt.branch)!;
    touch(path.join(wt.path, 'sub'));
    expect(sinceCheck(repo, wt.branch, tip, wt.path, wt.gitDir)).toEqual({ branchMoved: false, uncommitted: [] });
    expect(fs.existsSync(mark)).toBe(false);
    // the setup is a real one: without the option, git runs the command
    git(wt.path, 'status', '--porcelain');
    expect(fs.existsSync(mark)).toBe(true);
  }, 180_000);

  it('runs none of its commands when the repository already records a submodule there, and its commit is still taken', () => {
    const repo = makeRepo(true);
    const wt = createWorktree(repo, 'jnest2');
    const mark = plantRepo(wt.path);
    const { changed } = finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(fs.existsSync(mark)).toBe(false);
    expect(changed).toBe(true);
    expect(git(repo, 'ls-tree', wt.branch, 'sub')).toContain(git(path.join(wt.path, 'sub'), 'rev-parse', 'HEAD'));
  }, 180_000);

  it('is not fooled by a mark that tells git to skip the submodule', () => {
    const repo = makeRepo(true);
    const wt = createWorktree(repo, 'jnest10');
    const mark = plantRepo(wt.path);
    const at = git(path.join(wt.path, 'sub'), 'rev-parse', 'HEAD');
    // git looks inside for edits once the commit it has recorded is the one checked out there
    git(wt.path, 'update-index', '--cacheinfo', `160000,${at},sub`);
    git(wt.path, 'update-index', '--skip-worktree', 'sub');
    finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(fs.existsSync(mark)).toBe(false);
    expect(git(repo, 'ls-tree', wt.branch, 'sub')).toContain(at);
  }, 60_000);

  it('leaves a submodule that was not fetched as it is', () => {
    const repo = makeRepo(true);
    const wt = createWorktree(repo, 'jnest3');
    fs.writeFileSync(path.join(wt.path, 'new.txt'), 'x');
    finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(git(repo, 'diff', '--name-only', `${wt.branch}~1`, wt.branch)).toBe('new.txt');
    expect(filledSubmodules(wt.path, wt.gitDir)).toEqual([]);
  }, 180_000);

  it('takes the commit of an ignored one, and leaves one without a commit and an empty .git as they are', () => {
    const repo = makeRepo(false);
    const head = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'v/\n');
    git(repo, 'add', '-A');
    for (const p of ['v/lib', 'unborn', 'bad', 'gone']) git(repo, 'update-index', '--add', '--cacheinfo', `160000,${head},${p}`);
    git(repo, 'commit', '-q', '-m', 'links');
    const wt = createWorktree(repo, 'jnest6');
    const mark = plantRepo(wt.path, 'v/lib');
    git(path.join(wt.path, 'unborn'), 'init', '-q');
    fs.mkdirSync(path.join(wt.path, 'bad', '.git'), { recursive: true });
    fs.writeFileSync(path.join(wt.path, 'bad', 'file'), 'x');
    fs.rmSync(path.join(wt.path, 'gone'), { recursive: true });
    finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(fs.existsSync(mark)).toBe(false);
    expect(git(repo, 'diff', '--name-status', `${wt.branch}~1`, wt.branch).split('\n')).toEqual(['D\tgone', 'M\tv/lib']);
    expect(filledSubmodules(wt.path, wt.gitDir).sort()).toEqual(['bad', 'unborn', 'v/lib']);
    // two jobs that move a submodule to different commits must not look alike
    expect(objectIds(repo, [`${wt.branch}:v/lib`]).get(`${wt.branch}:v/lib`)).toBe(git(path.join(wt.path, 'v/lib'), 'rev-parse', 'HEAD'));
  }, 180_000);

  it.skipIf(process.platform !== 'linux')('runs none of its commands when its name is not valid UTF-8', () => {
    const repo = makeRepo(false);
    const wt = createWorktree(repo, 'jnest7');
    const mark = plantRepo(wt.path);
    const odd = Buffer.concat([Buffer.from(`${wt.path}/s`), Buffer.from([0xff])]);
    fs.renameSync(path.join(wt.path, 'sub'), odd);
    git(wt.path, 'add', '-A');
    fs.utimesSync(Buffer.concat([odd, Buffer.from('/f')]), new Date(), new Date(Date.now() + 9000));
    fs.rmSync(mark, { force: true });
    finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(fs.existsSync(mark)).toBe(false);
    expect(filledSubmodules(wt.path, wt.gitDir)).toHaveLength(1);
  }, 180_000);

  it('runs none of its commands in a sparse checkout, and keeps a submodule that is left out of it', () => {
    const repo = makeRepo(true);
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${git(repo, 'rev-parse', 'HEAD')},away/lib`);
    git(repo, 'commit', '-q', '-m', 'away');
    const wt = createWorktree(repo, 'jnest8');
    git(wt.path, 'sparse-checkout', 'set', '--no-cone', '/*', '!/away/');
    const mark = plantRepo(wt.path);
    fs.rmSync(path.join(wt.path, 'away'), { recursive: true, force: true });
    // git looks inside for edits once the commit it has recorded is the one checked out there
    git(wt.path, 'update-index', '--cacheinfo', `160000,${git(path.join(wt.path, 'sub'), 'rev-parse', 'HEAD')},sub`);
    finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(fs.existsSync(mark)).toBe(false);
    expect(git(repo, 'diff', '--name-status', `${wt.branch}~1`, wt.branch)).toBe('M\tsub');
  }, 180_000);

  it('does not fail the job when a merge left it in conflict or its parent folder became a file', () => {
    const repo = makeRepo(true);
    const head = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${head},vendor/lib`);
    git(repo, 'commit', '-q', '-m', 'vendor');
    const wt = createWorktree(repo, 'jnest9');
    plantRepo(wt.path);
    const info = spawnSync('git', ['update-index', '--index-info'], { cwd: wt.path, encoding: 'utf8', input: `0 ${'0'.repeat(head.length)}\tsub\n160000 ${head} 1\tsub\n160000 ${head} 2\tsub\n` });
    expect(info.status).toBe(0);
    fs.rmSync(path.join(wt.path, 'vendor'), { recursive: true, force: true });
    fs.writeFileSync(path.join(wt.path, 'vendor'), 'a file now');
    finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(git(repo, 'diff', '--name-status', '--no-renames', `${wt.branch}~1`, wt.branch).split('\n')).toEqual(['M\tsub', 'A\tvendor', 'D\tvendor/lib']);
  }, 180_000);

  it('runs none of its commands when get_results reads the checkout ahead', async () => {
    const repo = makeRepo(false);
    const wt = createWorktree(repo, 'jnest5');
    const mark = plantRepo(wt.path);
    finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    touch(path.join(wt.path, 'sub'));
    const facts = new GitFacts(repo);
    await readCheckouts([{ dir: wt.path, gitDir: wt.gitDir!, facts }]);
    expect(facts.checkouts.get(wt.path)).toBe('');
    expect(fs.existsSync(mark)).toBe(false);
  }, 180_000);

  it('still reports a new commit made in it after the check', () => {
    const repo = makeRepo(false);
    const wt = createWorktree(repo, 'jnest4');
    plantRepo(wt.path);
    finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    git(path.join(wt.path, 'sub'), 'commit', '-q', '--allow-empty', '-m', 'later');
    expect(sinceCheck(repo, wt.branch, branchTip(repo, wt.branch)!, wt.path, wt.gitDir)!.uncommitted).toEqual(['sub']);
  }, 180_000);

  it('keeps a job from being rebased, since its commits and edits exist only in that checkout', async () => {
    writeConfig([]);
    const repo = makeRepo(false);
    const wt = createWorktree(repo, 'jnest5');
    plantRepo(wt.path);
    finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    fs.writeFileSync(path.join(wt.path, 'sub', 'f'), 'my own edit');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
    const now = Date.now();
    writeJson(path.join(files.jobs(), 'jnest5.json'), {
      id: 'jnest5', status: 'done', createdAt: now, updatedAt: now, attempts: [],
      task: { title: 't', type: 'code', prompt: 'p', repo },
      worktree: { path: wt.path, branch: wt.branch, gitDir: wt.gitDir, diffStat: '' },
      verify: { files: ['sub'], commit: branchTip(repo, wt.branch) },
    });
    const engine = new Engine();
    cleanups.push(() => engine.close());
    expect(await engine.rebase('jnest5')).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/folder of a submodule \(sub\)/) });
    expect(fs.readFileSync(path.join(wt.path, 'sub', 'f'), 'utf8')).toBe('my own edit');
    // what the reason asks for is enough
    fs.renameSync(path.join(wt.path, 'sub'), path.join(temp('omnitrix-moved-'), 'sub'));
    fs.mkdirSync(path.join(wt.path, 'sub'));
    expect(await engine.rebase('jnest5')).toMatchObject({ status: 'rebased' });
  }, 180_000);
});
