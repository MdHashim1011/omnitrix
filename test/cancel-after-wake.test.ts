import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { OWNER } from '../src/owner.js';
import { files, readJson, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { tempHome, writeConfig, account } from './helpers.js';

// A process whose pid is alive and whose heartbeat is old: after the computer wakes, every other process looks so
// until it beats again.
const SLEEPER = `${process.pid}.5leeper1`;
const jobFile = (id: string) => path.join(files.jobs(), `${id}.json`);
const note = (id: string) => path.join(files.jobs(), `${id}.cancel`);

function oldBeat(owner: string): void {
  fs.mkdirSync(files.owners(), { recursive: true });
  const beat = path.join(files.owners(), owner);
  fs.writeFileSync(beat, '');
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(beat, old, old);
}

function record(over: Partial<Job>): Job {
  const job = { id: 'jwake0000000001', status: 'done', createdAt: Date.now(), updatedAt: Date.now(), attempts: [], task: { title: 'x', type: 'writing', prompt: 'p' }, ...over } as Job;
  fs.mkdirSync(files.jobs(), { recursive: true });
  writeJson(jobFile(job.id), job);
  return job;
}

beforeEach(() => {
  tempHome();
  writeConfig([account({ id: 'a' })]);
});

describe('a cancel right after the computer wakes', () => {
  it('leaves a note for a test whose runner only looks gone, instead of reporting a stop that did not happen', () => {
    const engine = new Engine();
    oldBeat(SLEEPER);
    const job = record({ owner: SLEEPER, pid: process.pid, verify: { test: { command: 'npm test', status: 'running', runner: SLEEPER } } as Job['verify'] });
    (engine as unknown as { lastTick: number }).lastTick = Date.now() - 20 * 60_000;
    expect(engine.cancel(job.id)).toBe(true);
    expect(fs.existsSync(note(job.id))).toBe(true);
    expect(readJson<Job>(jobFile(job.id), job).verify!.test!.status).toBe('running');
  });
});

describe('a cancel note for a test that a process which only looks gone runs', () => {
  it('is kept by the job\'s owner right after a wake, so the runner can stop its test', () => {
    const job = record({ id: 'jwake0000000004', owner: OWNER, pid: process.pid, verify: { test: { command: 'npm test', status: 'running', runner: SLEEPER } } as Job['verify'] });
    const engine = new Engine();
    oldBeat(SLEEPER);
    const clock = engine as unknown as { lastTick: number; tick(): void };
    clock.lastTick = Date.now() - 20 * 60_000;
    expect(engine.cancel(job.id)).toBe(true);
    expect(fs.existsSync(note(job.id))).toBe(true);
    // the first tick after the wake
    clock.tick();
    expect(fs.existsSync(note(job.id))).toBe(true);
  });
});

describe('a job whose owner died with a cancel note waiting', () => {
  it('ends as cancelled at startup, and the note goes', () => {
    const job = record({ id: 'jwake0000000002', status: 'running', owner: '999999.d0ead001', pid: 999999, attempts: [{ accountId: 'a', model: 'm', startedAt: Date.now() }] as Job['attempts'] });
    fs.writeFileSync(note(job.id), '');
    new Engine();
    expect(readJson<Job>(jobFile(job.id), job)).toMatchObject({ status: 'cancelled', error: 'cancelled' });
    expect(fs.existsSync(note(job.id))).toBe(false);
  });

  it('ends as interrupted at startup when no note waits', () => {
    const job = record({ id: 'jwake0000000003', status: 'running', owner: '999999.d0ead002', pid: 999999 });
    new Engine();
    expect(readJson<Job>(jobFile(job.id), job)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^interrupted/) });
  });
});
