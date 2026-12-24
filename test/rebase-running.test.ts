import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { files, readJson, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { preparedRepo } from './git-repo.js';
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
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-rebase-running-'));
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

const gitIn = (dir: string, ...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8' });

const newRepo = preparedRepo({ 'README.md': 'v1' });
function makeRepo() {
  const dir = newRepo('omnitrix-rebase-running-');
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const commit = (file: string, text: string) => {
    fs.writeFileSync(path.join(dir, file), text);
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-q', '-m', `change ${file}`);
  };
  return { dir, commit };
}

// The job's own test passes at once; after the rebase the same test waits for this file to appear, so the test
// stays running for as long as the test below needs it to.
function gatedTest(gate: string): string[] {
  return [process.execPath, '-e', `const fs=require('fs');if(!fs.readFileSync('README.md','utf8').includes('v2'))process.exit(0);const t=setInterval(()=>{if(fs.existsSync(process.argv[1])){clearInterval(t);process.exit(0)}},50);setTimeout(()=>process.exit(3),60000)`, gate];
}

const jobFile = (id: string) => path.join(files.jobs(), `${id}.json`);
const onDisk = (id: string) => readJson<Job | null>(jobFile(id), null)!;

async function until(test: () => boolean, ms: number): Promise<void> {
  const t = Date.now();
  while (!test() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 25));
}

/** A finished code job owned by this process, and an engine standing for another process (its own owner token). */
async function setup(gate: string) {
  fakeCodex();
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
  const r = makeRepo();
  const owner = new Engine();
  cleanups.push(() => owner.close());
  const [dispatched] = owner.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo: r.dir, files: ['hello.txt'], test: gatedTest(gate) }]);
  const [job] = await owner.wait([dispatched!.id], 30);
  expect(job!.verify?.test?.status).toBe('passed');
  r.commit('README.md', 'v2');
  vi.resetModules();
  const other = new (await import('../src/engine.js')).Engine();
  cleanups.push(() => other.close());
  return { owner, other, job: job! };
}

describe("a rebase's own test", () => {
  it('is saved as running, so the job owner waits for its result', async () => {
    const gate = path.join(home, 'gate1');
    const { owner, other, job } = await setup(gate);
    const rebase = other.rebase(job.id);
    await until(() => onDisk(job.id).verify?.test?.status === 'running', 10_000);
    const running = onDisk(job.id);
    expect(running.verify!.test!.status).toBe('running');
    // the files and commit are already the rebased ones; the old test result is not shown beside them
    expect(running.verify!.commit).not.toBe(job.verify!.commit);
    const [waited] = await owner.wait([job.id], 1.5);
    expect(waited!.verify!.test!.status).toBe('running');
    fs.writeFileSync(gate, '');
    expect(await rebase).toMatchObject({ status: 'rebased', verify: { test: { status: 'passed' } } });
    const [end] = await owner.wait([job.id], 5);
    expect(end!.verify!.test!.status).toBe('passed');
    expect(end!.verify!.test!.runner).toBeUndefined();
    expect(end!.verify!.commit).toBe(running.verify!.commit);
  }, 60_000);

  it('is stopped by a cancel from the process that owns the job', async () => {
    const gate = path.join(home, 'gate2');
    const { owner, other, job } = await setup(gate);
    const rebase = other.rebase(job.id);
    await until(() => onDisk(job.id).verify?.test?.status === 'running', 10_000);
    const t = Date.now();
    expect(owner.cancel(job.id)).toBe(true);
    // the owner looks at its notes before the rebasing process does, and leaves this one for it
    (owner as unknown as { tick(): void }).tick();
    const out = await rebase;
    expect(out).toMatchObject({ status: 'rebased', verify: { test: { status: 'cancelled' } } });
    expect(String((out as { verify: { test: { output: string } } }).verify.test.output)).toMatch(/cancelled/);
    expect(Date.now() - t).toBeLessThan(10_000);
    expect(onDisk(job.id).verify!.test!.status).toBe('cancelled');
    // the owner holds the cancelled result too
    expect(owner.getJob(job.id)!.verify!.test!.status).toBe('cancelled');
    // the branch already starts from HEAD, so a second rebase moves nothing, but runs the cancelled test again
    fs.writeFileSync(gate, '');
    const again = await other.rebase(job.id);
    expect(again).toMatchObject({ status: 'up_to_date', verify: { test: { status: 'passed' } } });
    expect(onDisk(job.id).verify!.test!.status).toBe('passed');
    // the owner takes in the new result, and a verdict it saves later does not put the cancelled one back
    expect(owner.getJob(job.id)!.verify!.test!.status).toBe('passed');
    owner.verdict(job.id, true);
    expect(onDisk(job.id).verify!.test!.status).toBe('passed');
    expect(onDisk(job.id).verify!.commit).toBe((out as { verify: { commit: string } }).verify.commit);
  }, 60_000);

  it('runs again on a second rebase when it was interrupted, and only then', async () => {
    const gate = path.join(home, 'gate5');
    fs.writeFileSync(gate, '');
    const { other, job } = await setup(gate);
    expect(await other.rebase(job.id)).toMatchObject({ status: 'rebased', verify: { test: { status: 'passed' } } });
    // a test that passed is not run again
    const quiet = await other.rebase(job.id);
    expect(quiet).toEqual({ status: 'up_to_date' });
    // what a crash of the rebasing process leaves once the test is marked interrupted
    const disk = onDisk(job.id);
    disk.verify!.test = { command: disk.verify!.test!.command, status: 'interrupted' };
    writeJson(jobFile(job.id), disk);
    vi.resetModules();
    const third = new (await import('../src/engine.js')).Engine();
    cleanups.push(() => third.close());
    // a cancel note left for an earlier run, which nobody read, does not stop this one
    const note = path.join(files.jobs(), `${job.id}.cancel`);
    fs.writeFileSync(note, '');
    const out = await third.rebase(job.id);
    expect(out).toMatchObject({ status: 'up_to_date', verify: { test: { status: 'passed' } } });
    expect(fs.existsSync(note)).toBe(false);
    const after = onDisk(job.id);
    expect(after.verify!.test!.status).toBe('passed');
    expect(after.verify!.test!.runner).toBeUndefined();
    expect(after.verify!.commit).toBe(disk.verify!.commit);
    expect(after.worktree!.path).toBe(disk.worktree!.path);
    expect(after.rebased).toEqual(disk.rebased);
  }, 60_000);

  it('can be cancelled by the job owner while it runs again', async () => {
    const gate = path.join(home, 'gate7');
    const { owner, other, job } = await setup(gate);
    const first = other.rebase(job.id);
    await until(() => onDisk(job.id).verify?.test?.status === 'running', 10_000);
    expect(owner.cancel(job.id)).toBe(true);
    expect(await first).toMatchObject({ verify: { test: { status: 'cancelled' } } });
    const again = other.rebase(job.id);
    await until(() => onDisk(job.id).verify?.test?.status === 'running', 10_000);
    expect(owner.getJob(job.id)!.verify!.test!.status).toBe('running');
    expect(owner.cancel(job.id)).toBe(true);
    expect(await again).toMatchObject({ status: 'up_to_date', verify: { test: { status: 'cancelled' } } });
  }, 60_000);

  it('is not run again when its checkout is gone', async () => {
    const gate = path.join(home, 'gate8');
    fs.writeFileSync(gate, '');
    const { other, job } = await setup(gate);
    expect(await other.rebase(job.id)).toMatchObject({ status: 'rebased' });
    const disk = onDisk(job.id);
    disk.verify!.test = { command: disk.verify!.test!.command, status: 'interrupted' };
    writeJson(jobFile(job.id), disk);
    fs.rmSync(disk.worktree!.path, { recursive: true, force: true, maxRetries: 3 });
    vi.resetModules();
    const third = new (await import('../src/engine.js')).Engine();
    cleanups.push(() => third.close());
    expect(await third.rebase(job.id)).toEqual({ status: 'up_to_date' });
    expect(onDisk(job.id).verify!.test!.status).toBe('interrupted');
  }, 60_000);

  it('is not run again when the branch moved after the check', async () => {
    const gate = path.join(home, 'gate6');
    fs.writeFileSync(gate, '');
    const { other, job } = await setup(gate);
    expect(await other.rebase(job.id)).toMatchObject({ status: 'rebased' });
    const disk = onDisk(job.id);
    disk.verify!.test = { command: disk.verify!.test!.command, status: 'interrupted' };
    // the commit the test was about is no longer the branch's tip
    disk.verify!.commit = 'e'.repeat(40);
    writeJson(jobFile(job.id), disk);
    vi.resetModules();
    const third = new (await import('../src/engine.js')).Engine();
    cleanups.push(() => third.close());
    expect(await third.rebase(job.id)).toEqual({ status: 'up_to_date' });
    expect(onDisk(job.id).verify!.test!.status).toBe('interrupted');
  }, 60_000);

  it('is not stopped by a cancel note left before it started, and leaves none behind', async () => {
    const gate = path.join(home, 'gate4');
    const { other, job } = await setup(gate);
    // left by a cancel that arrived as an earlier test ended, which nobody read
    const note = path.join(files.jobs(), `${job.id}.cancel`);
    fs.writeFileSync(note, '');
    const rebase = other.rebase(job.id);
    await until(() => onDisk(job.id).verify?.test?.status === 'running', 10_000);
    // the rebasing process looks at its notes every second
    await new Promise((r) => setTimeout(r, 1500));
    fs.writeFileSync(gate, '');
    expect(await rebase).toMatchObject({ status: 'rebased', verify: { test: { status: 'passed' } } });
    expect(fs.existsSync(note)).toBe(false);
  }, 60_000);

  it('is marked interrupted when the process running it is gone, though the job owner lives', async () => {
    const gate = path.join(home, 'gate3');
    fs.writeFileSync(gate, '');
    const { owner, job } = await setup(gate);
    const disk = onDisk(job.id);
    // what a rebase in a process that then crashed leaves behind
    disk.verify!.test = { command: 'node -e', status: 'running', runner: `${process.pid}.dead0065` };
    disk.rebased = { at: Date.now(), onto: 'f'.repeat(40) };
    writeJson(jobFile(job.id), disk);
    // the pid is this live test process, so only an owner awake longer than a heartbeat may be old judges it
    const clock = owner as unknown as { lastTick: number; awakeSince: number };
    clock.lastTick = Date.now();
    clock.awakeSince = Date.now() - 11 * 60_000;
    const [end] = await owner.wait([job.id], 3);
    expect(end!.verify!.test!.status).toBe('interrupted');
  }, 60_000);
});
