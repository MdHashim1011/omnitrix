import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { files, readJson, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

let engines: Engine[] = [];
beforeEach(() => {
  tempHome();
  writeConfig([account({ id: 'a' })]);
  engines = [];
});
afterEach(async () => {
  for (const e of engines) await e.close();
});

// An engine that has run on time for a while: one just started cannot tell a crashed owner from one whose
// computer has just woken, so it judges a live pid with an old heartbeat only once it has been awake for as long
// as a heartbeat may be old.
function engine(): Engine {
  const e = new Engine();
  (e as unknown as { awakeSince: number }).awakeSince = Date.now() - 11 * 60_000;
  engines.push(e);
  return e;
}

const jobFile = (id: string) => path.join(files.jobs(), `${id}.json`);
const noteFile = (id: string) => path.join(files.jobs(), `${id}.cancel`);
const onDisk = (id: string) => readJson<Job | null>(jobFile(id), null)!;

// Jobs written after the engine started, so its startup recovery does not see them. They carry the live pid of
// this test process, so only the owner's heartbeat tells whether that owner still runs: what a pid that Windows
// gave to another program after a crash looks like.
function writeJob(owner: string): Job {
  const now = Date.now();
  const job: Job = { id: `jorph${Math.random().toString(36).slice(2, 8)}`, task: { title: 't', type: 'writing', prompt: 'q' }, status: 'running', createdAt: now, updatedAt: now, attempts: [], owner, pid: process.pid };
  writeJson(jobFile(job.id), job);
  return job;
}

function heartbeat(owner: string, ageMs = 0): void {
  fs.mkdirSync(files.owners(), { recursive: true });
  const file = path.join(files.owners(), owner);
  if (!fs.existsSync(file)) fs.writeFileSync(file, '');
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(file, t, t);
}

async function until(test: () => boolean, ms: number): Promise<void> {
  const t = Date.now();
  while (!test() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 20));
}

describe('a job whose owner is found gone after the engine started', () => {
  it('ends when Claude waits for it, instead of staying running until a restart', async () => {
    const e = engine();
    const job = writeJob(`${process.pid}.dead0001`);
    const t = Date.now();
    const [end] = await e.wait([job.id], 5);
    expect(end!.status).toBe('failed');
    expect(end!.error).toMatch(/interrupted/);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(onDisk(job.id).status).toBe('failed');
  });

  it('ends as cancelled when a cancel note waits for it', async () => {
    const e = engine();
    const owner = `${process.pid}.dead0002`;
    heartbeat(owner);
    const job = writeJob(owner);
    expect(e.cancel(job.id)).toBe(true);
    expect(fs.existsSync(noteFile(job.id))).toBe(true);
    // the owner stops beating: it crashed and its pid went to another program
    heartbeat(owner, 11 * 60_000);
    const [end] = await e.wait([job.id], 5);
    expect(end!.status).toBe('cancelled');
    expect(fs.existsSync(noteFile(job.id))).toBe(false);
  });

  it('acts on the cancel it left once the owner is gone, without anyone waiting', async () => {
    const e = engine();
    const owner = `${process.pid}.dead0003`;
    heartbeat(owner);
    const job = writeJob(owner);
    expect(e.cancel(job.id)).toBe(true);
    heartbeat(owner, 11 * 60_000);
    await until(() => onDisk(job.id).status !== 'running', 3000);
    expect(onDisk(job.id)).toMatchObject({ status: 'cancelled', error: 'cancelled' });
    expect(fs.existsSync(noteFile(job.id))).toBe(false);
  });

  it('judges no owner while this process has just woken from sleep', async () => {
    const e = engine();
    const job = writeJob(`${process.pid}.dead0005`);
    // what a sleep looks like from inside: this process's own beat is late too
    (e as unknown as { lastTick: number }).lastTick = Date.now() - 2 * 60_000;
    const [first] = await e.wait([job.id], 1.5);
    expect(first!.status).toBe('running');
    // a tick has run since: awake again, but not yet for as long as a heartbeat may be old
    const [second] = await e.wait([job.id], 1.5);
    expect(second!.status).toBe('running');
    // once it has been awake that long, the owner is judged
    (e as unknown as { awakeSince: number }).awakeSince = Date.now() - 11 * 60_000;
    const [end] = await e.wait([job.id], 3);
    expect(end!.status).toBe('failed');
  }, 15_000);

  it('keeps the cancel note when the end cannot be saved, and ends the job cancelled later', async () => {
    const e = engine();
    const owner = `${process.pid}.dead0006`;
    heartbeat(owner);
    const job = writeJob(owner);
    expect(e.cancel(job.id)).toBe(true);
    heartbeat(owner, 11 * 60_000);
    // the save fails: on Windows a read-only file cannot be replaced, elsewhere a read-only folder takes no lock
    const target = process.platform === 'win32' ? jobFile(job.id) : files.jobs();
    fs.chmodSync(target, process.platform === 'win32' ? 0o444 : 0o555);
    try {
      const [first] = await e.wait([job.id], 1.5);
      expect(first!.status).toBe('running');
      expect(fs.existsSync(noteFile(job.id))).toBe(true);
    } finally {
      fs.chmodSync(target, process.platform === 'win32' ? 0o644 : 0o755);
    }
    const [end] = await e.wait([job.id], 5);
    expect(end!.status).toBe('cancelled');
    expect(onDisk(job.id).status).toBe('cancelled');
  }, 30_000);

  it('leaves a job alone while its owner beats', async () => {
    const e = engine();
    const owner = `${process.pid}.live0004`;
    heartbeat(owner);
    const job = writeJob(owner);
    expect(e.cancel(job.id)).toBe(true);
    const [end] = await e.wait([job.id], 1.5);
    expect(end!.status).toBe('running');
    expect(onDisk(job.id).status).toBe('running');
    // the note stays for the owner, which looks for it every second
    expect(fs.existsSync(noteFile(job.id))).toBe(true);
  });
});
