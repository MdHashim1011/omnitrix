import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canRun, score, benchTasks } from '../src/bench.js';
import { Engine } from '../src/engine.js';
import { buildServer, describeAccount } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { files, loadConfig, saveConfig, setSecret, writeJson } from '../src/store.js';
import { fingerprint } from '../src/team.js';
import type { UsageRecord } from '../src/types.js';
import { readLedger, recordUsage, summarize } from '../src/usage.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A figure that omnitrix prints counts what its label says, and no more.

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, OMNITRIX_HOME: home } });
/** Without blocking this process, which serves the mock provider. */
const runAsync = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
  execFile(process.execPath, [cli, ...args], { env: { ...process.env, OMNITRIX_HOME: home } }, (e, out, err) => resolve({ code: e ? Number(e.code) : 0, out: String(out), err: String(err) }));
});
const rec = (over: Partial<UsageRecord>): UsageRecord => ({ ts: Date.now() - 60_000, accountId: 'a', model: 'm', inputTokens: 1000, outputTokens: 500, ok: true, latencyMs: 1000, ...over });
const job = (id: string, over: Record<string, unknown> = {}) => {
  const now = Date.now() - 60_000;
  writeJson(path.join(files.jobs(), `${id}.json`), { id, status: 'done', createdAt: now, updatedAt: now, attempts: [], accountId: 'a', model: 'm', task: { title: id, type: 'writing', prompt: 'p' }, ...over });
};

describe('omnitrix report', () => {
  it('counts the tokens that a failed job spent', () => {
    writeConfig([account({ id: 'a' })]);
    job('jreport0001', { status: 'failed', attempts: [{ accountId: 'a', model: 'm', startedAt: 1, endedAt: 2, ok: false }] });
    // an empty answer that the provider billed; two attempts
    recordUsage(rec({ jobId: 'jreport0001', ok: false, errorKind: 'server' }));
    recordUsage(rec({ jobId: 'jreport0001', ok: false, errorKind: 'server' }));
    // a damaged line adds nothing
    recordUsage(rec({ jobId: 'jreport0001', ok: false, inputTokens: 'x' as never, outputTokens: undefined as never }));
    // a finished job counts its answer
    job('jreport0002', { usage: { inputTokens: 10, outputTokens: 5 } });
    recordUsage(rec({ jobId: 'jreport0002', inputTokens: 10, outputTokens: 5 }));
    recordUsage(rec({ jobId: 'jreport0002', ok: false, errorKind: 'server' }));
    const { totals } = JSON.parse(run('report', '--json').stdout);
    expect(totals).toMatchObject({ jobs: 2, failed: 1, tokens: 3015, failedTokens: 3000 });
    expect(run('report').stdout).toMatch(/1 failed; 3k tokens\n/);
  });
});

describe('the work of the connected accounts', () => {
  it('does not count a check by a second model as a job, but includes its tokens', () => {
    writeConfig([account({ id: 'a' })]);
    job('jwork000001');
    // recorded before records said that they are checks
    job('jcheck00001', { checkOf: 'jwork000001' });
    recordUsage(rec({ jobId: 'jwork000001' }));
    recordUsage(rec({ jobId: 'jcheck00001' }));
    // a newer check, whose job file is already deleted
    recordUsage(rec({ jobId: 'jcheck00002', check: true }));
    const engine = new Engine();
    expect(engine.dailyWork().reduce((n, d) => n + d.jobs, 0)).toBe(1);
    expect(engine.dailyWork().reduce((n, d) => n + d.tokens, 0)).toBe(4500);
    expect(engine.delegated(7)).toMatchObject({ jobs: 1, tokens: 4500 });
  });

  it('marks the record of a check when it is made', async () => {
    const api = await mockProvider(() => ({ json: chatReply('PASS\nfine') }));
    cleanups.push(api.close);
    writeConfig(['a', 'b'].map((id) => account({ id, baseUrl: api.url, local: true, models: [makeModel(`m-${id}`)] })));
    const engine = new Engine();
    const [first] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'p', acceptance: 'says hello', check: true }]);
    let [done] = await engine.wait([first!.id], 15);
    for (let i = 0; i < 20 && done!.check?.status === 'pending'; i++) [done] = await engine.wait([first!.id], 1);
    expect(done!.check?.status).toBe('pass');
    expect(readLedger().map((r) => [r.jobId === first!.id, !!r.check]).sort()).toEqual([[false, true], [true, false]]);
  });
});

describe('answered requests', () => {
  it('do not include requests that a limit refused', () => {
    const acc = account({ id: 'a' });
    const s = summarize(acc, [rec({}), rec({ ok: false, errorKind: 'rate_limit', inputTokens: 0, outputTokens: 0 }), rec({ ok: false, errorKind: 'quota', inputTokens: 0, outputTokens: 0 }), rec({ ok: false, errorKind: 'timeout', inputTokens: 0, outputTokens: 0 })], undefined);
    expect([s.requestsToday, s.answeredToday, s.failedToday]).toEqual([3, 1, 3]);
    const line = describeAccount({ id: 'a', state: 'ready', provider: 'p', owner: 'me', models: [], pausedModels: [], seats: 1, running: 0, usage: s } as never);
    expect(line).toContain('last 24 h: 1 answered, 3 failed');
  });
});

describe('the data of pool_status', () => {
  it('carries the figures that its text shows', async () => {
    writeConfig([account({ id: 'a' }), account({ id: 'quiet' })]);
    recordUsage(rec({ costUsd: 0.5, costEstimated: true }));
    recordUsage(rec({ inputTokens: 0, outputTokens: 0 }));
    const server = buildServer(new Engine());
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    const r: any = await client.callTool({ name: 'pool_status', arguments: {} });
    await client.close();
    expect(r.content[0].text).toContain('last 24 h: 2 answered, 1.5k tokens (1 answers reported none), about $0.500');
    expect(r.structuredContent.accounts[0]).toMatchObject({ answeredToday: 2, untokenedToday: 1, costEstimated: true });
    expect(r.structuredContent.accounts[1]).not.toHaveProperty('untokenedToday');
    expect(r.structuredContent.accounts[1]).not.toHaveProperty('costEstimated');
  });
});

describe('when a full counted window has room again', () => {
  const H = 3600_000;
  it('waits until enough use has left it, not only the oldest request', () => {
    const now = Date.now();
    const at = (hours: number, tokens: number) => rec({ ts: now - hours * H, inputTokens: tokens, outputTokens: 0 });
    const records = [at(2, 900), at(20, 10), at(10, 200)];
    const tokens = summarize(account({ id: 'a', limits: { tokensPerDay: 1000 } }), records, undefined, now).windows[0]!;
    expect(tokens.remaining).toBe(0);
    expect(tokens.opensAt).toBe(now - 10 * H + 24 * H);
    // a request limit lowered below what was already used
    const requests = summarize(account({ id: 'a', limits: { requestsPerDay: 1 } }), records, undefined, now).windows[0]!;
    expect(requests.opensAt).toBe(now - 2 * H + 24 * H);
  });
});

describe('omnitrix test', () => {
  it('records a cost worked out from the prices as an estimate', async () => {
    const api = await mockProvider(() => ({ json: chatReply('OK', { prompt_tokens: 1000, completion_tokens: 1000 }) }));
    cleanups.push(api.close);
    writeConfig([account({ id: 'a', baseUrl: api.url, local: true, models: [makeModel('m', { inputPrice: 1, outputPrice: 2 })] })]);
    expect((await runAsync('test', 'a')).code).toBe(0);
    expect(readLedger()[0]).toMatchObject({ ok: true, costEstimated: true });
  });
});

describe('omnitrix test and an empty answer', () => {
  it('records the tokens that the provider counted for it', async () => {
    const api = await mockProvider(() => ({ json: chatReply('', { prompt_tokens: 40, completion_tokens: 60 }) }));
    cleanups.push(api.close);
    writeConfig([account({ id: 'a', baseUrl: api.url, local: true, models: [makeModel('m', { inputPrice: 1000, outputPrice: 1000 })] })]);
    expect((await runAsync('test', 'a')).code).toBe(1);
    expect(readLedger()).toMatchObject([{ accountId: 'a', ok: false, errorKind: 'server', inputTokens: 40, outputTokens: 60, costUsd: 0.1, costEstimated: true }]);
  });

  it('records nothing when the provider counted nothing', async () => {
    const api = await mockProvider(() => ({ json: chatReply('', { prompt_tokens: 0, completion_tokens: 0 }) }));
    cleanups.push(api.close);
    writeConfig([account({ id: 'a', baseUrl: api.url, local: true })]);
    expect((await runAsync('test', 'a')).code).toBe(1);
    expect(readLedger()).toEqual([]);
  });
});

describe('omnitrix test on a team account', () => {
  it('sends nothing once the budget of the team is used up', () => {
    writeConfig([]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-team-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const text = JSON.stringify({ version: 1, name: 'Acme', accounts: [{ id: 'acme-api', provider: 'custom-openai', keyEnv: 'ACME_TEST_KEY', baseUrl: 'https://placeholder.invalid/v1', models: ['team-model'] }], prices: {}, budgets: { usdPerDay: 1 } });
    fs.writeFileSync(path.join(dir, 'omnitrix.team.json'), text);
    const cfg = loadConfig();
    cfg.settings.team = { file: path.join(dir, 'omnitrix.team.json'), user: 'dev@acme.com', sha256: fingerprint(text) };
    saveConfig(cfg);
    // now, since a minute ago can be yesterday, which this budget does not count
    recordUsage(rec({ ts: Date.now(), accountId: 'acme-api', costUsd: 1.5, user: 'dev@acme.com', team: 'Acme' }));
    const r = run('test', 'acme-api');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/acme-api was not tested: .*budget/);
    expect(r.stdout).not.toContain('testing');
  });
});

describe('the command line', () => {
  it('lists the variable a provider reads its key from', () => {
    expect(run('providers').stdout).toMatch(/mistral +Mistral[\s\S]*?reads its key from MISTRAL_API_KEY/);
  });

  it('refuses a skill score above 10 instead of lowering it', () => {
    writeConfig([account({ id: 'a' })]);
    const r = run('model', 'a', 'test-model', '--coding', '11');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not a whole number from 0 to 10: 11/);
    expect(run('model', 'a', 'test-model', '--coding', '10').stdout).toContain('"coding":10');
  });

  it('omnitrix route only shows the ranking: it saves nothing about the local servers it asked', async () => {
    const up = await mockProvider(() => ({ json: { data: [{ id: 'm' }] } }));
    cleanups.push(up.close);
    writeConfig([account({ id: 'stopped', local: true }), account({ id: 'back', local: true, baseUrl: up.url })]);
    // omnitrix found this one stopped a moment ago, and it has been started since
    const before = { back: { state: 'offline' as const, until: Date.now() + 60_000, reason: `not answering at ${up.url}`, at: Date.now() - 1000 } };
    writeJson(files.health(), before);
    const { out } = await runAsync('route', 'say hello');
    expect(out).toMatch(/^ 1\. back\//);
    expect(out).toMatch(/stopped: offline until/);
    expect(JSON.parse(fs.readFileSync(files.health(), 'utf8'))).toEqual(before);
  });

  it('looks at the local servers before route and run choose', async () => {
    const api = await mockProvider(() => ({ json: chatReply('hello') }));
    cleanups.push(api.close);
    // a lower number goes first, so without the look the stopped server would be asked first
    writeConfig([account({ id: 'stopped', local: true, priority: 1 }), account({ id: 'cloud', baseUrl: api.url, apiKey: 'secret', priority: 9 })]);
    setSecret('cloud', 'sk-test-123456789012345');
    const shown = await runAsync('route', 'say hello');
    expect(shown.out).toMatch(/^ 1\. cloud\//);
    expect(shown.out).toMatch(/stopped: offline until/);
    const ran = await runAsync('run', 'say hello');
    expect(ran.err).toMatch(/^-> cloud\//);
    // the stopped server was never asked: the job has one attempt, on the other account
    const [saved] = fs.readdirSync(files.jobs()).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(files.jobs(), f), 'utf8')));
    expect(saved.attempts.map((a: { accountId: string }) => a.accountId)).toEqual(['cloud']);
    expect(readLedger().map((r) => r.accountId)).toEqual(['cloud']);
  });
});

describe('omnitrix bench', () => {
  it('counts every rest as an error, not as a task that no account can take', () => {
    const t = benchTasks().find((x) => x.kind === 'draft')!;
    for (const reason of ['gem/flash: paused until 6:02:38 pm (not answering)', 'gem: no quota left in the current window', 'gem: exhausted until 6:02:38 pm'])
      expect(score(t, { status: 'failed', attempts: [], error: `no account can take this task. ${reason}` } as never, '').status, reason).toBe('error');
    // a full window whose end the provider did not name
    expect(canRun({ candidates: [], rejected: [{ accountId: 'gem', reason: 'no quota left in the current window' }] })).toBe(true);
    expect(canRun({ candidates: [], rejected: [{ accountId: 'gem', reason: 'no models configured' }] })).toBe(false);
  });
});
