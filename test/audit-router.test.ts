import { beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel, rateModel } from '../src/models.js';
import { route, type RouteContext } from '../src/router.js';
import { defaultSettings, saveHealth } from '../src/store.js';
import type { Account, Config, TaskSpec } from '../src/types.js';
import { recordUsage } from '../src/usage.js';
import { account, tempHome, writeConfig } from './helpers.js';

function ctx(accounts: Account[], over: Partial<RouteContext> = {}, settings: Partial<Config['settings']> = {}): RouteContext {
  return { config: { version: 1, accounts, settings: { ...defaultSettings, ...settings } }, health: {}, usage: {}, running: {}, stats: {}, ...over };
}
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 't', type: 'writing', prompt: 'p', ...over });

describe('two accounts with the same id', () => {
  // the engine starts a candidate through findAccount, which takes the first account with that id
  it('are routed as the first one only, so a secret task never reaches a cloud account', () => {
    const remote = account({ id: 'x', baseUrl: 'https://api.example.com/v1' });
    const local = account({ id: 'x', local: true, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' });
    const r = route(task({ privacy: 'secret' }), ctx([remote, local]));
    expect(r.candidates).toEqual([]);
    expect(r.rejected.map((x) => x.reason)).toContain('another account has the same id, and only the first is used');
  });

  it('keep a private task off a duplicate behind an account that may train on prompts', () => {
    const trains = account({ id: 'x', trainsOnData: true });
    const clean = account({ id: 'x' });
    expect(route(task(), ctx([trains, clean])).candidates).toEqual([]);
  });
});

describe('starting scores of small models in a strong family', () => {
  it('follow the size in the name', () => {
    for (const id of ['qwen3-0.6b', 'qwen/qwen3-1.7b', 'qwen/qwen3-4b:free']) expect(rateModel(id).skills.coding).toBeLessThan(rateModel('gpt-4o').skills.coding);
    expect(rateModel('qwen/qwen3-8b').skills.coding).toBeLessThan(rateModel('qwen3-max').skills.coding);
    expect(rateModel('qwen3-max').skills.coding).toBe(8);
  });

  it('do not read "pro" inside a longer word as the pro tier', () => {
    expect(rateModel('deepseek-prover-v2').skills.writing).toBe(rateModel('deepseek-somethingelse-v2').skills.writing);
    expect(rateModel('gemini-3-pro').skills.writing).toBe(8);
  });
});

describe('a fast task', () => {
  it('compares with the quickest model it can use, not with one it may not', () => {
    const groq = account({ id: 'groq', trainsOnData: true, models: [makeModel('fast')] });
    const paid = account({ id: 'paid', models: [makeModel('m')] });
    const other = account({ id: 'other', models: [makeModel('m')] });
    const latency = { 'groq/fast': 300, 'paid/m': 2000 };
    const r = route(task({ fast: true }), ctx([groq, paid, other], { latency }));
    expect(r.candidates[0]!.accountId).toBe('paid');
  });
});

describe('pins', () => {
  it('rank every pinned account above an unpinned one, however many there are', () => {
    const pinned = Array.from({ length: 12 }, (_, i) => account({ id: `a${i}` }));
    const free = account({ id: 'free' });
    const r = route(task(), ctx([...pinned, free], {}, { pins: { writing: pinned.map((a) => a.id) } }));
    expect(r.candidates.at(-1)!.accountId).toBe('free');
  });
});

describe('the engine with two accounts of the same id', () => {
  beforeEach(() => tempHome());

  it('counts usage, shows the pool and explains a rest by the first one only', () => {
    writeConfig([account({ id: 'x', limits: { requestsPerDay: 1000 } }), account({ id: 'x', limits: { requestsPerDay: 1 } })]);
    recordUsage({ ts: Date.now(), accountId: 'x', model: 'test-model', inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 1 });
    const engine = new Engine();
    expect(engine.pool().map((p) => p.id)).toEqual(['x']);
    expect(engine.previewTask(task()).candidates.map((c) => c.accountId)).toEqual(['x']);
    saveHealth({ x: { state: 'exhausted', until: Date.now() + 3600_000, reason: 'quota' } });
    const r = engine.previewTask(task({ use: 'x', strict: true }));
    expect(r.rejected.map((x) => x.reason)).toEqual([expect.stringMatching(/^exhausted until/)]);
  });
});

describe('route_preview of a task that forces a resting account', () => {
  beforeEach(() => tempHome());

  it('shows where dispatch would move it', () => {
    writeConfig([account({ id: 'a' }), account({ id: 'b' })]);
    saveHealth({ a: { state: 'cooling', until: Date.now() + 3600_000, reason: 'rate limit' } });
    const engine = new Engine();
    const moved = engine.previewTask(task({ use: 'a' }));
    expect(moved.candidates[0]!.accountId).toBe('b');
    expect(moved.candidates[0]!.why[0]).toBe('a cannot take it now, so dispatch moves it here');
    // the forced account is explained once, by its real reason
    expect(moved.rejected.filter((r) => r.accountId === 'a').map((r) => r.reason)).toEqual([expect.stringMatching(/^cooling until/)]);
    // strict keeps it on the account it named
    expect(engine.previewTask(task({ use: 'a', strict: true })).candidates).toEqual([]);
  });
});
