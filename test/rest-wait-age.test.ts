import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine, restWaitNow } from '../src/engine.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A job waits for an account that rests for a short while for at most 5 minutes in one go. That time counts from
// when the wait began, not from when the job was made: time spent running, or waiting for a stronger account,
// is not waiting for a rest.

const cleanups: (() => unknown)[] = [];
beforeEach(() => tempHome());
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const task = { title: 't', type: 'writing' as const, prompt: 'Say hi.' };
const limited = { status: 429, headers: { 'retry-after': '1' }, json: { error: { message: 'Rate limit reached for requests per minute' } } };

async function provider(replies: { status?: number; headers?: Record<string, string>; json: unknown }[]) {
  const p = await mockProvider((_req, n) => replies[Math.min(n, replies.length) - 1]!);
  cleanups.push(p.close);
  return p;
}

describe('a job that meets a short rest', () => {
  it('waits for it even when the job was made more than 5 minutes ago', async () => {
    const p = await provider([limited, { json: chatReply('hi') }]);
    writeConfig([account({ id: 'only', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const [job] = engine.dispatch([task]);
    // as if it had run, or waited for a stronger account, for 6 minutes before this attempt
    engine.getJob(job!.id)!.createdAt = Date.now() - 6 * 60_000;
    const [done] = await engine.wait([job!.id], 10);
    expect(done).toMatchObject({ status: 'done', accountId: 'only' });
    expect(done!.attempts.map((a) => a.errorKind ?? 'ok')).toEqual(['rate_limit', 'ok']);
    expect(done!.restWaitSince).toBeUndefined();
  });

  it('stops waiting once it has waited for rests for 5 minutes in one go', async () => {
    const p = await provider([limited]);
    writeConfig([account({ id: 'only', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const [job] = engine.dispatch([task]);
    let mine = engine.getJob(job!.id)!;
    const until = Date.now() + 5000;
    while (mine.restWaitSince === undefined && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 20));
      mine = engine.getJob(job!.id)!;
    }
    expect(mine.status).toBe('queued');
    expect(mine.restWaitSince).toBeGreaterThan(Date.now() - 5000);
    mine.restWaitSince = Date.now() - 6 * 60_000;
    const started = Date.now();
    const [failed] = await engine.wait([job!.id], 10);
    expect(failed!.status).toBe('failed');
    expect(failed!.error).toMatch(/all attempts failed/);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('does not count a sleep of the computer, or a clock set back, as waiting', () => {
    const now = Date.now();
    // the wait began an hour ago and was to end 3 seconds later, but the computer slept: 2 seconds of grace
    expect(restWaitNow({ restWaitSince: now - 60 * 60_000, waitingUntil: now - 60 * 60_000 + 3000 }, now)).toBe(5000);
    expect(restWaitNow({ restWaitSince: now - 10_000, waitingUntil: now + 5000 }, now)).toBe(10_000);
    expect(restWaitNow({ restWaitSince: now - 10_000 }, now)).toBe(10_000);
    expect(restWaitNow({ restWaitSince: now + 60_000, waitingUntil: now + 90_000 }, now)).toBe(0);
    expect(restWaitNow({}, now)).toBe(0);
  });

  it('stops counting once it waits for a busy account instead', async () => {
    const p = await provider([{ json: chatReply('hi'), delayMs: 2500 }]);
    writeConfig([account({ id: 'only', baseUrl: p.url, local: true, concurrency: 1 })]);
    const engine = new Engine();
    const [first, second] = engine.dispatch([task, task]);
    // as if the second job had waited for a rest until a moment ago, and now waits behind the first
    const mine = engine.getJob(second!.id)!;
    mine.restWaitSince = Date.now() - 1000;
    const until = Date.now() + 2000;
    while (mine.restWaitSince !== undefined && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(mine.status).toBe('queued');
    expect(engine.getJob(first!.id)!.status).toBe('running');
    expect(mine.restWaitSince).toBeUndefined();
    expect(mine.restWaitedMs).toBeGreaterThanOrEqual(1000);
    expect(mine.restWaitedMs).toBeLessThan(2500);
    await engine.wait([first!.id, second!.id], 15);
  });

  it('counts the rests it waited for before, between its attempts', async () => {
    const p = await provider([limited, { json: chatReply('hi') }]);
    writeConfig([account({ id: 'only', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const [job] = engine.dispatch([task]);
    // as if earlier rests had already held it up for 6 minutes in all
    engine.getJob(job!.id)!.restWaitedMs = 6 * 60_000;
    const [failed] = await engine.wait([job!.id], 10);
    expect(failed!.status).toBe('failed');
    expect(failed!.attempts.map((a) => a.errorKind ?? 'ok')).toEqual(['rate_limit']);
  });
});
