import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OPENCODE_READ_ONLY, runCli } from '../src/drivers/cli.js';
import { Engine } from '../src/engine.js';
import { describeAccount } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { getProvider } from '../src/providers.js';
import { loadConfig, updateConfig } from '../src/store.js';
import type { Account } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

// OpenCode can be signed in to any provider, and omnitrix cannot see which one
let home = '';
let undo = () => {};
beforeEach(() => {
  home = tempHome();
});
afterEach(() => {
  undo();
  undo = () => {};
  delete process.env.OPENCODE_PERMISSION;
});

const oc = (over: Partial<Account> = {}) => account({ id: 'oc', provider: 'opencode', driver: 'cli', baseUrl: undefined, trainsOnData: false, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'oc'), ...over });
const omnitrix = (...args: string[]) => {
  const r = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), ...args], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
};
const now = () => loadConfig().accounts[0]!;

/** A stand-in on PATH that notes the settings it was given. */
function fakeOpenCode(): () => any[] {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-opencode-'));
  const seen = path.join(bin, 'seen.jsonl');
  const script = path.join(bin, 'fake.js');
  fs.writeFileSync(script, `process.stdin.resume();process.stdin.on('end',()=>{
  require('fs').appendFileSync(${JSON.stringify(seen)},JSON.stringify({config:JSON.parse(process.env.OPENCODE_CONFIG_CONTENT||'null'),permission:process.env.OPENCODE_PERMISSION||null})+'\\n');
  console.log(JSON.stringify({type:'text',part:{type:'text',text:'ok'}}));
});`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'opencode.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'opencode'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  undo = () => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true });
  };
  return () => fs.readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

async function withEngine<T>(use: (engine: Engine) => T): Promise<T> {
  const engine = new Engine();
  try {
    return use(engine);
  } finally {
    await engine.close();
  }
}
const takes = (privacy: 'private' | 'public') => withEngine((e) => e.preview({ title: 't', type: 'review', prompt: 'x', privacy }).candidates.map((c) => c.accountId));

describe('an OpenCode account', () => {
  it('that an older omnitrix saved gets only public tasks until the user answers once', async () => {
    fakeOpenCode();
    writeConfig([oc()]);
    expect(await takes('private')).toEqual([]);
    expect(await takes('public')).toEqual(['oc']);
    updateConfig((cfg) => void (cfg.accounts[0]!.label = 'new name'));
    expect(now()).toMatchObject({ trainsOnData: true, askTraining: true });
    expect(await withEngine((e) => describeAccount(e.pool()[0]!))).toContain('omnitrix set oc --no-trains-on-data');
    omnitrix('set', 'oc', '--no-trains-on-data');
    expect(now()).toMatchObject({ trainsOnData: false, saidNoTraining: true });
    expect(await takes('private')).toEqual(['oc']);
    omnitrix('set', 'oc', '--trains-on-data');
    expect(await takes('private')).toEqual([]);
    expect(now().saidNoTraining).toBeUndefined();
    expect(now().askTraining).toBeUndefined();
  }, 60_000);

  it('is added for public tasks, and says why', () => {
    expect(getProvider('opencode')?.trainsOnData).toBe(true);
    const said = omnitrix('add', 'opencode');
    expect(said).toMatch(/cannot see which provider or plan/);
    expect(said).toMatch(/only tasks marked public/);
    expect(now().trainsOnData).toBe(true);
    omnitrix('add', 'opencode', '--id', 'mine', '--no-trains-on-data');
    expect(loadConfig().accounts[1]).toMatchObject({ trainsOnData: false, saidNoTraining: true });
  }, 60_000);

  it('does not change the mark of API accounts that do code tasks through OpenCode', () => {
    writeConfig([account({ id: 'ds', provider: 'deepseek', trainsOnData: false }), account({ id: 'mi', provider: 'mistral', trainsOnData: true })]);
    expect(loadConfig().accounts.map((a) => [a.trainsOnData, a.askTraining])).toEqual([[false, undefined], [true, undefined]]);
  });
});

// What the real OpenCode 1.19.6 does with these settings was checked by hand: only read, grep and glob are offered.
describe('the rights of an OpenCode run', () => {
  it('are to read only, unless the task edits code', async () => {
    const seen = fakeOpenCode();
    process.env.OPENCODE_PERMISSION = '{"*":"allow"}';
    for (const edit of [false, true]) await runCli({ account: oc(), model: 'default', prompt: 'x', timeoutMs: 60_000 }, edit);
    expect(seen()).toEqual([{ config: OPENCODE_READ_ONLY, permission: null }, { config: null, permission: null }]);
  }, 60_000);

  it('come from an agent of its own that allows nothing but reading', () => {
    const { permission } = OPENCODE_READ_ONLY.agent[OPENCODE_READ_ONLY.default_agent as 'omnitrix-read-only'];
    // the last rule that fits counts, so the general refusal has to come first
    expect(Object.keys(permission)[0]).toBe('*');
    expect(permission['*']).toBe('deny');
    expect(Object.entries(permission).filter(([, v]) => v !== 'deny').map(([k]) => k)).toEqual(['read', 'grep', 'glob', 'list']);
    expect(permission.read).toMatchObject({ '*.env': 'deny' });
  });
});
