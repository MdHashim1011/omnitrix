import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lacksKey, missingKey, setKeyCommand } from '../src/drivers/http.js';
import { Engine } from '../src/engine.js';
import { availableLine, describeAccount } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { renderStatusLine } from '../src/statusline.js';
import { loadHealth, saveHealth, setSecret } from '../src/store.js';
import { recordUsage, wasChecked } from '../src/usage.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// An account that could not work was shown as ready until its first task failed.
const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const NAME = 'OMNITRIX_TEST_CHECK_KEY';
const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
  process.env[NAME] = 'demo-key-0123456789';
});
afterEach(async () => {
  delete process.env[NAME];
  while (cleanups.length) await cleanups.pop()!();
});
const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', HOME: home, USERPROFILE: home, ...env }, encoding: 'utf8', timeout: 30_000 });
const accounts = () => (fs.existsSync(path.join(home, 'config.json')) ? JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).accounts : []);
const answer = (accountId: string, ts = Date.now()) => recordUsage({ ts, accountId, model: 'test-model', inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 5 });
const view = () => new Engine().pool()[0]!;

describe('an account that nothing has shown to work', () => {
  it('is shown as not checked, and still takes tasks', () => {
    writeConfig([account({ id: 'api', apiKey: `env:${NAME}` })]);
    const a = view();
    expect(a).toMatchObject({ state: 'ready', unchecked: true });
    expect(describeAccount(a)).toMatch(/^- api \[not checked yet\] .*"omnitrix test api" sends one small request/);
    expect(availableLine([a])).toBe('1/1 accounts available (1 not checked yet)');
    expect(renderStatusLine('')).toBe('omnitrix 0/1 ready · api not checked');
    expect(new Engine().preview({ title: 't', type: 'writing', prompt: 'p' }).candidates).toHaveLength(1);
  });

  it('is ready after its first answer', async () => {
    const api = await mockProvider(() => ({ json: chatReply('hello') }));
    cleanups.push(() => api.close());
    writeConfig([account({ id: 'api', baseUrl: api.url, apiKey: `env:${NAME}` })]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    engine.pool();
    renderStatusLine('');
    // looking sends nothing
    expect(api.calls).toHaveLength(0);
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'Say hi.' }]);
    expect((await engine.wait([job!.id], 20))[0]!.status).toBe('done');
    expect(engine.pool()[0]).not.toHaveProperty('unchecked');
    expect(describeAccount(engine.pool()[0]!)).toMatch(/^- api \[ready\]/);
    expect(renderStatusLine('')).toMatch(/^omnitrix 1\/1 ready/);
  }, 30_000);

  it('is not said to lack its key by a process started before the key was set, once it has answered another one', async () => {
    writeConfig([account({ id: 'api', apiKey: `env:${NAME}` })]);
    delete process.env[NAME];
    const engine = new Engine();
    cleanups.push(() => engine.close());
    answer('api', Date.now() - 3_600_000);
    expect(engine.pool()[0]!.state).toBe('auth_error');
    answer('api', Date.now() + 1);
    // the usage log is read again every two seconds
    await vi.waitFor(() => expect(engine.pool()[0]!).toMatchObject({ state: 'ready', reason: undefined }), 5_000);
  });

  it('is ready with an answer in the usage log, but not after a failure that has passed', () => {
    writeConfig([account({ id: 'api', apiKey: `env:${NAME}` })]);
    saveHealth({ api: { state: 'offline', until: Date.now() - 1000, reason: 'cannot reach api' } });
    expect(view()).toMatchObject({ state: 'ready', unchecked: true });
    answer('api');
    expect(view()).not.toHaveProperty('unchecked');
  });

  it('is asked for again after its key changed or it was switched on after a refusal', () => {
    expect(wasChecked({ state: 'ready' }, [])).toBe(true);
    writeConfig([account({ id: 'api', apiKey: `env:${NAME}` })]);
    answer('api', Date.now() - 60_000);
    expect(view()).not.toHaveProperty('unchecked');
    expect(run(['set', 'api', '--key-env', NAME]).status).toBe(0);
    expect(view().unchecked).toBe(true);
    answer('api', Date.now() + 1000);
    expect(view()).not.toHaveProperty('unchecked');
    saveHealth({ api: { state: 'ready' } });
    run(['enable', 'api']);
    expect(loadHealth().api).not.toHaveProperty('unchecked');
    saveHealth({ api: { state: 'auth_error', reason: 'refused' } });
    run(['enable', 'api']);
    expect(loadHealth().api!.unchecked).toBe(true);
  }, 60_000);
});

describe('an account whose key is not there', () => {
  it('is never ready, and says how to set it', () => {
    delete process.env[NAME];
    writeConfig([account({ id: 'api', apiKey: `env:${NAME}` })]);
    expect(view().state).toBe('auth_error');
    expect(view()).not.toHaveProperty('unchecked');
    expect(view().reason).toMatch(new RegExp(`^no API key for api: ${NAME} is not set where omnitrix runs\\. If you have not set it yet, run: (setx ${NAME} "your-key"|echo >> ~/\\.\\w+ 'export ${NAME}="your-key"')\\. Then open a new terminal and restart Claude Code`));
    expect(renderStatusLine('')).toBe('omnitrix 0/1 ready · api no key');
    writeConfig([account({ id: 'api', apiKey: 'secret' })]);
    expect(view().state).toBe('auth_error');
    setSecret('api', 'demo-key-0123456789');
    expect(view().state).toBe('ready');
  });

  // an export alone was gone in the new terminal that the advice asks for
  it.each([
    ['win32', undefined, 'setx MY_KEY "your-key"'],
    ['darwin', undefined, `echo >> ~/.zshrc 'export MY_KEY="your-key"'`],
    ['darwin', '/bin/bash', `echo >> ~/.bashrc 'export MY_KEY="your-key"'`],
    ['linux', '/usr/bin/zsh', `echo >> ~/.zshrc 'export MY_KEY="your-key"'`],
    ['linux', undefined, `echo >> ~/.bashrc 'export MY_KEY="your-key"'`],
  ])('is told a command that lasts, on %s with the shell %s', (platform, shell, command) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform);
    cleanups.push(() => vi.restoreAllMocks());
    vi.stubEnv('SHELL', shell);
    cleanups.push(() => vi.unstubAllEnvs());
    expect(setKeyCommand('MY_KEY')).toBe(command);
  });

  it('keeps the whole advice after a refused task', async () => {
    delete process.env[NAME];
    const late = account({ id: 'an-account-with-a-long-id', apiKey: `env:${NAME}` });
    writeConfig([late]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    await engine.wait([engine.dispatch([{ title: 't', type: 'writing', prompt: 'Say hi.' }])[0]!.id], 20);
    expect(loadHealth()[late.id]!.reason).toBe(missingKey(late));
  }, 30_000);

  it('may be a local server or an agent program, which work without one', () => {
    delete process.env[NAME];
    expect(lacksKey(account({ id: 'l', local: true, apiKey: `env:${NAME}` }))).toBe(false);
    expect(lacksKey(account({ id: 'c', driver: 'cli', provider: 'gemini-cli', apiKey: `env:${NAME}` }))).toBe(false);
    expect(lacksKey(account({ id: 'n' }))).toBe(false);
  });
});

describe('omnitrix add', () => {
  it('adds nothing for a variable that is not set, and says how to set it', () => {
    for (const args of [['add', 'deepseek', '--key-env', 'NOT_SET_HERE'], ['add', 'mistral', '--key-env', 'NOT_SET_HERE']]) {
      const r = run(args);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/NOT_SET_HERE is not set in this terminal, so nothing was added\. Run: (setx|echo .*export) NOT_SET_HERE.*open a new terminal/);
    }
    expect(accounts()).toEqual([]);
    expect(run(['add', 'deepseek'], { DEEPSEEK_API_KEY: '' }).stderr).toMatch(/an API key is needed: .*(setx|export) DEEPSEEK_API_KEY/);
    // the models are named, so the key may follow
    const named = run(['add', 'deepseek', '--key-env', 'NOT_SET_HERE', '--model', 'm1']);
    expect(named.status).toBe(0);
    expect(named.stdout).toMatch(/deepseek cannot work yet: NOT_SET_HERE is not set in this terminal/);
    expect(named.stdout).toMatch(/not checked yet; check it with: omnitrix test deepseek/);
  }, 60_000);

  it('adds nothing when the provider cannot be reached, even one with known models', () => {
    const r = run(['add', 'deepseek', '--key-env', NAME, '--base-url', 'http://127.0.0.1:1']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('could not list models (cannot reach 127.0.0.1:1');
    expect(r.stderr).toContain('nothing was added. Check your internet connection, then run this command again.');
    expect(accounts()).toEqual([]);
  }, 60_000);
});

describe('omnitrix doctor', () => {
  it('fails an account that nobody signed in, with the command that does it', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-codex-'));
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), '@exit /b 1\r\n');
    else fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', baseUrl: undefined, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
    const doctor = () => run(['doctor'], { PATH: bin });
    const r = doctor();
    expect(r.stdout).toContain('FAIL  cx: not signed in yet; run "omnitrix login cx", or "omnitrix test cx" if it is signed in already');
    expect(r.status).toBe(1);
    saveHealth({ cx: { state: 'ready' } });
    expect(doctor().stdout).not.toContain('FAIL');
  }, 60_000);

  it('says that a key variable is not set, and counts one model as one', () => {
    writeConfig([account({ id: 'api', apiKey: 'env:NOT_SET_HERE' })]);
    const r = run(['doctor']);
    expect(r.stdout).toMatch(/FAIL {2}api: API key from NOT_SET_HERE, which is not set in this terminal\. Run: (setx NOT_SET_HERE "your-key"|echo >> ~\/\.\w+rc 'export NOT_SET_HERE="your-key"')\. Then/);
    expect(r.stdout).toMatch(/api: 1 model$/m);
  }, 30_000);
});
