import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { files, writeJson } from '../src/store.js';
import type { UsageRecord } from '../src/types.js';
import { recordUsage } from '../src/usage.js';
import { daily, delegated } from '../src/value.js';
import { account, tempHome, writeConfig } from './helpers.js';

const DAY = 24 * 3600_000;
const now = Date.now();
const rec = (over: Partial<UsageRecord>): UsageRecord => ({ ts: now - 3600_000, accountId: 'a', model: 'm', inputTokens: 1000, outputTokens: 500, ok: true, latencyMs: 1000, ...over });

describe('work done by other accounts', () => {
  it('counts the jobs and tokens that other accounts handled, and how many Claude accepted', () => {
    const records = [
      rec({ jobId: 'j1' }),
      rec({ jobId: 'j1', accountId: 'b' }),
      rec({ jobId: 'j2' }),
      // a failed request did no work for Claude
      rec({ jobId: 'j3', ok: false, inputTokens: 0, outputTokens: 0 }),
      // `omnitrix test` is not delegated work
      rec({}),
      // too old for the period
      rec({ jobId: 'j4', ts: now - 9 * DAY }),
    ];
    const verdicts = new Map([['j1', 'accepted' as const], ['j2', 'rejected' as const]]);
    expect(delegated(records, verdicts, now - 7 * DAY)).toEqual({ jobs: 2, accepted: 1, rejected: 1, tokens: 4500 });
  });

  it('reads the usage log and the job records of this computer', () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    recordUsage(rec({ jobId: 'jvalue1' }));
    writeJson(path.join(files.jobs(), 'jvalue1.json'), { id: 'jvalue1', status: 'done', verdict: 'accepted', createdAt: now, updatedAt: now, attempts: [], task: { title: 't', type: 'review', prompt: 'p' } });
    expect(new Engine().delegated(7)).toEqual({ days: 7, jobs: 1, accepted: 1, rejected: 0, tokens: 1500 });
  });
});

describe('work done by other accounts, day by day', () => {
  // noon on a fixed day, so the test does not depend on the hour it runs
  const noon = new Date(2026, 11, 8, 12).getTime();
  const at = (daysBack: number, hour: number) => new Date(2026, 11, 8 - daysBack, hour).getTime();

  it('gives today and the six days before, oldest first, each from local midnight', () => {
    const days = daily([], noon);
    expect(days).toHaveLength(7);
    expect(days.map((d) => d.start)).toEqual([6, 5, 4, 3, 2, 1, 0].map((n) => at(n, 0)));
    expect(days.every((d) => d.jobs === 0 && d.tokens === 0)).toBe(true);
  });

  it('counts a job once, on the day of its first answer, and its tokens and known cost on the day they were used', () => {
    const records = [
      // a later answer listed first, as when the job moved to another account
      rec({ jobId: 'j1', ts: at(0, 1), inputTokens: 100, outputTokens: 0, costUsd: 0.25, costEstimated: true }),
      rec({ jobId: 'j1', ts: at(1, 23), costUsd: 0.02 }),
      // an estimate of nothing does not mark the day's cost as estimated
      rec({ jobId: 'j1', ts: at(1, 22), inputTokens: 0, outputTokens: 0, costUsd: 0, costEstimated: true }),
      rec({ jobId: 'j2', ts: at(0, 9), costUsd: 0.125 }),
      // a failed request is no work done, but what it was billed is money spent
      rec({ jobId: 'j3', ts: at(0, 9), ok: false, costUsd: 5 }),
      rec({ jobId: 'j3', ts: at(2, 9), ok: false, costUsd: 0.5, costEstimated: true }),
      // a request without a job is not delegated work
      rec({ ts: at(0, 9), costUsd: 7 }),
      // a damaged line without token counts adds nothing
      rec({ jobId: 'j2', ts: at(0, 10), inputTokens: undefined as unknown as number, outputTokens: Number.NaN, costUsd: Number.NaN, costEstimated: true }),
      // before the first day, and later than now
      rec({ jobId: 'j4', ts: at(7, 23) }),
      rec({ jobId: 'j5', ts: noon + 60_000 }),
    ];
    const days = daily(records, noon);
    expect(days[5]).toMatchObject({ jobs: 1, tokens: 1500, cost: 0.02 });
    expect(days[5]!.costEstimated).toBeUndefined();
    expect(days[6]).toMatchObject({ jobs: 1, tokens: 1600, cost: 5.375, costEstimated: true });
    expect(days[4]).toMatchObject({ jobs: 0, tokens: 0, cost: 0.5, costEstimated: true });
    expect(days.slice(0, 5).every((d) => d.jobs === 0 && d.tokens === 0)).toBe(true);
  });

  it('is sent to the dashboard, not to Claude', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    recordUsage(rec({ jobId: 'jvalue2', ts: Date.now() - 60_000 }));
    const engine = new Engine();
    expect(engine.dailyWork().at(-1)).toMatchObject({ jobs: 1, tokens: 1500 });
    expect(engine.delegated(7)).not.toHaveProperty('daily');
  });
});

describe('the line Claude reads in pool_status', () => {
  it('says how much work other accounts did, in plain words', async () => {
    const { describeDelegated } = await import('../src/value.js');
    expect(describeDelegated({ days: 7, jobs: 29, accepted: 13, rejected: 9, tokens: 1_543_008 })).toBe('last 7 days: the connected accounts answered 29 jobs (13 accepted, 9 rejected by Claude) and processed 1.5M tokens, checks by a second model included');
    expect(describeDelegated({ days: 7, jobs: 1, accepted: 0, rejected: 0, tokens: 900 })).toBe('last 7 days: the connected accounts answered 1 job and processed 900 tokens, checks by a second model included');
  });
});
