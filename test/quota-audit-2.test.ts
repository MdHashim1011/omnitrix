import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { files, loadConfig, saveConfig, withLock } from '../src/store.js';
import { fingerprint } from '../src/team.js';
import { compactLedger, recordUsage, summarize } from '../src/usage.js';
import type { UsageRecord } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('a lock left behind under a process id that is now another program', () => {
  it('is taken over once it is old, instead of making every change wait and then go ahead unlocked', () => {
    const file = path.join(home, 'thing.json');
    const lock = `${file}.lock`;
    // the parent process is alive but never takes omnitrix locks, as with a reused process id
    fs.writeFileSync(lock, `${process.ppid} leftover`);
    const old = (Date.now() - 20 * 60_000) / 1000;
    fs.utimesSync(lock, old, old);
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const t0 = Date.now();
    expect(withLock(file, () => 42)).toBe(42);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(warn).not.toHaveBeenCalled();
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('still waits for a fresh lock whose process lives', () => {
    const file = path.join(home, 'busy.json');
    fs.writeFileSync(`${file}.lock`, `${process.ppid} holder`);
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const t0 = Date.now();
    withLock(file, () => 1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4000);
    expect(warn).toHaveBeenCalled();
  }, 15_000);
});

describe('a failed call that the provider charged for', () => {
  it('counts against the daily tokens and cost', () => {
    const now = Date.now();
    const rec = (over: Partial<UsageRecord>): UsageRecord => ({ ts: now - 1000, accountId: 'a', model: 'm', inputTokens: 0, outputTokens: 0, ok: false, latencyMs: 1, ...over });
    const s = summarize(account({ id: 'a' }), [
      // an empty answer: the model read the prompt and the provider billed it
      rec({ errorKind: 'server', inputTokens: 1000, outputTokens: 10, costUsd: 0.5 }),
      // a refusal before the model ran costs nothing
      rec({ errorKind: 'auth' }),
    ], undefined, now);
    expect(s.tokensToday).toBe(1010);
    expect(s.costToday).toBe(0.5);
  });
});

describe('compacting the usage ledger', () => {
  it('does not rewrite a ledger again when nothing in it is old', () => {
    const now = Date.now();
    const line = (ts: number) => JSON.stringify({ ts, accountId: 'a', model: 'm', inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 1 });
    fs.mkdirSync(path.dirname(files.ledger()), { recursive: true });
    fs.writeFileSync(files.ledger(), [line(now - 40 * 86_400_000), line(now - 1000), line(now - 500)].join('\n') + '\n');
    compactLedger(1);
    const once = fs.readFileSync(files.ledger(), 'utf8');
    expect(once).not.toContain(String(now - 40 * 86_400_000));
    const rename = vi.spyOn(fs, 'renameSync');
    compactLedger(1);
    expect(rename).not.toHaveBeenCalled();
    expect(fs.readFileSync(files.ledger(), 'utf8')).toBe(once);
  });
});

describe("a person's own spending on another computer", () => {
  function joinTeam(shared: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-team-'));
    const file = path.join(dir, 'omnitrix.team.json');
    const text = JSON.stringify({
      version: 1,
      name: 'Acme',
      auditDir: shared,
      accounts: [{ id: 'acme-api', provider: 'custom-openai', keyEnv: 'ACME_TEST_KEY', baseUrl: 'https://placeholder.invalid/v1', models: ['team-model'], usdPerDay: 5 }],
    }, null, 2);
    fs.writeFileSync(file, text);
    const cfg = loadConfig();
    cfg.settings.team = { file, user: 'dev@acme.com', sha256: fingerprint(text) };
    saveConfig(cfg);
    process.env.ACME_TEST_KEY = 'test-key';
  }
  const rec = (costUsd: number, ts: number) => ({ ts, accountId: 'acme-api', model: 'team-model', jobId: 'j1', inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 1, costUsd, user: 'dev@acme.com', team: 'Acme' });

  it('counts against the team limit of the account', () => {
    writeConfig([]);
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-audit-'));
    joinTeam(shared);
    // written from the same person's second computer; this one has spent nothing
    fs.writeFileSync(path.join(shared, 'dev@acme.com.jsonl'), JSON.stringify(rec(5.5, Date.now())) + '\n');
    const r = new Engine().preview({ title: 't', type: 'writing', prompt: 'q' });
    expect(r.rejected).toContainEqual(expect.objectContaining({ accountId: 'acme-api', reason: expect.stringMatching(/daily limit for this account is used up/) }));
  });

  it('is not counted twice when it was spent on this computer', () => {
    writeConfig([]);
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-audit-'));
    joinTeam(shared);
    const r1 = rec(3, Date.now() - 1000);
    recordUsage(r1);
    fs.writeFileSync(path.join(shared, 'dev@acme.com.jsonl'), JSON.stringify(r1) + '\n');
    const r = new Engine().preview({ title: 't', type: 'writing', prompt: 'q' });
    expect(r.rejected.filter((x) => x.accountId === 'acme-api')).toEqual([]);
  });
});
