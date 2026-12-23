import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { driftHint } from '../src/drift.js';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { files, loadHealth, saveHealth } from '../src/store.js';
import type { Job } from '../src/types.js';
import { readLedger } from '../src/usage.js';
import { account, chatReply, mockProvider, tempHome, writeConfig, type MockCall } from './helpers.js';

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
async function provider(reply: (c: MockCall, n: number) => { status?: number; headers?: Record<string, string>; json: unknown; delayMs?: number }) {
  const p = await mockProvider(reply);
  cleanups.push(p.close);
  return p;
}
const task = { title: 'w', type: 'writing' as const, prompt: 'p' };

describe('a request the provider rejects as invalid', () => {
  it('is recorded, so that doctor notices an API that changed', async () => {
    const p = await provider((_c, n) => (n === 1 ? { json: chatReply('ok') } : { status: 400, json: { error: { message: "unknown field 'messages'" } } }));
    writeConfig([account({ id: 'd', local: true, baseUrl: p.url })]);
    const engine = new Engine();
    for (let i = 0; i < 4; i++) {
      const [job] = engine.dispatch([task]);
      await engine.wait([job!.id], 10);
    }
    const records = readLedger(0);
    expect(records.filter((r) => r.errorKind === 'bad_request' && r.status === 400)).toHaveLength(3);
    expect(driftHint('d', records)).toMatch(/bad_request 400/);
  }, 40_000);

  it('is not recorded for a refusal that is about the prompt', async () => {
    const p = await provider(() => ({ status: 403, json: { error: { message: 'your input was flagged by moderation' } } }));
    writeConfig([account({ id: 'd', local: true, baseUrl: p.url })]);
    const engine = new Engine();
    const [job] = engine.dispatch([task]);
    expect((await engine.wait([job!.id], 10))[0]!.attempts.at(-1)!.errorKind).toBe('bad_request');
    expect(readLedger(0)).toHaveLength(0);
  }, 20_000);
});

describe('a job whose escalation is about to start', () => {
  /** A finished job of another process, as its record looks between the saved FAIL and the saved escalation. */
  function record(over: Partial<Job> = {}): string {
    const id = 'jescalate01';
    const now = Date.now();
    fs.mkdirSync(files.jobs(), { recursive: true });
    fs.writeFileSync(path.join(files.jobs(), `${id}.json`), JSON.stringify({
      id, status: 'done', task: { ...task, check: true, acceptance: 'x', escalate: true }, accountId: 'a', model: 'm', preview: 'draft',
      check: { status: 'fail', note: 'no', jobId: 'jcheck00001' }, attempts: [], createdAt: now, updatedAt: now, pid: process.ppid, ...over,
    }));
    return id;
  }
  const waited = async (id: string) => {
    const from = Date.now();
    await new Engine().wait([id], 20);
    return Date.now() - from;
  };

  it('is not finished yet', async () => {
    writeConfig([account({ id: 'a' })]);
    expect(await waited(record())).toBeGreaterThan(2000);
    expect(await waited(record({ check: undefined, structured: { status: 'invalid' } as any }))).toBeGreaterThan(2000);
    expect(await waited(record({ check: undefined, cut: true }))).toBeGreaterThan(2000);
    expect(await waited(record({ check: undefined, verify: { test: { command: 't', status: 'failed' } } as any }))).toBeGreaterThan(2000);
  }, 60_000);

  it('is finished when nothing is to follow, or when the escalation did not start in time', async () => {
    writeConfig([account({ id: 'a' })]);
    expect(await waited(record({ check: { status: 'pass', jobId: 'jcheck00001' } }))).toBeLessThan(1500);
    expect(await waited(record({ verdict: 'accepted' }))).toBeLessThan(1500);
    expect(await waited(record({ task: { ...task, check: true, acceptance: 'x' } }))).toBeLessThan(1500);
    expect(await waited(record({ updatedAt: Date.now() - 60_000 }))).toBeLessThan(1500);
    // a record saved by a computer whose clock was ahead does not hold it either
    expect(await waited(record({ updatedAt: Date.now() + 3600_000 }))).toBeLessThan(1500);
  }, 60_000);
});

it('keeps the last question of a long follow-up that was retried', async () => {
  const p = await provider(() => ({ json: chatReply('answer') }));
  writeConfig([account({ id: 'a', local: true, baseUrl: p.url, models: [makeModel('m1'), makeModel('m2')] })]);
  const engine = new Engine();
  const run = async (over: object) => {
    const [job] = engine.dispatch([{ ...task, ...over }]);
    expect((await engine.wait([job!.id], 10))[0]!.status).toBe('done');
    return job!;
  };
  const first = await run({ prompt: `start ${'x '.repeat(5000)}` });
  const second = await run({ prompt: 'WHICH COLOUR IS IT?', followUpOf: first.id });
  const again = engine.retry(second.id, 'wrong')!;
  expect((await engine.wait([again.id], 10))[0]!.status).toBe('done');
  const third = await run({ prompt: 'why?', followUpOf: again.id });
  expect(engine.getJob(third.id)!.task.prompt).toContain('WHICH COLOUR IS IT?');
}, 60_000);

it('does not send a rejected or failed task to the same model on another account', async () => {
  const p = await provider(() => ({ json: chatReply('not json') }));
  const strong = { coding: 9, reasoning: 9, writing: 9, longContext: 9, vision: 9, speed: 9 };
  const weak = { coding: 5, reasoning: 5, writing: 5, longContext: 5, vision: 5, speed: 5 };
  const api = (id: string, model: string, skills: typeof strong) => account({ id, local: true, baseUrl: p.url, models: [makeModel(model, { skills })] });
  writeConfig([api('a1', 'gpt-x', strong), api('a2', 'openai/GPT-x', strong), api('a3', 'other', weak)]);
  const engine = new Engine();
  const [first] = engine.dispatch([{ ...task, use: 'a1' }]);
  await engine.wait([first!.id], 10);
  const again = engine.retry(first!.id, 'wrong')!;
  expect((await engine.wait([again.id], 10))[0]!.accountId).toBe('a3');
  // when a1 or a2 made the failed cheap attempt, the stronger one goes to a3; a3 is too weak to be the first choice
  const [cheap] = engine.dispatch([{ ...task, escalate: true, outputSchema: { type: 'object' }, minFit: 0.1 }]);
  await engine.wait([cheap!.id], 10);
  const second = engine.getJob(engine.getJob(cheap!.id)!.escalatedTo!)!;
  expect([engine.getJob(cheap!.id)!.accountId, second.accountId].filter((id) => id === 'a3')).toHaveLength(1);
  // with no other model left, the same one on another account is better than none
  writeConfig([api('a1', 'gpt-x', strong), api('a2', 'openai/GPT-x', strong)]);
  const [only] = engine.dispatch([{ ...task, use: 'a1' }]);
  await engine.wait([only!.id], 10);
  expect((await engine.wait([engine.retry(only!.id, 'wrong')!.id], 10))[0]!.accountId).toBe('a2');
}, 40_000);

it('retries on the same model elsewhere when the other model cannot serve soon', async () => {
  const p = await provider(() => ({ json: chatReply('ok') }));
  const api = (id: string, model: string) => account({ id, local: true, baseUrl: p.url, models: [makeModel(model)] });
  writeConfig([api('a1', 'gpt-x'), api('a2', 'gpt-x'), api('a3', 'other')]);
  const retried = async (health: object) => {
    saveHealth({ a3: { at: Date.now(), ...health } } as any);
    const engine = new Engine();
    const [first] = engine.dispatch([{ ...task, use: 'a1' }]);
    expect((await engine.wait([first!.id], 10))[0]!.status).toBe('done');
    const again = engine.retry(first!.id, 'wrong')!;
    // cancelled when it waits, so that it does not outlive the test
    const [done] = await engine.wait([again.id], 2);
    if (done!.status === 'queued') engine.cancel(again.id);
    return { avoid: done!.task.avoid, by: done!.status === 'done' ? done!.accountId : undefined };
  };
  expect(await retried({ state: 'auth_error', reason: 'key refused' })).toMatchObject({ by: 'a2' });
  expect(await retried({ state: 'exhausted', until: Date.now() + 5 * 3600_000 })).toMatchObject({ by: 'a2' });
  // one that is back in a moment is waited for
  expect((await retried({ state: 'cooling', until: Date.now() + 60_000 })).avoid).toContain('a2/gpt-x');
}, 40_000);

it('does not say that every account rests once a job waits for a busy one', async () => {
  let release = false;
  const slow = await provider(() => ({ json: chatReply('ok'), delayMs: release ? 0 : 6000 }));
  const limited = await provider(() => ({ status: 429, headers: { 'retry-after': '3' }, json: { error: { message: 'rate limit' } } }));
  // one seat, which another job takes as soon as the rest ends
  writeConfig([account({ id: 'r', local: true, baseUrl: limited.url, concurrency: 1 })]);
  const engine = new Engine();
  const [job] = engine.dispatch([task]);
  const until = Date.now() + 8000;
  while (engine.getJob(job!.id)!.waitingUntil === undefined && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  expect(engine.getJob(job!.id)!.waitingUntil).toBeDefined();
  expect(loadHealth().r).toBeDefined();
  // a new account appears, and its only seat is taken before this job can have it
  writeConfig([account({ id: 'r', local: true, baseUrl: limited.url, concurrency: 1 }), account({ id: 's', local: true, baseUrl: slow.url, concurrency: 1, models: [makeModel('other')] })]);
  (engine as any).running.s = 1;
  (engine as any).pump();
  const waiting = engine.getJob(job!.id)!;
  expect(waiting.status).toBe('queued');
  expect(waiting.waitingFor).toMatch(/busy/);
  expect(waiting.waitingUntil).toBeUndefined();
  release = true;
  (engine as any).running.s = 0;
  expect((await engine.wait([job!.id], 15))[0]!.status).toBe('done');
}, 40_000);
