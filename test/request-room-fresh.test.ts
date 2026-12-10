import { afterEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { recordUsage } from '../src/usage.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// Another process finishes a request on the account in the instant between this process routing the job and
// taking its seat: its usage record is written and its seat freed, so the seat count no longer shows it.
let finishElsewhere: string | undefined;
vi.mock('../src/seats.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/seats.js')>();
  return {
    ...real,
    takeSeat: (accountId: string, ...rest: unknown[]) => {
      if (finishElsewhere) {
        recordUsage({ ts: Date.now(), accountId, model: 'm', jobId: finishElsewhere, inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 5 });
        finishElsewhere = undefined;
      }
      return (real.takeSeat as (...a: unknown[]) => unknown)(accountId, ...rest);
    },
  };
});

describe('a request another process finished just before the seat is taken', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });

  it('counts against a request limit, though this process read the usage moments before', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: chatReply('done') }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true, concurrency: 2, limits: { requestsPerMinute: 1 } })]);
    const engine = new Engine();
    finishElsewhere = 'jotherprocess3';
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
    await new Promise((r) => setTimeout(r, 1500));
    expect(finishElsewhere).toBeUndefined();
    expect(p.calls).toHaveLength(0);
    expect(engine.getJob(job!.id)!.status).toBe('queued');
    engine.cancel(job!.id);
  }, 20_000);

  it('still lets a job start when the account has room for it', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: chatReply('done') }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true, concurrency: 2, limits: { requestsPerMinute: 2 } })]);
    const engine = new Engine();
    finishElsewhere = 'jotherprocess4';
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
    const [done] = await engine.wait([job!.id], 10);
    expect(done!.status).toBe('done');
    expect(p.calls).toHaveLength(1);
  }, 20_000);
});
