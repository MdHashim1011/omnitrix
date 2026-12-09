import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { behindNote, jobView, sinceCheckNote } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A fake codex that writes hello.txt. */
function fakeCodex(): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-rebase-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `const fs=require('fs'),path=require('path');const args=process.argv.slice(2);let stdin='';
process.stdin.on('data',d=>stdin+=d);process.stdin.on('end',()=>{
  const cwd=args[args.indexOf('-C')+1];
  fs.writeFileSync(path.join(cwd,'hello.txt'),'hi');
  fs.writeFileSync(args[args.indexOf('-o')+1],'done');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
});`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  cleanups.push(() => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });
}

// The repository's own commits are the test's setup, not omnitrix's work: git's background maintenance after each
// one only costs time (a git process is about 0.2 s on Windows).
const gitIn = (dir: string, ...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8' });
// Every test starts from the same one-commit repository, made once per file and copied, which is the same
// repository as made afresh: git keeps no absolute path in it.
let template = '';
function makeRepo() {
  if (!template) {
    template = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-rebase-template-'));
    gitIn(template, 'init', '-q');
    fs.writeFileSync(path.join(template, 'README.md'), 'v1');
    gitIn(template, 'add', '-A');
    gitIn(template, 'commit', '-q', '-m', 'init');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-rebase-'));
  fs.cpSync(template, dir, { recursive: true });
  const g = (...a: string[]) => gitIn(dir, ...a);
  const commit = (file: string, text: string) => {
    fs.writeFileSync(path.join(dir, file), text);
    g('add', '-A');
    g('commit', '-q', '-m', `change ${file}`);
  };
  return { dir, g, commit, head: () => g('rev-parse', 'HEAD').stdout.trim() };
}

// passes only once the code holds README v2, which reaches the job's branch only through a rebase
const needsV2 = [process.execPath, '-e', "process.exit(require('fs').readFileSync('README.md','utf8').includes('v2')?0:1)"];

async function codeJob(repo: string, test?: string[]) {
  fakeCodex();
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
  const engine = new Engine();
  const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo, files: ['hello.txt'], ...(test ? { test } : {}) }]);
  const [done] = await engine.wait([job!.id], 30);
  expect(done!.status).toBe('done');
  return { engine, job: done! };
}

describe('a job whose repository moved on', () => {
  it('reports the newer commits, and which of its files changed there', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    expect(engine.behind(job)).toEqual({ commits: 0, files: [] });
    r.commit('README.md', 'v2');
    expect(engine.behind(job)).toEqual({ commits: 1, files: [] });
    r.commit('hello.txt', 'upstream');
    expect(engine.behind(job)).toEqual({ commits: 2, files: ['hello.txt'] });
    expect(behindNote({ commits: 2, files: ['hello.txt'] }, job.id)).toMatch(new RegExp(`2 newer commits since this job started, and hello\\.txt changed there too: run omnitrix rebase ${job.id}`));
    expect(behindNote({ commits: 1, files: [] }, job.id)).toMatch(/1 newer commit since this job started; none of this job's files changed there/);
    // a rebase is refused while the job's test or check still runs, so it is advised only for after them
    expect(behindNote({ commits: 2, files: ['hello.txt'] }, job.id, true)).toMatch(new RegExp(`once its test and check have finished, run omnitrix rebase ${job.id} before reviewing`));
    engine.getJob(job.id)!.verify!.test = { command: 'npm test', status: 'running' };
    expect(String((jobView(engine.getJob(job.id)!, false, engine).verify as Record<string, unknown>).summary)).toContain('once its test and check have finished, run omnitrix rebase');
  }, 40_000);

  it('shows on the dashboard when a job is out of date, reading git at most once in a while', async () => {
    const { behindReader, recentJobs } = await import('../src/dashboard.js');
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    const row = (read: ReturnType<typeof behindReader>) => recentJobs(engine, 30, read).find((x) => x.id === job.id)!;
    expect(row(behindReader(engine, 0)).behind).toBeUndefined();
    const cached = behindReader(engine, 60_000);
    expect(row(cached).behind).toBeUndefined();
    r.commit('hello.txt', 'upstream');
    // the cached reading stands until it is old; a fresh reader sees the new commit and the job's own file
    expect(row(cached).behind).toBeUndefined();
    expect(row(behindReader(engine, 0)).behind).toEqual({ commits: 1, files: ['hello.txt'], more: 0 });
    // a rejected job will not be merged, so it is not shown as out of date
    engine.verdict(job.id, false, 'no');
    expect(row(behindReader(engine, 0)).behind).toBeUndefined();
  }, 40_000);

  it('rebases onto the current HEAD and runs the test again on the result', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir, needsV2);
    expect(job.verify!.test!.status).toBe('failed');
    r.commit('README.md', 'v2');
    // `omnitrix rebase` runs in its own process, while the MCP server keeps the job in memory
    const out = await new Engine().rebase(job.id);
    expect(out.status).toBe('rebased');
    expect(r.g('rev-parse', `${job.worktree!.branch}~1`).stdout.trim()).toBe(r.head());
    const saved = engine.getJob(job.id)!;
    expect(saved.verify!.files).toEqual(['hello.txt']);
    expect(saved.verify!.test!.status).toBe('passed');
    expect(saved.rebased!.onto).toBe(r.head());
    expect(engine.behind(saved)).toEqual({ commits: 0, files: [] });
    // the job's checkout now holds the rebased branch
    expect(fs.readFileSync(path.join(saved.worktree!.path, 'README.md'), 'utf8')).toBe('v2');
    expect(fs.readdirSync(files.worktrees()).filter((n) => n.startsWith(`${job.id}.rebase`))).toEqual([]);
  }, 60_000);

  it('says so when there is nothing to rebase onto', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    expect((await engine.rebase(job.id)).status).toBe('up_to_date');
  }, 40_000);

  it('stops at a conflict, lists the files and changes nothing', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    const tip = r.g('rev-parse', job.worktree!.branch).stdout.trim();
    r.commit('hello.txt', 'upstream');
    const out = await engine.rebase(job.id);
    expect(out).toMatchObject({ status: 'conflict', files: ['hello.txt'] });
    expect(r.g('rev-parse', job.worktree!.branch).stdout.trim()).toBe(tip);
    expect(fs.readFileSync(path.join(job.worktree!.path, 'hello.txt'), 'utf8')).toBe('hi');
    expect(fs.readdirSync(files.worktrees()).filter((n) => n.startsWith(`${job.id}.rebase`))).toEqual([]);
    expect(r.g('status', '--porcelain').stdout.trim()).toBe('');
  }, 40_000);

  it("never runs git inside the worker's own checkout, which the worker could have changed", async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    r.commit('README.md', 'v2');
    // a worker that pointed its checkout at another git folder (git hides this file on Windows, which blocks an overwrite)
    fs.rmSync(path.join(job.worktree!.path, '.git'), { force: true });
    fs.writeFileSync(path.join(job.worktree!.path, '.git'), 'gitdir: /nowhere/at/all\n');
    const out = await engine.rebase(job.id);
    expect(out.status).toBe('rebased');
    expect(r.g('rev-parse', `${job.worktree!.branch}~1`).stdout.trim()).toBe(r.head());
  }, 40_000);

  it('rebases a job again, also when its checkout kept the temporary name, and drops the old check', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    r.commit('README.md', 'v2');
    expect((await engine.rebase(job.id)).status).toBe('rebased');
    // a checkout Windows would not let go of stays under its temporary name and becomes the job's own
    const first = engine.getJob(job.id)!;
    first.check = { status: 'pass', job_id: 'jcheck0001', by: 'x/y' } as any; // the MCP server's copy
    const moved = path.join(files.worktrees(), `${job.id}.rebase-old`);
    r.g('worktree', 'move', first.worktree!.path, moved);
    const file = path.join(files.jobs(), `${job.id}.json`);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.worktree.path = moved;
    saved.check = { status: 'pass', job_id: 'jcheck0001', by: 'x/y' };
    // stamped by a clock that runs ahead, or before this clock went back: the new rebase must still count as newer
    saved.rebased.at = Date.now() + 60_000;
    fs.writeFileSync(file, JSON.stringify(saved));
    r.commit('README.md', 'v3');
    expect((await new Engine().rebase(job.id)).status).toBe('rebased');
    const again = engine.getJob(job.id)!;
    expect(r.g('rev-parse', `${job.worktree!.branch}~1`).stdout.trim()).toBe(r.head());
    expect(fs.readFileSync(path.join(again.worktree!.path, 'hello.txt'), 'utf8')).toBe('hi');
    expect(fs.readFileSync(path.join(again.worktree!.path, 'README.md'), 'utf8')).toBe('v3');
    expect(again.check).toBeUndefined();
  }, 60_000);

  it('refuses a job file whose branch or checkout is not the one omnitrix made', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir);
    r.commit('README.md', 'v2');
    const file = path.join(files.jobs(), `${job.id}.json`);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-elsewhere-'));
    fs.writeFileSync(file, JSON.stringify({ ...saved, worktree: { ...saved.worktree, path: outside } }));
    expect(await new Engine().rebase(job.id)).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/not the one omnitrix made/) });
    expect(fs.existsSync(outside)).toBe(true);
    fs.writeFileSync(file, JSON.stringify({ ...saved, worktree: { ...saved.worktree, branch: '--force' } }));
    expect(await new Engine().rebase(job.id)).toMatchObject({ status: 'not_possible' });
    fs.rmSync(outside, { recursive: true, force: true });
  }, 40_000);

  it('keeps a verdict that Claude gave while the rebase was running the test', async () => {
    const r = makeRepo();
    // the first run (in the worker's checkout) passes at once; after the rebase it waits for a second
    // and leaves a marker as it starts, so the verdict below comes while it runs, not before the rebase got there
    const started = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-started-')), 'started');
    const slow = [process.execPath, '-e', `const fs=require('fs');if(fs.readFileSync('README.md','utf8').includes('v2')){fs.writeFileSync(${JSON.stringify(started)},'1');setTimeout(()=>{},3000)}`];
    const { engine, job } = await codeJob(r.dir, slow);
    engine.verdict(job.id, true, 'looked fine');
    r.commit('README.md', 'v2');
    const running = new Engine().rebase(job.id);
    await expect.poll(() => fs.existsSync(started), { timeout: 20_000, interval: 100 }).toBe(true);
    expect(engine.verdict(job.id, false, 'second look: wrong')!.verdict).toBe('rejected');
    expect((await running).status).toBe('rebased');
    const saved = JSON.parse(fs.readFileSync(path.join(files.jobs(), `${job.id}.json`), 'utf8'));
    expect(saved.verdict).toBe('rejected');
    expect(saved.rebased).toBeDefined();
  }, 60_000);

  it('moves only the job commit when HEAD is now on another branch', async () => {
    const r = makeRepo();
    const main = r.g('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    r.g('checkout', '-q', '-b', 'release');
    r.commit('release.txt', 'only on release');
    const { engine, job } = await codeJob(r.dir);
    r.g('checkout', '-q', main);
    r.commit('README.md', 'v2');
    expect((await engine.rebase(job.id)).status).toBe('rebased');
    const branch = job.worktree!.branch;
    expect(r.g('rev-parse', `${branch}~1`).stdout.trim()).toBe(r.head());
    // the release commit the job started from is not part of the job's work
    expect(r.g('cat-file', '-e', `${branch}:release.txt`).status).not.toBe(0);
    expect(r.g('cat-file', '-e', `${branch}:hello.txt`).status).toBe(0);
  }, 40_000);

  it("says so when the repository already holds the job's change, instead of showing HEAD's commit as the job's", async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    const tip = r.g('rev-parse', job.worktree!.branch).stdout.trim();
    r.commit('hello.txt', 'hi');
    r.commit('README.md', 'v2');
    expect(await engine.rebase(job.id)).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/already in the repository/) });
    expect(r.g('rev-parse', job.worktree!.branch).stdout.trim()).toBe(tip);
    expect(fs.readdirSync(files.worktrees()).filter((n) => n.startsWith(`${job.id}.rebase`))).toEqual([]);
  }, 40_000);

  it('refuses to rebase while the checkout holds changes that are not committed', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    const tip = r.g('rev-parse', job.worktree!.branch).stdout.trim();
    fs.writeFileSync(path.join(job.worktree!.path, 'hello.txt'), 'edited by hand');
    r.commit('README.md', 'v2');
    expect(await engine.rebase(job.id)).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/hello\.txt/) });
    expect(fs.readFileSync(path.join(job.worktree!.path, 'hello.txt'), 'utf8')).toBe('edited by hand');
    expect(r.g('rev-parse', job.worktree!.branch).stdout.trim()).toBe(tip);
  }, 40_000);

  it('runs one rebase of a job at a time, so a second one cannot replace the checkout under the first', async () => {
    const r = makeRepo();
    const marks = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-rebase-marks-'));
    cleanups.push(() => fs.rmSync(marks, { recursive: true, force: true }));
    const started = path.join(marks, 'started');
    const go = path.join(marks, 'go');
    // after the first rebase (README v2) the test says it started and waits until it may go on
    const held = [process.execPath, '-e', `const fs=require('fs');if(fs.readFileSync('README.md','utf8')==='v2'){fs.writeFileSync(${JSON.stringify(started)},'1');const t=Date.now();while(!fs.existsSync(${JSON.stringify(go)})&&Date.now()-t<30000)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50)}`];
    const { engine, job } = await codeJob(r.dir, held);
    r.commit('README.md', 'v2');
    const first = new Engine().rebase(job.id);
    const t = Date.now();
    while (!fs.existsSync(started) && Date.now() - t < 20_000) await new Promise((res) => setTimeout(res, 50));
    expect(fs.existsSync(started)).toBe(true);
    r.commit('README.md', 'v3');
    expect(await new Engine().rebase(job.id)).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/another rebase/) });
    fs.writeFileSync(go, '1');
    expect((await first).status).toBe('rebased');
    const saved = engine.getJob(job.id)!;
    expect(saved.verify!.commit).toBe(r.g('rev-parse', job.worktree!.branch).stdout.trim());
    expect(fs.readFileSync(path.join(saved.worktree!.path, 'hello.txt'), 'utf8')).toBe('hi');
    // the claim is gone, so the job can be rebased again now
    expect((await new Engine().rebase(job.id)).status).toBe('rebased');
    expect(engine.getJob(job.id)!.rebased!.onto).toBe(r.head());
  }, 90_000);

  it('takes over the claim of a rebase whose process is gone', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    fs.writeFileSync(path.join(files.jobs(), `${job.id}.rebasing`), JSON.stringify({ owner: '2000000000.deadbeef', pid: 2_000_000_000 }));
    r.commit('README.md', 'v2');
    expect((await engine.rebase(job.id)).status).toBe('rebased');
    expect(fs.existsSync(path.join(files.jobs(), `${job.id}.rebasing`))).toBe(false);
  }, 40_000);

  it('lets only one process take over a claim whose process is gone', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    const claim = path.join(files.jobs(), `${job.id}.rebasing`);
    fs.writeFileSync(claim, JSON.stringify({ owner: '2000000000.deadbeef', pid: 2_000_000_000 }));
    r.commit('README.md', 'v2');
    // another process also finds the claim stale and takes it over right after this one read it, unless this
    // one holds the claim's lock while it looks
    const real = fs.readFileSync;
    let taken = false;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) => {
      const out = (real as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(p, o);
      if (!taken && String(p) === claim && String(out).includes('deadbeef') && !fs.existsSync(`${claim}.lock`)) {
        taken = true;
        fs.rmSync(claim);
        fs.writeFileSync(claim, JSON.stringify({ pid: process.pid }));
      }
      return out;
    }) as typeof fs.readFileSync);
    const result = await engine.rebase(job.id);
    vi.restoreAllMocks();
    if (taken) {
      expect(result).toMatchObject({ status: 'not_possible' });
      expect(fs.existsSync(claim)).toBe(true);
    } else expect(result.status).toBe('rebased');
  }, 40_000);

  it('leaves a claim that another process holds when its own rebase ends', async () => {
    const r = makeRepo();
    const jobs = files.jobs();
    // during the rebase's test the claim is found taken by another live process
    const test = [process.execPath, '-e', `const fs=require('fs'),p=require('path');if(fs.readFileSync('README.md','utf8')==='v2')for(const n of fs.readdirSync(${JSON.stringify(jobs)}))if(n.endsWith('.rebasing'))fs.writeFileSync(p.join(${JSON.stringify(jobs)},n),JSON.stringify({pid:${process.pid}}))`];
    const { engine, job } = await codeJob(r.dir, test);
    r.commit('README.md', 'v2');
    expect((await engine.rebase(job.id)).status).toBe('rebased');
    expect(fs.existsSync(path.join(jobs, `${job.id}.rebasing`))).toBe(true);
  }, 40_000);

  it('does not leave a test marked as running when the answer could not be saved', async () => {
    const r = makeRepo();
    fakeCodex();
    writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo: r.dir, test: needsV2 }]);
    // a folder where the job's output file goes makes saving the answer fail
    fs.mkdirSync(path.join(files.outputs(), `${job!.id}.md`), { recursive: true });
    const started = Date.now();
    const [done] = await engine.wait([job!.id], 20);
    expect(done!.status).toBe('failed');
    expect(done!.verify?.test?.status).not.toBe('running');
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 40_000);

  it('waits for the test and the check of the process that ran the job, while it lives', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir);
    r.commit('README.md', 'v2');
    const file = path.join(files.jobs(), `${job.id}.json`);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    // the MCP server that ran the job is still testing it; omnitrix rebase runs in another process
    const owner = `${process.pid}.otherproc`;
    fs.mkdirSync(files.owners(), { recursive: true });
    fs.writeFileSync(path.join(files.owners(), owner), '');
    const testing = { ...disk, owner, verify: { ...disk.verify, test: { command: 'npm test', status: 'running' } } };
    fs.writeFileSync(file, JSON.stringify(testing));
    const cli = new Engine();
    expect(await cli.rebase(job.id)).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/its test is still running/) });
    expect(fs.existsSync(job.worktree!.path)).toBe(true);
    const checkFile = path.join(files.jobs(), 'jcheckjob01.json');
    fs.writeFileSync(checkFile, JSON.stringify({ id: 'jcheckjob01', status: 'running', owner, checkOf: job.id, task: { title: 'Check', type: 'review', prompt: 'p' }, attempts: [], createdAt: Date.now(), updatedAt: Date.now() }));
    fs.writeFileSync(file, JSON.stringify({ ...disk, owner, check: { status: 'pending', jobId: 'jcheckjob01' } }));
    expect(await cli.rebase(job.id)).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/its check is still running/) });
    // a test and a check whose processes are gone hold nothing up: they are marked interrupted and the rebase goes ahead
    fs.writeFileSync(checkFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(checkFile, 'utf8')), owner: '999998.gone' }));
    fs.writeFileSync(file, JSON.stringify({ ...testing, owner: '999999.gone', check: { status: 'pending', jobId: 'jcheckjob01' } }));
    expect(await cli.rebase(job.id)).toMatchObject({ status: 'rebased' });
  }, 40_000);

  it('stops a running test when another process cancels the job', async () => {
    const r = makeRepo();
    fakeCodex();
    writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo: r.dir, test: [process.execPath, '-e', 'setTimeout(()=>{},60000)'] }]);
    await expect.poll(() => engine.getJob(job!.id)?.verify?.test?.status, { timeout: 30_000, interval: 200 }).toBe('running');
    // to another process, such as cancel_job in a second Claude window, the job belongs to this one
    const file = path.join(files.jobs(), `${job!.id}.json`);
    const owner = `${process.pid}.otherproc`;
    fs.mkdirSync(files.owners(), { recursive: true });
    fs.writeFileSync(path.join(files.owners(), owner), '');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), owner }));
    const other = new Engine();
    const started = Date.now();
    expect(other.cancel(job!.id)).toBe(true);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.verify?.test?.status).not.toBe('running');
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);

  it('stops both the test and the check of a finished job with one cancel', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir);
    const owner = `${process.pid}.otherproc`;
    fs.mkdirSync(files.owners(), { recursive: true });
    fs.writeFileSync(path.join(files.owners(), owner), '');
    fs.writeFileSync(path.join(files.jobs(), 'jcheckjob02.json'), JSON.stringify({ id: 'jcheckjob02', status: 'running', owner, checkOf: job.id, task: { title: 'Check', type: 'review', prompt: 'p' }, attempts: [], createdAt: Date.now(), updatedAt: Date.now() }));
    const file = path.join(files.jobs(), `${job.id}.json`);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...disk, owner, check: { status: 'pending', jobId: 'jcheckjob02' }, verify: { ...disk.verify, test: { command: 'npm test', status: 'running' } } }));
    expect(new Engine().cancel(job.id)).toBe(true);
    expect(fs.existsSync(path.join(files.jobs(), 'jcheckjob02.cancel'))).toBe(true);
    expect(fs.existsSync(path.join(files.jobs(), `${job.id}.cancel`))).toBe(true);
  }, 40_000);

  it('marks the test of a job whose process is gone as interrupted when it is cancelled', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir);
    const file = path.join(files.jobs(), `${job.id}.json`);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...disk, owner: '999999.gone', verify: { ...disk.verify, test: { command: 'npm test', status: 'running' } } }));
    const other = new Engine();
    expect(other.cancel(job.id)).toBe(true);
    expect(other.getJob(job.id)!.verify?.test?.status).toBe('interrupted');
  }, 40_000);

  it('refuses jobs that cannot be rebased', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    expect(await engine.rebase('jnosuchjob1')).toMatchObject({ status: 'not_possible' });
    r.commit('README.md', 'v2');
    r.g('merge', '-q', '--no-edit', job.worktree!.branch);
    expect(engine.behind(job)).toBeUndefined();
    expect(await engine.rebase(job.id)).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/already merged/) });
  }, 40_000);

  it('omnitrix rebase prints the outcome and exits with 1 on a conflict', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir);
    r.commit('hello.txt', 'upstream');
    const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
    const res = await new Promise<{ out: string; code: number }>((resolve) =>
      execFile(process.execPath, [cli, 'rebase', job.id], { env: { ...process.env, OMNITRIX_HOME: home } }, (e, so, se) => resolve({ out: String(so) + String(se), code: e ? (typeof e.code === 'number' ? e.code : 1) : 0 })));
    expect(res.out).toMatch(/conflict in hello\.txt; nothing was changed/);
    expect(res.code).toBe(1);
  }, 40_000);
});

describe('the commit omnitrix checked', () => {
  // runs git in the job's checkout as someone working there by hand would
  const inCheckout = (dir: string, ...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  // a test that leaves build output behind, as most do; untracked files are not part of the check
  const builds = [process.execPath, '-e', "require('fs').mkdirSync('build',{recursive:true});require('fs').writeFileSync('build/out.txt','x')"];

  it('records the commit it checked, and finds nothing while the branch and the checkout still match it', async () => {
    const r = makeRepo();
    // removed from the worker's checkout before the worker runs; that removal is not a change to report
    r.commit('.mcp.json', '{}');
    const { engine, job } = await codeJob(r.dir, builds);
    expect(job.verify!.test!.status).toBe('passed');
    expect(job.verify!.commit).toBe(r.g('rev-parse', job.worktree!.branch).stdout.trim());
    expect(engine.changedSinceCheck(job)).toEqual({ branchMoved: false, uncommitted: [] });
    const v = jobView(job, false, engine).verify as Record<string, unknown>;
    expect(v.changed_since_check).toBeUndefined();
    expect(v.summary).not.toMatch(/did not check|differ from the commit/);
  }, 40_000);

  it('flags a commit added to the branch after the check', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir, builds);
    const wt = job.worktree!.path;
    fs.writeFileSync(path.join(wt, 'hello.txt'), 'changed later');
    inCheckout(wt, 'commit', '-q', '-am', 'later');
    expect(engine.changedSinceCheck(job)).toEqual({ branchMoved: true, uncommitted: [] });
    const v = jobView(job, false, engine).verify as Record<string, unknown>;
    expect(v.changed_since_check).toEqual({ branch_moved: true, uncommitted: [] });
    expect(v.summary).toContain(`the branch omnitrix/${job.id} has commits that omnitrix did not check`);
  }, 40_000);

  it('lists tracked files that were changed in the checkout and not committed', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir, builds);
    const wt = job.worktree!.path;
    fs.writeFileSync(path.join(wt, 'hello.txt'), 'edited');
    fs.rmSync(path.join(wt, 'README.md'));
    fs.writeFileSync(path.join(wt, 'new-and-untracked.txt'), 'x');
    expect(engine.changedSinceCheck(job)).toEqual({ branchMoved: false, uncommitted: ['README.md', 'hello.txt'] });
    const v = jobView(job, false, engine).verify as Record<string, unknown>;
    expect(v.changed_since_check).toEqual({ branch_moved: false, uncommitted: ['README.md', 'hello.txt'] });
    expect(v.summary).toContain("2 files in the job's checkout differ from the commit omnitrix checked (README.md, hello.txt)");
  }, 40_000);

  it('says what changed in one note, and shortens long file lists', () => {
    const many = Array.from({ length: 7 }, (_, i) => `f${i}.ts`);
    expect(sinceCheckNote({ branchMoved: false, uncommitted: ['a.ts'] }, 'omnitrix/j1')).toBe("1 file in the job's checkout differs from the commit omnitrix checked (a.ts): the test ran in that checkout, and a merge takes only the commit");
    expect(sinceCheckNote({ branchMoved: false, uncommitted: many }, 'omnitrix/j1')).toContain('(f0.ts, f1.ts, f2.ts, f3.ts, f4.ts and 2 more)');
    expect(sinceCheckNote({ branchMoved: true, uncommitted: ['a.ts'] }, 'omnitrix/j1')).toMatch(/^the branch omnitrix\/j1 has commits that omnitrix did not check, so review and test its newest commit yourself; 1 file/);
    expect(sinceCheckNote({ branchMoved: false, uncommitted: [] }, 'omnitrix/j1')).toBe('');
    // without a test, there is no test run to speak of
    expect(sinceCheckNote({ branchMoved: false, uncommitted: ['a.ts'] }, 'omnitrix/j1', false)).toBe("1 file in the job's checkout differs from the commit omnitrix checked (a.ts), and a merge takes only the commit");
  });

  it('records the new commit after a rebase', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir, builds);
    r.commit('README.md', 'v2');
    expect((await engine.rebase(job.id)).status).toBe('rebased');
    const saved = engine.getJob(job.id)!;
    expect(saved.verify!.commit).toBe(r.g('rev-parse', job.worktree!.branch).stdout.trim());
    expect(saved.verify!.commit).not.toBe(job.verify!.commit);
    expect(engine.changedSinceCheck(saved)).toEqual({ branchMoved: false, uncommitted: [] });
    // the rebase made a new checkout, with a git folder of its own, and that is the one read now
    fs.writeFileSync(path.join(saved.worktree!.path, 'hello.txt'), 'edited');
    expect(engine.changedSinceCheck(saved)).toEqual({ branchMoved: false, uncommitted: ['hello.txt'] });
  }, 40_000);

  it('says nothing for a job from before the commit was recorded, or whose branch is gone', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    const old = { ...job, verify: { ...job.verify!, commit: undefined } };
    expect(engine.changedSinceCheck(old)).toBeUndefined();
    r.g('worktree', 'remove', '--force', job.worktree!.path);
    r.g('branch', '-D', job.worktree!.branch);
    expect(engine.changedSinceCheck(job)).toBeUndefined();
  }, 40_000);

  it("does not run git through the worker's own .git file", async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    const wt = job.worktree!.path;
    fs.writeFileSync(path.join(wt, 'hello.txt'), 'edited');
    fs.rmSync(path.join(wt, '.git'), { force: true });
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /nowhere/at/all\n');
    expect(engine.changedSinceCheck(job)).toEqual({ branchMoved: false, uncommitted: ['hello.txt'] });
  }, 40_000);

  it('shows on the dashboard', async () => {
    const { recentJobs, sinceCheckReader } = await import('../src/dashboard.js');
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    const row = (read: ReturnType<typeof sinceCheckReader>) => recentJobs(engine, 30, undefined, read).find((x) => x.id === job.id)!;
    expect(row(sinceCheckReader(engine, 0)).sinceCheck).toBeUndefined();
    fs.writeFileSync(path.join(job.worktree!.path, 'hello.txt'), 'edited');
    expect(row(sinceCheckReader(engine, 0)).sinceCheck).toEqual({ branchMoved: false, files: ['hello.txt'], more: 0 });
    // a rejected job will not be merged
    engine.verdict(job.id, false, 'no');
    expect(row(sinceCheckReader(engine, 0)).sinceCheck).toBeUndefined();
  }, 40_000);
});
