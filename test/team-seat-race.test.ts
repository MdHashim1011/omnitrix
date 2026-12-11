import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OWNER } from '../src/owner.js';
import { takeSeat } from '../src/seats.js';
import { recordUsage } from '../src/usage.js';
import { files, loadConfig, saveConfig, writeJson } from '../src/store.js';
import { fingerprint } from '../src/team.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// Found by the review round's concurrency audit (R9): the team budget was checked once per pass, and the seat was
// priced only after it was taken, so another process could spend the same budget in between.

// set by a test: runs once, right after this process has routed a job and before it takes a seat
let afterRoute: (() => void) | undefined;
vi.mock('../src/router.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/router.js')>();
  return {
    ...real,
    route: (...args: Parameters<typeof real.route>) => {
      const out = real.route(...args);
      const hook = afterRoute;
      afterRoute = undefined;
      hook?.();
      return out;
    },
  };
});

const made: string[] = [];
afterEach(() => {
  afterRoute = undefined;
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
beforeEach(() => {
  tempHome();
});

function joinTeam(over: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-team-race-'));
  made.push(dir);
  const file = path.join(dir, 'omnitrix.team.json');
  const text = JSON.stringify({
    version: 1,
    name: 'Acme',
    accounts: [
      { id: 'acme-api', provider: 'custom-openai', keyEnv: 'ACME_TEST_KEY', baseUrl: 'https://placeholder.invalid/v1', models: ['team-model'] },
      { id: 'acme-two', provider: 'custom-openai', keyEnv: 'ACME_TEST_KEY', baseUrl: 'https://placeholder.invalid/v1', models: ['team-model'] },
    ],
    // 16,000 output tokens at $40 a million may cost $0.64
    prices: { 'team-model': { input: 2, output: 40 } },
    budgets: { usdPerDay: 1 },
    ...over,
  });
  fs.writeFileSync(file, text);
  const cfg = loadConfig();
  cfg.settings.team = { file, user: 'dev@acme.com', sha256: fingerprint(text) };
  saveConfig(cfg);
  process.env.ACME_TEST_KEY = 'test-key';
}

/** A request another omnitrix process started on a team account, with what it may cost. */
function runningElsewhere(accountId: string, jobId: string, usd: number): void {
  fs.mkdirSync(files.jobs(), { recursive: true });
  writeJson(path.join(files.jobs(), `${jobId}.json`), { id: jobId, status: 'running', owner: OWNER, pid: process.pid, createdAt: Date.now(), updatedAt: Date.now(), attempts: [], task: { title: 'x', type: 'writing', prompt: 'p' } });
  const seat = takeSeat(accountId, 5, jobId)!;
  fs.writeFileSync(seat, String(usd));
}

async function engineOn(apiUrl: string) {
  const { Engine } = await import('../src/engine.js');
  const engine = new Engine();
  const original = engine.config.bind(engine);
  engine.config = () => {
    const cfg = original();
    for (const a of cfg.accounts) if (a.team) a.baseUrl = apiUrl;
    return cfg;
  };
  return engine;
}

describe('a team account seat', () => {
  it('is not taken when another process spent the budget after this one routed the job', async () => {
    const api = await mockProvider(() => ({ json: chatReply('from team') }));
    const own = await mockProvider(() => ({ json: chatReply('from my own account') }));
    try {
      writeConfig([account({ id: 'mine', baseUrl: own.url, priority: 1 })]);
      joinTeam();
      const engine = await engineOn(api.url);
      // $1.20 running elsewhere uses up the $1 budget
      afterRoute = () => runningElsewhere('acme-api', 'jteamrace0001', 1.2);
      const [job] = engine.dispatch([{ title: 'one', type: 'writing', prompt: 'q', use: 'acme-api' }]);
      const [done] = await engine.wait([job!.id], 15);
      expect(api.calls).toHaveLength(0);
      expect(done!.accountId).toBe('mine');
      engine.close();
    } finally {
      await api.close();
      await own.close();
    }
  }, 20_000);

  it('counts a request on another team account of the same person', async () => {
    const api = await mockProvider(() => ({ json: chatReply('from team') }));
    const own = await mockProvider(() => ({ json: chatReply('from my own account') }));
    try {
      writeConfig([account({ id: 'mine', baseUrl: own.url, priority: 1 })]);
      joinTeam();
      const engine = await engineOn(api.url);
      afterRoute = () => runningElsewhere('acme-two', 'jteamrace0002', 1.2);
      const [job] = engine.dispatch([{ title: 'one', type: 'writing', prompt: 'q', use: 'acme-api' }]);
      const [done] = await engine.wait([job!.id], 15);
      expect(api.calls).toHaveLength(0);
      expect(done!.accountId).toBe('mine');
      engine.close();
    } finally {
      await api.close();
      await own.close();
    }
  }, 20_000);

  it('counts a request another process finished a moment ago, whose seat is already gone', async () => {
    const api = await mockProvider(() => ({ json: chatReply('from team') }));
    const own = await mockProvider(() => ({ json: chatReply('from my own account') }));
    try {
      writeConfig([account({ id: 'mine', baseUrl: own.url, priority: 1 })]);
      joinTeam();
      const engine = await engineOn(api.url);
      // its record is written and its seat freed after this process last read the usage ledger
      afterRoute = () => recordUsage({ ts: Date.now(), accountId: 'acme-api', model: 'team-model', inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 1, costUsd: 1.2, user: 'dev@acme.com', team: 'Acme' });
      const [job] = engine.dispatch([{ title: 'one', type: 'writing', prompt: 'q', use: 'acme-api' }]);
      const [done] = await engine.wait([job!.id], 15);
      expect(api.calls).toHaveLength(0);
      expect(done!.accountId).toBe('mine');
      engine.close();
    } finally {
      await api.close();
      await own.close();
    }
  }, 20_000);

  it('is priced as it is taken, so no other process ever reads it as free', async () => {
    const seat = takeSeat('acme-api', 5, 'jteamrace0003', undefined, true, 0.64)!;
    expect(fs.readFileSync(seat, 'utf8')).toBe('0.64');
    // nothing else is left in the folder
    expect(fs.readdirSync(path.dirname(seat)).filter((n) => n !== '.lock')).toEqual([path.basename(seat)]);
  });

  it('still goes to the team account when the budget has room', async () => {
    const api = await mockProvider(() => ({ json: chatReply('from team') }));
    const own = await mockProvider(() => ({ json: chatReply('from my own account') }));
    try {
      writeConfig([account({ id: 'mine', baseUrl: own.url, priority: 1 })]);
      joinTeam({ budgets: { usdPerDay: 5 } });
      const engine = await engineOn(api.url);
      afterRoute = () => runningElsewhere('acme-api', 'jteamrace0004', 0.64);
      const [job] = engine.dispatch([{ title: 'one', type: 'writing', prompt: 'q', use: 'acme-api' }]);
      const [done] = await engine.wait([job!.id], 15);
      expect(done!.accountId).toBe('acme-api');
      expect(api.calls).toHaveLength(1);
      engine.close();
    } finally {
      await api.close();
      await own.close();
    }
  }, 20_000);
});
