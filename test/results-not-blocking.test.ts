import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { files, writeJson } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

// get_results looks at every code job it names. A `git status` of each checkout that holds up the server stops
// heartbeats and every other tool call, and reading the job folder again for each job repeats the same work.

const blocking: string[][] = [];
/** Runs once, right after the first checkout was read ahead. */
let afterRead: (() => void) | undefined;
vi.mock('../src/programs.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/programs.js')>();
  return { ...real, gitSync: (...args: Parameters<typeof real.gitSync>) => (blocking.push(args[0]), real.gitSync(...args)),
    gitAsync: async (...args: Parameters<typeof real.gitAsync>) => {
      const out = await real.gitAsync(...args);
      const then = afterRead;
      afterRead = undefined;
      then?.();
      return out;
    } };
});

const made: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).stdout.trim();

/** A repository with finished code jobs that all changed a.txt, each with its own checkout. */
function repoWithJobs(n: number): { repo: string; ids: string[] } {
  tempHome();
  writeConfig([account({ id: 'a' })]);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-results-'));
  made.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  fs.mkdirSync(files.worktrees(), { recursive: true });
  const ids = Array.from({ length: n }, (_, i) => `jresult${i}`);
  ids.forEach((id, i) => {
    const dir = path.join(files.worktrees(), id);
    git(repo, 'worktree', 'add', '-q', '-b', `omnitrix/${id}`, dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), `job ${i}\n`);
    git(dir, 'commit', '-q', '-am', id);
    const now = Date.now() - (n - i) * 1000;
    writeJson(path.join(files.jobs(), `${id}.json`), {
      id, status: 'done', createdAt: now, updatedAt: now, attempts: [], accountId: 'a', model: 'm', task: { title: id, type: 'code', prompt: 'p', repo },
      worktree: { path: dir, branch: `omnitrix/${id}`, gitDir: path.join(repo, '.git', 'worktrees', id) },
      verify: { files: ['a.txt'], commit: git(dir, 'rev-parse', 'HEAD') },
    });
  });
  return { repo, ids };
}

async function results(ids: string[], engine = new Engine(), pending = 0): Promise<any[]> {
  const server = buildServer(engine);
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(one), client.connect(two)]);
  blocking.length = 0;
  const r: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ids, wait_seconds: 0 } });
  await client.close();
  expect(r.isError).toBeFalsy();
  expect(r.structuredContent.pending).toBe(pending);
  return r.structuredContent.jobs;
}

describe('get_results for several code jobs', () => {
  it('reads the state of the checkouts without a git call that holds up the server', async () => {
    const { ids } = repoWithJobs(6);
    // edited after the check, in one checkout only
    fs.writeFileSync(path.join(files.worktrees(), ids[2]!, 'b.txt'), 'edited\n');
    const jobs = await results(ids);
    expect(blocking.filter((args) => args.includes('status'))).toEqual([]);
    expect(jobs.map((j) => j.verify.changed_since_check?.uncommitted)).toEqual([undefined, undefined, ['b.txt'], undefined, undefined, undefined]);
    for (const j of jobs) expect(j.verify.summary).not.toMatch(/git could not be asked/);
  }, 120_000);

  it('says so for the one job whose checkout git cannot read', async () => {
    const { repo, ids } = repoWithJobs(3);
    fs.rmSync(path.join(repo, '.git', 'worktrees', ids[1]!, 'HEAD'));
    const jobs = await results(ids);
    expect(jobs.map((j) => /git could not be asked/.test(j.verify.summary))).toEqual([false, true, false]);
  }, 120_000);

  it('reads a checkout again when its test ended while git was reading', async () => {
    const { ids } = repoWithJobs(2);
    const file = path.join(files.jobs(), `${ids[0]}.json`);
    const job = JSON.parse(fs.readFileSync(file, 'utf8'));
    const owner = `${process.pid}.elsewher`;
    fs.mkdirSync(files.owners(), { recursive: true });
    fs.writeFileSync(path.join(files.owners(), owner), '');
    job.verify.test = { command: 'npm test', status: 'running', runner: owner };
    writeJson(file, job);
    // both checkouts were read before this change: the first job's test writes a tracked file and then passes
    let reads = 0;
    const last = () => {
      if (++reads < 2) return void (afterRead = last);
      fs.writeFileSync(path.join(files.worktrees(), ids[0]!, 'b.txt'), 'written by the test\n');
      writeJson(file, { ...job, verify: { ...job.verify, test: { command: 'npm test', status: 'passed' } } });
    };
    afterRead = last;
    const jobs = await results(ids);
    expect(jobs[0].verify.test.status).toBe('passed');
    expect(jobs[0].verify.changed_since_check?.uncommitted).toEqual(['b.txt']);
    // only that one is read again
    expect(blocking.filter((args) => args.includes('status'))).toHaveLength(1);
  }, 120_000);

  it('reads a checkout again when its test ended just before the jobs are looked up again', async () => {
    const { ids } = repoWithJobs(2);
    const engine = new Engine();
    const read = engine.readCheckouts.bind(engine);
    vi.spyOn(engine, 'readCheckouts').mockImplementation(async (jobs, cache) => {
      await read(jobs, cache);
      const file = path.join(files.jobs(), `${ids[0]}.json`);
      const job = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(path.join(files.worktrees(), ids[0]!, 'b.txt'), 'written by the test\n');
      writeJson(file, { ...job, verify: { ...job.verify, test: { command: 'npm test', status: 'passed' } } });
    });
    const jobs = await results(ids, engine);
    expect(jobs.map((j) => j.verify.changed_since_check?.uncommitted)).toEqual([['b.txt'], undefined]);
    expect(blocking.filter((args) => args.includes('status'))).toHaveLength(1);
  }, 120_000);

  it('brings the stronger attempt of a job that escalated while git was reading', async () => {
    const { ids } = repoWithJobs(1);
    const engine = new Engine();
    const read = engine.readCheckouts.bind(engine);
    vi.spyOn(engine, 'readCheckouts').mockImplementation(async (jobs, cache) => {
      await read(jobs, cache);
      const file = path.join(files.jobs(), `${ids[0]}.json`);
      const now = Date.now();
      const owner = `${process.pid}.elsewher`;
      fs.mkdirSync(files.owners(), { recursive: true });
      fs.writeFileSync(path.join(files.owners(), owner), '');
      writeJson(path.join(files.jobs(), 'jstronger1.json'), { id: 'jstronger1', status: 'running', createdAt: now, updatedAt: now, attempts: [], owner, pid: process.pid, escalatedFrom: ids[0], task: { title: 's', type: 'code', prompt: 'p' } });
      writeJson(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), escalatedTo: 'jstronger1' });
    });
    expect((await results(ids, engine, 1)).map((j) => j.job_id)).toEqual([ids[0], 'jstronger1']);
  }, 120_000);

  it('still answers for the other jobs when one job record is damaged', async () => {
    const { ids } = repoWithJobs(2);
    const file = path.join(files.jobs(), `${ids[0]}.json`);
    const job = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete job.worktree.path;
    writeJson(file, job);
    const jobs = await results(ids);
    expect(jobs.map((j) => /git could not be asked/.test(j.verify.summary))).toEqual([true, false]);
  }, 120_000);

  it('still answers for the other jobs when the repo in one job record is not text', async () => {
    const { ids } = repoWithJobs(3);
    const file = path.join(files.jobs(), `${ids[0]}.json`);
    const job = JSON.parse(fs.readFileSync(file, 'utf8'));
    job.task.repo = 42;
    writeJson(file, job);
    const jobs = await results(ids);
    expect(jobs.map((j) => /git could not be asked/.test(j.verify.summary))).toEqual([true, false, false]);
    // the good jobs are still compared with each other
    expect(jobs[1].verify.also_changed.map((o: any) => o.job_id)).toEqual([ids[2]]);
  }, 120_000);

  it('lists the job folder once, however many jobs are compared', async () => {
    const { ids } = repoWithJobs(4);
    const list = vi.spyOn(fs, 'readdirSync');
    const jobs = await results(ids);
    expect(jobs.map((j) => j.verify.also_changed.length)).toEqual([3, 3, 3, 3]);
    // the engine lists it when it starts, and get_results once more
    const engine = list.mock.calls.filter(([dir]) => path.resolve(String(dir)) === path.resolve(files.jobs())).length;
    list.mockClear();
    void new Engine();
    const start = list.mock.calls.filter(([dir]) => path.resolve(String(dir)) === path.resolve(files.jobs())).length;
    expect(engine - start).toBe(1);
  }, 120_000);
});
