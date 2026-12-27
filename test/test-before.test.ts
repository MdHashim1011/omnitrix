import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyJobs, describeApply } from '../src/apply.js';
import { cleanOld } from '../src/clean.js';
import { Engine } from '../src/engine.js';
import { jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { OWNER } from '../src/owner.js';
import { files } from '../src/store.js';
import type { Job, TaskSpec } from '../src/types.js';
import { verifySummary } from '../src/verify.js';
import { preparedRepo } from './git-repo.js';
import { account, tempHome, writeConfig } from './helpers.js';

// When a job's test fails, the same command runs once on the commit the job started from, so that a failure that was
// there before is not taken for the worker's.

// each job starts git and node several times, which takes long on a busy computer
vi.setConfig({ testTimeout: 180_000 });

const cleanups: (() => unknown)[] = [];
let home = '';
let log = '';
beforeEach(() => {
  home = tempHome();
  // every run of a test command adds its folder here
  log = path.join(home, 'runs.log');
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A fake codex that runs the code between two marks in its prompt, with its checkout as `cwd`. */
function fakeCodex(): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-before-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `const fs=require('fs'),path=require('path');const args=process.argv.slice(2);let stdin='';
process.stdin.on('data',d=>stdin+=d);process.stdin.on('end',()=>{
  const cwd=args[args.indexOf('-C')+1];
  new Function('fs','path','cwd',stdin.split('<do>')[1]||'')(fs,path,cwd);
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

const newRepo = preparedRepo({ 'README.md': 'r', '.gitignore': 'packages/\nout/\n' });
const repo = () => newRepo('omnitrix-before-');

function setup(settings = {}, models = [makeModel('default')]) {
  fakeCodex();
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models, profileDir: path.join(home, 'profiles', 'cx') })], settings);
  return new Engine();
}

/** A test command that notes where it ran and then runs `code`, which finds `more` in `args`. */
const command = (code: string, ...more: string[]) => [process.execPath, '-e', `const fs=require('fs');const [log,...args]=process.argv.slice(1);fs.appendFileSync(log,process.cwd()+'\\n');const has=(f)=>fs.existsSync(f);${code}`, log, ...more];
const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
const copies = () => fs.readdirSync(files.worktrees()).filter((n) => n.includes('-ro-'));
const until = async (ready: () => boolean) => {
  for (const end = Date.now() + 150_000; !ready(); ) {
    if (Date.now() > end) throw new Error('waited 150 s for nothing');
    await new Promise((r) => setTimeout(r, 20));
  }
};
const task = (r: string, code: string, does = "fs.writeFileSync(path.join(cwd,'new.txt'),'n')", more: Partial<TaskSpec> = {}): TaskSpec => ({ title: 't', type: 'code', prompt: `<do>${does}<do>`, repo: r, test: command(code), ...more });
async function run(engine: Engine, spec: TaskSpec): Promise<Job> {
  const [job] = engine.dispatch([spec]);
  return (await engine.wait([job!.id], 150))[0]!;
}
const apply = (engine: Engine, job: Job) => applyJobs([job], (j) => engine.changedSinceCheck(j));

describe('a test that fails after the job', () => {
  it('is said to have failed before too, in a clean checkout of the starting commit, and apply takes the work with a note', async () => {
    const engine = setup();
    const r = repo();
    const job = await run(engine, task(r, "console.log('broken '+has('new.txt'));process.exit(7)"));
    const start = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: r, encoding: 'utf8' }).stdout.trim();
    expect(job.verify!.test).toMatchObject({ status: 'failed', exitCode: 7, before: { commit: start, status: 'failed', same: true, by: 'exit_code', exitCode: 7 } });
    expect(job.verify!.test!.output).toContain('broken true');
    expect(job.verify!.test!.before!.output).toContain('broken false');
    expect(verifySummary(job.verify!)).toMatch(/tests failed \(exit code 7, .*\); it failed before the job too, with the same exit code; whether the same tests fail could not be read/);
    expect((jobView(job, false, engine) as any).verify.test.before).toMatchObject({ status: 'failed', same_failure: true, compared: 'exit_code', output: expect.stringContaining('broken false') });
    expect(runs()).toHaveLength(2);
    expect(copies()).toEqual([]);
    expect(spawnSync('git', ['worktree', 'list'], { cwd: r, encoding: 'utf8' }).stdout).not.toContain('-ro-');
    const out = apply(engine, job);
    expect(out.status).toBe('applied');
    expect(describeApply(out)).toMatch(/note {2}the test of \S+ fails .*it failed before the job too.*does not show whether this work is right/);
  });

  it('is the work of the worker when it passed before, and apply refuses', async () => {
    const engine = setup();
    const job = await run(engine, task(repo(), "process.exit(has('new.txt')?1:0)"));
    expect(job.verify!.test).toMatchObject({ status: 'failed', before: { status: 'passed' } });
    expect(job.verify!.test!.before!.same).toBeUndefined();
    expect(describeApply(apply(engine, job))).toMatch(/its test did not pass \(failed\); the same command passed on the commit/);
  });

  it('is not excused when it fails in another way than before', async () => {
    const engine = setup();
    const job = await run(engine, task(repo(), "process.exit(has('new.txt')?1:2)"));
    expect(job.verify!.test!.before).toMatchObject({ status: 'failed', same: false, exitCode: 2 });
    expect(describeApply(apply(engine, job))).toMatch(/did not pass \(failed\); it failed before the job too, but with exit code 2 then/);
  });

  it('names the tests that fail only now', async () => {
    const engine = setup();
    const code = "const n=['tests/a.py::one'];if(has('new.txt'))n.push('tests/a.py::two');for(const t of n)console.log('FAILED '+t+' - assert 0');console.log('=== '+n.length+' failed, 3 passed in 0.10s ===');process.exit(1)";
    const job = await run(engine, task(repo(), code));
    expect(job.verify!.test!.before).toMatchObject({ same: false, by: 'tests', newFailures: ['tests/a.py::two'], newCount: 1 });
    expect(job.verify!.test).not.toHaveProperty('failing');
    expect((jobView(job, false, engine) as any).verify.test.before).toEqual({ status: 'failed', same_failure: false, compared: 'tests', new_failures: ['tests/a.py::two'], exit_code: 1 });
  });

  it('runs nowhere else when it passes', async () => {
    const engine = setup();
    const job = await run(engine, task(repo(), 'process.exit(0)'));
    expect(job.verify!.test!.status).toBe('passed');
    expect(runs()).toHaveLength(1);
  });

  it('is not excused by packages that only the worker had installed', async () => {
    const engine = setup();
    // the worker breaks the code; without its packages the command fails anyway
    const does = "fs.mkdirSync(path.join(cwd,'packages'));fs.writeFileSync(path.join(cwd,'packages','p.js'),'');fs.writeFileSync(path.join(cwd,'new.txt'),'n')";
    const job = await run(engine, task(repo(), "process.exit(!has('packages')||has('new.txt')?1:0)", does));
    expect(job.verify!.test!.before).toMatchObject({ status: 'unknown', reason: expect.stringMatching(/lacks files that the worker left .*packages\//) });
    expect(apply(engine, job).status).toBe('not_possible');
  });

  it('is not excused by a submodule that only the worker had fetched', async () => {
    const engine = setup();
    const r = repo();
    spawnSync('git', ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},sub`], { cwd: r });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'sub'], { cwd: r });
    const job = await run(engine, task(r, 'process.exit(1)', "fs.writeFileSync(path.join(cwd,'sub','s.txt'),'s');fs.writeFileSync(path.join(cwd,'new.txt'),'n')"));
    expect(job.verify!.test!.before).toMatchObject({ status: 'unknown', reason: expect.stringMatching(/lacks files .*sub$/) });
  });

  it('is compared all the same when the test makes the ignored files itself', async () => {
    const engine = setup();
    const job = await run(engine, task(repo(), "fs.mkdirSync('packages',{recursive:true});if(has('new.txt'))fs.mkdirSync('out');process.exit(1)"));
    expect(job.verify!.test!.before).toMatchObject({ status: 'failed', same: true });
  });

  it('is compared all the same when the test installs the packages that the worker had installed too', async () => {
    const engine = setup();
    const does = "fs.mkdirSync(path.join(cwd,'packages'));fs.writeFileSync(path.join(cwd,'packages','p.js'),'');fs.writeFileSync(path.join(cwd,'new.txt'),'n')";
    const job = await run(engine, task(repo(), "fs.mkdirSync('packages',{recursive:true});fs.writeFileSync('packages/p.js','');process.exit(1)", does));
    expect(job.verify!.test!.before).toMatchObject({ status: 'failed', same: true });
  });

  it('is compared with the commit the job started from, not with one that came later', async () => {
    const engine = setup();
    const r = repo();
    // the fix reaches the repository while the job's own test runs
    const fix = path.join(home, 'fix.cjs');
    fs.writeFileSync(fix, `const repo=process.argv[3];const git=(...a)=>require('child_process').spawnSync('git',['-c','user.name=t','-c','user.email=t@t',...a],{cwd:repo});
require('fs').writeFileSync(require('path').join(repo,'fix.txt'),'f');git('add','fix.txt');git('commit','-q','-m','fix');`);
    const code = "if(has('new.txt'))require(args[0]);process.exit(has('fix.txt')?0:1)";
    const job = await run(engine, { ...task(r, code), test: command(code, fix, r) });
    expect(spawnSync('git', ['log', '-1', '--format=%s'], { cwd: r, encoding: 'utf8' }).stdout.trim()).toBe('fix');
    expect(job.verify!.test!.before).toMatchObject({ status: 'failed', same: true });
  });

  it('says so when the run on the starting commit takes too long', async () => {
    const engine = setup({ jobTimeoutSec: 20 });
    const job = await run(engine, task(repo(), "if(has('new.txt'))process.exit(1);setTimeout(()=>{},60000)"));
    expect(job.verify!.test!.before).toMatchObject({ status: 'unknown', reason: 'it did not end there within 20 s' });
    expect(copies()).toEqual([]);
  });
});

describe('the run on the starting commit', () => {
  it('serves every job with the same commit and command, also at the same time, and no other', async () => {
    const engine = setup();
    const r = repo();
    const fail = "setTimeout(()=>process.exit(1),300)";
    const jobs = engine.dispatch([task(r, fail), task(r, fail)]);
    const done = await engine.wait(jobs.map((j) => j.id), 150);
    expect(done.map((j) => j.verify!.test!.before!.same)).toEqual([true, true]);
    expect(done.filter((j) => j.verify!.test!.before!.reused)).toHaveLength(1);
    expect(runs()).toHaveLength(3);
    // another command
    await run(engine, task(r, `${fail};`));
    expect(runs()).toHaveLength(5);
    // the repository moved on
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'more'], { cwd: r });
    expect((await run(engine, task(r, fail))).verify!.test!.before!.reused).toBeUndefined();
    expect(runs()).toHaveLength(7);
    // another repository
    await run(engine, task(repo(), fail));
    expect(runs()).toHaveLength(9);
  });

  it('is asked again after ten minutes', async () => {
    const engine = setup();
    const r = repo();
    await run(engine, task(r, 'process.exit(1)'));
    const known = (engine as any).testsBefore.done as Map<string, { at: number }>;
    expect(known.size).toBe(1);
    for (const k of known.values()) k.at -= 11 * 60_000;
    expect((await run(engine, task(r, 'process.exit(1)'))).verify!.test!.before!.reused).toBeUndefined();
    expect(runs()).toHaveLength(4);
  });

  it('stops with cancel, which keeps the failure and leaves no checkout, and a rebase then looks again', async () => {
    const engine = setup();
    const r = repo();
    const flag = path.join(home, 'go');
    const code = "if(has('new.txt')||has(args[0]))process.exit(1);setTimeout(()=>{},60000)";
    const [job] = engine.dispatch([{ ...task(r, code), test: command(code, flag) }]);
    await until(() => runs().length === 2);
    const now = engine.getJob(job!.id)!;
    expect(now.verify!.test).toMatchObject({ status: 'running', found: { status: 'failed', exitCode: 1 } });
    expect(engine.cancel(job!.id)).toBe(true);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.verify!.test).toMatchObject({ status: 'failed', exitCode: 1, before: { status: 'unknown', reason: 'cancelled' } });
    expect(copies()).toEqual([]);
    fs.writeFileSync(flag, '');
    const again = await engine.rebase(job!.id);
    expect(again).toMatchObject({ status: 'up_to_date', verify: { test: { status: 'failed', before: { status: 'failed', same: true } } } });
  });

  it('starts from the new commit after a rebase', async () => {
    const engine = setup();
    const r = repo();
    // the old start fails, the new one passes, and the worker's file breaks both
    const job = await run(engine, task(r, "process.exit(has('new.txt')||!has('fix.txt')?1:0)"));
    expect(job.verify!.test!.before).toMatchObject({ status: 'failed', same: true });
    fs.writeFileSync(path.join(r, 'fix.txt'), 'f');
    spawnSync('git', ['add', 'fix.txt'], { cwd: r });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'fix'], { cwd: r });
    const out = await engine.rebase(job.id);
    if (out.status !== 'rebased') throw new Error(JSON.stringify(out));
    expect(out.verify.test).toMatchObject({ status: 'failed', before: { commit: out.onto, status: 'passed' } });
    expect(engine.getJob(job.id)!.verify!.test!.before!.status).toBe('passed');
  });

  it('keeps the failure when its process is gone, and clean removes the checkout it left', async () => {
    const engine = setup();
    const r = repo();
    const job = await run(engine, task(r, 'process.exit(1)'));
    await engine.close();
    const file = path.join(files.jobs(), `${job.id}.json`);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { before: _before, ...found } = record.verify.test;
    Object.assign(record, { owner: undefined, pid: 999_999 });
    record.verify.test = { command: found.command, status: 'running', found };
    fs.writeFileSync(file, JSON.stringify(record));
    const left = path.join(files.worktrees(), `${job.id}-ro-abc`);
    spawnSync('git', ['worktree', 'add', '-q', '--detach', left, 'HEAD'], { cwd: r });
    const [seen] = await new Engine().wait([job.id], 10);
    expect(seen!.verify!.test).toMatchObject({ status: 'failed', exitCode: 1, before: { status: 'unknown', reason: 'interrupted' } });
    fs.utimesSync(left, 1, 1);
    cleanOld({ days: 1 });
    expect(fs.existsSync(left)).toBe(false);
  });

  it('is left alone by clean while a rebase in another process uses it', () => {
    setup();
    const id = 'jrebasing1';
    const left = path.join(files.worktrees(), `${id}-ro-abc`);
    fs.mkdirSync(left, { recursive: true });
    fs.utimesSync(left, 1, 1);
    const record = (runner?: string) => {
      fs.mkdirSync(files.jobs(), { recursive: true });
      fs.writeFileSync(path.join(files.jobs(), `${id}.json`), JSON.stringify({ id, status: 'done', createdAt: 1, updatedAt: Date.now(), attempts: [], pid: 999_999, task: { title: 't', type: 'code', prompt: 'p' }, verify: { files: [], test: { command: 't', status: 'running', runner } } }));
    };
    record(OWNER);
    cleanOld({ days: 1 });
    expect(fs.existsSync(left)).toBe(true);
    record();
    cleanOld({ days: 1 });
    expect(fs.existsSync(left)).toBe(false);
  });
});

describe('a cheap attempt whose test fails', () => {
  const models = () => [makeModel('default'), makeModel('gpt-5-strong')];

  it('goes to no stronger model when the test failed before too', async () => {
    const engine = setup({}, models());
    const job = await run(engine, task(repo(), 'process.exit(1)', undefined, { escalate: true }));
    expect(job.verify!.test!.before!.same).toBe(true);
    expect(job.escalatedTo).toBeUndefined();
  });

  it('goes to one when the test passed before', async () => {
    const engine = setup({}, models());
    const job = await run(engine, task(repo(), "process.exit(has('new.txt')?1:0)", undefined, { escalate: true }));
    expect(job.escalatedTo).toBeTruthy();
  });
});

describe('a job record from before this', () => {
  it('is read, shown and refused as it was', () => {
    const engine = setup();
    fs.mkdirSync(files.jobs(), { recursive: true });
    fs.writeFileSync(path.join(files.jobs(), 'joldjob001.json'), JSON.stringify({ id: 'joldjob001', status: 'done', createdAt: 1, updatedAt: Date.now(), attempts: [], task: { title: 't', type: 'code', prompt: 'p', repo: repo() }, worktree: { path: path.join(files.worktrees(), 'joldjob001'), branch: 'omnitrix/joldjob001' }, verify: { files: ['a'], commit: 'a'.repeat(40), test: { command: 'npm test', status: 'failed', exitCode: 1 } } }));
    const job = engine.getJob('joldjob001') ?? engine.listJobs(5)[0]!;
    expect(job.damaged).toBeUndefined();
    expect(verifySummary(job.verify!)).toContain('tests failed (exit code 1, npm test)');
    expect(describeApply(apply(engine, job))).toMatch(/its test did not pass \(failed\)$/);
  });
});
