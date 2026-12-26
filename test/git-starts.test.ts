import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyJobs } from '../src/apply.js';
import { cleanOld } from '../src/clean.js';
import { behindReader, recentJobs, sinceCheckReader } from '../src/dashboard.js';
import { Engine } from '../src/engine.js';
import { jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { files, readJson, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { type GitCache } from '../src/worktree.js';
import { account, tempHome, writeConfig } from './helpers.js';

// Starting git takes 0.1 s and more on Windows, and most calls hold up the whole server meanwhile. These tests hold
// the number of starts for everyday work, so that a new call is a decision and not an accident.

const starts: { name: string; ms: number }[] = [];
const nameOf = (args: string[]) => {
  const at = args.findIndex((a, i) => !a.startsWith('-') && !['-c', '--git-dir', '--work-tree'].includes(args[i - 1] ?? ''));
  return args.slice(at, at + 2).join(' ');
};
const real = vi.hoisted(() => ({}) as typeof import('node:child_process'));
// at the lowest place, since the look at the settings of a repository starts git from within the module that starts it
vi.mock('node:child_process', async (importOriginal) => {
  Object.assign(real, await importOriginal<typeof import('node:child_process')>());
  const timed = (file: string, args: unknown) => {
    const t = performance.now();
    const counts = /^git(\.exe)?$/i.test(path.basename(file)) && Array.isArray(args);
    return () => void (counts && starts.push({ name: nameOf(args as string[]), ms: performance.now() - t }));
  };
  return {
    ...real,
    spawnSync: (file: string, args: string[], options: never) => {
      const end = timed(file, args);
      try {
        return real.spawnSync(file, args, options);
      } finally {
        end();
      }
    },
    execFile: (file: string, args: string[], options: never, done: (...a: unknown[]) => void) => {
      const end = timed(file, args);
      return real.execFile(file, args, options, (...a: unknown[]) => {
        end();
        done?.(...a);
      });
    },
  };
});

/** The git commands started since the last call. With GIT_STARTS_LOG set, they are written there with their times. */
function taken(step: string): string[] {
  const list = starts.splice(0);
  if (process.env.GIT_STARTS_LOG) {
    fs.appendFileSync(process.env.GIT_STARTS_LOG, `${step}: ${list.length} starts, ${Math.round(list.reduce((n, s) => n + s.ms, 0))} ms: ${list.map((s) => s.name).join(', ')}\n`);
  }
  return list.map((s) => s.name);
}

const cleanups: (() => unknown)[] = [];
let home = '';
let dir = '';
const git = (...a: string[]) => {
  const r = real.spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (file: string, text: string) => {
  fs.writeFileSync(path.join(dir, file), text);
  git('add', '-A');
  git('commit', '-q', '-m', file);
};

/** A fake codex that writes the file its prompt names, as "write <name>". */
function fakeCodex(): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-starts-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `const fs=require('fs'),path=require('path');const args=process.argv.slice(2);let stdin='';
process.stdin.on('data',d=>stdin+=d);process.stdin.on('end',()=>{
  const cwd=args[args.indexOf('-C')+1];
  fs.writeFileSync(path.join(cwd,/write (\\S+)/.exec(stdin)[1]),'hi');
  fs.writeFileSync(args[args.indexOf('-o')+1],'done');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
});`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  cleanups.push(() => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true, maxRetries: 3 });
  });
}

beforeEach(() => {
  home = tempHome();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-starts-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  // a computer whose git knows no user needs two starts more for the commit of a job
  git('config', 'user.name', 'Owner');
  git('config', 'user.email', 'owner@example.com');
  commit('README.md', 'r');
  fakeCodex();
  // signed in, since omnitrix then also looks for the tokens in the changed files
  fs.mkdirSync(path.join(home, 'profiles', 'cx'), { recursive: true });
  fs.writeFileSync(path.join(home, 'profiles', 'cx', 'auth.json'), JSON.stringify({ tokens: { refresh_token: 'planted-0123456789-abcdefgh' } }));
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', concurrency: 1, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

async function finished(engine: Engine, names: string[], test?: string[]): Promise<Job[]> {
  const jobs = engine.dispatch(names.map((n) => ({ title: n, type: 'code' as const, prompt: `write ${n}`, repo: dir, ...(test ? { test } : {}) })));
  const done = await engine.wait(jobs.map((j) => j.id), 120);
  expect(done.map((j) => [j.status, j.error])).toEqual(names.map(() => ['done', undefined]));
  await vi.waitFor(() => expect(jobs.map((j) => engine.getJob(j.id)!.verify!.test?.status ?? 'passed')).toEqual(names.map(() => 'passed')), { timeout: 60_000 });
  return jobs.map((j) => engine.getJob(j.id)!);
}

/** What get_results asks of git for these jobs. */
async function results(engine: Engine, jobs: Job[]) {
  const cache: GitCache = new Map();
  await engine.readCheckouts(jobs, cache);
  engine.gitFacts(jobs, cache);
  return jobs.map((j) => jobView(j, false, engine, cache));
}

describe('the number of times git is started', () => {
  it('stays small for a code job and for everything done with its result', async () => {
    const engine = new Engine();
    taken('setup');
    const [job] = await finished(engine, ['one.txt'], [process.execPath, '-e', '0']);
    const forJob = taken('a code job with a test, from dispatch to its result');
    await results(engine, [job!]);
    const forResults = taken('get_results for it');
    engine.verdict(job!.id, true);
    const forRating = taken('rate_result');
    commit('two.txt', 'the repository moved on');
    await results(engine, [job!]);
    const forLater = taken('get_results after a new commit in the repository');
    const out = await engine.rebase(job!.id);
    expect(out.status).toBe('rebased');
    const forRebase = taken('rebase');
    expect(applyJobs([engine.getJob(job!.id)!], (j) => engine.changedSinceCheck(j)).status).toBe('applied');
    const forApply = taken('apply');
    git('commit', '-q', '-m', 'applied');
    engine.verdict(job!.id, false);
    const file = path.join(files.jobs(), `${job!.id}.json`);
    writeJson(file, { ...readJson<Job>(file, undefined as never), updatedAt: 1 });
    expect(cleanOld({ days: 0, branches: true })).toMatchObject({ jobs: 1, held: [], stuck: 0 });
    const forClean = taken('clean --branches of a rejected job');
    // for the job, one of them reads the settings of the repository, which a server does once for the same settings
    const most = { forJob: 10, forResults: 2, forRating: 0, forLater: 5, forRebase: 19, forApply: 16, forClean: 10 };
    const counted = { forJob, forResults, forRating, forLater, forRebase, forApply, forClean };
    for (const [step, names] of Object.entries(counted)) expect(names.length, `${step}: ${names.join(', ')}`).toBeLessThanOrEqual(most[step as keyof typeof most]);
  }, 180_000);

  it('stays small when a failed test runs again on the starting commit, and nothing it changed is missed', async () => {
    const engine = new Engine();
    // the test commits to the repository itself, in the job's checkout and once more on the starting commit
    const test = [process.execPath, '-e', `require('child_process').spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: ${JSON.stringify(dir)} }); process.exit(1)`];
    taken('setup');
    const [job] = engine.dispatch([{ title: 'one', type: 'code', prompt: 'write one.txt', repo: dir, test }]);
    await engine.wait([job!.id], 120);
    await vi.waitFor(() => expect(engine.getJob(job!.id)!.verify!.test).toMatchObject({ status: 'failed', before: { status: 'failed', same: true } }), { timeout: 60_000 });
    const forJob = taken('a code job whose test failed');
    // seven more than with a test that passed
    expect(forJob.length, forJob.join(', ')).toBeLessThanOrEqual(17);
    const [view] = await results(engine, [engine.getJob(job!.id)!]);
    expect(view).toMatchObject({ verify: { files: ['one.txt'], behind: { commits: 2 } } });
  }, 180_000);

  it('stays small for a review, which only reads a copy of the repository', async () => {
    const engine = new Engine();
    taken('setup');
    const [job] = engine.dispatch([{ title: 'look', type: 'review', prompt: 'write seen.txt', repo: dir }]);
    expect((await engine.wait([job!.id], 120)).map((j) => [j.status, j.error])).toEqual([['done', undefined]]);
    // the status tells the worker what is not committed; the one look at the settings is left out here
    expect(taken('a review').filter((name) => name !== 'config --file')).toEqual([expect.stringMatching(/^rev-parse/), 'worktree add', expect.stringMatching(/^status/), 'worktree remove']);
  }, 180_000);

  it('asks for the repository again when a job had to wait, so that it starts from the newest commit', async () => {
    const engine = new Engine();
    const jobs = engine.dispatch(['one.txt', 'two.txt'].map((n) => ({ title: n, type: 'code' as const, prompt: `write ${n}`, repo: dir })));
    const first = git('rev-parse', 'HEAD');
    // the only seat is taken by the first job
    expect(engine.getJob(jobs[1]!.id)!.status).toBe('queued');
    commit('new.txt', 'the repository moved on');
    await engine.wait(jobs.map((j) => j.id), 120);
    expect(jobs.map((j) => git('rev-parse', `omnitrix/${j.id}~1`))).toEqual([first, git('rev-parse', 'HEAD')]);
  }, 180_000);

  it('reads the settings of a repository with one start for a server, and none for later jobs', async () => {
    git('config', 'test.only', 'settings that no other test has');
    const engine = new Engine();
    taken('setup');
    const counts: number[] = [];
    for (const name of ['one.txt', 'two.txt']) {
      await finished(engine, [name]);
      counts.push(taken('a job after another').filter((n) => n === 'config --file').length);
    }
    expect(counts).toEqual([1, 0]);
  }, 180_000);

  it('stays small for several jobs, in get_results and on the dashboard', async () => {
    const engine = new Engine();
    taken('setup');
    const jobs = await finished(engine, ['one.txt', 'two.txt', 'three.txt', 'four.txt']);
    commit('five.txt', 'the repository moved on');
    // eight for each, and one for the settings
    expect(taken('four jobs').length).toBeLessThanOrEqual(33);
    await results(engine, jobs);
    expect(taken('get_results for four jobs').length).toBeLessThanOrEqual(8);
    const page = (ttlMs?: number) => recentJobs(engine, 30, behindReader(engine, ttlMs), sinceCheckReader(engine, ttlMs)).map((j) => (j.behind as { commits: number }).commits);
    expect(page()).toEqual([1, 1, 1, 1]);
    expect(taken('dashboard refresh with four jobs').length).toBeLessThanOrEqual(8);
    // nothing of one look is left for the next one
    commit('six.txt', 'and once more');
    expect(page(0)).toEqual([2, 2, 2, 2]);
  }, 180_000);
});
