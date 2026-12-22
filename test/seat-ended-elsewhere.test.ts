import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { seatCosts, seatsTaken, takeSeat } from '../src/seats.js';
import { files, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

const jobFile = (id: string) => path.join(files.jobs(), `${id}.json`);
const closers: (() => unknown)[] = [];
beforeEach(() => tempHome());
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * A seat of a live process (ours) whose owner has no recent heartbeat, as when a long synchronous step held up its
 * event loop while its request ran: another process then takes the owner for gone and ends the job on disk.
 */
function staleSeat(id: string, over: Partial<Job> = {}, attempt: Partial<Job['attempts'][number]> = {}, price = ''): void {
  const dir = path.join(files.seats(), 'acc');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${process.pid}-${id}`), price);
  const now = Date.now();
  writeJson(jobFile(id), {
    id,
    status: 'failed',
    error: 'interrupted: the omnitrix server stopped before this job finished',
    // a pid that runs, with no heartbeat file: ownerAlive says no
    owner: `${process.pid}.stale`,
    pid: process.pid,
    createdAt: now - 700_000,
    updatedAt: now - 700_000,
    attempts: [{ accountId: 'acc', model: 'm', startedAt: now - 660_000, ...attempt }],
    task: { title: 't', type: 'bulk', prompt: 'p' },
    ...over,
  });
}

describe('a seat whose request may still run', () => {
  it('still counts after another process ended the job, while the owner is still making the request', () => {
    writeConfig([], { jobTimeoutSec: 900 });
    staleSeat('jend1', {}, {}, '0.5');
    expect(seatsTaken('acc')).toBe(1);
    expect(seatCosts('acc')).toBe(0.5);
    expect(takeSeat('acc', 1, 'jnext')).toBeUndefined();
    expect(takeSeat('acc', 2, 'jnext')).toBeTruthy();
  });

  it('still counts before anyone ended the job, though its owner looks gone', () => {
    writeConfig([], { jobTimeoutSec: 900 });
    staleSeat('jend2', { status: 'running', error: undefined });
    expect(takeSeat('acc', 1, 'jnext')).toBeUndefined();
  });

  it('is free once the attempt has ended, as when the owner could not remove the seat', () => {
    staleSeat('jend3', {}, { endedAt: Date.now() - 1000 });
    expect(seatsTaken('acc')).toBe(0);
    expect(takeSeat('acc', 1, 'jnext')).toBeTruthy();
    // a job waiting for its next try, whose owner looks gone, gives its seat up as before
    staleSeat('jend3b', { status: 'queued', error: undefined }, { endedAt: Date.now() - 1000 });
    expect(seatsTaken('acc')).toBe(1);
  });

  it('is free once no request could still run, so a pid that another program took after a crash frees it', () => {
    writeConfig([], { jobTimeoutSec: 600 });
    staleSeat('jend4');
    expect(seatsTaken('acc')).toBe(0);
    // the job limit in the config is what bounds it
    writeConfig([], { jobTimeoutSec: 3600 });
    expect(seatsTaken('acc')).toBe(1);
  });

  it('is freed by the engine once its attempt stops after an end on disk', async () => {
    const p = await mockProvider(() => ({ json: chatReply('ok'), delayMs: 4000 }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true, concurrency: 1 })]);
    const engine = new Engine();
    closers.push(() => engine.close());
    const [job] = engine.dispatch([{ title: 't', type: 'bulk', prompt: 'x' }]);
    const t = Date.now();
    while (engine.getJob(job!.id)?.status !== 'running' && Date.now() - t < 5000) await new Promise((r) => setTimeout(r, 10));
    const disk = JSON.parse(fs.readFileSync(jobFile(job!.id), 'utf8')) as Job;
    writeJson(jobFile(job!.id), { ...disk, status: 'failed', error: 'interrupted' });
    // the request is still being made here until this process's next tick stops it
    expect(takeSeat('a', 1, 'jother')).toBeUndefined();
    const s = Date.now();
    while (seatsTaken('a') > 0 && Date.now() - s < 5000) await new Promise((r) => setTimeout(r, 20));
    expect(engine.getJob(job!.id)!.attempts.at(-1)?.endedAt).toBeDefined();
    expect(seatsTaken('a')).toBe(0);
    expect(engine.getJob(job!.id)).toMatchObject({ status: 'failed', error: 'interrupted' });
  }, 20_000);
});
