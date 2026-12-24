import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import type { TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig, type MockCall } from './helpers.js';

// What a job is judged and continued by can be gone by then: its route, its account or the file of its answer.

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const skills = (n: number) => ({ coding: n, reasoning: n, writing: n, longContext: n, speed: 5, vision: 0 });
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 'draft', type: 'writing', prompt: 'write it', ...over });
const asked = (c: MockCall) => c.body.messages.map((m: any) => m.content).join('\n') as string;
const isCheck = (c: MockCall) => asked(c).includes("Check whether a worker's result");
async function provider(text = 'an answer', delayMs = 0) {
  const p = await mockProvider((c) => (isCheck(c) ? { json: chatReply('PASS\nfine') } : { json: chatReply(text), delayMs }));
  cleanups.push(p.close);
  return p;
}

it('a retry on a route that was deleted fails in view, and works once the route is back', async () => {
  const [a, b] = [await provider(), await provider()];
  const accounts = [account({ id: 'a', baseUrl: a.url, local: true, models: [makeModel('m-a')] }), account({ id: 'b', baseUrl: b.url, local: true, models: [makeModel('m-b')] })];
  const routes = { mine: { description: 'm', use: ['a', 'b'] } };
  writeConfig(accounts, { routes } as any);
  const engine = new Engine();
  const [job] = engine.dispatch([task({ route: 'mine' })]);
  await engine.wait([job!.id], 10);
  writeConfig(accounts);
  const again = engine.retry(job!.id, 'wrong')!;
  expect(engine.getJob(again.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/route "mine" no longer exists/) });
  expect(() => engine.dispatch([task({ route: 'mine' })])).toThrow(/route "mine" is not known/);
  writeConfig(accounts, { routes } as any);
  const [done] = await engine.wait([engine.retry(job!.id, 'wrong')!.id], 10);
  expect(done!.status).toBe('done');
});

describe('an answer whose file is gone', () => {
  const long = `${'A'.repeat(3000)} THE-END`;

  it('is called incomplete in a follow-up', async () => {
    const p = await provider(long);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const [job] = engine.dispatch([task()]);
    const [done] = await engine.wait([job!.id], 10);
    const follow = async () => {
      const [next] = engine.dispatch([task({ prompt: 'which word is last?', followUpOf: job!.id })]);
      await engine.wait([next!.id], 10);
      return /## Your earlier answer.*/.exec(asked(p.calls.at(-1)!))![0];
    };
    expect(await follow()).toBe('## Your earlier answer');
    fs.rmSync(done!.outputFile!);
    expect(await follow()).toBe('## Your earlier answer (only its first 1500 characters; the rest is no longer saved)');
  }, 30_000);

  it('is called incomplete in a check', async () => {
    const [w, c] = [await provider(long), await provider()];
    writeConfig([account({ id: 'w', baseUrl: w.url, local: true, priority: 5, models: [makeModel('m-w')] }), account({ id: 'c', baseUrl: c.url, local: true, models: [makeModel('m-c')] })]);
    const engine = new Engine();
    const read = engine.readOutput.bind(engine);
    const [job] = engine.dispatch([task({ use: 'w', check: true, acceptance: 'has an end' })]);
    engine.readOutput = (id) => (id === job!.id ? undefined : read(id));
    const [done] = await engine.wait([job!.id], 10);
    expect(done!.check!.status).toBe('pass');
    expect(asked(c.calls.find(isCheck)!)).toContain('Only the first 1500 characters of the result are still saved');
  }, 30_000);
});

describe('a worker whose account is removed while it runs', () => {
  const check = task({ type: 'reasoning', use: 'w', check: true, acceptance: 'x' });

  it.each([['strong enough', 8.9, 'pass'], ['much weaker', 3, 'unavailable']] as const)('is not checked by itself under another id, and another account checks it when %s', async (_name, score, status) => {
    const [w, o] = [await provider('x', 1500), await provider()];
    const worker = account({ id: 'w', baseUrl: w.url, local: true, models: [makeModel('m-w', { skills: skills(9) })] });
    const other = (n: number) => account({ id: 'o', baseUrl: o.url, local: true, models: [makeModel('m-o', { skills: skills(n) })] });
    writeConfig([worker, other(8.9)]);
    const engine = new Engine();
    const [job] = engine.dispatch([check]);
    for (const end = Date.now() + 5000; !w.calls.length && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
    writeConfig([{ ...worker, id: 'w-again' }, other(score)]);
    const [done] = await engine.wait([job!.id], 15);
    expect(done!.check!.status).toBe(status);
    expect(w.calls.filter(isCheck)).toHaveLength(0);
    expect(o.calls.filter(isCheck)).toHaveLength(status === 'pass' ? 1 : 0);
  }, 30_000);
});
