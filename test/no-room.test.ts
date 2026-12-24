import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { minuteLimitKey } from '../src/router.js';
import { saveHealth, setSecret } from '../src/store.js';
import type { Account, TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A model that thinks until its limit and writes nothing got the same request again on every other account, with the
// same limit, and an escalating task failed without asking the stronger model.

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
  // without a key an account counts as signed out; a paid model on this computer would count as free
  setSecret('strong', 'sk-test-123456789012345');
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const skills = (n: number) => ({ coding: n, reasoning: n, writing: n, longContext: n, speed: 5, vision: 0 });
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 'draft', type: 'writing', prompt: 'write it', ...over });
const paid = (id: string) => ({ ...makeModel(id, { skills: skills(9) }), inputPrice: 20, outputPrice: 60 });
const free = (id: string) => makeModel(id, { skills: skills(8) });

/** A provider whose models write nothing when `empty` says so, and what each request asked for. */
async function provider(empty: (model: string, tokens: number) => boolean, over: Partial<Account> = {}) {
  const p = await mockProvider((c) => {
    const reply = chatReply('"the whole text"');
    const none = empty(c.body.model, c.body.max_tokens);
    if (over.driver === 'anthropic') return { json: { content: [{ type: 'text', text: none ? '' : 'the whole text' }], stop_reason: none ? 'max_tokens' : 'end_turn', usage: {} } };
    if (none) Object.assign(reply.choices[0]!, { message: { role: 'assistant', content: '' }, finish_reason: 'length' });
    return { json: reply };
  });
  cleanups.push(p.close);
  return { baseUrl: over.driver === 'anthropic' ? p.root : p.url, asked: () => p.calls.map((c) => `${c.body.model} ${c.body.max_tokens}`) };
}
const run = async (t: TaskSpec) => {
  const engine = new Engine();
  const [job] = engine.dispatch([t]);
  const [done] = await engine.wait([job!.id], 20);
  return { engine, done: done! };
};

describe('an answer that used up its room before it began', () => {
  it('rests no account, so that its other model takes the work of several jobs at once', async () => {
    const p = await provider((m) => m === 'thinks');
    writeConfig([account({ id: 'a', baseUrl: p.baseUrl, local: true, models: [makeModel('thinks', { skills: skills(9) }), makeModel('plain', { skills: skills(6) })] })]);
    const engine = new Engine();
    const jobs = engine.dispatch([task({ size: 'small' }), task({ size: 'small' })]);
    const done = await engine.wait(jobs.map((j) => j.id), 20);
    expect(done.map((j) => [j.status, j.model])).toEqual([['done', 'plain'], ['done', 'plain']]);
    expect(engine.pool()[0]!.state).toBe('ready');
  }, 30_000);

  it('sends an escalating task to the stronger model at once, with more room', async () => {
    const cheap = await provider(() => true);
    const strong = await provider(() => false);
    const local = { local: true, baseUrl: cheap.baseUrl };
    writeConfig([...['a', 'b', 'c'].map((id) => account({ id, ...local, models: [free(`m-${id}`)] })), account({ id: 'strong', baseUrl: strong.baseUrl, apiKey: 'secret', models: [paid('big')] })]);
    const { done } = await run(task({ escalate: true, outputSchema: { type: 'string' } }));
    expect(done.accountId).toBe('strong');
    expect(cheap.asked()).toHaveLength(1);
    expect(strong.asked()).toEqual(['big 32000']);
  }, 30_000);

  it('does so when the stronger model is on the same account', async () => {
    const p = await provider((m) => m === 'small');
    writeConfig([account({ id: 'strong', baseUrl: p.baseUrl, apiKey: 'secret', models: [free('small'), paid('big')] })]);
    const { done } = await run(task({ escalate: true, outputSchema: { type: 'string' } }));
    expect(p.asked()).toEqual(['small 16000', 'big 32000']);
    expect(done).toMatchObject({ status: 'done', model: 'big' });
  }, 30_000);

  it('gives the model more room once, without pausing it, then leaves it', async () => {
    const p = await provider((_m, tokens) => tokens <= 16000);
    writeConfig([account({ id: 'one', baseUrl: p.baseUrl, local: true, models: [free('small')] })]);
    const { engine, done } = await run(task());
    expect(p.asked()).toEqual(['small 16000', 'small 32000']);
    expect(done.status).toBe('done');
    expect(engine.pool()[0]).toMatchObject({ state: 'ready', pausedModels: [] });

    const never = await provider(() => true);
    const other = await provider(() => false);
    writeConfig([account({ id: 'x', baseUrl: never.baseUrl, local: true, priority: 5, models: [free('x1')] }), account({ id: 'y', baseUrl: other.baseUrl, local: true, models: [makeModel('y1', { skills: skills(7) })] })]);
    const second = await run(task());
    expect(never.asked()).toEqual(['x1 16000', 'x1 32000']);
    expect(second.done.accountId).toBe('y');
    const large = await run(task({ size: 'large' }));
    expect(never.asked()).toHaveLength(3);
    expect(large.done.accountId).toBe('y');
  }, 30_000);

  it('does not send the same request again when the account cannot give more room', async () => {
    const p = await provider(() => true);
    writeConfig([account({ id: 'one', baseUrl: p.baseUrl, local: true, models: [free('small')] })]);
    saveHealth({ [minuteLimitKey('one', 'small')]: { state: 'ready', minuteTokens: 9000, minuteOutputOnly: true, until: Date.now() + 3600_000 } });
    const { done } = await run(task());
    expect(done.status).toBe('failed');
    expect(p.asked()).toHaveLength(1);
  }, 30_000);

  it('stops after three attempts, and says what happened', async () => {
    const p = await provider(() => true);
    writeConfig(['a', 'b', 'c', 'd'].map((id) => account({ id, baseUrl: p.baseUrl, local: true, models: [free(`m-${id}`)] })));
    const { done } = await run(task());
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/whole answer allowance/);
    expect(p.asked()).toHaveLength(3);
  }, 30_000);

  it('is known from the Messages format too, where it once paused the model as a provider error', async () => {
    const p = await provider((_m, tokens) => tokens <= 16000, { driver: 'anthropic' });
    writeConfig([account({ id: 'one', baseUrl: p.baseUrl, driver: 'anthropic', apiKey: 'secret', models: [free('small')] })]);
    setSecret('one', 'sk-test-123456789012345');
    const { done } = await run(task());
    expect(done.status).toBe('done');
    expect(p.asked()).toEqual(['small 16000', 'small 32000']);
  }, 30_000);
});
