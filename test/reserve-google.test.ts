import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { renderStatusLine } from '../src/statusline.js';
import { files, writeJson } from '../src/store.js';
import type { Account, TaskSpec } from '../src/types.js';
import { recordUsage } from '../src/usage.js';
import { answer, fakeAgy, type FakeAgy } from './fake-agy.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A Google plan counts its Gemini models and those of other companies apart, and Google asks not to be polled for the
// figures. A reserve has to keep to both.
const MIN = 60_000;
const H = 60 * MIN;
const GEMINI = 'gemini-4-neon-high';
const OPUS = 'claude-opus-5-5';
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 't', type: 'writing', prompt: 'q', privacy: 'public', ...over });

let home = '';
let agy: FakeAgy | undefined;
let engine: Engine | undefined;
beforeEach(() => {
  home = tempHome();
});
afterEach(() => {
  engine?.close();
  agy?.remove();
  engine = agy = undefined;
});

const google = (over: Partial<Account> = {}) =>
  account({ id: 'ag', provider: 'antigravity', saidNoTraining: true, driver: 'cli', models: [GEMINI, OPUS].map((m) => makeModel(m)), profileDir: path.join(home, 'profiles', 'ag'), concurrency: 1, reserve: 40, ...over });
const reading = (gemini: number, others: number, at = Date.now(), now = Date.now()) => writeJson(files.quota(), { ag: { at, windows: [
  { name: 'Gemini, 7 days', minutes: 10080, family: 'gemini', usedPercent: gemini, resetsAt: now + 48 * H },
  { name: 'Claude and GPT, 7 days', minutes: 10080, family: '3p', usedPercent: others, resetsAt: now + 24 * H },
] } });
const start = (a = google()) => {
  writeConfig([a]);
  // a sign-in has shown that it works
  writeJson(files.health(), { ag: { state: 'ready', at: Date.now() - H } });
  return (engine = new Engine());
};
const usage = (left: number) => JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{ buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: left, reset_time: new Date(Date.now() + 48 * H).toISOString() }] }] } } });
const finished = (model: string, ts: number) => recordUsage({ ts, accountId: 'ag', model, inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 5 });

describe('the reserve of a Google plan', () => {
  it('keeps back only the models whose own allowance is low', () => {
    agy = fakeAgy({});
    reading(20, 70);
    const e = start();
    expect(e.pool()[0]).toMatchObject({ state: 'ready', usage: { reserve: 40 } });
    const { candidates, rejected } = e.preview(task());
    expect(candidates.map((c) => c.model)).toEqual([GEMINI]);
    expect(rejected).toEqual([expect.objectContaining({ accountId: 'ag', model: OPUS, reserved: true, until: expect.any(Number), reason: expect.stringContaining('only 30% of its quota for Claude and GPT, 7 days is left and 40% is reserved') })]);
    expect(renderStatusLine('')).toMatch(/1\/1 ready · ag 80%/);
  });

  it('holds the account back when both are low, until the first of them resets', () => {
    agy = fakeAgy({});
    const now = Date.now();
    reading(90, 70, now, now);
    const e = start();
    expect(e.pool()[0]).toMatchObject({ state: 'reserved', until: now + 24 * H, reason: expect.stringContaining('Claude and GPT, 7 days') });
    const { candidates, rejected } = e.preview(task());
    expect(candidates).toEqual([]);
    expect(rejected).toEqual([expect.objectContaining({ accountId: 'ag', reserved: true, until: now + 24 * H })]);
    expect(renderStatusLine('')).toMatch(/0\/1 ready · ag held, 30% left/);
  });

  it('does not hold it back while one of them is not known', () => {
    agy = fakeAgy({});
    writeJson(files.quota(), { ag: { at: Date.now(), windows: [{ name: 'Claude and GPT, 7 days', minutes: 10080, family: '3p', usedPercent: 70, resetsAt: Date.now() + H }] } });
    expect(start().pool()[0]!.state).toBe('ready');
  });

  it('starts a job at once on a reading of the last five minutes, although a job has ended since', async () => {
    agy = fakeAgy({ usage: usage(0.1), events: answer('fine') });
    reading(10, 10, Date.now() - 2 * MIN);
    finished(GEMINI, Date.now() - MIN);
    const e = start();
    const [job] = e.dispatch([task()]);
    const [done] = await e.wait([job!.id], 25);
    expect(done!.status).toBe('done');
    expect(done!.attempts[0]!.startedAt - done!.createdAt).toBeLessThan(10_000);
    expect(agy.starts().filter((s) => s.args[0] === 'usage')).toHaveLength(0);
  }, 60_000);

  it('asks again before a job when the reading is older', async () => {
    agy = fakeAgy({ usage: usage(0.1), events: answer('fine') });
    reading(10, 100, Date.now() - 6 * MIN);
    const e = start();
    const [job] = e.dispatch([task({ use: `ag/${GEMINI}`, strict: true })]);
    const [done] = await e.wait([job!.id], 40);
    expect(done!.error).toContain('only 10% of its quota for Gemini, 7 days is left and 40% is reserved');
    expect(agy.starts().map((s) => s.args[0])).toEqual(['usage']);
  }, 60_000);

  it('counts the jobs that have ended since the reading, for the models they used', () => {
    agy = fakeAgy({});
    reading(50, 50, Date.now() - 2 * MIN);
    const a = google();
    const e = start(a);
    const room = (model: string) => (e as any).requestRoom(a, model)(0);
    // before the reading, so it is in the figures
    finished(GEMINI, Date.now() - 3 * MIN);
    finished(GEMINI, Date.now() - MIN);
    finished(GEMINI, Date.now() - MIN);
    // 50% left, and two jobs may have used 10
    expect(room(GEMINI)).toBe(true);
    finished(GEMINI, Date.now());
    expect(room(GEMINI)).toBe(false);
    expect(room(OPUS)).toBe(true);
  });

  it('goes by the last figures again when Google could not be asked for longer than that', () => {
    agy = fakeAgy({});
    reading(50, 50, Date.now() - 60 * MIN);
    const a = google();
    const e = start(a);
    for (let i = 0; i < 5; i++) finished(GEMINI, Date.now() - 10 * MIN);
    expect((e as any).requestRoom(a, GEMINI)(0)).toBe(true);
  });
});
