import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadQuotas } from '../src/quota.js';
import { acceptanceFactor, loadStats, recordVerdict } from '../src/stats.js';
import { files, writeJson } from '../src/store.js';
import type { UsageRecord } from '../src/types.js';
import { compactLedger, headroom, LedgerTail, readLedger, recordUsage, summarize } from '../src/usage.js';
import { account, tempHome } from './helpers.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const rec = (ts: number, over: Partial<UsageRecord> = {}): UsageRecord => ({ ts, accountId: 'a', model: 'm', inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 1, ...over });

beforeEach(() => tempHome());
afterEach(() => vi.restoreAllMocks());

describe('a damaged usage ledger', () => {
  it('skips lines that are not usage records, in every reader', () => {
    const now = Date.now();
    fs.writeFileSync(files.ledger(), ['null', '7', '"x"', '{"accountId":"a"}', '{"ts":"soon","accountId":"a"}', JSON.stringify(rec(now))].join('\n') + '\n');
    const tail = new LedgerTail();
    expect(tail.read(0)).toHaveLength(1);
    // the bad lines must not stay behind and break the next read either
    recordUsage(rec(now));
    expect(tail.read(0)).toHaveLength(2);
    expect(readLedger(0)).toHaveLength(2);
  });

  it('counts a record without token numbers as no tokens, so a token limit still applies', () => {
    const now = Date.now();
    const acc = account({ id: 'a', limits: { tokensPerDay: 10, tokensPerMonth: 10 } });
    const old = { ...rec(now), inputTokens: undefined, outputTokens: 'x' } as unknown as UsageRecord;
    const s = summarize(acc, [old, rec(now, { inputTokens: 20, outputTokens: 0 })], undefined, now);
    expect(s.tokensToday).toBe(20);
    expect(s.tokensMonth).toBe(20);
    expect(headroom(s)).toBe(0);
    const priced = summarize(acc, [rec(now, { costUsd: Number.NaN }), rec(now, { costUsd: 0.5 })], undefined, now);
    expect(priced.costToday).toBe(0.5);
  });

  it('does not let a record from a clock that ran ahead hold a limit', () => {
    const now = Date.now();
    const acc = account({ id: 'a', limits: { requestsPerMinute: 1, requestsPerDay: 1 } });
    const s = summarize(acc, [rec(now + 2 * DAY)], undefined, now);
    expect(s.requestsToday).toBe(0);
    expect(headroom(s)).toBe(1);
    // a few seconds ahead is ordinary clock drift between processes and still counts
    expect(summarize(acc, [rec(now + 2000)], undefined, now).requestsToday).toBe(1);
  });

  it('never throws out of compaction, so the engine can still start', () => {
    fs.mkdirSync(`${files.ledger()}.compacting.2000000000`);
    expect(() => compactLedger()).not.toThrow();
  });

  it('does not append the kept lines again when the compaction file cannot be deleted', () => {
    const now = Date.now();
    recordUsage(rec(now - 40 * DAY));
    recordUsage(rec(now));
    const rm = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
    compactLedger(1);
    expect(readLedger(0)).toHaveLength(1);
    vi.mocked(fs.rmSync).mockImplementation(rm);
    compactLedger(1);
    expect(readLedger(0)).toHaveLength(1);
  });
});

describe('a quota reading from a clock that ran ahead', () => {
  it('counts as no reading, so a new one is taken', () => {
    const now = Date.now();
    writeJson(files.quota(), {
      ahead: { at: now + DAY, windows: [] },
      fine: { at: now - MIN, windows: [] },
      failing: { at: now - MIN, failedAt: now + DAY, windows: [] },
    });
    const q = loadQuotas();
    expect(q.ahead).toBeUndefined();
    expect(q.fine?.at).toBe(now - MIN);
    expect(q.failing?.failedAt).toBeUndefined();
  });
});

describe('a damaged stats file', () => {
  it('leaves routing scores finite and heals on the next verdict', () => {
    writeJson(files.stats(), { 'm|review': { ok: 3 }, 'n|review': { ok: 1, bad: 0, at: 'x' }, 'o|review': { ok: 2, bad: 0, at: Date.now() }, 'p|review': { ok: 0, bad: 0, at: 1e300 }, 'q|review': { ok: 3, at: Date.now() }, 'r|review': { ok: 1, bad: -1, at: Date.now() }, 's|review': { ok: 'x', bad: 0, at: Date.now() } });
    const stats = loadStats();
    expect(acceptanceFactor(stats, 'p', 'review').factor).toBe(1);
    expect(acceptanceFactor(stats, 'q', 'review').factor).toBe(1);
    expect(acceptanceFactor(stats, 'r', 'review').factor).toBe(1);
    expect(acceptanceFactor(stats, 's', 'review').factor).toBe(1);
    expect(acceptanceFactor(stats, 'm', 'review').factor).toBe(1);
    expect(acceptanceFactor(stats, 'n', 'review').factor).toBe(1);
    expect(acceptanceFactor(stats, 'o', 'review').factor).toBeGreaterThan(1);
    recordVerdict('m', 'review', true);
    expect(Number.isFinite(loadStats()['m|review']!.ok)).toBe(true);
  });

  it('reads a file that is not an object as empty', () => {
    for (const bad of [null, 7, [1]]) {
      writeJson(files.stats(), bad);
      expect(loadStats()).toEqual({});
      expect(acceptanceFactor(loadStats(), 'm', 'review').factor).toBe(1);
    }
  });
});
