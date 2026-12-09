import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { route } from '../src/router.js';
import { files } from '../src/store.js';
import { freeSeat, seatsTaken, takeSeat } from '../src/seats.js';
import { opensAt, summarize } from '../src/usage.js';
import type { UsageRecord } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

const MIN = 60_000;
process.env.OMNITRIX_INFLIGHT_KEY = 'test-key-0123456789';
const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('requests that are still running', () => {
  it('count in the request windows of an account', () => {
    const now = Date.now();
    const a = account({ id: 'a', limits: { requestsPerMinute: 2 } });
    expect(summarize(a, [], undefined, now).windows[0]!.remaining).toBe(2);
    const s = summarize(a, [], undefined, now, undefined, 2);
    expect(s.windows[0]).toMatchObject({ used: 2, remaining: 0 });
    // not in the requests already made today, which are a record of the past
    expect(s.requestsToday).toBe(0);
  });

  it('are the seats taken on an account, by every omnitrix process', () => {
    const one = takeSeat('acct', 3, 'jaaaaaaaaaaaaa1');
    const two = takeSeat('acct', 3, 'jaaaaaaaaaaaaa2');
    expect(seatsTaken('acct')).toBe(2);
    freeSeat(one);
    expect(seatsTaken('acct')).toBe(1);
    freeSeat(two);
    expect(seatsTaken('other')).toBe(0);
  });

  it('leave out a seat whose process is gone, and the lock of the seat folder', () => {
    const dir = path.join(files.seats(), 'acct');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '999999-jaaaaaaaaaaaaa3'), '');
    const seat = takeSeat('acct', 3, 'jaaaaaaaaaaaaa4');
    expect(seat).toBeTruthy();
    // written after the seat was taken, which clears seats of processes that are gone
    fs.writeFileSync(path.join(dir, '999998-jaaaaaaaaaaaaa5'), '');
    fs.writeFileSync(path.join(dir, '.lock'), '');
    expect(seatsTaken('acct')).toBe(1);
    freeSeat(seat);
  });
});

describe('a full counted window', () => {
  const rec = (ts: number): UsageRecord => ({ ts, accountId: 'a', model: 'test-model', inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 1 });

  it('says when it opens again: when its oldest request leaves it', () => {
    const now = Date.now();
    const a = account({ id: 'a', limits: { requestsPerMinute: 2 } });
    const s = summarize(a, [rec(now - 40_000), rec(now - 10_000)], undefined, now);
    expect(opensAt(s)).toBe(now - 40_000 + MIN);
  });

  it('opens a window after it when only running requests fill it', () => {
    const now = Date.now();
    const s = summarize(account({ id: 'a', limits: { requestsPerMinute: 1 } }), [], undefined, now, undefined, 1);
    expect(opensAt(s)).toBe(now + MIN);
  });

  it('has nothing to say while there is room', () => {
    const now = Date.now();
    expect(opensAt(summarize(account({ id: 'a', limits: { requestsPerMinute: 5 } }), [rec(now - 1000)], undefined, now))).toBeUndefined();
  });

  it('makes the router name that time, so a job waits instead of failing', () => {
    const now = Date.now();
    const a = account({ id: 'a', limits: { requestsPerMinute: 1 } });
    const usage = { a: summarize(a, [rec(now - 30_000)], undefined, now) };
    const r = route({ title: 't', type: 'writing', prompt: 'p' }, { config: writeConfig([a]), health: {}, usage, running: {}, stats: {}, now });
    expect(r.candidates).toEqual([]);
    expect(r.rejected).toContainEqual(expect.objectContaining({ accountId: 'a', until: now + 30_000 }));
  });
});

describe('an account with a limit of one request a minute and room for two', () => {
  it('starts one job and keeps the other waiting', async () => {
    const p = await mockProvider(() => ({ json: chatReply('done'), delayMs: 400 }));
    cleanups.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, apiKey: 'env:OMNITRIX_INFLIGHT_KEY', concurrency: 2, limits: { requestsPerMinute: 1 } })]);
    const engine = new Engine();
    const jobs = engine.dispatch([{ title: 'one', type: 'writing', prompt: 'p' }, { title: 'two', type: 'writing', prompt: 'p' }]);
    cleanups.push(() => jobs.forEach((j) => engine.cancel(j.id)));
    await new Promise((r) => setTimeout(r, 200));
    expect(p.calls).toHaveLength(1);
    const [first] = await engine.wait([jobs[0]!.id], 10);
    expect(first!.status).toBe('done');
    await new Promise((r) => setTimeout(r, 200));
    expect(p.calls).toHaveLength(1);
    const second = engine.getJob(jobs[1]!.id)!;
    expect(second.status).toBe('queued');
    expect(second.waitingUntil).toBeGreaterThan(Date.now());
  });
});
