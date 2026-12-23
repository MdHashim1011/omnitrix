import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { route } from '../src/router.js';
import { makeModel } from '../src/models.js';
import { setSecret } from '../src/store.js';
import type { Skills, TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig, type MockCall } from './helpers.js';

// What a task sends to its own worker is the caller's choice. A check and a follow-up send the same text on to
// another account, so they are held to the computer when the task was, and a check hides the keys it repeats.

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
  for (const id of ['cloud', 'c']) setSecret(id, 'sk-test-123456789012345');
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const all = (n: number): Skills => ({ coding: n, reasoning: n, writing: n, longContext: n, vision: n, speed: n });
const asked = (c: MockCall) => JSON.stringify(c.body.messages);
const isCheck = (c: MockCall) => asked(c).includes("Check whether a worker's result");
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 'w', type: 'writing', prompt: 'write it', check: true, acceptance: 'a list', ...over });

async function provider(reply: (c: MockCall, n: number) => { status?: number; json: unknown } = (c) => ({ json: chatReply(isCheck(c) ? 'PASS\nfine' : 'an answer') })) {
  const p = await mockProvider(reply);
  cleanups.push(p.close);
  return p;
}
const home = (id: string, baseUrl = 'http://127.0.0.1:1/v1') => account({ id, local: true, baseUrl, models: [makeModel(`${id}-m`, { skills: all(8) })] });
const cloud = (baseUrl = 'http://127.0.0.1:1/v1') => account({ id: 'cloud', baseUrl, apiKey: 'secret', models: [makeModel('big', { skills: all(9) })] });

describe('a check of a task held to this computer', () => {
  it('is refused when only a cloud account could do it', () => {
    writeConfig([home('l1'), cloud()]);
    const engine = new Engine();
    expect(() => engine.dispatch([task({ route: 'local' })])).toThrow(/check needs/);
    // the same task without the route may be checked there
    expect(engine.dispatch([task()])).toHaveLength(1);
  });

  it('goes to another local account, not to a stronger cloud one', async () => {
    const [l1, l2, api] = [await provider(), await provider(), await provider()];
    writeConfig([home('l1', l1.url), home('l2', l2.url), cloud(api.url)]);
    const engine = new Engine();
    const [job] = engine.dispatch([task({ route: 'local' })]);
    const [done] = await engine.wait([job!.id], 15);
    expect(done!.check).toMatchObject({ status: 'pass' });
    expect(done!.check!.by).toMatch(/^l[12]\//);
    expect(api.calls).toHaveLength(0);
  }, 30_000);

  it('holds for a route of the user that names only local accounts', async () => {
    const [l1, l2, api] = [await provider(), await provider(), await provider()];
    writeConfig([home('l1', l1.url), home('l2', l2.url), cloud(api.url)], { routes: { desk: { description: 'here', use: ['l1'] }, both: { description: 'any', use: ['l1', 'cloud'] } } } as any);
    const engine = new Engine();
    const [job] = engine.dispatch([task({ route: 'desk' })]);
    expect((await engine.wait([job!.id], 15))[0]!.check).toMatchObject({ status: 'pass', by: 'l2/l2-m' });
    const [next] = engine.dispatch([task({ check: undefined, followUpOf: job!.id })]);
    expect(engine.getJob(next!.id)!.task.route).toBe('local');
    expect((await engine.wait([next!.id], 15))[0]!.status).toBe('done');
    expect(api.calls).toHaveLength(0);
    // a route that also names a cloud account keeps nothing here
    writeConfig([home('l1'), cloud()], { routes: { both: { description: 'any', use: ['l1', 'cloud'] }, desk: { description: 'here', use: ['l1'] } } } as any);
    expect(new Engine().dispatch([task({ route: 'both', use: 'l1', strict: true })])).toHaveLength(1);
    expect(() => new Engine().dispatch([task({ route: 'desk' })])).toThrow(/check needs/);
    // nor does one whose account is at another address, or offers a model that runs in the cloud
    const routes = { away: { description: 'far', use: ['far'] }, mixed: { description: 'mixed', use: ['oll'] }, own: { description: 'own', use: ['oll/small'] } };
    const oll = account({ id: 'oll', local: true, models: ['small', 'huge:cloud'].map((m) => makeModel(m, { skills: all(8) })) });
    writeConfig([account({ id: 'far', local: true, baseUrl: 'http://192.0.2.1:1/v1', models: [makeModel('m', { skills: all(8) })] }), cloud()], { routes } as any);
    expect(new Engine().dispatch([task({ route: 'away' })])).toHaveLength(1);
    writeConfig([oll, cloud()], { routes } as any);
    expect(new Engine().dispatch([task({ route: 'mixed' })])).toHaveLength(1);
    expect(() => new Engine().dispatch([task({ route: 'own' })])).toThrow(/check needs/);
  }, 30_000);

  it('holds for a local route of the user with a name of its own, and is unavailable once that route is gone', async () => {
    const [l1, l2, api] = [await provider(), await provider(), await provider()];
    const accounts = [home('l1', l1.url), home('l2', l2.url), cloud(api.url)];
    writeConfig(accounts, { routes: { desk: { description: 'here', local: true } } } as any);
    const engine = new Engine();
    const [job] = engine.dispatch([task({ route: 'desk' })]);
    expect((await engine.wait([job!.id], 15))[0]!.check).toMatchObject({ status: 'pass' });

    const gone = await mockProvider(() => ({ json: chatReply('an answer'), delayMs: 1500 }));
    cleanups.push(gone.close);
    writeConfig([home('l1', gone.url), home('l2', gone.url), cloud(api.url)], { routes: { desk: { description: 'here', local: true } } } as any);
    const later = new Engine();
    const [second] = later.dispatch([task({ route: 'desk' })]);
    while (!gone.calls.length) await new Promise((r) => setTimeout(r, 20));
    writeConfig([home('l1', gone.url), home('l2', gone.url), cloud(api.url)]);
    expect((await later.wait([second!.id], 20))[0]!.check).toMatchObject({ status: 'unavailable' });
    expect(api.calls).toHaveLength(0);
  }, 60_000);
});

it('lets the cloud check an escalating task whose cheap route is local, since it goes there when it fails', () => {
  const routes = { cheap: { description: 'here', local: true } };
  writeConfig([home('l1'), cloud()], { routes } as any);
  expect(new Engine().dispatch([task({ escalate: true })])).toHaveLength(1);
});

describe('a follow-up of a task held to this computer', () => {
  /** A local job that is done, whose server then fails, beside a cloud account that works. */
  async function finished() {
    let broken = false;
    const l1 = await provider(() => (broken ? { status: 500, json: { error: { message: 'crashed' } } } : { json: chatReply('the private answer') }));
    const api = await provider();
    writeConfig([home('l1', l1.url), cloud(api.url)]);
    const engine = new Engine();
    const [first] = engine.dispatch([task({ check: undefined, route: 'local' })]);
    expect((await engine.wait([first!.id], 15))[0]!.status).toBe('done');
    broken = true;
    return { engine, first: first!, api };
  }
  const follow = (id: string, over: Partial<TaskSpec> = {}) => task({ title: 'f', check: undefined, prompt: 'and then?', followUpOf: id, ...over });

  it('does not take the earlier answer to a cloud account when its model fails', async () => {
    const { engine, first, api } = await finished();
    const [next] = engine.dispatch([follow(first.id)]);
    await engine.wait([next!.id], 4);
    expect(api.calls).toHaveLength(0);
    expect(engine.getJob(next!.id)!.task.route).toBe('local');
  }, 30_000);

  it('stays here also when it names another route or a cloud account', async () => {
    const { engine, first, api } = await finished();
    const jobs = engine.dispatch([follow(first.id, { route: 'deep' }), follow(first.id, { use: 'cloud' })]);
    await engine.wait(jobs.map((j) => j.id), 4);
    expect(api.calls).toHaveLength(0);
  }, 30_000);

  it('does not leave when it asks for web pages, which only a cloud account can open', async () => {
    const { engine, first, api } = await finished();
    const [next] = engine.dispatch([follow(first.id, { web: true })]);
    await engine.wait([next!.id], 4);
    expect(api.calls).toHaveLength(0);
    const sent = engine.getJob(next!.id)!.task;
    expect(sent).toMatchObject({ route: 'local', web: true });
    const codex = account({ id: 'codex', provider: 'codex', driver: 'cli', baseUrl: undefined, models: [makeModel('m')] });
    const ctx = { config: { ...engine.config(), accounts: [codex] }, health: {}, usage: {}, running: {}, stats: {} };
    expect(route({ ...sent, use: undefined }, ctx).candidates).toEqual([]);
    // it is the route that keeps it here: without it, the same task would go
    expect(route({ ...sent, use: undefined, route: undefined }, ctx).candidates).toHaveLength(1);
  }, 30_000);
});

describe('what a check repeats', () => {
  it('has no keys from the prompt or the acceptance line', async () => {
    const inPrompt = `sk-ant-api03-${'a1B2'.repeat(24)}`;
    const inLine = `sk-ant-api03-${'c3D4'.repeat(24)}`;
    const worker = await provider();
    const checker = await provider();
    writeConfig([home('w', worker.url), account({ id: 'c', baseUrl: checker.url, apiKey: 'secret', models: [makeModel('m2', { skills: all(8) })] })]);
    const engine = new Engine();
    // near the point where the instructions are cut, so a key cut first would not be recognised
    const [job] = engine.dispatch([task({ use: 'w', title: `t ${inPrompt}`, prompt: `${'x '.repeat(1996)}${inPrompt}`, acceptance: `works with ${inLine}` })]);
    expect((await engine.wait([job!.id], 15))[0]!.check).toMatchObject({ status: 'pass' });
    const sent = checker.calls.map(asked).join('\n');
    expect(sent).toContain('works with');
    expect(sent).not.toContain('sk-ant');
    expect(sent).not.toContain(inLine);
    expect(engine.getJob(engine.getJob(job!.id)!.check!.jobId!)!.task.title).not.toContain('a1B2a1B2');
  }, 30_000);
});
