import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { OWNER } from '../src/owner.js';
import { takeSeat } from '../src/seats.js';
import { files, writeJson } from '../src/store.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// Another process takes a seat on the account in the instant between this process routing the job, with the
// seats it counted then, and taking its own seat.
let other: string | undefined;
vi.mock('../src/seats.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/seats.js')>();
  return {
    ...real,
    takeSeat: (accountId: string, ...rest: unknown[]) => {
      if (other) {
        const id = other;
        other = undefined;
        fs.mkdirSync(files.jobs(), { recursive: true });
        writeJson(path.join(files.jobs(), `${id}.json`), { id, status: 'running', owner: OWNER, pid: process.pid, createdAt: Date.now(), updatedAt: Date.now(), attempts: [], task: { title: 'x', type: 'writing', prompt: 'p' } });
        expect(real.takeSeat(accountId, 5, id)).toBeDefined();
      }
      return (real.takeSeat as (...a: unknown[]) => unknown)(accountId, ...rest);
    },
  };
});

describe('a seat taken by another process after routing', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });

  it('counts against a request limit, so the job does not start a second request in the minute', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: chatReply('done') }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true, concurrency: 2, limits: { requestsPerMinute: 1 } })]);
    const engine = new Engine();
    other = 'jotherprocess1';
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
    await new Promise((r) => setTimeout(r, 1500));
    expect(other).toBeUndefined();
    expect(p.calls).toHaveLength(0);
    expect(engine.getJob(job!.id)!.status).toBe('queued');
    engine.cancel(job!.id);
  }, 20_000);

  it('still lets a job start when the account has room', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: chatReply('done') }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true, concurrency: 2, limits: { requestsPerMinute: 2 } })]);
    const engine = new Engine();
    other = 'jotherprocess2';
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
    const [done] = await engine.wait([job!.id], 10);
    expect(done!.status).toBe('done');
    expect(p.calls).toHaveLength(1);
  }, 20_000);
});

describe('taking a seat', () => {
  it('asks the caller, under the lock, whether the account has room with the seats held now', () => {
    tempHome();
    const seen: number[] = [];
    const first = takeSeat('acct', 5, 'jaaaaaaaaaaaab1', (held) => (seen.push(held), true));
    expect(first).toBeDefined();
    expect(takeSeat('acct', 5, 'jaaaaaaaaaaaab2', (held) => (seen.push(held), false))).toBeUndefined();
    expect(seen).toEqual([0, 1]);
  });
});
