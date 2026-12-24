import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agyModels, parseAgyModels, parseAgyUsage } from '../src/antigravity.js';
import { discoverModels } from '../src/drivers/index.js';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { loadQuotas, refreshQuotas } from '../src/quota.js';
import { route } from '../src/router.js';
import { forFamily, headroom, opensAt, summarize } from '../src/usage.js';
import { describeAccount } from '../src/mcp.js';
import { files, loadHealth, writeJson } from '../src/store.js';
import { DriverError, type Account } from '../src/types.js';
import { fakeAgy, type FakeAgy } from './fake-agy.js';
import { account, tempHome, writeConfig } from './helpers.js';

// `agy usage --json` as documented at https://antigravity.google/docs/cli/commands/usage

const NOW = Date.parse('2026-12-24T12:00:00Z');
const usage = (left: { g5?: number; gw?: number; o5?: number; ow?: number }, now = NOW) => {
  const at = (h: number) => new Date(now + h * 3600_000).toISOString();
  return JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: left.gw, reset_time: at(100) },
      { id: 'gemini-5h', window: '5h', remaining_fraction: left.g5, reset_time: at(3) },
    ] },
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-weekly', window: 'weekly', remaining_fraction: left.ow, reset_time: at(50) },
      { id: '3p-5h', window: '5h', remaining_fraction: left.o5, reset_time: at(2) },
    ] },
  ] } } });
};

let agy: FakeAgy | undefined;
beforeEach(() => {
  tempHome();
});
afterEach(() => {
  agy?.remove();
  agy = undefined;
});
const acc = (id: string, models = ['gemini-4-neon-high', 'claude-opus-5-5']): Account =>
  account({ id, provider: 'antigravity', saidNoTraining: true, driver: 'cli', models: models.map((m) => makeModel(m)), profileDir: path.join(process.env.OMNITRIX_HOME!, 'profiles', id) });

describe('the windows of a Google plan', () => {
  it('are read for Gemini and for the models of other companies apart', () => {
    expect(parseAgyUsage(usage({ g5: 0.85, gw: 0.92, o5: 0, ow: 0.4 }), NOW)).toEqual({ at: NOW, windows: [
      { name: 'Gemini, 7 days', minutes: 10080, family: 'gemini', usedPercent: 8, resetsAt: NOW + 100 * 3600_000 },
      { name: 'Gemini, 5 hours', minutes: 300, family: 'gemini', usedPercent: 15, resetsAt: NOW + 3 * 3600_000 },
      { name: 'Claude and GPT, 7 days', minutes: 10080, family: '3p', usedPercent: 60, resetsAt: NOW + 50 * 3600_000 },
      { name: 'Claude and GPT, 5 hours', minutes: 300, family: '3p', usedPercent: 100, resetsAt: NOW + 2 * 3600_000 },
    ] });
  });

  it('that agy does not know, has switched off or got wrong are left out', () => {
    expect(parseAgyUsage(usage({ gw: 0.5 }), NOW)!.windows.map((w) => w.name)).toEqual(['Gemini, 7 days']);
    expect(parseAgyUsage(usage({ gw: 0.5, ow: 1.5 }), NOW)!.windows).toHaveLength(1);
    expect(parseAgyUsage(usage({}), NOW)).toBeUndefined();
    expect(parseAgyUsage(usage({ gw: 0.5 }).slice(0, -3), NOW)).toBeUndefined();
    expect(parseAgyUsage(usage({ gw: 0.5 }).replace('SUCCESS', 'ERROR'), NOW)).toBeUndefined();
    expect(parseAgyUsage(usage({ gw: 0.5 }).replace('"window":"weekly"', '"window":"weekly","disabled":true'), NOW)).toBeUndefined();
    // a reset further away than the window is long
    expect(parseAgyUsage(usage({ gw: 0.5 }), NOW - 90 * 3600_000)!.windows[0]!.resetsAt).toBeUndefined();
  });

  it('without a figure are named, because nothing may be left there', async () => {
    const at = Date.now();
    const reading = parseAgyUsage(usage({ o5: 0.5, ow: 1.5 }, at), at)!;
    expect(reading.unreported).toEqual(['Gemini, 7 days', 'Gemini, 5 hours', 'Claude and GPT, 7 days']);
    expect(parseAgyUsage(usage({ g5: 1, gw: 1, o5: 1, ow: 1 }), NOW)).not.toHaveProperty('unreported');
    writeConfig([acc('ag')]);
    const engine = new Engine();
    const text = () => describeAccount(engine.pool()[0]!);
    try {
      writeJson(files.quota(), { ag: reading });
      expect(text()).toContain('does not say what is left of: Gemini, 7 days; Gemini, 5 hours; Claude and GPT, 7 days');
      writeJson(files.quota(), { ag: { ...reading, at: at - 11 * 60_000 } });
      expect(text()).not.toContain('does not say');
      writeJson(files.quota(), { ag: { ...reading, unreported: [5] } });
      expect(text()).not.toContain('does not say');
    } finally {
      await engine.close();
    }
  });

  it('are asked for by a task or a question, not by an open dashboard, and at most every five minutes', async () => {
    agy = fakeAgy({ usage: usage({ g5: 0.5, gw: 0.5 }, Date.now()) });
    const a = acc('ag-asked');
    await refreshQuotas([a], 0, Infinity, false);
    expect(agy.starts()).toHaveLength(0);
    await refreshQuotas([a], 60_000);
    expect(loadQuotas()['ag-asked']!.windows).toHaveLength(2);
    expect(loadQuotas()['ag-asked']!.windows[0]!.family).toBe('gemini');
    expect(agy.starts()).toMatchObject([{ args: ['usage', '--json'], home: a.profileDir }]);
    fs.writeFileSync(path.join(process.env.OMNITRIX_HOME!, 'quota.json'), JSON.stringify({ 'ag-later': { at: Date.now() - 4 * 60_000, windows: [] }, 'ag-due': { at: Date.now() - 6 * 60_000, windows: [] } }));
    await refreshQuotas([acc('ag-later'), acc('ag-due')], 60_000);
    expect(agy.starts().map((s) => path.basename(s.home))).toEqual(['ag-asked', 'ag-due']);
  }, 120_000);

  it('are used as soon as they are printed, since agy may take seconds to exit', async () => {
    agy = fakeAgy({ usage: usage({ gw: 0.5 }, Date.now()), usageHangs: true });
    const t = Date.now();
    await refreshQuotas([acc('ag-hangs')], 0);
    expect(loadQuotas()['ag-hangs']!.windows).toHaveLength(1);
    expect(Date.now() - t).toBeLessThan(25_000);
  }, 120_000);
});

describe('an account whose models have allowances of their own', () => {
  const summary = (left: Parameters<typeof usage>[0], a = acc('ag')) => summarize(a, [], undefined, NOW, parseAgyUsage(usage(left), NOW));

  it('has room while one of them has', () => {
    const s = summary({ g5: 0.6, gw: 0.9, o5: 0, ow: 0.4 });
    expect(s.percentUsed).toBe(40);
    expect(opensAt(s)).toBeUndefined();
    expect(headroom(forFamily(s, '3p'))).toBe(0);
    expect(opensAt(forFamily(s, '3p'))).toBe(NOW + 2 * 3600_000);
  });

  it('opens again with the first of them', () => {
    const s = summary({ g5: 0, gw: 0.9, o5: 0, ow: 0.4 });
    expect(headroom(s)).toBe(0);
    expect(opensAt(s)).toBe(NOW + 2 * 3600_000);
  });

  it('does not count an allowance that none of its models uses', () => {
    const s = summary({ g5: 0, gw: 0.9, o5: 1, ow: 1 }, acc('ag', ['default']));
    expect(s.windows.map((w) => w.name)).toEqual(['Gemini, 7 days', 'Gemini, 5 hours']);
    expect(headroom(s)).toBe(0);
  });

  it('is not full when only one of them is known, and full', () => {
    const s = summary({ o5: 0, ow: 0.5 });
    expect(headroom(s)).toBeGreaterThan(0);
    // the models of the known one still have nothing
    expect(headroom(forFamily(s, '3p'))).toBe(0);
    expect(headroom(forFamily(s, 'gemini'))).toBeGreaterThan(0);
  });

  it('gets tasks only for models that have some left, and says when the others do', () => {
    const a = { ...acc('ag'), trainsOnData: false };
    const r = route({ title: 't', type: 'writing', prompt: 'p' }, { config: writeConfig([a]), health: {}, usage: { ag: summary({ g5: 0.6, gw: 0.9, o5: 0, ow: 0.4 }, a) }, running: {}, stats: {}, now: NOW } as any);
    expect(r.candidates.map((c) => c.model)).toEqual(['gemini-4-neon-high']);
    expect(r.candidates[0]!.why.join()).toContain('quota 60% left (measured)');
    expect(r.rejected).toEqual([{ accountId: 'ag', model: 'claude-opus-5-5', reason: 'no quota left for this model in the current window', until: NOW + 2 * 3600_000 }]);
  });
});

describe('a used-up allowance that agy reports', () => {
  it('rests every model that shares it, and no other', () => {
    const a = acc('ag', ['gemini-4-neon-high', 'gemini-helium-high', 'claude-opus-5-5']);
    writeConfig([a]);
    const engine = new Engine();
    const before = Date.now();
    (engine as any).applyFailure(a, new DriverError('Individual quota reached', 'model_quota', undefined, 2 * 3600_000), 'gemini-helium-high');
    const health = loadHealth();
    expect(Object.keys(health).sort()).toEqual(['ag/gemini-4-neon-high', 'ag/gemini-helium-high']);
    expect(health['ag/gemini-4-neon-high']!.until).toBeGreaterThanOrEqual(before + 2 * 3600_000);
  });
});

describe('the models of the Antigravity CLI', () => {
  const list = 'gemini-4-neon-xhigh   Gemini 4 Neon (Extra High)\ngemini-4-neon-high  Gemini 4 Neon (High)\ngemini-4-neon-low  Gemini 4 Neon (Low)\ngemini-helium-high  Gemini Helium (High)\nclaude-opus-5-5  Claude Opus 5.5 (Thinking)\n\nAvailable models:\n';

  it('are listed once each, plus those the user chose', () => {
    expect(parseAgyModels(list)).toEqual(['gemini-4-neon-high', 'gemini-helium-high', 'claude-opus-5-5']);
    expect(parseAgyModels(list, ['gemini-4-neon-low'])).toContain('gemini-4-neon-low');
  });

  it('come from agy itself; a refusal leaves the list alone', async () => {
    agy = fakeAgy({ models: list });
    expect(await discoverModels(acc('ag'))).toEqual(['gemini-4-neon-high', 'gemini-helium-high', 'claude-opus-5-5']);
    agy.remove();
    agy = fakeAgy({ models: list, code: 1 });
    expect(await agyModels(acc('ag').profileDir!, [])).toEqual([]);
  }, 120_000);

  it('are scored by what Google says they are for', () => {
    const [neon, helium] = ['gemini-4-neon-high', 'gemini-helium-high'].map((m) => makeModel(m).skills);
    expect(neon!.coding).toBeGreaterThan(helium!.coding);
    expect(helium!.speed).toBeGreaterThan(neon!.speed);
  });
});
