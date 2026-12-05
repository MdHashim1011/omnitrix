import { describe, expect, it } from 'vitest';
import { account, mockProvider, tempHome, writeConfig } from './helpers.js';
import { dropModel, loadConfig } from '../src/store.js';
import { makeModel } from '../src/models.js';
import { GONE_FOR_MS, MAX_MODELS, REFRESH_EVERY_MS, refreshModelLists } from '../src/refresh.js';
import type { Account } from '../src/types.js';

// The owner's request: free models come and go, so each start of Claude must read every account's list again.
describe('model lists are read again when omnitrix starts', () => {
  const models = (id: string) => loadConfig().accounts.find((a) => a.id === id)!.models.map((m) => m.id);
  const lister = (lists: Record<string, string[]>) => {
    const asked: string[] = [];
    return { asked, discover: async (a: Account) => (asked.push(a.id), lists[a.id] ?? []) };
  };

  it('adds new models, drops ones the provider no longer lists, and keeps hand-set scores and prices', async () => {
    tempHome();
    const pinned = { ...makeModel('keep-me'), pinned: true, skills: { coding: 9, reasoning: 9, writing: 9, longContext: 9, vision: 0, speed: 9 } };
    const priced = { ...makeModel('priced'), inputPrice: 1.5, outputPrice: 2 };
    writeConfig([account({ id: 'gem', models: [pinned, priced, makeModel('retired-one')] })]);
    const { discover } = lister({ gem: ['keep-me', 'priced', 'brand-new', 'text-embedding-004'] });
    const [r] = await refreshModelLists({ discover });
    expect(r).toEqual({ id: 'gem', added: ['brand-new'], removed: ['retired-one'] });
    const acc = loadConfig().accounts[0]!;
    expect(acc.models.map((m) => m.id)).toEqual(['keep-me', 'priced', 'brand-new']);
    expect(acc.models[0]!.skills.coding).toBe(9);
    expect(acc.models[1]).toMatchObject({ inputPrice: 1.5, outputPrice: 2 });
    expect(acc.modelsReadAt).toBeGreaterThan(0);
  });

  it('keeps a model the user pinned even when the provider stops listing it', async () => {
    tempHome();
    const custom = { ...makeModel('my-custom'), pinned: true, skills: { coding: 7, reasoning: 7, writing: 7, longContext: 7, vision: 0, speed: 7 } };
    writeConfig([account({ id: 'gw', models: [custom, makeModel('old-public')] })]);
    const [r] = await refreshModelLists(lister({ gw: ['public-chat'] }));
    expect(r).toEqual({ id: 'gw', added: ['public-chat'], removed: ['old-public'] });
    const acc = loadConfig().accounts[0]!;
    expect(acc.models.map((m) => m.id)).toEqual(['public-chat', 'my-custom']);
    expect(acc.models[1]!.skills.coding).toBe(7);
  });

  it('keeps only free models on a free-only account', async () => {
    tempHome();
    writeConfig([account({ id: 'or', freeOnly: true, models: [makeModel('a:free')] })]);
    await refreshModelLists(lister({ or: ['a:free', 'paid-big', 'new:free'] }));
    expect(models('or')).toEqual(['a:free', 'new:free']);
  });

  it('keeps the old list when the provider fails or answers with nothing', async () => {
    tempHome();
    writeConfig([account({ id: 'down', models: [makeModel('m1')] }), account({ id: 'empty', models: [makeModel('m2')] })]);
    const out = await refreshModelLists({ discover: async (a) => { if (a.id === 'down') throw new Error('HTTP 503'); return []; } });
    expect(out.find((r) => r.id === 'down')!.error).toMatch(/503/);
    expect(models('down')).toEqual(['m1']);
    expect(models('empty')).toEqual(['m2']);
  });

  it('asks each provider once when several sessions start together, and again after the wait', async () => {
    tempHome();
    writeConfig([account({ id: 'gem', models: [makeModel('m1')] })]);
    let t = 1_000_000_000_000;
    const l = lister({ gem: ['m1', 'm2'] });
    await Promise.all([refreshModelLists({ ...l, now: () => t }), refreshModelLists({ ...l, now: () => t })]);
    expect(l.asked).toEqual(['gem']);
    t += REFRESH_EVERY_MS - 1;
    await refreshModelLists({ ...l, now: () => t });
    expect(l.asked).toHaveLength(1);
    t += 2;
    await refreshModelLists({ ...l, now: () => t });
    expect(l.asked).toHaveLength(2);
  });

  it('does not bring back a model the provider called gone, or one the user removed', async () => {
    tempHome();
    writeConfig([account({ id: 'gem', models: [makeModel('old'), makeModel('mine-removed'), makeModel('m1')] })]);
    dropModel('gem', 'old');
    const cfg = loadConfig();
    cfg.accounts[0]!.skipModels = { ...cfg.accounts[0]!.skipModels, 'mine-removed': 0 };
    writeConfig(cfg.accounts);
    const listed = { gem: ['old', 'mine-removed', 'm1'] };
    await refreshModelLists(lister(listed));
    expect(models('gem')).toEqual(['m1']);
    // a provider can bring a model back; after the wait a gone model is tried again, one removed by hand is not
    await refreshModelLists({ ...lister(listed), now: () => Date.now() + GONE_FOR_MS + REFRESH_EVERY_MS });
    expect(models('gem')).toEqual(['old', 'm1']);
  });

  it('leaves disabled accounts and agent CLIs other than Codex alone', async () => {
    tempHome();
    writeConfig([
      account({ id: 'off', enabled: false, models: [makeModel('m1')] }),
      account({ id: 'gem-cli', driver: 'cli', provider: 'gemini-cli', models: [makeModel('m1')] }),
    ]);
    const l = lister({ off: ['x'], 'gem-cli': ['x'] });
    expect(await refreshModelLists(l)).toEqual([]);
    expect(l.asked).toEqual([]);
  });

  // From a review: a slow provider answer must not undo what the user changed in the meantime
  it('drops its answer when the account changed while the provider answered', async () => {
    tempHome();
    writeConfig([account({ id: 'gem', models: [makeModel('m1')] })]);
    const out = await refreshModelLists({
      discover: async () => {
        // the user adds a model by hand while omnitrix waits for the list
        const cfg = loadConfig();
        cfg.accounts[0]!.models.push(makeModel('added-by-hand'));
        writeConfig(cfg.accounts);
        return ['m1', 'other'];
      },
    });
    expect(out).toEqual([{ id: 'gem', added: [], removed: [] }]);
    expect(models('gem')).toEqual(['m1', 'added-by-hand']);
  });

  it('keeps a model the user set up by hand even when it is listed past the cap', async () => {
    tempHome();
    const mine = { ...makeModel('mine'), inputPrice: 0.5 };
    writeConfig([account({ id: 'or', models: [mine] })]);
    const listed = [...Array.from({ length: MAX_MODELS }, (_, i) => `m${i}`), 'mine', 'extra'];
    await refreshModelLists(lister({ or: listed }));
    const acc = loadConfig().accounts[0]!;
    expect(acc.models).toHaveLength(MAX_MODELS + 1);
    expect(acc.models.find((m) => m.id === 'mine')).toMatchObject({ inputPrice: 0.5 });
    expect(acc.models.some((m) => m.id === 'extra')).toBe(false);
  });

  it('reads again when the last reading is stamped in the future by a clock since corrected', async () => {
    tempHome();
    writeConfig([account({ id: 'gem', modelsReadAt: Date.now() + 24 * 3600_000, models: [makeModel('m1')] })]);
    const l = lister({ gem: ['m1', 'm2'] });
    await refreshModelLists(l);
    expect(l.asked).toEqual(['gem']);
  });

  it('reads a real OpenAI-compatible model list', async () => {
    tempHome();
    const provider = await mockProvider(() => ({ json: { data: [{ id: 'm1' }, { id: 'm-new' }] } }));
    try {
      writeConfig([account({ id: 'api', baseUrl: provider.url, local: true, models: [makeModel('m1')] })]);
      expect(await refreshModelLists()).toEqual([{ id: 'api', added: ['m-new'], removed: [] }]);
      expect(models('api')).toEqual(['m1', 'm-new']);
    } finally {
      await provider.close();
    }
  });
});
