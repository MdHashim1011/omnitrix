import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { fingerprint, shareRecord } from '../src/team.js';
import type { UsageRecord } from '../src/types.js';
import { recordUsage } from '../src/usage.js';
import { tempHome, writeConfig } from './helpers.js';

// This computer keeps every request in its own usage log and copies those on team accounts to the shared folder, under
// the name the person had then.
function team(user: string, usdPerDay: number, budgets?: { usdPerDay: number }) {
  const home = tempHome();
  const auditDir = path.join(home, 'shared');
  const text = JSON.stringify({ version: 1, name: 'Acme', auditDir, accounts: [{ id: 'acme-api', provider: 'openai', keyEnv: 'ACME_TEST_KEY', models: ['gpt-5.2'], usdPerDay }], budgets, prices: { 'gpt-5.2': { input: 1, output: 8 } } });
  const file = path.join(home, 'team.json');
  fs.writeFileSync(file, text);
  writeConfig([], { team: { file, user, sha256: fingerprint(text) } });
  const rec = (who: string, over: Partial<UsageRecord> = {}): UsageRecord => ({ ts: Date.now() - 1000, accountId: 'acme-api', model: 'gpt-5.2', jobId: 'jabcdef1', inputTokens: 10, outputTokens: 10, ok: true, latencyMs: 1, costUsd: 0.6, user: who, team: 'Acme', ...over });
  return { rec, share: (r: UsageRecord) => shareRecord(auditDir, r.user!, r), blocked: () => new Engine().teamBlock('acme-api') };
}

it.each(['ann@acme.com', 'New-Name'])('counts what someone spent under an earlier name once against the limit of an account (%s)', (now) => {
  const t = team(now, 1);
  const r = t.rec('Ann@acme.com');
  recordUsage(r);
  t.share(r);
  expect(t.blocked()).toBeUndefined();
  recordUsage(t.rec(now, { ts: Date.now(), jobId: 'jabcdef2' }));
  expect(t.blocked()).toContain('$1.20 of $1.00');
});

it('still counts a colleague, and the same person on another computer', () => {
  for (const who of ['bob@acme.com', 'ann@acme.com']) {
    const t = team('ann@acme.com', 1);
    recordUsage(t.rec('ann@acme.com'));
    t.share(t.rec(who, { jobId: 'jabcdef3' }));
    expect(t.blocked(), who).toContain('$1.20 of $1.00');
  }
});

it('counts what someone spent on another computer against their own budget, and not what a colleague spent', () => {
  for (const [who, blocked] of [['ann@acme.com', true], ['bob@acme.com', false]] as const) {
    const t = team('ann@acme.com', 100, { usdPerDay: 1 });
    recordUsage(t.rec('ann@acme.com'));
    t.share(t.rec(who, { jobId: 'jabcdef3' }));
    if (blocked) expect(t.blocked(), who).toContain('your Acme budget for today is used up ($1.20 of $1.00)');
    else expect(t.blocked(), who).toBeUndefined();
  }
});
