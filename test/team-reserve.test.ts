import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { OWNER } from '../src/owner.js';
import { freeSeat, takeSeat } from '../src/seats.js';
import { files, loadConfig, saveConfig, writeJson } from '../src/store.js';
import { fingerprint } from '../src/team.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// folders made for a test, removed after it so that local runs do not fill the temp folder
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
function madeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

beforeEach(() => {
  tempHome();
});

function joinTeam(over: Record<string, unknown> = {}) {
  const dir = madeDir('omnitrix-team-');
  const file = path.join(dir, 'omnitrix.team.json');
  const text = JSON.stringify({
    version: 1,
    name: 'Acme',
    accounts: [{ id: 'acme-api', provider: 'custom-openai', keyEnv: 'ACME_TEST_KEY', baseUrl: 'https://placeholder.invalid/v1', models: ['team-model'] }],
    prices: { 'team-model': { input: 2, output: 8 } },
    budgets: { usdPerDay: 1 },
    ...over,
  });
  fs.writeFileSync(file, text);
  const cfg = loadConfig();
  cfg.settings.team = { file, user: 'dev@acme.com', sha256: fingerprint(text) };
  saveConfig(cfg);
  process.env.ACME_TEST_KEY = 'test-key';
}

/** A request that another omnitrix process is running on the team account, with what it may cost. */
function runningElsewhere(jobId: string, usd: string): string {
  fs.mkdirSync(files.jobs(), { recursive: true });
  writeJson(path.join(files.jobs(), `${jobId}.json`), { id: jobId, status: 'running', owner: OWNER, pid: process.pid, createdAt: Date.now(), updatedAt: Date.now(), attempts: [], task: { title: 'x', type: 'writing', prompt: 'p' } });
  const seat = takeSeat('acme-api', 5, jobId)!;
  fs.writeFileSync(seat, usd);
  return seat;
}

describe('team budgets and requests running in other processes', () => {
  it('count the cost of a request another process is running', () => {
    writeConfig([account({ id: 'mine', priority: 5000 })]);
    joinTeam();
    const seat = runningElsewhere('jteamelsewhere1', '1.2');
    const engine = new Engine();
    const preview = engine.preview({ title: 't', type: 'writing', prompt: 'q' });
    expect(preview.rejected).toContainEqual(expect.objectContaining({ accountId: 'acme-api', reason: expect.stringMatching(/your Acme budget for today is used up \(\$1\.20 of \$1\.00\)/) }));
    // once that request is over, its cost no longer counts as running
    freeSeat(seat);
    const after = new Engine().preview({ title: 't', type: 'writing', prompt: 'q' });
    expect(after.rejected.some((r) => r.accountId === 'acme-api' && /budget/.test(r.reason))).toBe(false);
  });

  it('ignore a seat whose content is not a cost, so it cannot cancel out a real one', () => {
    writeConfig([account({ id: 'mine', priority: 5000 })]);
    joinTeam();
    runningElsewhere('jteamelsewhere2', '1.2');
    runningElsewhere('jteamelsewhere3', 'not a number');
    runningElsewhere('jteamelsewhere4', '-5');
    const preview = new Engine().preview({ title: 't', type: 'writing', prompt: 'q' });
    expect(preview.rejected).toContainEqual(expect.objectContaining({ accountId: 'acme-api', reason: expect.stringMatching(/\(\$1\.20 of \$1\.00\)/) }));
  });

  it('count a request this process started, so the next job in the same pass goes elsewhere', async () => {
    const api = await mockProvider(() => ({ json: chatReply('from team'), delayMs: 1500 }));
    const own = await mockProvider(() => ({ json: chatReply('from my own account') }));
    try {
      writeConfig([account({ id: 'mine', baseUrl: own.url, priority: 1 })]);
      // 16,000 output tokens at $100 a million may cost $1.60, more than the $1 budget for the day
      joinTeam({ prices: { 'team-model': { input: 2, output: 100 } } });
      const engine = new Engine();
      const original = engine.config.bind(engine);
      engine.config = () => {
        const cfg = original();
        for (const a of cfg.accounts) if (a.team) a.baseUrl = api.url;
        return cfg;
      };
      const [one, two] = engine.dispatch([{ title: 'one', type: 'writing', prompt: 'q', use: 'acme-api' }, { title: 'two', type: 'writing', prompt: 'q' }]);
      const done = await engine.wait([one!.id, two!.id], 15);
      expect(done.find((j) => j.id === one!.id)!.accountId).toBe('acme-api');
      expect(done.find((j) => j.id === two!.id)!.accountId).toBe('mine');
      expect(api.calls).toHaveLength(1);
    } finally {
      await api.close();
      await own.close();
    }
  }, 20_000);

  it('ignore the seat of a request whose job has ended', () => {
    writeConfig([account({ id: 'mine', priority: 5000 })]);
    joinTeam();
    runningElsewhere('jteamelsewhere5', '1.2');
    // the job finished but its process did not get to free the seat
    writeJson(path.join(files.jobs(), 'jteamelsewhere5.json'), { id: 'jteamelsewhere5', status: 'done', owner: OWNER, pid: process.pid, createdAt: Date.now(), updatedAt: Date.now(), attempts: [], task: { title: 'x', type: 'writing', prompt: 'p' } });
    const preview = new Engine().preview({ title: 't', type: 'writing', prompt: 'q' });
    expect(preview.rejected.some((r) => r.accountId === 'acme-api' && /budget/.test(r.reason))).toBe(false);
  });
});

describe('what a request on a team account costs', () => {
  it('counts the attached files in what a running request may cost', () => {
    writeConfig([account({ id: 'mine', priority: 5000 })]);
    joinTeam({ prices: { 'team-model': { input: 10, output: 8 } } });
    const big = path.join(madeDir('omnitrix-attached-'), 'notes.txt');
    fs.writeFileSync(big, 'x'.repeat(300_000));
    const engine = new Engine() as unknown as { config(): ReturnType<typeof loadConfig>; seatFor(...a: unknown[]): string | undefined };
    const cfg = engine.config();
    const acc = cfg.accounts.find((a) => a.id === 'acme-api')!;
    const seat = engine.seatFor(acc, cfg, { id: 'jattached1', task: { title: 't', type: 'writing', prompt: 'p', files: [big] } }, 'team-model')!;
    // 75,000 tokens in at $10 a million and 16,000 out at $8
    expect(Number(fs.readFileSync(seat, 'utf8'))).toBeCloseTo(0.878, 3);
  });

  it('counts an empty answer at the price of the model when the provider names no cost', async () => {
    const api = await mockProvider(() => ({ json: chatReply('', { prompt_tokens: 100_000, completion_tokens: 0 }) }));
    try {
      writeConfig([]);
      joinTeam();
      const engine = new Engine();
      const original = engine.config.bind(engine);
      engine.config = () => {
        const cfg = original();
        for (const a of cfg.accounts) if (a.team) a.baseUrl = api.url;
        return cfg;
      };
      const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
      await engine.wait([job!.id], 20_000);
      const lines = fs.readFileSync(files.ledger(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines[0]).toMatchObject({ ok: false, costUsd: 0.2, costEstimated: true });
    } finally {
      await api.close();
    }
  }, 30_000);
});
