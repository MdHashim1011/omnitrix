import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLI_TOOLS } from '../src/drivers/cli.js';
import { advisorFor, Engine } from '../src/engine.js';
import { describeAccount } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { route, routeList, subscriptionClaude, type RouteContext } from '../src/router.js';
import { defaultSettings, loadConfig, saveHealth } from '../src/store.js';
import type { Account, Config, TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

const cliJs = path.resolve(__dirname, '..', 'dist', 'cli.js');
const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function ctx(accounts: Account[], over: Partial<RouteContext> = {}): RouteContext {
  return { config: { version: 1, accounts, settings: { ...defaultSettings } as Config['settings'] }, health: {}, usage: {}, running: {}, stats: {}, ...over };
}
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 't', type: 'review', prompt: 'p', privacy: 'public', ...over });
const claude = (over: Partial<Account> = {}) => account({ id: 'cc', provider: 'claude-code', driver: 'cli', baseUrl: undefined, concurrency: 1, models: [makeModel('sonnet'), makeModel('haiku')], ...over });
const weak = (over: Partial<Account> = {}) => account({ id: 'free', apiKey: 'env:OMNITRIX_FAKE_KEY', models: [makeModel('llama3.2:3b')], ...over });
process.env.OMNITRIX_FAKE_KEY = 'fake-key';

describe('the Claude subscription account in the router', () => {
  it('ranks after every other account, even a much weaker or pinned-out one, and says why', () => {
    const { candidates } = route(task(), ctx([claude({ priority: 0 }), weak({ priority: 1 })]));
    expect(candidates.map((c) => c.accountId)).toEqual(['free', 'cc', 'cc']);
    expect(candidates.find((c) => c.accountId === 'free')!.lastResort).toBeUndefined();
    const last = candidates.filter((c) => c.accountId === 'cc');
    expect(last.every((c) => c.lastResort)).toBe(true);
    expect(last[0]!.why.join(' ')).toMatch(/same Claude plan limit/);
    // its rank is below every other one too, so no job ever waits for it as the stronger account
    expect(Math.max(...last.map((c) => c.rank))).toBeLessThan(candidates[0]!.rank);
    // its strength is still its own, for comparing copies and checks
    expect(last[0]!.strength).toBeGreaterThan(candidates[0]!.strength);
  });

  it('stays last with any priority number, and leaves last place when a route of the user\'s own named claude asks for it', () => {
    const { candidates } = route(task(), ctx([claude(), weak({ priority: 5_000_000 })]));
    expect(candidates[0]!.accountId).toBe('free');
    const settings = { ...defaultSettings, routes: { claude: { description: 'mine', use: ['cc', 'free'] } } } as Config['settings'];
    const mine = route(task({ route: 'claude' }), { ...ctx([claude(), weak()]), config: { version: 1, accounts: [claude(), weak()], settings } });
    expect(mine.candidates[0]!.accountId).toBe('cc');
    expect(mine.candidates.some((c) => c.lastResort)).toBe(false);
  });

  it('stays last when pinned, since only "use" or the claude route asks for it', () => {
    const settings = { ...defaultSettings, pins: { review: ['cc'] } } as Config['settings'];
    const c = { ...ctx([claude(), weak()]), config: { version: 1 as const, accounts: [claude(), weak()], settings } };
    expect(route(task(), c).candidates[0]!.accountId).toBe('free');
  });

  it('is ranked like any other account when it drives a coding plan through a base URL', () => {
    const glm = claude({ id: 'glm', baseUrl: 'https://api.z.ai/api/anthropic', models: [makeModel('glm-5.3')] });
    expect(subscriptionClaude(glm)).toBe(false);
    const { candidates } = route(task(), ctx([weak(), glm]));
    expect(candidates[0]!.accountId).toBe('glm');
    expect(candidates.some((c) => c.lastResort)).toBe(false);
  });

  it('takes the task directly when the task names it with use', () => {
    const { candidates } = route(task({ use: 'cc/sonnet' }), ctx([weak(), claude()]));
    expect(candidates.map((c) => [c.accountId, c.model, !!c.lastResort])).toEqual([['cc', 'sonnet', false]]);
    expect(candidates[0]!.score).toBeGreaterThan(0);
  });

  it('is the only account on the route "claude", which pool_status lists', () => {
    const glm = claude({ id: 'glm', baseUrl: 'https://api.z.ai/api/anthropic', models: [makeModel('glm-5.3')] });
    const { candidates, rejected } = route(task({ route: 'claude' }), ctx([weak(), glm, claude()]));
    expect(new Set(candidates.map((c) => c.accountId))).toEqual(new Set(['cc']));
    expect(candidates.some((c) => c.lastResort)).toBe(false);
    expect(rejected.filter((r) => r.reason.includes('Claude subscription account only')).map((r) => r.accountId).sort()).toEqual(['free', 'glm']);
    expect(routeList(defaultSettings as Config['settings']).map((r) => r.name)).toContain('claude');
  });
});

describe('the advisor', () => {
  it('is passed to Claude Code only for review and reasoning tasks on a subscription account', () => {
    const cc = claude({ advisor: 'opus' });
    expect(advisorFor(task({ type: 'review' }), cc)).toBe('opus');
    expect(advisorFor(task({ type: 'reasoning' }), cc)).toBe('opus');
    for (const type of ['code', 'code_snippet', 'bulk', 'writing', 'long_context', 'vision'] as const) expect(advisorFor(task({ type }), cc), type).toBeUndefined();
    expect(advisorFor(task(), claude())).toBeUndefined();
    expect(advisorFor(task(), claude({ advisor: 'opus', baseUrl: 'https://api.z.ai/api/anthropic' }))).toBeUndefined();
  });

  it('becomes the --advisor flag of claude -p, after the model', () => {
    const a = CLI_TOOLS.claude!.args({ model: 'sonnet', edit: false, cwd: '/w', outFile: '/o', advisor: 'opus' });
    expect(a.slice(-4)).toEqual(['--model', 'sonnet', '--advisor', 'opus']);
    expect(CLI_TOOLS.claude!.args({ model: 'sonnet', edit: false, cwd: '/w', outFile: '/o' })).not.toContain('--advisor');
  });

  it('refuses at the driver an advisor value that could read as an option, even from a hand-edited config', async () => {
    const { runCli } = await import('../src/drivers/cli.js');
    await expect(runCli({ account: claude({ advisor: '--help' }), model: 'sonnet', prompt: 'p', timeoutMs: 1000, advisor: '--help' }, false)).rejects.toThrow(/unsafe advisor model name/);
  });
});

describe('the Claude subscription account in the queue', () => {
  /** A fake claude that writes down its arguments for each run and answers as claude -p --output-format json does. */
  function fakeClaude(): string {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-'));
    const record = path.join(bin, 'runs.jsonl');
    const script = path.join(bin, 'fake-claude.js');
    fs.writeFileSync(script, `const fs=require('fs');let stdin='';
process.stdin.on('data',d=>stdin+=d);process.stdin.on('end',()=>{
  fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify([...process.argv.slice(2),'advisor-off='+(process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL||'')])+'\\n');
  console.log(JSON.stringify({type:'result',is_error:false,result:'claude answer',usage:{input_tokens:3,output_tokens:2}}));
});`);
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
    else fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = bin + path.delimiter + oldPath;
    cleanups.push(() => {
      process.env.PATH = oldPath;
      fs.rmSync(bin, { recursive: true, force: true });
    });
    return record;
  }
  const runs = (record: string): string[][] => (fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

  it('gets no job while another account could take it, even when that account is busy', async () => {
    const record = fakeClaude();
    const api = await mockProvider(() => ({ json: chatReply('api answer'), delayMs: 400 }));
    cleanups.push(api.close);
    writeConfig([claude({ profileDir: path.join(home, 'profiles', 'cc') }), weak({ baseUrl: api.url, concurrency: 1 })]);
    const engine = new Engine();
    // bulk work goes to any free account, so without the rule the second job would take the free Claude seat
    const jobs = engine.dispatch([1, 2, 3].map((n) => ({ title: `bulk ${n}`, type: 'bulk' as const, prompt: 'p', privacy: 'public' as const })));
    const done = await engine.wait(jobs.map((j) => j.id), 20);
    expect(done.map((j) => [j.status, j.accountId])).toEqual([['done', 'free'], ['done', 'free'], ['done', 'free']]);
    expect(runs(record)).toEqual([]);
  }, 30_000);

  it('waits for another account that rests a short while, rather than spend the Claude limit', async () => {
    const record = fakeClaude();
    const api = await mockProvider(() => ({ json: chatReply('api answer') }));
    cleanups.push(api.close);
    writeConfig([claude({ profileDir: path.join(home, 'profiles', 'cc') }), weak({ baseUrl: api.url })]);
    saveHealth({ free: { state: 'cooling', until: Date.now() + 2500, reason: 'rate limited' } });
    const engine = new Engine();
    const [job] = engine.dispatch([task({ type: 'writing' })]);
    // other jobs stop waiting for rests five minutes after they were made; this wait has no such limit
    job!.createdAt -= 10 * 60_000;
    const [done] = await engine.wait([job!.id], 20);
    expect([done!.status, done!.accountId]).toEqual(['done', 'free']);
    expect(runs(record)).toEqual([]);
  }, 30_000);

  it('gets no retry or escalation while the same model on another account can take it', async () => {
    const record = fakeClaude();
    const api = await mockProvider(() => ({ json: chatReply('not json') }));
    cleanups.push(api.close);
    const cc = claude({ profileDir: path.join(home, 'profiles', 'cc') });
    writeConfig([cc, weak({ id: 'one', baseUrl: api.url }), weak({ id: 'two', baseUrl: api.url })]);
    const engine = new Engine();
    const retried = async () => {
      const [first] = engine.dispatch([task({ use: 'one' })]);
      await engine.wait([first!.id], 20);
      const [again] = await engine.wait([engine.retry(first!.id, 'wrong')!.id], 20);
      return again!.accountId;
    };
    expect(await retried()).toBe('two');
    // a Claude account that is back in a moment is no reason to wait for it either
    saveHealth({ cc: { state: 'cooling', until: Date.now() + 60_000, reason: 'overloaded' } });
    expect(await retried()).toBe('two');
    saveHealth({ cc: { state: 'ready' } });
    const [cheap] = engine.dispatch([task({ escalate: true, outputSchema: { type: 'object' }, minFit: 0.1 })]);
    await engine.wait([cheap!.id], 20);
    const [strong] = await engine.wait([engine.getJob(cheap!.id)!.escalatedTo!], 20);
    expect([engine.getJob(cheap!.id)!.accountId, strong!.accountId].sort()).toEqual(['one', 'two']);
    expect(runs(record)).toEqual([]);
    // with no other account left, it takes the retry
    writeConfig([cc, weak({ id: 'one', baseUrl: api.url })]);
    expect(await retried()).toBe('cc');
  }, 60_000);

  it('goes back to the same model elsewhere when the other model turns out not to work', async () => {
    const record = fakeClaude();
    const api = await mockProvider(() => ({ json: chatReply('ok') }));
    const down = await mockProvider(() => ({ status: 503, json: { error: { message: 'down' } } }));
    cleanups.push(api.close, down.close);
    const cc = claude({ profileDir: path.join(home, 'profiles', 'cc') });
    const same = [weak({ id: 'one', baseUrl: api.url }), weak({ id: 'two', baseUrl: api.url })];
    const other = (id: string, over: Partial<Account>) => weak({ id, models: [makeModel(`model-of-${id}`)], ...over });
    const retried = async (accounts: Account[]) => {
      saveHealth(Object.fromEntries(accounts.map((a) => [a.id, { state: 'ready' as const }])));
      writeConfig(accounts);
      const engine = new Engine();
      const [first] = engine.dispatch([task({ use: 'one' })]);
      await engine.wait([first!.id], 20);
      const [again] = await engine.wait([engine.retry(first!.id, 'wrong')!.id], 15);
      if (again!.status === 'queued') engine.cancel(again!.id);
      return again!.attempts.map((a) => a.accountId);
    };
    // no key is set for it
    expect(await retried([...same, other('keyless', { baseUrl: api.url, apiKey: 'env:OMNITRIX_NO_SUCH_KEY' })])).toEqual(['keyless', 'two']);
    // its API is down, so it only rests for a while
    expect(await retried([...same, other('down', { baseUrl: down.url })])).toEqual(['down', 'two']);
    // the user's own Claude limit still comes last
    expect(await retried([cc, ...same, other('broken', { baseUrl: down.url })])).toEqual(['broken', 'two']);
    expect(runs(record)).toEqual([]);
  }, 90_000);

  it('tries each account once when a retry is too long for all of them', async () => {
    let long = false;
    const api = await mockProvider(() => (long ? { status: 400, json: { error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' } } } : { json: chatReply('ok') }));
    cleanups.push(api.close);
    writeConfig([weak({ id: 'one', baseUrl: api.url }), weak({ id: 'two', baseUrl: api.url }), weak({ id: 'other', baseUrl: api.url, models: [makeModel('another')] })]);
    const engine = new Engine();
    const [first] = engine.dispatch([task({ use: 'one' })]);
    await engine.wait([first!.id], 20);
    long = true;
    const [again] = await engine.wait([engine.retry(first!.id, 'wrong')!.id], 20);
    expect([again!.status, again!.attempts.map((a) => a.accountId)]).toEqual(['failed', ['other', 'two']]);
  }, 60_000);

  it('sends a second retry to the account that has not tried yet', async () => {
    const api = await mockProvider(() => ({ json: chatReply('ok') }));
    cleanups.push(api.close);
    writeConfig([weak({ id: 'one', baseUrl: api.url }), weak({ id: 'two', baseUrl: api.url }), weak({ id: 'other', baseUrl: api.url, models: [makeModel('another')] })]);
    const engine = new Engine();
    const [first] = engine.dispatch([task({ use: 'one' })]);
    await engine.wait([first!.id], 20);
    const [second] = await engine.wait([engine.retry(first!.id, 'wrong')!.id], 20);
    const [third] = await engine.wait([engine.retry(second!.id, 'wrong too')!.id], 20);
    expect([second, third].map((j) => [j!.status, j!.accountId])).toEqual([['done', 'other'], ['done', 'two']]);
    // every account has given an answer that was rejected, so there is none left
    const [fourth] = await engine.wait([engine.retry(third!.id, 'still wrong')!.id], 20);
    expect(fourth).toMatchObject({ status: 'failed', attempts: [] });
  }, 60_000);

  it('never sends a retry to a model that the task itself avoids', async () => {
    const api = await mockProvider(() => ({ json: chatReply('ok') }));
    cleanups.push(api.close);
    const two = weak({ id: 'two', baseUrl: api.url });
    writeConfig([weak({ id: 'one', baseUrl: api.url }), two, weak({ id: 'nokey', baseUrl: api.url, models: [makeModel('another')], apiKey: 'env:OMNITRIX_NO_SUCH_KEY' })]);
    const engine = new Engine();
    const [first] = engine.dispatch([task({ use: 'one', avoid: [`two/${two.models[0]!.id}`] })]);
    await engine.wait([first!.id], 20);
    const [again] = await engine.wait([engine.retry(first!.id, 'wrong')!.id], 20);
    expect([again!.status, again!.attempts.map((a) => a.accountId)]).toEqual(['failed', ['nokey']]);
  }, 60_000);

  it('gives a retry another model when only Claude accounts are left', async () => {
    const record = fakeClaude();
    writeConfig([claude({ id: 'c1', profileDir: path.join(home, 'profiles', 'c1') }), claude({ id: 'c2', profileDir: path.join(home, 'profiles', 'c2'), models: [makeModel('sonnet')] })]);
    const engine = new Engine();
    const [first] = engine.dispatch([task({ use: 'c1/sonnet' })]);
    await engine.wait([first!.id], 20);
    const [again] = await engine.wait([engine.retry(first!.id, 'wrong')!.id], 20);
    expect([again!.status, again!.accountId, again!.model]).toEqual(['done', 'c1', 'haiku']);
    expect(runs(record)).toHaveLength(2);
  }, 60_000);

  it('takes the job when no other account can, with the advisor on reviews only', async () => {
    const record = fakeClaude();
    writeConfig([claude({ profileDir: path.join(home, 'profiles', 'cc'), advisor: 'opus' }), weak()]);
    // resting far longer than a job waits for a rest; a Claude model that rests a short while is no reason to
    // wait, since the Claude account can take the job now with its other model
    saveHealth({ free: { state: 'cooling', until: Date.now() + 60 * 60_000, reason: 'rate limited' }, 'cc/haiku': { state: 'cooling', until: Date.now() + 15_000, reason: 'overloaded' } });
    const engine = new Engine();
    const [review] = engine.dispatch([task({ title: 'review' })]);
    const [r] = await engine.wait([review!.id], 20);
    expect(r!.attempts[0]!.startedAt - r!.createdAt).toBeLessThan(5000);
    const [writing] = engine.dispatch([task({ title: 'writing', type: 'writing' })]);
    const [w] = await engine.wait([writing!.id], 20);
    expect([r!.status, r!.accountId, w!.status, w!.accountId]).toEqual(['done', 'cc', 'done', 'cc']);
    const [first, second] = runs(record);
    expect(first).toEqual(expect.arrayContaining(['-p', '--advisor', 'opus', 'advisor-off=']));
    expect(second).toContain('-p');
    expect(second).not.toContain('--advisor');
    // an advisor saved in the profile's own settings must not run where omnitrix passed none
    expect(second).toContain('advisor-off=1');
  }, 30_000);

  it('makes a copy only when the other accounts have no model left to offer', () => {
    fakeClaude();
    writeConfig([claude({ models: [makeModel('opus')] }), weak({ models: [makeModel('llama3.2:3b'), makeModel('qwen2.5:3b')] })]);
    const engine = new Engine();
    engine.close();
    const two = engine.dispatch([task({ copies: 2 })]);
    for (const j of two) engine.cancel(j.id);
    // each copy avoids the models picked for the others, so the picks are what the others avoid
    const picked = (jobs: typeof two) => jobs.map((j) => (j.task.avoid ?? [])).flat().sort();
    expect(picked(two)).toEqual(['free/llama3.2:3b', 'free/qwen2.5:3b']);
    const three = engine.dispatch([task({ copies: 3 })]);
    for (const j of three) engine.cancel(j.id);
    expect(new Set(picked(three))).toEqual(new Set(['free/llama3.2:3b', 'free/qwen2.5:3b', 'cc/opus']));
  });
});

describe('telling the user and Claude', () => {
  it('pool_status says the account uses the same Claude limit, how to turn it off, and its advisor', () => {
    writeConfig([claude({ advisor: 'opus' }), weak()]);
    const pool = new Engine().pool();
    const cc = pool.find((a) => a.id === 'cc')!;
    expect(cc).toMatchObject({ claudeLimit: true, advisor: 'opus' });
    expect(pool.find((a) => a.id === 'free')!.claudeLimit).toBeUndefined();
    const line = describeAccount(cc);
    expect(line).toMatch(/same Claude plan limit as you/);
    expect(line).toMatch(/omnitrix disable cc/);
    expect(line).toMatch(/advisor opus/);
  });

  it('omnitrix add warns about the shared limit and the terms, and set --advisor saves or clears the advisor', () => {
    const run = (...args: string[]) => spawnSync(process.execPath, [cliJs, ...args], { encoding: 'utf8', env: { ...process.env, OMNITRIX_HOME: home } });
    const added = run('add', 'claude-code', '--model', 'sonnet,haiku');
    expect(added.status, added.stderr).toBe(0);
    expect(added.stdout).toMatch(/same 5-hour and weekly limits/);
    expect(added.stdout).toMatch(/not free/);
    expect(added.stdout).toMatch(/Consumer Terms/);
    expect(added.stdout).toMatch(/omnitrix disable claude-code/);
    // nothing about one model spending the limit more slowly, which Anthropic does not document
    expect(added.stdout).not.toMatch(/slower|cheaper|less of/i);
    expect(loadConfig().accounts[0]!.models.map((m) => m.id)).toEqual(['sonnet', 'haiku']);

    expect(run('set', 'claude-code', '--advisor', 'opus').status).toBe(0);
    expect(loadConfig().accounts[0]!.advisor).toBe('opus');
    const haiku = run('set', 'claude-code', '--advisor', 'haiku');
    expect(haiku.status).not.toBe(0);
    expect(haiku.stderr).toMatch(/Haiku cannot act as an advisor/);
    const bad = run('set', 'claude-code', '--advisor', 'opus; rm');
    expect(bad.status).not.toBe(0);
    // a value that Claude Code would read as one of its own options
    expect(run('set', 'claude-code', '--advisor=--help').status).not.toBe(0);
    expect(loadConfig().accounts[0]!.advisor).toBe('opus');
    expect(run('set', 'claude-code', '--advisor', 'off').status).toBe(0);
    expect(loadConfig().accounts[0]!.advisor).toBeUndefined();

    // a coding plan through Claude Code gets neither the warning nor an advisor
    const plan = run('add', 'claude-code', '--id', 'glm', '--base-url', 'https://api.z.ai/api/anthropic', '--key-env', 'ZAI_TEST_KEY', '--model', 'glm-5.3');
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.stdout).not.toMatch(/Consumer Terms/);
    const refused = run('set', 'glm', '--advisor', 'opus');
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/not a Claude Code account on a Claude subscription/);
  }, 30_000);
});
