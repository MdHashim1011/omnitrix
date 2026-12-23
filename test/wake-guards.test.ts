import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanOld } from '../src/clean.js';
import { Engine } from '../src/engine.js';
import { files, readJson, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A process whose pid is alive and whose heartbeat is old: right after the computer wakes, every other process
// looks so until it beats again, and a process started at that moment cannot tell it from a crashed one.
const SLEEPER = `${process.pid}.5leep0r2`;
const jobFile = (id: string) => path.join(files.jobs(), `${id}.json`);
const noteFile = (id: string) => path.join(files.jobs(), `${id}.cancel`);
const onDisk = (id: string) => readJson<Job | null>(jobFile(id), null)!;

let engines: Engine[] = [];
beforeEach(() => {
  tempHome();
  writeConfig([account({ id: 'a' })]);
  engines = [];
  fs.mkdirSync(files.owners(), { recursive: true });
  const beat = path.join(files.owners(), SLEEPER);
  fs.writeFileSync(beat, '');
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(beat, old, old);
});
afterEach(async () => {
  for (const e of engines) await e.close();
});

function engine(): Engine {
  const e = new Engine();
  engines.push(e);
  return e;
}

/** The engine has run on time for a while, so it may judge owners by their heartbeat. */
function settled(e: Engine): void {
  const clock = e as unknown as { lastTick: number; awakeSince: number };
  clock.lastTick = Date.now();
  clock.awakeSince = Date.now() - 11 * 60_000;
}

function record(over: Partial<Job>): Job {
  const now = Date.now();
  const job = { id: `jwg${Math.random().toString(36).slice(2, 10)}`, task: { title: 't', type: 'writing', prompt: 'q' }, status: 'running', createdAt: now, updatedAt: now, attempts: [], owner: SLEEPER, pid: process.pid, ...over } as Job;
  fs.mkdirSync(files.jobs(), { recursive: true });
  writeJson(jobFile(job.id), job);
  return job;
}

describe('a process started right after a wake', () => {
  it('leaves a job whose owner only looks gone running at startup, and ends it once it can judge', async () => {
    const job = record({});
    const e = engine();
    expect(onDisk(job.id).status).toBe('running');
    settled(e);
    const [end] = await e.wait([job.id], 2);
    expect(end!.status).toBe('failed');
  });

  it('still ends at startup a job whose owner\'s pid is gone', () => {
    const job = record({ owner: '999999.d0ead003', pid: 999999 });
    engine();
    expect(onDisk(job.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^interrupted/) });
  });

  it('does not end a job found later whose owner only looks gone', async () => {
    const e = engine();
    const job = record({});
    const [first] = await e.wait([job.id], 1);
    expect(first!.status).toBe('running');
    expect(onDisk(job.id).status).toBe('running');
  });

  it('leaves a cancel note instead of ending the job', () => {
    const e = engine();
    const job = record({});
    expect(e.cancel(job.id)).toBe(true);
    expect(fs.existsSync(noteFile(job.id))).toBe(true);
    expect(onDisk(job.id).status).toBe('running');
  });

  it('keeps a check that a process which only looks gone is running', async () => {
    const checker = record({});
    const job = record({ status: 'done', owner: SLEEPER, check: { status: 'pending', jobId: checker.id } as Job['check'] });
    const e = engine();
    await e.wait([job.id], 0);
    expect(onDisk(job.id).check!.status).toBe('pending');
    settled(e);
    // the checker is judged gone now; its end settles the check
    const [end] = await e.wait([job.id], 2);
    expect(end!.check!.status).not.toBe('pending');
  });

  it('keeps a test that a process which only looks gone is running', async () => {
    const job = record({ status: 'done', verify: { test: { command: 'npm test', status: 'running', runner: SLEEPER } } as Job['verify'] });
    const e = engine();
    await e.wait([job.id], 0);
    expect(onDisk(job.id).verify!.test!.status).toBe('running');
    settled(e);
    // the runner is judged gone now, so the test is over
    const [end] = await e.wait([job.id], 2);
    expect(end!.verify!.test!.status).toBe('interrupted');
    expect(onDisk(job.id).verify!.test!.status).toBe('interrupted');
  });
});

describe('a job left at startup because its owner only looked gone', () => {
  const until = async (test: () => boolean, ms: number) => {
    const t = Date.now();
    while (!test() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 50));
  };

  it.each([
    ['a recent one', 0],
    ['one older than the jobs kept in memory', 5 * 24 * 3600_000],
  ])('ends without anyone waiting on it once it can be judged: %s', async (_name, age) => {
    const job = record({ createdAt: Date.now() - age, updatedAt: Date.now() - age });
    const e = engine();
    expect(onDisk(job.id).status).toBe('running');
    settled(e);
    await until(() => onDisk(job.id).status !== 'running', 3000);
    expect(onDisk(job.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^interrupted/) });
  });

  it('ends cancelled when a cancel note waits for it', async () => {
    const job = record({});
    fs.writeFileSync(noteFile(job.id), '');
    const e = engine();
    settled(e);
    await until(() => onDisk(job.id).status !== 'running', 3000);
    expect(onDisk(job.id)).toMatchObject({ status: 'cancelled', error: 'cancelled' });
    expect(fs.existsSync(noteFile(job.id))).toBe(false);
  });
});

describe('a process that has just woken', () => {
  it('judges no owner by heartbeat until it has been awake for as long as a heartbeat may be old', async () => {
    const e = engine();
    settled(e);
    const job = record({});
    // what a sleep looks like from inside: this process's own beat is late too
    (e as unknown as { lastTick: number }).lastTick = Date.now() - 2 * 60_000;
    const [first] = await e.wait([job.id], 0);
    expect(first!.status).toBe('running');
    // awake again for a few seconds: an owner held up by a long git call has still not beaten
    const clock = e as unknown as { lastTick: number; awakeSince: number };
    clock.lastTick = Date.now();
    clock.awakeSince = Date.now() - 4000;
    const [second] = await e.wait([job.id], 1.5);
    expect(second!.status).toBe('running');
    expect(e.cancel(job.id)).toBe(true);
    expect(fs.existsSync(noteFile(job.id))).toBe(true);
    expect(onDisk(job.id).status).toBe('running');
  });
});

describe('a process held up for a few seconds', () => {
  it('still judges owners afterwards, as a slow git call is no wake', async () => {
    const e = engine();
    settled(e);
    const job = record({});
    // its own git call held up the one-second tick for five seconds
    (e as unknown as { lastTick: number }).lastTick = Date.now() - 5000;
    await new Promise((r) => setTimeout(r, 1500));
    const [end] = await e.wait([job.id], 2);
    expect(end!.status).toBe('failed');
  });

  it('stops looking at a job left at startup once its owner beats again', async () => {
    const job = record({});
    const e = engine();
    const suspects = (e as unknown as { suspects: Set<string> }).suspects;
    expect(suspects.has(job.id)).toBe(true);
    const now = new Date();
    fs.utimesSync(path.join(files.owners(), SLEEPER), now, now);
    await new Promise((r) => setTimeout(r, 1500));
    expect(suspects.has(job.id)).toBe(false);
    expect(onDisk(job.id).status).toBe('running');
  });
});

describe('omnitrix clean right after a wake', () => {
  const old = Date.now() - 5 * 24 * 3600_000;

  it('keeps a job whose check a process that only looks gone still runs', () => {
    const job = record({ status: 'done', updatedAt: old, check: { status: 'pending' } as Job['check'] });
    expect(cleanOld({ days: 1 }).jobs).toBe(0);
    expect(fs.existsSync(jobFile(job.id))).toBe(true);
  });

  it('keeps a job whose test a process that only looks gone still runs', () => {
    const job = record({ status: 'done', updatedAt: old, verify: { test: { command: 'npm test', status: 'running', runner: SLEEPER } } as Job['verify'] });
    expect(cleanOld({ days: 1 }).jobs).toBe(0);
    expect(fs.existsSync(jobFile(job.id))).toBe(true);
  });

  it('removes such a job once that pid is gone', () => {
    const job = record({ status: 'done', updatedAt: old, owner: '999999.d0ead004', pid: 999999, check: { status: 'pending' } as Job['check'] });
    expect(cleanOld({ days: 1 }).jobs).toBe(1);
    expect(fs.existsSync(jobFile(job.id))).toBe(false);
  });
});
