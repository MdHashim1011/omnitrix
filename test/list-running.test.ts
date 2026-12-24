import { spawn, spawnSync } from 'node:child_process';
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

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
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
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-list-running-'));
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
  const dir = newRepo('omnitrix-list-running-');
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const commit = (file: string, text: string) => {
    fs.writeFileSync(path.join(dir, file), text);
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-q', '-m', `change ${file}`);
  };
  return { dir, commit };
}

// The job's own test passes at once; after the rebase the same test waits for this file to appear.
function gatedTest(gate: string): string[] {
  return [process.execPath, '-e', `const fs=require('fs');if(!fs.readFileSync('README.md','utf8').includes('v2'))process.exit(0);const t=setInterval(()=>{if(fs.existsSync(process.argv[1])){clearInterval(t);process.exit(0)}},50);setTimeout(()=>process.exit(3),60000)`, gate];
}

const jobFile = (id: string) => path.join(files.jobs(), `${id}.json`);
const onDisk = (id: string) => readJson<Job | null>(jobFile(id), null);

async function until(test: () => boolean, ms: number): Promise<void> {
  const t = Date.now();
  while (!test() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 25));
}

/** A finished code job owned by this process, whose repository has moved on since. */
async function finishedJob(gate: string) {
  fakeCodex();
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
  const r = makeRepo();
  const owner = new Engine();
  cleanups.push(() => owner.close());
  const [dispatched] = owner.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo: r.dir, files: ['hello.txt'], test: gatedTest(gate) }]);
  const [job] = await owner.wait([dispatched!.id], 30);
  expect(job!.verify?.test?.status).toBe('passed');
  r.commit('README.md', 'v2');
  return { owner, job: job! };
}

/** What a rebase in a process that then crashed leaves behind: the moved branch with its test still running. */
/** An engine awake for longer than a heartbeat may be old, so a live pid with an old heartbeat counts as gone. */
function settle(engine: unknown): void {
  const clock = engine as { lastTick: number; awakeSince: number };
  clock.lastTick = Date.now();
  clock.awakeSince = Date.now() - 11 * 60_000;
}

function crashedRebase(id: string): void {
  const disk = onDisk(id)!;
  disk.verify = { ...disk.verify!, commit: 'e'.repeat(40), test: { command: 'node -e', status: 'running', runner: `${process.pid}.dead0066` } };
  disk.rebased = { at: Date.now(), onto: 'f'.repeat(40) };
  writeJson(jobFile(id), disk);
}

describe('the job list and a rebase that crashed during its test', () => {
  it('shows the test as interrupted in the process that owns the job', async () => {
    const { owner, job } = await finishedJob(path.join(home, 'gate1'));
    crashedRebase(job.id);
    settle(owner);
    const listed = () => owner.listJobs().find((j) => j.id === job.id)!;
    // the owner's list shows the moved branch, not its own copy from before the rebase
    expect(listed().verify!.commit).toBe('e'.repeat(40));
    await until(() => listed().verify!.test!.status === 'interrupted', 5000);
    expect(listed().verify!.test!.status).toBe('interrupted');
    expect(onDisk(job.id)!.verify!.test!.status).toBe('interrupted');
  }, 60_000);

  it('shows the test as interrupted in another process, once that process has run steadily', async () => {
    const { job } = await finishedJob(path.join(home, 'gate2'));
    crashedRebase(job.id);
    vi.resetModules();
    const other = new (await import('../src/engine.js')).Engine();
    cleanups.push(() => other.close());
    const listed = () => other.listJobs().find((j) => j.id === job.id)!;
    // just after the computer wakes every heartbeat can be old, so a runner is judged only a few seconds later
    (other as unknown as { lastTick: number }).lastTick = Date.now() - 2 * 60_000;
    expect(listed().verify!.test!.status).toBe('running');
    // a live pid with an old heartbeat is judged once this process has been awake as long as a heartbeat may be old
    settle(other);
    // the very call that marks the test shows the mark; a busy machine runs the one-second tick late, so the
    // steady time is waited for rather than assumed
    await until(() => listed().verify!.test!.status === 'interrupted', 15_000);
    expect(listed().verify!.test!.status).toBe('interrupted');
  }, 60_000);

  it("shows Claude's verdict saved by another process in the owner's list", async () => {
    const { owner, job } = await finishedJob(path.join(home, 'gate3'));
    const disk = onDisk(job.id)!;
    disk.verdict = 'accepted';
    disk.verdictAt = Date.now();
    writeJson(jobFile(job.id), disk);
    expect(owner.listJobs().find((j) => j.id === job.id)!.verdict).toBe('accepted');
  }, 60_000);

  it('leaves a test running while the rebasing process lives', async () => {
    const gate = path.join(home, 'gate4');
    const { owner, job } = await finishedJob(gate);
    vi.resetModules();
    const other = new (await import('../src/engine.js')).Engine();
    cleanups.push(() => other.close());
    const rebase = other.rebase(job.id);
    await until(() => onDisk(job.id)?.verify?.test?.status === 'running', 10_000);
    expect(owner.listJobs().find((j) => j.id === job.id)!.verify!.test!.status).toBe('running');
    fs.writeFileSync(gate, '');
    expect(await rebase).toMatchObject({ status: 'rebased', verify: { test: { status: 'passed' } } });
  }, 60_000);
});

describe("marking another process's job interrupted from the list", () => {
  const id = 'jforeign66';
  const base = () => ({ id, task: { title: 't', type: 'code', prompt: 'p' }, createdAt: Date.now(), updatedAt: Date.now(), attempts: [], owner: `${process.pid}.feedbeef` });
  const deadTest = { files: [], outside: [], commit: 'c'.repeat(40), test: { command: 't', status: 'running', runner: '2000000000.deadbeef' } };

  /** An engine that loaded the job while it ran, the job now finished with a dead runner's test, and the engine steady. */
  async function steadyEngineWithOldCopy() {
    // a live owner in another process: its pid is this one, its heartbeat fresh
    fs.mkdirSync(files.owners(), { recursive: true });
    fs.writeFileSync(path.join(files.owners(), `${process.pid}.feedbeef`), '');
    writeJson(jobFile(id), { ...base(), status: 'running' });
    vi.resetModules();
    const engine = new (await import('../src/engine.js')).Engine();
    cleanups.push(() => engine.close());
    writeJson(jobFile(id), { ...base(), status: 'done', verify: deadTest });
    // the engine judges runners only once it has run steadily for a few seconds
    await new Promise((r) => setTimeout(r, 4500));
    return engine;
  }

  it('does not retry a failed save from the copy it loaded at startup', async () => {
    const engine = await steadyEngineWithOldCopy();
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('disk error'), { code: 'EIO' });
    });
    cleanups.push(() => rename.mockRestore());
    engine.listJobs();
    rename.mockRestore();
    (engine as unknown as { tick(): void }).tick();
    expect(onDisk(id)!.status).toBe('done');
  }, 30_000);

  it('keeps a result the runner saves just before the mark', async () => {
    const engine = await steadyEngineWithOldCopy();
    const real = fs.openSync;
    let wrote = false;
    // the runner saves its result as this process takes the job's lock
    const open = vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (!wrote && String(file).endsWith(`${id}.json.lock`)) {
        wrote = true;
        writeJson(jobFile(id), { ...base(), status: 'done', verify: { ...deadTest, test: { command: 't', status: 'passed' } } });
      }
      return (real as (...a: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync);
    cleanups.push(() => open.mockRestore());
    engine.listJobs();
    open.mockRestore();
    expect(wrote).toBe(true);
    expect(onDisk(id)!.verify!.test!.status).toBe('passed');
  }, 30_000);
});

describe('omnitrix rebase when saving its result fails', () => {
  /** Runs `omnitrix rebase` and, once its test runs, puts a folder where the job record is so saving fails. */
  async function rebaseWithBlockedSave(gate: string, unblockAfterFailure: boolean) {
    const { job } = await finishedJob(gate);
    const child = spawn(process.execPath, [cli, 'rebase', job.id], { env: { ...process.env, OMNITRIX_HOME: home } });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
    cleanups.push(() => child.kill());
    await until(() => onDisk(job.id)?.verify?.test?.status === 'running', 20_000);
    expect(onDisk(job.id)?.verify?.test?.status).toBe('running');
    fs.rmSync(jobFile(job.id));
    fs.mkdirSync(jobFile(job.id));
    fs.writeFileSync(gate, '');
    await until(() => /could not save job/.test(stderr), 20_000);
    expect(stderr).toMatch(/could not save job/);
    if (unblockAfterFailure) fs.rmSync(jobFile(job.id), { recursive: true });
    const code = await exited;
    return { job, code, stderr };
  }

  it('saves it once the record can be written again, before it exits', async () => {
    const { job, code } = await rebaseWithBlockedSave(path.join(home, 'gate5'), true);
    expect(code).toBe(0);
    expect(onDisk(job.id)!.verify!.test!.status).toBe('passed');
  }, 90_000);

  it('says so and fails when the record never can be written', async () => {
    const { code, stderr } = await rebaseWithBlockedSave(path.join(home, 'gate6'), false);
    expect(code).toBe(1);
    expect(stderr).toMatch(/could not be saved/);
  }, 90_000);
});
