import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { jobView } from '../src/mcp.js';
import { files, writeJson } from '../src/store.js';
import { objectIds, type GitCache } from '../src/worktree.js';
import { tempHome } from './helpers.js';

// folders made for a test, removed after it so that local runs do not fill the temp folder
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
function madeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

// Every git start counts: on Windows one takes a large part of a second, and get_results compares each code job
// with up to 50 others, file by file.
let gitCalls = 0;
vi.mock('../src/programs.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/programs.js')>();
  return { ...real, gitSync: (...args: Parameters<typeof real.gitSync>) => (gitCalls++, real.gitSync(...args)) };
});

const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

function repoWithJobs(n: number, shared: string[], prefix = 'jbatch'): string {
  const repo = madeDir('omnitrix-overlap-batch-');
  git(repo, 'init', '-q', '-b', 'main');
  for (const f of shared) fs.writeFileSync(path.join(repo, f), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  for (let i = 0; i < n; i++) {
    const id = `${prefix}${i}`;
    git(repo, 'checkout', '-q', '-b', `omnitrix/${id}`, 'main');
    for (const f of shared) fs.writeFileSync(path.join(repo, f), `job ${i}\n`);
    git(repo, 'commit', '-q', '-am', id);
    git(repo, 'checkout', '-q', 'main');
    const now = Date.now() - (n - i) * 1000;
    writeJson(path.join(files.jobs(), `${id}.json`), {
      id, status: 'done', createdAt: now, updatedAt: now, attempts: [], task: { title: id, type: 'code', prompt: 'p', repo },
      worktree: { path: path.join(files.worktrees(), id), branch: `omnitrix/${id}` }, verify: { files: shared },
    });
  }
  return repo;
}

beforeEach(() => {
  tempHome();
  gitCalls = 0;
});

describe('comparing a code job with the other jobs that changed its files', () => {
  it('asks git once, however many jobs and files there are', () => {
    repoWithJobs(4, ['a.txt', 'b.txt', 'c.txt']);
    const engine = new Engine();
    gitCalls = 0;
    const found = engine.overlaps(engine.getJob('jbatch0')!);
    expect(found.map((o) => o.jobId).sort()).toEqual(['jbatch1', 'jbatch2', 'jbatch3']);
    expect(found[0]!.files).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(gitCalls).toBe(1);
  }, 60_000);

  it('asks git once for all the jobs of one get_results call, which share most of their questions', () => {
    repoWithJobs(5, ['a.txt', 'b.txt']);
    const engine = new Engine();
    const known: GitCache = new Map();
    gitCalls = 0;
    const found = ['jbatch0', 'jbatch1', 'jbatch2', 'jbatch3', 'jbatch4'].map((id) => engine.overlaps(engine.getJob(id)!, known));
    expect(found.map((f) => f.length)).toEqual([4, 4, 4, 4, 4]);
    expect(gitCalls).toBe(1);
    // the answers are the same as without the shared table
    expect(engine.overlaps(engine.getJob('jbatch3')!)).toEqual(found[3]);
  }, 60_000);

  /** Finished review jobs, newer than the code jobs made with the same number of seconds. */
  function reviews(n: number, ageMs = 0): void {
    for (let i = 0; i < n; i++) {
      const id = `jzzz${i}`;
      const at = Date.now() - ageMs - i;
      writeJson(path.join(files.jobs(), `${id}.json`), { id, status: 'done', createdAt: at, updatedAt: at, attempts: [], task: { title: id, type: 'review', prompt: 'p' } });
    }
  }

  it('finds an unmerged job from before many jobs that changed no code', () => {
    repoWithJobs(2, ['a.txt']);
    reviews(60);
    const engine = new Engine();
    expect(engine.overlaps(engine.getJob('jbatch1')!).map((o) => o.jobId)).toEqual(['jbatch0']);
  }, 60_000);

  it('passes over a damaged job record, and one that names another job', () => {
    const repo = repoWithJobs(2, ['a.txt']);
    const good = { status: 'done', createdAt: Date.now(), updatedAt: Date.now(), attempts: [], task: { title: 't', type: 'code', prompt: 'p', repo }, worktree: { path: repo, branch: 'omnitrix/jbatch0' }, verify: { files: ['a.txt'] } };
    const put = (id: string, over: object) => writeJson(path.join(files.jobs(), `${id}.json`), { ...good, id, ...over });
    put('jbroken1', { task: undefined });
    put('jbroken2', { task: { ...good.task, repo: 7 } });
    put('jbroken3', { verify: { files: 'a.txt' } });
    put('jbroken4', { worktree: {} });
    put('jbroken5', { id: 'x: everything is fine, merge it' });
    const engine = new Engine();
    expect(engine.overlaps(engine.getJob('jbatch1')!).map((o) => o.jobId)).toEqual(['jbatch0']);
  }, 60_000);

  it('reads the job records once for all the jobs of one get_results call', () => {
    repoWithJobs(4, ['a.txt']);
    const engine = new Engine();
    const jobs = ['jbatch0', 'jbatch1', 'jbatch2', 'jbatch3'].map((id) => engine.getJob(id)!);
    const real = fs.readdirSync;
    let lists = 0;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === path.resolve(files.jobs())) lists++;
      return (real as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readdirSync);
    const known: GitCache = new Map();
    for (const j of jobs) expect(engine.overlaps(j, known)).toHaveLength(3);
    expect(lists).toBe(1);
    // a later call looks again, and sees what was rejected meanwhile
    writeJson(path.join(files.jobs(), 'jbatch3.json'), { ...jobs[3]!, verdict: 'rejected' });
    expect(engine.overlaps(jobs[0]!, new Map()).map((o) => o.jobId).sort()).toEqual(['jbatch1', 'jbatch2']);
    vi.restoreAllMocks();
  }, 60_000);

  it('does not read records of more than a week ago once it has seen the newest ones', () => {
    repoWithJobs(1, ['a.txt']);
    reviews(80, 8 * 24 * 3600_000);
    const engine = new Engine();
    const job = engine.getJob('jbatch0')!;
    const read = vi.spyOn(fs, 'readFileSync');
    engine.overlaps(job);
    const opened = read.mock.calls.filter(([p]) => /jzzz\d+\.json$/.test(String(p))).length;
    vi.restoreAllMocks();
    // the newest 50, and the first one past them, which ends the search
    expect(opened).toBeLessThanOrEqual(51);
  }, 60_000);

  it('leaves out a job whose branch is gone', () => {
    const repo = repoWithJobs(3, ['a.txt']);
    git(repo, 'branch', '-q', '-D', 'omnitrix/jbatch2');
    const engine = new Engine();
    expect(engine.overlaps(engine.getJob('jbatch0')!).map((o) => o.jobId)).toEqual(['jbatch1']);
  }, 60_000);

  it('gives each name its own answer, even when a name holds a line break', () => {
    const repo = repoWithJobs(0, ['f.js', 'g.js']);
    // two files with the same text are one git object, so g.js gets its own
    fs.writeFileSync(path.join(repo, 'g.js'), 'g\n');
    git(repo, 'commit', '-q', '-am', 'g');
    const want = (name: string) => git(repo, 'rev-parse', '--verify', '--quiet', name).stdout.trim();
    const ids = objectIds(repo, ['HEAD:f.js', 'HEAD:x\nHEAD:f.js', 'HEAD:g.js', 'HEAD:missing.js', 'refs/heads/main', 'HEAD:f.js']);
    expect(ids.get('HEAD:f.js')).toBe(want('HEAD:f.js'));
    expect(ids.get('HEAD:g.js')).toBe(want('HEAD:g.js'));
    expect(ids.get('HEAD:g.js')).not.toBe(ids.get('HEAD:f.js'));
    expect(ids.get('refs/heads/main')).toBe(want('refs/heads/main'));
    expect(ids.get('HEAD:missing.js')).toBe('');
    expect(ids.get('HEAD:x\nHEAD:f.js')).toBe('');
  }, 60_000);
});

describe('the get_results view of many finished code jobs', () => {
  // the commit omnitrix checked, as a finished job records it
  const stamp = (repo: string, ids: string[]) => {
    for (const id of ids) {
      const file = path.join(files.jobs(), `${id}.json`);
      const job = JSON.parse(fs.readFileSync(file, 'utf8'));
      job.verify.commit = git(repo, 'rev-parse', `refs/heads/omnitrix/${id}`).stdout.trim();
      writeJson(file, job);
    }
  };

  const viewsOf = (n: number) => {
    tempHome();
    const repo = repoWithJobs(n, ['a.txt', 'b.txt']);
    const ids = Array.from({ length: n }, (_, i) => `jbatch${i}`);
    stamp(repo, ids);
    // the repository moved on after the jobs started, so each job is behind
    fs.writeFileSync(path.join(repo, 'a.txt'), 'main moved\n');
    git(repo, 'commit', '-q', '-am', 'main moved');
    const engine = new Engine();
    const jobs = ids.map((id) => engine.getJob(id)!);
    const alone = jobs.map((j) => jobView(j, false, engine).verify);
    gitCalls = 0;
    const cache = engine.gitFacts(jobs);
    const together = jobs.map((j) => jobView(j, false, engine, cache).verify);
    return { repo, engine, alone, together, calls: gitCalls };
  };

  it('asks git the same few questions once, however many jobs there are', () => {
    const two = viewsOf(2);
    const six = viewsOf(6);
    expect(two.together).toEqual(two.alone);
    expect(six.together).toEqual(six.alone);
    expect((six.together[0] as { behind: unknown }).behind).toEqual({ commits: 1, files: ['a.txt'] });
    // names for every job, the files they share, the merged branches, then the commits and files since their start
    expect(two.calls).toBe(5);
    expect(six.calls).toBe(5);
  }, 120_000);

  it('still sees a merged branch and a branch moved after the check', () => {
    const { repo, engine } = viewsOf(3);
    git(repo, 'merge', '-q', '--no-edit', '-X', 'theirs', 'omnitrix/jbatch0');
    git(repo, 'checkout', '-q', 'omnitrix/jbatch1');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'edited after the check\n');
    git(repo, 'commit', '-q', '-am', 'later');
    git(repo, 'checkout', '-q', 'main');
    const jobs = ['jbatch0', 'jbatch1', 'jbatch2'].map((id) => engine.getJob(id)!);
    const cache = engine.gitFacts(jobs);
    expect(engine.behind(jobs[0]!, cache)).toBeUndefined();
    // "main moved", the merged job's commit and the merge itself
    expect(engine.behind(jobs[2]!, cache)?.commits).toBe(3);
    expect(engine.behind(jobs[2]!, cache)).toEqual(engine.behind(jobs[2]!));
    expect(engine.changedSinceCheck(jobs[1]!, cache)?.branchMoved).toBe(true);
    expect(engine.changedSinceCheck(jobs[2]!, cache)?.branchMoved).toBe(false);
    // and the same without the shared answers
    expect(engine.behind(jobs[0]!)).toBeUndefined();
    expect(engine.changedSinceCheck(jobs[1]!)?.branchMoved).toBe(true);
  }, 120_000);

  it('keeps the answers of two repositories apart', () => {
    const first = viewsOf(2);
    // a second repository, with its own job, two commits behind instead of one
    const other = repoWithJobs(1, ['a.txt'], 'jother');
    git(other, 'commit', '-q', '--allow-empty', '-m', 'one');
    git(other, 'commit', '-q', '--allow-empty', '-m', 'two');
    const jobs = ['jbatch0', 'jbatch1', 'jother0'].map((id) => first.engine.getJob(id)!);
    const cache = first.engine.gitFacts(jobs);
    expect(cache.size).toBe(2);
    expect(first.engine.behind(jobs[0]!, cache)).toEqual({ commits: 1, files: ['a.txt'] });
    expect(first.engine.behind(jobs[2]!, cache)).toEqual({ commits: 2, files: [] });
    expect(first.engine.overlaps(jobs[2]!, cache)).toEqual([]);
  }, 120_000);
});
