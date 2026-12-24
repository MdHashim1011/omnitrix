import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { describeAccount } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { files, loadConfig, updateConfig } from '../src/store.js';
import type { Account } from '../src/types.js';
import { fakeAgy } from './fake-agy.js';
import { account, tempHome, writeConfig } from './helpers.js';

// Up to 0.8.38, omnitrix did not know that Google may train on the prompts of an Antigravity account, and saved every
// such account as one that takes private tasks.
let home = '';
beforeEach(() => {
  home = tempHome();
});
const agy = (over: Partial<Account> = {}) => account({ id: 'ag', provider: 'antigravity', driver: 'cli', baseUrl: undefined, trainsOnData: false, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'ag'), ...over });
const omnitrix = (...args: string[]) => {
  const r = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), ...args], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
};
const now = () => loadConfig().accounts[0]!;
const line = async () => {
  const engine = new Engine();
  try {
    return describeAccount(engine.pool()[0]!);
  } finally {
    await engine.close();
  }
};

describe('an Antigravity account of an older omnitrix', () => {
  it('gets no private task until the user says that training is off', async () => {
    const program = fakeAgy({});
    writeConfig([agy()]);
    const engine = new Engine();
    try {
      const reasons = engine.preview({ title: 't', type: 'review', prompt: 'x', privacy: 'private' }).rejected.map((r) => r.reason);
      expect(reasons).toContainEqual(expect.stringMatching(/may train on prompts/));
    } finally {
      await engine.close();
      program.remove();
    }
  });

  it('asks the user once, also after another change to the account', async () => {
    writeConfig([agy()]);
    updateConfig((cfg) => void (cfg.accounts[0]!.label = 'new name'));
    expect(JSON.parse(fs.readFileSync(files.config(), 'utf8')).accounts[0]).toMatchObject({ trainsOnData: true, askTraining: true });
    expect(await line()).toContain('omnitrix set ag --no-trains-on-data');
    omnitrix('set', 'ag', '--no-trains-on-data');
    expect(now()).toMatchObject({ trainsOnData: false, saidNoTraining: true });
    expect(await line()).not.toContain('trains-on-data');
    omnitrix('set', 'ag', '--trains-on-data');
    expect(now().trainsOnData).toBe(true);
    expect(now().saidNoTraining).toBeUndefined();
    expect(await line()).not.toContain('trains-on-data');
  }, 60_000);

  it('is not asked about when it was added with an answer', () => {
    omnitrix('add', 'antigravity', '--no-trains-on-data');
    expect(now()).toMatchObject({ trainsOnData: false, saidNoTraining: true });
  }, 60_000);
});

it('the same goes for the Gemini CLI, but not for providers that were known to train from the start', () => {
  writeConfig(['gemini', 'mistral', 'gemini-cli'].map((provider) => agy({ id: provider, provider })));
  expect(loadConfig().accounts.map((a) => [a.trainsOnData, a.askTraining])).toEqual([[false, undefined], [false, undefined], [true, true]]);
});
