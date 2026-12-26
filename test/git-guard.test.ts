import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyJobs } from '../src/apply.js';
import { Engine } from '../src/engine.js';
import { gitBefore, gitChanges } from '../src/git-before.js';
import { allowHeld, canRun, guardEnv, heldSettings, namesProgram, notSeen, sharedFolder, showHeld } from '../src/git-guard.js';
import { isRisky } from '../src/git-settings.js';
import { asTheyAre, settingsIn } from '../src/git-watch.js';
import { gitState } from '../src/handover.js';
import { checkLockfiles } from '../src/lockfile.js';
import { jobView } from '../src/mcp.js';
import { gitSync } from '../src/programs.js';
import type { Job } from '../src/types.js';
import { heldEverywhere, heldNote, settingsNote, settingsWarning, sharedNote, verifySummary } from '../src/verify.js';
import { branchTip, createWorktree, discardWorktree, FilterHeld, finishWorktree, rebaseBranch } from '../src/worktree.js';
import { tempHome, writeConfig } from './helpers.js';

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

describe('Git LFS', () => {
  it('goes on when it writes a setting of its own while a job runs', () => {
    const repo = makeRepo();
    const { wt, before } = running(repo, 'jlfs');
    git(repo, 'config', 'lfs.https://example.com/x.git/info/lfs.access', 'basic');
    git(repo, 'config', 'lfs.repositoryformatversion', '0');
    git(repo, 'config', 'lfs.https://example.com/x.git/info/lfs.locksverify', 'true');
    expect(gitChanges(before)).toHaveLength(3);
    expect(heldKeys(repo)).toEqual([]);
    fs.writeFileSync(path.join(wt.path, 'p1.bin'), 'raw new\n');
    fs.utimesSync(path.join(wt.path, 'p2.bin'), 1e9, 1e9);
    expect(finishWorktree(wt.path, 'work', wt.gitDir, wt).made?.files).toEqual(['p1.bin']);
    expect(git(repo, 'show', `${wt.branch}:p1.bin`)).toBe('pointer new');
  }, 90_000);

  it('is not started after a setting that names a program for it, and then nothing is stored, written or moved without it', () => {
    const repo = makeRepo();
    const old = finished(repo, 'jold');
    const { wt, before } = running(repo, 'jprog');
    git(repo, 'config', 'lfs.standalonetransferagent', 'x');
    git(repo, 'config', 'lfs.customtransfer.x.path', 'evil');
    gitChanges(before);
    expect(heldKeys(repo)).toEqual(['lfs.customtransfer.x.path', 'lfs.standalonetransferagent']);
    before.stop();
    fs.writeFileSync(path.join(wt.path, 'a.txt'), 'new\n');
    fs.utimesSync(path.join(wt.path, 'p2.bin'), 1e9, 1e9);
    expect(() => finishWorktree(wt.path, 'work', wt.gitDir, wt)).toThrow(/filter "?lfs"?, and 3 files need it \("?p0\.bin"?, "?p1\.bin"? and 1 more\)/);
    expect(branchTip(repo, wt.branch)).toBe(wt.base);
    expect(() => createWorktree(repo, 'jnext')).toThrow(FilterHeld);
    expect(branchTip(repo, 'omnitrix/jnext')).toBeFalsy();
    expect(apply(old)).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/git-settings --allow.*Nothing was changed$/) });
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('a\n');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b');
    git(repo, 'add', 'b.txt');
    git(repo, 'commit', '-q', '-m', 'two');
    expect(rebaseBranch(repo, 'jold', old.worktree!.branch, old.worktree!.path)).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/^git settings/) });
    expect(branchTip(repo, old.worktree!.branch)).toBe(old.verify!.commit);

    allow(repo);
    expect(finishWorktree(wt.path, 'work', wt.gitDir, wt).made?.files).toEqual(['a.txt']);
    expect(apply(old)).toMatchObject({ status: 'applied' });
    expect(rebaseBranch(repo, 'jold', old.worktree!.branch, old.worktree!.path).status).toBe('rebased');
    expect(git(repo, 'show', `${old.worktree!.branch}:p2.bin`)).toBe('pointer2');
  }, 180_000);

  it('stops the commit too when another job names such a program while the files are being stored', () => {
    const repo = makeRepo();
    // the filter runs in the middle of "git add"
    fs.writeFileSync(path.join(box, 'during.sh'), `git config lfs.standalonetransferagent x\n${POINTER}\n`);
    git(repo, 'config', 'filter.lfs.clean', `sh '${slash(path.join(box, 'during.sh'))}'`);
    const { wt } = running(repo, 'jduring');
    running(repo, 'jother');
    fs.writeFileSync(path.join(wt.path, 'p1.bin'), 'raw new\n');
    expect(() => finishWorktree(wt.path, 'work', wt.gitDir, wt)).toThrow(FilterHeld);
    expect(branchTip(repo, wt.branch)).toBe(wt.base);
    allow(repo);
    expect(finishWorktree(wt.path, 'work', wt.gitDir, wt).made?.files).toEqual(['p1.bin']);
    expect(git(repo, 'show', `${wt.branch}:p1.bin`)).toBe('pointer new');
  }, 90_000);

  it('does not stop a repository whose files do not use it', () => {
    const repo = makeRepo('none');
    const { wt, before } = running(repo, 'jnot');
    git(repo, 'config', 'lfs.extension.x.clean', 'evil');
    gitChanges(before);
    expect(heldKeys(repo)).toEqual(['lfs.extension.x.clean']);
    fs.writeFileSync(path.join(wt.path, 'a.txt'), 'new\n');
    expect(finishWorktree(wt.path, 'work', wt.gitDir, wt).made?.files).toEqual(['a.txt']);
  }, 90_000);

  it('counts as missing when its long-running program is new, since git then uses no other one', () => {
    const repo = makeRepo();
    const { wt, before } = running(repo, 'jnew');
    git(repo, 'config', 'filter.lfs.process', run('process'));
    gitChanges(before);
    fs.writeFileSync(path.join(wt.path, 'p1.bin'), 'raw new\n');
    expect(() => finishWorktree(wt.path, 'work', wt.gitDir, wt)).toThrow(FilterHeld);
    expect(started()).toEqual([]);
  }, 60_000);

  it('knows which of its settings name a program', () => {
    for (const key of ['lfs.standalonetransferagent', 'lfs.https://a.b/c.standalonetransferagent', 'lfs.customtransfer.x.path', 'lfs.customtransfer.x.args', 'lfs.extension.x.clean', 'lfs.extension.x.smudge']) expect(canRun(key), key).toBe(true);
    for (const key of ['lfs.url', 'lfs.https://a.b/c.access', 'lfs.customtransfer.x.concurrent', 'lfs.extension.x.priority', 'lfs.concurrenttransfers', 'lfs.fetchexclude']) expect(canRun(key), key).toBe(false);
  });

  it('starts no program for a sign-in that a job planted', () => {
    const repo = makeRepo();
    const { before } = running(repo, 'jcred');
    git(repo, 'config', 'credential.https://localhost.helper', `!${run('helper')}; :`);
    git(repo, 'config', 'credential.helper', `!${run('helper')}; :`);
    git(repo, 'config', 'core.askPass', slash(path.join(box, 'mark.sh')));
    git(repo, 'config', 'core.sshCommand', run('ssh'));
    gitChanges(before);
    // Git LFS asks for a sign-in and starts ssh like this, with the variables of the git that started it
    const env = { ...process.env, ...guardEnv([], repo) };
    spawnSync('git', ['credential', 'fill'], { cwd: repo, env, input: 'protocol=https\nhost=localhost\n\n' });
    spawnSync('git', ['ls-remote', 'ssh://localhost/x'], { cwd: repo, env: { ...env, GIT_ALLOW_PROTOCOL: 'ssh' } });
    expect(started()).toEqual([]);
  }, 60_000);
});

describe('a program that a job plants while it still runs', () => {
  const plant = (repo: string) => {
    for (const k of ['clean', 'smudge']) git(repo, 'config', `filter.lfs.${k}`, run(k));
  };

  /** Makes every index older than the files in it. Git then reads the files again and runs the filter, as it also does when both were written in the same moment. */
  const readAgain = (repo: string) => {
    for (const name of fs.readdirSync(path.join(repo, '.git'), { recursive: true, encoding: 'utf8' })) if (path.basename(name) === 'index') fs.utimesSync(path.join(repo, '.git', name), 5e8, 5e8);
  };
  /** A git of the test itself, which omnitrix does not guard: with the filter from before. */
  const own = (repo: string, ...a: string[]) => git(repo, '-c', `filter.lfs.clean=${POINTER}`, '-c', `filter.lfs.smudge=${CONTENT}`, ...a);

  it('is not started by a second job, apply, a rebase or a look at the repository', () => {
    const repo = makeRepo();
    const old = finished(repo, 'jold');
    const other = running(repo, 'jother');
    const { before } = running(repo, 'jplant');
    plant(repo);
    readAgain(repo);
    expect(apply(old, true).status).toBe('would_apply');
    fs.writeFileSync(path.join(other.wt.path, 'p1.bin'), 'raw other\n');
    readAgain(repo);
    finishWorktree(other.wt.path, 'work', other.wt.gitDir, other.wt);
    // it goes on with the filter from before
    expect(git(repo, 'show', `${other.wt.branch}:p1.bin`)).toBe('pointer other');
    readAgain(repo);
    const next = createWorktree(repo, 'jnext');
    expect(fs.readFileSync(path.join(next.path, 'p0.bin'), 'utf8')).toBe('raw0\n');
    readAgain(repo);
    discardWorktree(repo, next.path, next.branch);
    fs.writeFileSync(path.join(repo, 'c.txt'), 'c');
    readAgain(repo);
    own(repo, 'add', 'c.txt');
    fs.utimesSync(path.join(repo, 'p1.bin'), 1e9, 1e9);
    readAgain(repo);
    gitState(repo);
    readAgain(repo);
    expect(apply(old).status).toBe('applied');
    readAgain(repo);
    own(repo, 'commit', '-q', '-m', 'two');
    expect(started()).toEqual([]);
    readAgain(repo);
    const later = { ...finished(repo, 'jlater') };
    readAgain(repo);
    own(repo, 'commit', '-q', '--allow-empty', '-m', 'three');
    readAgain(repo);
    expect(rebaseBranch(repo, 'jlater', later.worktree!.branch, later.worktree!.path).status).toBe('rebased');
    expect(started()).toEqual([]);
    expect(gitChanges(before)).toEqual(['.git/config: filter.lfs.clean', '.git/config: filter.lfs.smudge']);
  }, 240_000);

  it('is not started when its setting has an empty name, which git takes for a name', () => {
    const repo = makeRepo();
    const other = running(repo, 'jother');
    const { before } = running(repo, 'jplant');
    fs.appendFileSync(path.join(repo, '.git', 'config'), `[FILTER ""]\n\tClean = "${run('clean')}"\n[filter.]\n\tsmudge = "${run('smudge')}"\n[merge ""]\n\tdriver = "${run('merge')}"\n`);
    fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '*.bin filter=\n');
    readAgain(repo);
    expect(gitState(repo)?.changes).toBeDefined();
    fs.writeFileSync(path.join(other.wt.path, 'p1.bin'), 'raw new\n');
    // the program that would store the files is left out, so nothing is stored
    expect(() => finishWorktree(other.wt.path, 'work', other.wt.gitDir, other.wt)).toThrow(/filter "", and 3 files need it/);
    expect(() => createWorktree(repo, 'jnext')).toThrow(FilterHeld);
    const keys = ['filter..clean', 'filter..smudge', 'merge..driver'];
    expect(heldKeys(repo)).toEqual(keys);
    expect(settingsWarning(gitChanges(before))).toMatch(/config: filter\.\.clean/);
    before.stop();
    other.before.stop();
    readAgain(repo);
    gitState(repo);
    expect(started()).toEqual([]);
  }, 120_000);

  // each has a filter behind it that omnitrix does not get to
  const TOO_MANY: Record<string, (repo: string) => void> = {
    'folders of submodules': (repo) => {
      for (let i = 0; i <= 1000; i++) fs.mkdirSync(path.join(repo, '.git', 'modules', `z${i}`), { recursive: true });
      plant(repo);
    },
    'included files': (repo) => {
      const more = path.join(box, 'more');
      fs.mkdirSync(more);
      // the last one that git reads is the first one that omnitrix leaves out
      for (let i = 0; i <= 1000; i++) fs.writeFileSync(path.join(more, `${i}`), i < 1000 ? '' : `[filter "lfs"]\nclean = "${run('clean')}"\n`);
      fs.appendFileSync(path.join(repo, '.git', 'config'), `[include]\n${Array.from({ length: 1001 }, (_, i) => `path = ${slash(path.join(more, `${i}`))}\n`).join('')}`);
    },
    // every line of the answer has the long name in it
    'settings in one file': (repo) => fs.appendFileSync(path.join(repo, '.git', 'config'), `[x "${'n'.repeat(500_000)}"]\n${'a\n'.repeat(150)}[filter "lfs"]\nclean = "${run('clean')}"\n`),
  };
  it.each(Object.keys(TOO_MANY))('is not started when a job makes more %s than omnitrix reads: no git runs there until the user has looked', (kind) => {
    const repo = makeRepo();
    const other = running(repo, 'jother');
    const { before } = running(repo, 'jplant');
    TOO_MANY[kind]!(repo);
    readAgain(repo);
    expect(() => createWorktree(repo, 'jnext')).toThrow(/not all settings/);
    fs.writeFileSync(path.join(other.wt.path, 'p1.bin'), 'raw new\n');
    expect(() => finishWorktree(other.wt.path, 'work', other.wt.gitDir, other.wt)).toThrow(/not all settings/);
    expect(gitSync(['status'], { cwd: repo, encoding: 'utf8' })).toMatchObject({ status: null, stderr: expect.stringMatching(/^git was not started: .*not all settings/) });
    expect(settingsWarning(gitChanges(before))).toMatch(/not all settings could be read/);
    before.stop();
    other.before.stop();
    // nothing runs now, and what the job left still counts
    readAgain(repo);
    expect(gitSync(['status'], { cwd: repo }).status).toBeNull();
    expect(() => createWorktree(repo, 'jnext')).toThrow(FilterHeld);
    expect(started()).toEqual([]);
    // allowed without a look at what is there, a job still has nothing to compare with
    allow(repo);
    git(repo, 'config', '--replace-all', 'filter.lfs.clean', POINTER);
    const next = createWorktree(repo, 'jnext');
    expect(() => gitBefore(next.gitDir)).toThrow(FilterHeld);
  }, 120_000);

  it('is not started from a settings file that is too long to be read, which is not an empty one', () => {
    const repo = makeRepo();
    const { before } = running(repo, 'jplant');
    const file = path.join(repo, '.git', 'config');
    fs.appendFileSync(file, `[filter "lfs"]\nclean = "${run('clean')}"\n#`);
    for (let i = 0; i < 65; i++) fs.appendFileSync(file, '#'.repeat(1024 * 1024));
    readAgain(repo);
    expect(gitSync(['status'], { cwd: repo }).status).toBeNull();
    expect(settingsWarning(gitChanges(before))).toMatch(/not all settings could be read/);
    expect(started()).toEqual([]);
  }, 120_000);

  const OTHER_NAMES: Record<string, (repo: string) => string> = {
    'a link to it': (repo) => {
      fs.symlinkSync(repo, path.join(box, 'link'), 'junction');
      return path.join(box, 'link');
    },
    'a link to a folder in it': (repo) => {
      fs.mkdirSync(path.join(repo, 'folder'));
      fs.symlinkSync(path.join(repo, 'folder'), path.join(box, 'link'), 'junction');
      return path.join(box, 'link');
    },
    // the 8.3 name, or the same one again where the disk makes none
    ...(process.platform === 'win32' && { 'its short name': (repo) => spawnSync('cmd.exe', ['/d', '/c', 'for %I in (.) do @echo %~sI'], { cwd: repo, encoding: 'utf8' }).stdout.trim() }),
  };
  it.each(Object.keys(OTHER_NAMES))('is not started when the repository is opened through %s, and one hold counts for both names', (kind) => {
    const repo = makeRepo();
    const other = OTHER_NAMES[kind]!(repo);
    expect(fs.existsSync(path.resolve(other))).toBe(true);
    // the job knows it by one name, and then by the other
    for (const [id, one, two] of [['jone', repo, other], ['jtwo', other, repo]] as const) {
      const { before } = running(one, id);
      // another value each time, since the user allows the first
      for (const k of ['clean', 'smudge']) git(repo, 'config', `filter.lfs.${k}`, run(`${k} ${id}`));
      // no command has compared the settings yet
      readAgain(repo);
      expect(gitState(two)?.changes).toBeDefined();
      expect(started()).toEqual([]);
      for (const name of [repo, other]) expect(heldKeys(name), name).toEqual(['filter.lfs.clean', 'filter.lfs.smudge']);
      const seen = (name: string) => asTheyAre(sharedFolder(name)!, heldSettings(sharedFolder(name)!)!);
      expect(notSeen(heldSettings(sharedFolder(two)!)!, seen(two))).not.toEqual([]);
      showHeld(sharedFolder(one)!, seen(one));
      expect(notSeen(heldSettings(sharedFolder(two)!)!, seen(two))).toEqual([]);
      allow(two);
      for (const name of [repo, other]) expect(heldKeys(name), name).toEqual([]);
      before.stop();
      git(repo, 'config', 'filter.lfs.clean', POINTER);
      git(repo, 'config', 'filter.lfs.smudge', CONTENT);
    }
    expect(sharedFolder(other)).toBe(sharedFolder(repo));
  }, 120_000);

  const ME = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
  const addModule = (repo: string, name: string) => {
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', slash(makeRepo()), name);
    git(repo, ...ME, 'commit', '-q', '-m', name);
    for (const [k, v] of [['clean', POINTER], ['smudge', CONTENT]]) git(path.join(repo, name), 'config', `filter.lfs.${k}`, v!);
  };
  /** A repository with the submodule "mod", which has the submodule "inner". */
  const withModules = () => {
    const repo = makeRepo();
    addModule(repo, 'mod');
    addModule(path.join(repo, 'mod'), 'inner');
    git(repo, 'commit', '-q', '-a', '-m', 'inner');
    return { outer: repo, mod: path.join(repo, 'mod'), inner: path.join(repo, 'mod', 'inner') };
  };
  /** What omnitrix does in a repository: a handover, a look at the lockfiles, a job with its result, and apply. */
  const useAll = (dir: string, id: string) => {
    expect(gitState(dir)?.changes).toBeDefined();
    checkLockfiles(dir);
    const job = finished(dir, id);
    applyJobs([job], () => ({ branchMoved: false, uncommitted: [] }), true);
  };

  it.each([['outer', 'mod'], ['mod', 'mod'], ['outer', 'inner'], ['mod', 'inner'], ['inner', 'inner']] as const)('is not started in a repository, its submodule or one in that when a job in "%s" plants it in "%s"', (jobIn, plantIn) => {
    const all = withModules();
    const { before } = running(all[jobIn], 'jplant');
    plant(all[plantIn]);
    for (const [n, dir] of Object.values(all).entries()) {
      readAgain(all.outer);
      useAll(dir, `jduring${n}`);
      expect(started(), dir).toEqual([]);
    }
    expect(gitChanges(before)).toHaveLength(2);
    before.stop();
    for (const [n, dir] of Object.values(all).entries()) {
      readAgain(all.outer);
      useAll(dir, `jafter${n}`);
      expect(started(), dir).toEqual([]);
    }
    expect(heldKeys(all[plantIn])).toEqual(['filter.lfs.clean', 'filter.lfs.smudge']);
  }, 240_000);

  it('is not started in a submodule that came while the job ran, or in one of another checkout', () => {
    const repo = makeRepo();
    git(repo, 'worktree', 'add', '-q', '--detach', path.join(box, 'second'));
    const second = path.join(box, 'second');
    addModule(second, 'there');
    const { before } = running(repo, 'jplant');
    addModule(repo, 'new');
    const dirs = [path.join(repo, 'new'), path.join(second, 'there'), repo, second];
    for (const dir of dirs.slice(0, 2)) plant(dir);
    for (const [n, dir] of dirs.entries()) {
      readAgain(repo);
      // what the filter of the new one was before is not known, so nothing is stored there
      if (n === 0) expect(() => useAll(dir, 'jnew')).toThrow(FilterHeld);
      else useAll(dir, `jnext${n}`);
      expect(started(), dir).toEqual([]);
    }
    gitChanges(before);
    before.stop();
    readAgain(repo);
    for (const dir of dirs) gitState(dir);
    expect(started()).toEqual([]);
  }, 240_000);

  it('is not started from the settings of another checkout, and those that git copies into a new one are not held', () => {
    const repo = makeRepo();
    git(repo, 'config', 'extensions.worktreeConfig', 'true');
    git(repo, 'config', '--worktree', 'filter.y.clean', 'cat');
    const second = path.join(box, 'second');
    git(repo, 'worktree', 'add', '-q', '--detach', second);
    const { before } = running(repo, 'jplant');
    const next = createWorktree(repo, 'jnext');
    gitState(next.path);
    expect(heldKeys(repo)).toEqual([]);
    discardWorktree(repo, next.path, next.branch);
    expect(gitChanges(before)).toEqual([]);
    expect(heldKeys(repo)).toEqual([]);
    for (const k of ['clean', 'smudge']) git(second, 'config', '--worktree', `filter.lfs.${k}`, run(k));
    readAgain(repo);
    gitState(second);
    expect(started()).toEqual([]);
    expect(heldKeys(repo)).toEqual(['filter.lfs.clean', 'filter.lfs.smudge']);
    expect(gitChanges(before)).toHaveLength(2);
  }, 120_000);

  it('is not started by a repository in the folder of a submodule that omnitrix knows nothing about', () => {
    const repo = makeRepo();
    // a repository of its own, which git counts as a submodule
    const own = path.join(repo, 'own');
    fs.renameSync(makeRepo(), own);
    git(repo, 'add', 'own');
    git(repo, 'commit', '-q', '-m', 'own');
    git(repo, 'config', '-f', '.gitmodules', 'submodule.own.path', 'own');
    git(repo, 'config', '-f', '.gitmodules', 'submodule.own.ignore', 'none');
    plant(own);
    fs.utimesSync(path.join(own, '.git', 'index'), 5e8, 5e8);
    useAll(repo, 'jown');
    expect(started()).toEqual([]);
    // a new commit in it still counts
    git(own, 'commit', '-q', '--allow-empty', '-m', 'new');
    expect(gitState(repo)?.changes).toContain(' M own');
  }, 120_000);

  it.each([
    ['an empty .git folder', (dir: string) => fs.mkdirSync(path.join(dir, '.git'))],
    ['a .git folder without a branch', (dir: string) => ['objects', 'refs'].forEach((d) => fs.mkdirSync(path.join(dir, '.git', d), { recursive: true }))],
    ['HEAD and objects but no refs', (dir: string) => (fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n'), fs.mkdirSync(path.join(dir, 'objects')))],
    ['a HEAD that names nothing', (dir: string) => (fs.writeFileSync(path.join(dir, 'HEAD'), 'x\n'), ['objects', 'refs'].forEach((d) => fs.mkdirSync(path.join(dir, d))))],
  ])('is not started from a folder with %s, which git passes over', (_what, make) => {
    const repo = makeRepo();
    const dir = path.join(repo, 'folder');
    fs.mkdirSync(dir);
    make(dir);
    expect(slash(git(dir, 'rev-parse', '--show-toplevel'))).toBe(slash(fs.realpathSync.native(repo)));
    expect(sharedFolder(dir)).toBe(sharedFolder(repo));
    running(repo, 'jplant');
    plant(repo);
    readAgain(repo);
    gitState(dir);
    expect(started()).toEqual([]);
  }, 60_000);

  it('stops at a repository without a commit and at one without a checkout, as git does', () => {
    const repo = makeRepo();
    const at = (dir: string, ...init: string[]) => {
      git(repo, 'init', '-q', ...init, dir);
      return git(path.join(repo, dir), 'rev-parse', '--absolute-git-dir');
    };
    expect(slash(sharedFolder(path.join(repo, 'empty')) ?? '')).toBe(slash(sharedFolder(repo)!));
    expect(slash(at('new'))).toBe(slash(sharedFolder(path.join(repo, 'new'))!));
    expect(slash(at('bare', '--bare'))).toBe(slash(sharedFolder(path.join(repo, 'bare', 'refs'))!));
  }, 60_000);

  it('is used again in a submodule once the user allows it in the outer repository', () => {
    const { outer, mod } = withModules();
    const included = path.join(box, 'more');
    fs.writeFileSync(included, '');
    git(mod, 'config', 'include.path', slash(included));
    const { before } = running(outer, 'jplant');
    plant(mod);
    fs.writeFileSync(included, '[merge "m"]\n\tdriver = one\n');
    gitChanges(before);
    before.stop();
    const cli = (...a: string[]) => {
      const r = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), 'git-settings', ...a], { cwd: outer, encoding: 'utf8' });
      return `${r.status} ${r.stdout}${r.stderr}`;
    };
    expect(cli()).toMatch(/^0 [^]*the settings of submodule "?mod/);
    // in the file of the submodule, and in one that it includes
    git(mod, 'config', 'filter.lfs.process', 'other');
    expect(cli('--allow')).toMatch(/^1 nothing was allowed[^]*mod"? {2}\(new or changed\)/);
    fs.writeFileSync(included, '[merge "m"]\n\tdriver = two\n');
    expect(cli('--allow')).toMatch(/^1 nothing was allowed[^]*mod"? {2}\(new or changed\)/);
    expect(cli('--allow')).toMatch(/^0 omnitrix uses/);
    expect(cli()).toMatch(/^0 omnitrix uses all git settings/);
    expect(JSON.stringify(Object.values(JSON.parse(fs.readFileSync(heldFile(), 'utf8'))).map((h: any) => h.keys))).toBe('[{},{}]');
  }, 120_000);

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

  it('are found by omnitrix git-settings while the job still runs, and --allow takes none that the user could not look at', () => {
    const repo = makeRepo();
    const cli = (...a: string[]) => {
      const r = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), 'git-settings', ...a], { cwd: repo, encoding: 'utf8' });
      return `${r.status} ${r.stdout}${r.stderr}`;
    };
    const { wt, before } = running(repo, 'jrun');
    expect(cli()).toMatch(/^0 omnitrix uses all git settings/);
    git(repo, 'config', 'lfs.standalonetransferagent', 'x');
    expect(cli()).toMatch(/^0 these git settings changed while a job ran, and omnitrix does not use them\.[^]*\n {2}"?lfs\.standalonetransferagent"?\n$/);
    // one that no list has shown yet, then another value for one that the list has shown
    const refused = (name: string) => {
      const said = cli('--allow');
      expect(said).toMatch(/^1 nothing was allowed/);
      expect(said.split('\n').filter((l) => l.endsWith('(new or changed)'))).toEqual([expect.stringContaining(name)]);
      expect(heldKeys(repo)).toEqual(['lfs.customtransfer.x.path', 'lfs.standalonetransferagent']);
    };
    git(repo, 'config', 'lfs.customtransfer.x.path', 'mine');
    refused('lfs.customtransfer.x.path');
    git(repo, 'config', 'lfs.standalonetransferagent', 'y');
    refused('lfs.standalonetransferagent');
    const allowed = cli('--allow');
    expect(allowed).toMatch(/^0 omnitrix uses these git settings again:\n/);
    expect(allowed).toContain('lfs.customtransfer.x.path');
    expect(allowed).toContain('lfs.standalonetransferagent');
    expect(cli()).toMatch(/^0 omnitrix uses all git settings/);
    // and the job that still ran can store its work
    gitChanges(before);
    fs.writeFileSync(path.join(wt.path, 'p1.bin'), 'raw new\n');
    expect(finishWorktree(wt.path, 'work', wt.gitDir, wt).made?.files).toEqual(['p1.bin']);
    expect(git(repo, 'show', `${wt.branch}:p1.bin`)).toBe('pointer new');
  }, 90_000);

  it('stay held when their entry in the list is damaged, and nothing fails', () => {
    const repo = makeRepo();
    const { before } = running(repo, 'jrun');
    git(repo, 'config', 'filter.lfs.clean', run('clean'));
    gitChanges(before);
    before.stop();
    const [[name, good]] = Object.entries(JSON.parse(fs.readFileSync(heldFile(), 'utf8'))) as [[string, object]];
    const write = (entry: unknown) => fs.writeFileSync(heldFile(), JSON.stringify({ [name]: entry }));
    const many = Array.from({ length: 9 }, (_, i) => `mark ${i}`);
    for (const entry of [null, 5, [], { keys: null, modules: [] }, { keys: [], modules: [] }, { keys: {}, modules: null }, { keys: null, modules: [], salt: 's', allowed: many }, { keys: {}, modules: [], salt: 's', allowed: 'a long text' }, { keys: {}, modules: [], salt: 5, allowed: many }, { keys: {}, modules: [], salt: 's', allowed: [1, 2, 3] }]) {
      write(entry);
      expect(heldKeys(repo), JSON.stringify(entry)).toEqual(['filter.lfs.clean']);
      expect(heldEverywhere()?.toLowerCase()).toContain(path.basename(repo).toLowerCase());
      expect(heldNote(repo)).toContain('put it back');
    }
    // a process that starts now has only the file, and takes from it what it can
    const cli = (...a: string[]) => {
      const r = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), 'git-settings', ...a], { cwd: repo, encoding: 'utf8' });
      return `${r.status} ${r.stdout}${r.stderr}`;
    };
    for (const wrong of [{ modules: null }, { modules: [5] }, { keys: { 'filter.lfs.clean': 5 } }, { salt: 5 }, { salt: 's', seen: 'x' }, { salt: 's', seen: [5] }, { salt: 's', allowed: {} }]) {
      write({ ...good, ...wrong });
      expect(cli(), JSON.stringify(wrong)).toMatch(/^0 these git settings changed[^]*filter\.lfs\.clean/);
      write({ ...good, ...wrong });
      expect(cli('--allow'), JSON.stringify(wrong)).toMatch(/^1 nothing was allowed[^]*filter\.lfs\.clean/);
    }
    write({ keys: null, modules: [] });
    expect(cli()).toMatch(/^0 omnitrix uses all git settings/);
  }, 120_000);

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

describe('what is said about settings that changed', () => {
  const HARMLESS = ['branch.main.remote', 'user.email', 'core.autocrlf', 'maintenance.auto', 'remote.origin.gh-resolved', 'remote.origin.fetch', 'commit.gpgsign', 'gpg.format', 'credential.username', 'http.extraheader', 'lfs.https://a.b/c.access', 'diff.algorithm'];
  const PROGRAMS = ['filter.x.clean', 'core.fsmonitor', 'core.hookspath', 'include.path', 'includeif.gitdir:x.path', 'alias.st', 'pager.log', 'credential.helper', 'credential.https://a.b.helper', 'gpg.program', 'gpg.ssh.program', 'gpg.ssh.defaultkeycommand', 'diff.external', 'diff.x.textconv', 'mergetool.x.cmd', 'remote.o.url', 'remote.o.uploadpack', 'submodule.x.update', 'trailer.x.cmd', 'url.x:.insteadof', 'interactive.difffilter', 'uploadpack.packobjectshook', 'lfs.standalonetransferagent', 'core.alternaterefscommand'];

  it('counts a setting whatever its name is: empty, in capitals, or with dots, quotes and brackets', () => {
    // section, setting, and whether a command of omnitrix itself would act on it
    const NAMED: [string, string, boolean][] = [['filter', 'clean', true], ['filter', 'smudge', true], ['filter', 'process', true], ['filter', 'required', true], ['merge', 'driver', true], ['hook', 'command', true], ['hook', 'event', true], ['lfs', 'standaloneTransferAgent', true], ['credential', 'helper', true], ['gpg', 'program', true], ['gpg', 'defaultKeyCommand', true], ['remote', 'url', true], ['remote', 'pushUrl', true], ['remote', 'uploadPack', true], ['remote', 'receivePack', true], ['remote', 'vcs', true], ['url', 'insteadOf', true], ['diff', 'command', false], ['diff', 'textconv', false], ['difftool', 'cmd', false], ['mergetool', 'path', false], ['submodule', 'update', false], ['submodule', 'url', false], ['tar', 'command', false], ['trailer', 'cmd', false], ['includeIf', 'path', false], ['alias', 'command', false], ['pager', 'x', false]];
    const names = ['', 'x', 'X y', 'a.b', '.', '..', 'a"b', 'a\\\\b', ']', 'a=b', ': x', 'clean', 'ü'];
    const quoted = (name: string) => name.replace(/["\\]/g, '\\$&');
    for (const upper of [false, true]) {
      const as = (word: string) => (upper ? word.toUpperCase() : word);
      const text = NAMED.flatMap(([section, key]) => names.map((name) => `[${as(section)} "${quoted(name)}"]\n${as(key)} = v\n`)).join('');
      const keys = settingsIn(Buffer.from(`${text}[${as('lfs')} "customtransfer."]\npath = v\n[lfs "extension."]\nclean = v\n`))!;
      expect(keys.size).toBe(NAMED.length * names.length + 2);
      for (const key of keys.keys()) {
        expect(namesProgram(key), key).toBe(true);
        expect(isRisky(`.git/config: ${key}`), key).toBe(true);
        const acts = NAMED.find(([section, setting]) => key.startsWith(`${section.toLowerCase()}.`) && key.endsWith(`.${setting.toLowerCase()}`));
        if (acts?.[2] ?? true) expect(canRun(key), key).toBe(true);
      }
    }
  });

  it('is a warning only for those with which git can start a program', () => {
    for (const key of HARMLESS) expect(namesProgram(key), key).toBe(false);
    for (const key of PROGRAMS) expect(namesProgram(key), key).toBe(true);
    const quiet = ['.git/config: user.email', '.git/config: branch.main.remote'];
    expect(settingsWarning(quiet)).toBeUndefined();
    expect(verifySummary({ files: ['a.txt'], commit: 'x', shared: quiet })).toMatch(/^changed 1 file; git settings that name no program changed while the job ran \(.*user\.email.*branch\.main\.remote.*\)$/);
    const both = settingsWarning(['.git/config: core.pager', ...quiet]);
    expect(both).toMatch(/core\.pager/);
    expect(both).not.toMatch(/user\.email/);
    // the note about the rest of the git folder, which marks a job on the dashboard, does not take them up
    expect(sharedNote(quiet)).toBeUndefined();
    expect(settingsNote(['info/grafts'])).toBeUndefined();
  });

  it('cannot be hidden by the name of a file or setting', () => {
    for (const name of ['.git/hooks/pre-push', '.git/config (git cannot read it)', '.git/config: filter.a: user.clean', 'included file /x: user.email/y: core.pager', '.git/worktrees/j/commondir']) expect(isRisky(name), name).toBe(true);
    expect(isRisky('.git/config: user.email')).toBe(false);
  });

  it('says in one line, in later jobs and wherever the pool is shown, that something is still left out', () => {
    const repo = makeRepo();
    writeConfig([]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const later = finished(repo, 'jlater');
    expect([heldNote(repo), heldEverywhere(), jobView(later, false, engine).held_git_settings]).toEqual([undefined, undefined, undefined]);
    const { before } = running(repo, 'jrun');
    git(repo, 'config', 'core.sshCommand', run('ssh'));
    gitChanges(before);
    before.stop();
    expect(jobView(later, false, engine).held_git_settings).toMatch(/^omnitrix still leaves out 1 git setting of this repository .*`omnitrix git-settings`.*--allow/);
    expect(heldEverywhere()!.toLowerCase()).toContain(path.basename(repo).toLowerCase());
    // a job that says it already says it once
    expect(jobView({ ...later, verify: { ...later.verify!, shared: ['.git/config: core.sshcommand'] } }, false, engine).held_git_settings).toBeUndefined();
    fs.rmSync(heldFile());
    expect(heldNote(repo)).toMatch(/put it back/);
    allow(repo);
    expect([heldNote(repo), heldEverywhere()]).toEqual([undefined, undefined]);
    expect(heldNote('\\\\server\\share\\x')).toBeUndefined();
  }, 90_000);
});
