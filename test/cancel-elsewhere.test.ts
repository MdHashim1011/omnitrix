import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { files } from '../src/store.js';
import type { Job } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

let closers: (() => Promise<void>)[] = [];
beforeEach(() => {
  tempHome();
  closers = [];
});
afterEach(async () => {
  for (const c of closers) await c();
});

const jobFile = (id: string) => path.join(files.jobs(), `${id}.json`);

/** What another process saves when it cancels a job whose owner it takes for gone. */
function cancelElsewhere(id: string): void {
  const disk = JSON.parse(fs.readFileSync(jobFile(id), 'utf8')) as Job;
  disk.status = 'cancelled';
  disk.error = 'cancelled';
  disk.updatedAt = Date.now();
  fs.writeFileSync(jobFile(id), JSON.stringify(disk));
}

async function running(engine: Engine, id: string): Promise<void> {
  const t = Date.now();
  while (engine.getJob(id)?.status !== 'running' && Date.now() - t < 5000) await new Promise((r) => setTimeout(r, 10));
  expect(engine.getJob(id)?.status).toBe('running');
}

// Another process ends a job when its owner looks gone: after the computer sleeps, or when the owner has not
// beaten for ten minutes. If the owner is alive after all, that end stands.
describe('a job another process ended while this one ran it', () => {
  it('stops the attempt and stays cancelled', async () => {
    const p = await mockProvider(() => ({ json: chatReply('ok'), delayMs: 4000 }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'bulk', prompt: 'x' }]);
    await running(engine, job!.id);
    const t = Date.now();
    cancelElsewhere(job!.id);
    const [end] = await engine.wait([job!.id], 10);
    expect(end!.status).toBe('cancelled');
    // stopped by the owner's next look at the file, not left to spend until the answer comes
    expect(Date.now() - t).toBeLessThan(3000);
    // the request to the provider is stopped too, long before its answer would come
    const s = Date.now();
    while (engine.getJob(job!.id)!.attempts.at(-1)?.endedAt === undefined && Date.now() - s < 1500) await new Promise((r) => setTimeout(r, 20));
    expect(engine.getJob(job!.id)!.attempts.at(-1)).toMatchObject({ ok: false });
    expect(Date.now() - t).toBeLessThan(3500);
    await new Promise((r) => setTimeout(r, 300));
    expect((JSON.parse(fs.readFileSync(jobFile(job!.id), 'utf8')) as Job).status).toBe('cancelled');
  }, 20_000);

  it('is not saved over with the answer that arrives after the cancel', async () => {
    const p = await mockProvider(() => ({ json: chatReply('ok'), delayMs: 300 }));
    closers.push(p.close);
    // a second account, so that dispatch accepts the check (another account must be able to run it)
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true }), account({ id: 'b', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'bulk', prompt: 'x', acceptance: 'says ok', check: true }]);
    await running(engine, job!.id);
    cancelElsewhere(job!.id);
    const [end] = await engine.wait([job!.id], 10);
    expect(end!.status).toBe('cancelled');
    const disk = JSON.parse(fs.readFileSync(jobFile(job!.id), 'utf8')) as Job;
    expect(disk.status).toBe('cancelled');
    // a cancelled job is not checked
    expect(disk.check).toBeUndefined();
    expect(engine.listJobs().filter((j) => j.checkOf === job!.id)).toEqual([]);
  }, 20_000);
});
