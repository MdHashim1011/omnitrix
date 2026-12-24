import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { OWNER } from '../src/owner.js';
import { seatsTaken } from '../src/seats.js';
import { files, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

const jobFile = (id: string) => path.join(files.jobs(), `${id}.json`);

let endedAt = 0;
/** What another process saves when it ends a job whose owner it takes for gone. */
function failElsewhere(id: string): void {
  const disk = JSON.parse(fs.readFileSync(jobFile(id), 'utf8')) as Job;
  disk.status = 'failed';
  disk.error = 'interrupted';
  disk.updatedAt = endedAt = Date.now() - 5000;
  fs.writeFileSync(jobFile(id), JSON.stringify(disk));
}

// The job is ended elsewhere in the instant between this process picking it from the queue and starting it.
let endBeforeStart = false;
vi.mock('../src/seats.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/seats.js')>();
  return {
    ...real,
    takeSeat: (accountId: string, limit: number, jobId: string, ...rest: unknown[]) => {
      if (endBeforeStart) {
        endBeforeStart = false;
        failElsewhere(jobId);
      }
      return (real.takeSeat as (...a: unknown[]) => unknown)(accountId, limit, jobId, ...rest);
    },
  };
});
const driverCalls: string[] = [];
vi.mock('../src/drivers/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/drivers/index.js')>();
  return {
    ...real,
    runDriver: (req: { model: string }, ...rest: unknown[]) => {
      driverCalls.push(req.model);
      return (real.runDriver as (...a: unknown[]) => unknown)(req, ...rest);
    },
  };
});

let closers: (() => Promise<void>)[] = [];
beforeEach(() => {
  tempHome();
  closers = [];
  driverCalls.length = 0;
});
afterEach(async () => {
  for (const c of closers) await c();
});

describe('a job another process ended as failed', () => {
  it('keeps that end and its reason when the attempt this process ran is stopped by it', async () => {
    const p = await mockProvider(() => ({ json: chatReply('ok'), delayMs: 4000 }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'bulk', prompt: 'x' }]);
    const t = Date.now();
    while (engine.getJob(job!.id)?.status !== 'running' && Date.now() - t < 5000) await new Promise((r) => setTimeout(r, 10));
    failElsewhere(job!.id);
    const s = Date.now();
    while (engine.getJob(job!.id)!.attempts.at(-1)?.endedAt === undefined && Date.now() - s < 4000) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 300));
    expect(engine.getJob(job!.id)).toMatchObject({ status: 'failed', error: 'interrupted' });
    expect(JSON.parse(fs.readFileSync(jobFile(job!.id), 'utf8'))).toMatchObject({ status: 'failed', error: 'interrupted' });
  }, 20_000);

  it('is not started when that end came while it waited in the queue', async () => {
    const p = await mockProvider(() => ({ json: chatReply('ok') }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    endBeforeStart = true;
    const [job] = engine.dispatch([{ title: 't', type: 'bulk', prompt: 'x' }]);
    await new Promise((r) => setTimeout(r, 1000));
    expect(endBeforeStart).toBe(false);
    expect(driverCalls).toEqual([]);
    expect(p.calls).toHaveLength(0);
    expect(engine.getJob(job!.id)).toMatchObject({ status: 'failed', error: 'interrupted' });
    const disk = JSON.parse(fs.readFileSync(jobFile(job!.id), 'utf8')) as Job;
    expect(disk).toMatchObject({ status: 'failed', error: 'interrupted', attempts: [], updatedAt: endedAt });
    // nothing of the start that did not happen is saved over that end, nor kept in this process's copy
    expect(disk.accountId).toBeUndefined();
    expect(disk.model).toBeUndefined();
    // the file alone also says who may read the task
    expect({ ...engine.getJob(job!.id), readers: 'private' }).toEqual(disk);
    expect(seatsTaken('a')).toBe(0);
  }, 20_000);

  it('does not leave a test that never starts running in the copy of this process', () => {
    const id = 'jendedtest0001';
    fs.mkdirSync(files.jobs(), { recursive: true });
    writeJson(jobFile(id), { id, status: 'done', owner: OWNER, pid: process.pid, createdAt: Date.now(), updatedAt: Date.now(), attempts: [], task: { title: 'x', type: 'code', prompt: 'p' }, verify: { test: { command: 'npm test', status: 'running' } } });
    const engine = new Engine();
    const job = engine.getJob(id)!;
    failElsewhere(id);
    (engine as unknown as { saveJob(j: Job): void }).saveJob(job);
    expect(engine.getJob(id)).toMatchObject({ status: 'failed', verify: { test: { status: 'interrupted' } } });
  }, 20_000);
});
