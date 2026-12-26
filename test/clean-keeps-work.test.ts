import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanOld } from '../src/clean.js';
import { files, readJson, writeJson } from '../src/store.js';
import { forgetSignIns } from '../src/sign-in-values.js';
import { makeModel } from '../src/models.js';
import type { Job } from '../src/types.js';
import { branchExists, branchTip, createWorktree, finishWorktree } from '../src/worktree.js';
import { preparedRepo } from './git-repo.js';
import { account, tempHome, writeConfig } from './helpers.js';

// The age of a job says nothing about its checkout and its branch: the user may have worked in them yesterday.

const DAY = 24 * 3600_000;
const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).stdout.trim();
const made: string[] = [];
let home = '';
let repo = '';
const newRepo = preparedRepo({ 'a.txt': 'base\n', '.gitignore': 'build/\n.env\n' }, { branch: 'main' });

beforeEach(() => {
  home = tempHome();
  repo = newRepo('omnitrix-keep-');
  made.push(repo);
});
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const later = () => new Promise((r) => setTimeout(r, 30));

/** A finished code job whose record is 20 days old, with the checkout and the branch that omnitrix made for it. */
async function oldJob(id: string, over: Partial<Job> = {}, left?: () => void): Promise<{ dir: string; branch: string; record: string }> {
  const w = createWorktree(repo, id);
  fs.writeFileSync(path.join(w.path, 'a.txt'), 'worker\n');
  finishWorktree(w.path, 'work', w.gitDir, { base: w.base, branch: w.branch });
  left?.();
  await later();
  const at = Date.now();
  await later();
  const record = path.join(files.jobs(), `${id}.json`);
  writeJson(record, {
    id, status: 'done', createdAt: at - 20 * DAY, updatedAt: at - 20 * DAY, accountId: 'a', model: 'm',
    // the files here are made now, so the end of the work is now too; only the record is old
    attempts: [{ accountId: 'a', model: 'm', startedAt: at, endedAt: at, ok: true }],
    task: { title: 't', type: 'code', prompt: 'p', repo }, worktree: { path: w.path, branch: w.branch, gitDir: w.gitDir },
    verify: { files: ['a.txt'], commit: branchTip(repo, w.branch) }, ...over,
  });
  return { dir: w.path, branch: w.branch, record };
}
const clean = (o: { branches?: boolean; dryRun?: boolean } = {}) => cleanOld({ days: 14, ...o });

describe('omnitrix clean and work in an old checkout', () => {
  it('removes a checkout that holds only the work of the job', async () => {
    const { dir, branch, record } = await oldJob('jplain0001');
    expect(clean()).toMatchObject({ jobs: 1, trees: 1, held: [] });
    expect([fs.existsSync(dir), fs.existsSync(record), branchExists(repo, branch)]).toEqual([false, false, true]);
  });

  it.each<[string, (dir: string) => void, RegExp]>([
    ['an edited file', (dir) => fs.writeFileSync(path.join(dir, 'a.txt'), 'mine\n'), /not committed \(a\.txt\)/],
    ['a new file', (dir) => fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine'), /notes\.txt/],
    ['a new file that git ignores', (dir) => fs.writeFileSync(path.join(dir, '.env'), 'mine'), /\.env/],
    ['a commit on no branch', (dir) => {
      git(dir, 'checkout', '-q', '--detach');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'mine\n');
      git(dir, 'commit', '-qam', 'mine');
    }, /commit that is on no branch/],
  ])('keeps and names a checkout with %s, and keeps its record and branch', async (_what, change, why) => {
    const { dir, branch, record } = await oldJob('jedited001', { verdict: 'rejected' });
    change(dir);
    for (const dryRun of [true, false]) {
      const r = clean({ branches: true, dryRun });
      expect(r).toMatchObject({ jobs: 0, trees: 0, deleted: [], stuck: 0, held: [{ path: dir }] });
      expect(r.held[0]!.reason).toMatch(why);
    }
    expect([fs.existsSync(dir), fs.existsSync(record), branchExists(repo, branch)]).toEqual([true, true, true]);
  });

  it('removes a checkout whose HEAD was detached without a commit of its own', async () => {
    const { dir } = await oldJob('jdetached1');
    git(dir, 'checkout', '-q', '--detach');
    expect(clean()).toMatchObject({ trees: 1, held: [] });
  });

  it('removes what the test of the job left there, but not a file that came after it', async () => {
    const test = { command: 'npm test', status: 'passed' as const };
    const build = (id: string) => () => {
      fs.mkdirSync(path.join(files.worktrees(), id, 'build'));
      fs.writeFileSync(path.join(files.worktrees(), id, 'build', 'out.js'), 'x');
      fs.writeFileSync(path.join(files.worktrees(), id, 'report.txt'), 'x');
    };
    const one = await oldJob('jtested001', {}, build('jtested001'));
    const job = readJson<Job | null>(one.record, null)!;
    job.verify!.test = { ...test, left: ['report.txt'], leftAt: job.attempts[0]!.endedAt };
    writeJson(one.record, job);
    const two = await oldJob('jtested002', {}, build('jtested002'));
    const other = readJson<Job | null>(two.record, null)!;
    other.verify!.test = { ...test, left: ['report.txt'], leftAt: other.attempts[0]!.endedAt };
    writeJson(two.record, other);
    fs.writeFileSync(path.join(two.dir, 'build', 'mine.txt'), 'mine');
    const r = clean();
    expect(r).toMatchObject({ jobs: 1, trees: 1, held: [{ path: two.dir }] });
    expect(r.held[0]!.reason).toContain('build/mine.txt');
    expect(fs.existsSync(one.dir)).toBe(false);
  });

  it('knows a file that the test left although its name is hidden in the record', async () => {
    const token = 'planted-value-0123456789-abc';
    const profileDir = path.join(home, 'profiles', 'cx');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'auth.json'), JSON.stringify({ token }));
    writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir })]);
    forgetSignIns();
    const { dir, record } = await oldJob('jhidden001', {}, () => {
      for (const name of [`left-${token}`, `also-${token}-x`]) fs.writeFileSync(path.join(files.worktrees(), 'jhidden001', name), 'x');
    });
    const job = readJson<Job | null>(record, null)!;
    job.verify!.test = { command: 'npm test', status: 'passed', left: ['left-***'], leftAt: job.attempts[0]!.endedAt };
    writeJson(record, job);
    fs.writeFileSync(path.join(profileDir, 'auth.json'), '{}');
    expect(clean().held).toMatchObject([{ path: dir }]);
    // a name saved before its value was known is recognised too
    writeJson(record, { ...job, verify: { ...job.verify!, test: { ...job.verify!.test!, left: ['left-***', `also-${token}-x`] } } });
    fs.writeFileSync(path.join(profileDir, 'auth.json'), JSON.stringify({ token }));
    expect(clean()).toMatchObject({ jobs: 1, trees: 1, held: [] });
    forgetSignIns();
  });

  it('removes what the test wrote after the worker had ended, also where git ignores it', async () => {
    const { dir, record } = await oldJob('jbuilt0001');
    fs.mkdirSync(path.join(dir, 'build'));
    fs.writeFileSync(path.join(dir, 'build', 'out.js'), 'x');
    await later();
    const job = readJson<Job | null>(record, null)!;
    writeJson(record, { ...job, verify: { ...job.verify!, test: { command: 'npm test', status: 'passed', left: [], leftAt: Date.now() } } });
    expect(clean()).toMatchObject({ jobs: 1, trees: 1, held: [] });
  });

  it('keeps a file that is older than the end of the test but not on the list of what the test left', async () => {
    const { dir, record } = await oldJob('jlisted001');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
    await later();
    const job = readJson<Job | null>(record, null)!;
    writeJson(record, { ...job, verify: { ...job.verify!, test: { command: 'npm test', status: 'passed', left: ['report.txt'], leftAt: Date.now() } } });
    const r = clean();
    expect(r).toMatchObject({ trees: 0, held: [{ path: dir }] });
    expect(r.held[0]!.reason).toContain('notes.txt');
  });

  it('keeps a file that git ignores when nothing was noted about what the test left', async () => {
    const { dir, record } = await oldJob('jnoleft001');
    fs.writeFileSync(path.join(dir, '.env'), 'mine');
    await later();
    // the record was saved after the file came, for example at the end of a second run of the test
    const job = readJson<Job | null>(record, null)!;
    writeJson(record, { ...job, updatedAt: Date.now(), verify: { ...job.verify!, test: { command: 'npm test', status: 'passed' } } });
    await later();
    const r = cleanOld({ days: 0 });
    expect(r).toMatchObject({ jobs: 0, trees: 0, held: [{ path: dir }] });
    expect(r.held[0]!.reason).toContain('.env');
  });

  it('goes by the times of the files when the git folder of the checkout is gone', async () => {
    const same = await oldJob('jnogit0001');
    const changed = await oldJob('jnogit0002');
    fs.writeFileSync(path.join(changed.dir, 'notes.txt'), 'mine');
    fs.renameSync(repo, `${repo}-gone`);
    made.push(`${repo}-gone`);
    const r = clean();
    expect(r).toMatchObject({ trees: 1, held: [{ path: changed.dir }] });
    expect(r.held[0]!.reason).toContain('notes.txt');
    expect(fs.existsSync(same.dir)).toBe(false);
  });

  it('keeps a checkout with files in the folder of a submodule, where git does not look', async () => {
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${git(repo, 'rev-parse', 'HEAD')},sub`);
    git(repo, 'commit', '-q', '-m', 'submodule');
    const { dir } = await oldJob('jsubmod001');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sub', 'notes.txt'), 'mine');
    const r = clean();
    expect(r).toMatchObject({ trees: 0, held: [{ path: dir }] });
    expect(r.held[0]!.reason).toMatch(/submodule \(sub\)/);
  });

  it('keeps a checkout that git cannot read', async () => {
    const { dir, record } = await oldJob('jbroken001');
    fs.writeFileSync(path.join(readJson<Job | null>(record, null)!.worktree!.gitDir!, 'index'), 'not an index');
    const r = clean();
    expect(r).toMatchObject({ trees: 0, held: [{ path: dir }] });
    expect(r.held[0]!.reason).toMatch(/could not be checked/);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('counts from the last rebase, which made the checkout anew', async () => {
    const { dir, record } = await oldJob('jrebased01');
    fs.writeFileSync(path.join(dir, '.env'), 'from the rebase');
    await later();
    writeJson(record, { ...readJson<Job | null>(record, null)!, rebased: { at: Date.now(), onto: 'x' } });
    expect(clean()).toMatchObject({ trees: 1, held: [] });
  });

  it('never asks git through a folder that is not the one of a checkout', async () => {
    const { dir, record } = await oldJob('jplanted01');
    const job = readJson<Job | null>(record, null)!;
    writeJson(record, { ...job, worktree: { ...job.worktree!, gitDir: path.join(repo, '.git') } });
    // the times of the files decide then, and nothing there is new
    expect(clean()).toMatchObject({ trees: 1, held: [] });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('is named by the command', async () => {
    const { dir } = await oldJob('jnamed0001');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
    const out = spawnSync(process.execPath, [cli, 'clean'], { encoding: 'utf8', env: { ...process.env, OMNITRIX_HOME: home } }).stdout;
    expect(out).toContain('removed 0 old jobs and 0 worktrees');
    expect(out).toMatch(/kept 1 worktree that holds work that is not part of its job/);
    expect(out).toContain(dir);
    expect(out).toContain('notes.txt');
  });
});

describe('omnitrix clean --branches and commits of the user', () => {
  const repair = (dir: string) => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'repaired\n');
    git(dir, 'commit', '-qam', 'repair');
  };

  it.each<[string, Partial<Job>]>([['rejected', { verdict: 'rejected' }], ['failed', { status: 'failed' }], ['cancelled', { status: 'cancelled' }]])('keeps the branch of a %s job that has a commit omnitrix did not make', async (_what, over) => {
    const { dir, branch, record } = await oldJob('jrepaired1', over);
    repair(dir);
    const tip = branchTip(repo, branch);
    expect(clean({ branches: true, dryRun: true })).toMatchObject({ deleted: [], kept: [{ name: branch, added: true }] });
    expect(clean({ branches: true })).toMatchObject({ jobs: 0, deleted: [], kept: [{ name: branch, added: true }], held: [] });
    expect(branchTip(repo, branch)).toBe(tip);
    expect(fs.existsSync(record)).toBe(true);
  });

  /** A job whose worker stopped before omnitrix committed anything: half-done edits, no commit and no git folder on record. */
  async function stoppedJob(id: string, status: 'failed' | 'cancelled') {
    const w = createWorktree(repo, id);
    fs.writeFileSync(path.join(w.path, 'a.txt'), 'half done\n');
    await later();
    const at = Date.now();
    await later();
    const record = path.join(files.jobs(), `${id}.json`);
    writeJson(record, {
      id, status, createdAt: at - 20 * DAY, updatedAt: at - 20 * DAY, accountId: 'a', model: 'm', task: { title: 't', type: 'code', prompt: 'p', repo },
      attempts: [{ accountId: 'a', model: 'm', startedAt: at, endedAt: at, ok: false }], worktree: { path: w.path, branch: w.branch },
    });
    return { dir: w.path, branch: w.branch, record };
  }

  it.each(['failed', 'cancelled'] as const)('keeps the one commit that the user made of the half-done work of a %s job', async (status) => {
    const { dir, branch, record } = await stoppedJob('jhalfdone1', status);
    git(dir, 'commit', '-qam', 'mine');
    const tip = branchTip(repo, branch);
    expect(clean({ branches: true, dryRun: true })).toMatchObject({ deleted: [], kept: [{ name: branch, added: true }] });
    expect(clean({ branches: true })).toMatchObject({ jobs: 0, deleted: [], kept: [{ name: branch, added: true }] });
    expect(branchTip(repo, branch)).toBe(tip);
    expect(fs.existsSync(record)).toBe(true);
    // once another branch holds it, nothing is lost
    git(repo, 'branch', 'saved', branch);
    expect(clean({ branches: true })).toMatchObject({ jobs: 1, deleted: [{ name: branch }], kept: [] });
  });

  it.each(['failed', 'cancelled'] as const)('keeps the checkout of a %s job with a commit that is on no branch', async (status) => {
    const { dir, branch } = await stoppedJob('jhalfdone2', status);
    git(dir, 'checkout', '-q', '--detach');
    git(dir, 'commit', '-qam', 'mine');
    const r = clean({ branches: true });
    expect(r).toMatchObject({ jobs: 0, trees: 0, deleted: [], held: [{ path: dir }] });
    expect(r.held[0]!.reason).toMatch(/commit that is on no branch/);
    expect(branchExists(repo, branch)).toBe(true);
  });

  it.each(['failed', 'cancelled'] as const)('deletes the branch of an untouched %s job, also while the repository is on an older branch', async (status) => {
    git(repo, 'branch', 'older');
    for (const n of [1, 2]) git(repo, 'commit', '-q', '--allow-empty', '-m', `more ${n}`);
    const { dir, branch } = await stoppedJob('juntouched', status);
    git(repo, 'checkout', '-q', 'older');
    expect(clean({ branches: true })).toMatchObject({ jobs: 1, trees: 1, held: [], kept: [], deleted: [{ name: branch }] });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('still deletes the branch of a rejected job that nobody touched, also without a recorded commit', async () => {
    await oldJob('jrejected1', { verdict: 'rejected' });
    await oldJob('jrejected2', { verdict: 'rejected', verify: undefined });
    expect(clean({ branches: true })).toMatchObject({ jobs: 2, kept: [], held: [], deleted: [{ name: 'omnitrix/jrejected1' }, { name: 'omnitrix/jrejected2' }] });
  });

  it('keeps the branch of a rejected job whose commit the user amended', async () => {
    const { dir, branch } = await oldJob('jamended1', { verdict: 'rejected' });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'repaired\n');
    git(dir, 'commit', '-qa', '--amend', '--no-edit');
    expect(clean({ branches: true })).toMatchObject({ deleted: [], kept: [{ name: branch, added: true }] });
  });

  it('keeps a branch with several commits when no commit was recorded', async () => {
    const { dir, branch } = await oldJob('jrejected3', { verdict: 'rejected', verify: undefined });
    repair(dir);
    expect(clean({ branches: true })).toMatchObject({ deleted: [], kept: [{ name: branch, added: true }] });
  });

  it('deletes the branch once the added commit is merged', async () => {
    const { dir, branch } = await oldJob('jmerged001', { verdict: 'rejected' });
    repair(dir);
    git(repo, 'merge', '-q', branch);
    expect(clean({ branches: true })).toMatchObject({ jobs: 1, deleted: [{ name: branch }], kept: [] });
  });
});
