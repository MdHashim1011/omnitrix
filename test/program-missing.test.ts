import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { missingProgram } from '../src/drivers/cli.js';
import { Engine } from '../src/engine.js';
import { describeAccount } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { renderStatusLine } from '../src/statusline.js';
import { loadHealth, saveHealth } from '../src/store.js';
import { recordUsage } from '../src/usage.js';
import type { Account } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A new user adds Codex before Codex is installed. The first task used to wait two minutes before it said so, and the
// account was shown as not signed in, and later as ready.
const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const INSTALL = '"codex" is not installed or not on PATH; to install it, run "npm install -g @openai/codex"';
const cleanups: (() => unknown)[] = [];
let home = '';
let bin = '';
beforeEach(() => {
  home = tempHome();
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-empty-path-'));
  const old = process.env.PATH;
  process.env.PATH = bin;
  cleanups.push(() => { process.env.PATH = old; });
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
const codex = (over: Partial<Account> = {}) => account({ id: 'cx', provider: 'codex', driver: 'cli', baseUrl: undefined, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx'), ...over });
const install = () => (process.platform === 'win32' ? fs.writeFileSync(path.join(bin, 'codex.cmd'), '@exit /b 1\r\n') : fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 }));
const run = (...args: string[]) => {
  const env: Record<string, string> = { OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', PATH: bin, HOME: home, USERPROFILE: home };
  for (const name of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) if (process.env[name]) env[name] = process.env[name]!;
  return spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 30_000 });
};
async function ask(task = {}) {
  const engine = new Engine();
  cleanups.push(() => engine.close());
  const t0 = Date.now();
  const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'Say hi.', ...task }]);
  return { job: (await engine.wait([job!.id], 20))[0]!, took: Date.now() - t0, engine };
}

describe('an account whose agent program is not installed', () => {
  it('fails a task at once, with the command that installs the program, and is not marked for it', async () => {
    writeConfig([codex()]);
    const { job, took } = await ask();
    expect(job.status).toBe('failed');
    expect(job.error).toContain(`cx: ${INSTALL}`);
    expect(job.error).not.toContain('login');
    expect(job.attempts).toEqual([]);
    expect(took).toBeLessThan(5_000);
    expect(loadHealth().cx).toBeUndefined();
  }, 30_000);

  it('leaves the task to another account, also when the task named it', async () => {
    const api = await mockProvider(() => ({ json: chatReply('hello') }));
    cleanups.push(() => api.close());
    process.env.PROGRAM_TEST_KEY = 'demo-key-0123456789';
    cleanups.push(() => { delete process.env.PROGRAM_TEST_KEY; });
    writeConfig([codex(), account({ id: 'api', baseUrl: api.url, apiKey: 'env:PROGRAM_TEST_KEY' })]);
    expect((await ask()).job).toMatchObject({ status: 'done', accountId: 'api' });
    const named = (await ask({ use: 'cx' })).job;
    expect(named).toMatchObject({ status: 'done', accountId: 'api', movedFrom: { use: 'cx' } });
    expect(named.movedFrom!.reason).toContain('npm install -g @openai/codex');
    const strict = (await ask({ use: 'cx', strict: true })).job;
    expect(strict.status).toBe('failed');
    expect(strict.error).toContain(INSTALL);
  }, 60_000);

  it.each([undefined, { state: 'ready' as const }, { state: 'offline' as const, until: Date.now() - 1000, reason: 'old' }, { state: 'offline' as const, until: Date.now() + 600_000, reason: 'failed 3 times in a row' }])('is never shown as ready, nor sent to sign in (health %j)', (health) => {
    writeConfig([codex()]);
    if (health) saveHealth({ cx: health });
    const a = new Engine().pool()[0]!;
    expect(a).toMatchObject({ state: 'offline', reason: INSTALL, until: undefined });
    expect(describeAccount(a)).not.toContain('login');
    expect(renderStatusLine('')).toBe('omnitrix 0/1 ready · cx not installed');
  });

  it('needs nothing but the program to work again', () => {
    writeConfig([codex()]);
    saveHealth({ cx: { state: 'ready' } });
    install();
    expect(missingProgram(codex())).toBeUndefined();
    expect(new Engine().pool()[0]!.state).toBe('ready');
  });

  it('stays an account to wait for while its program is away for a moment, as during an update', () => {
    writeConfig([codex()]);
    install();
    expect(missingProgram(codex())).toBeUndefined();
    for (const name of fs.readdirSync(bin)) fs.rmSync(path.join(bin, name));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now');
    cleanups.push(() => clock.mockRestore());
    for (const seconds of [1, 60, 119]) {
      clock.mockReturnValue(now + seconds * 1000);
      expect(missingProgram(codex()), `${seconds} s`).toBeUndefined();
    }
    clock.mockReturnValue(now + 125_000);
    expect(missingProgram(codex())).toBe(INSTALL);
  });

  it('is not shown as missing by a process with another PATH, once it has answered another one', async () => {
    writeConfig([codex()]);
    saveHealth({ cx: { state: 'ready' } });
    const engine = new Engine();
    cleanups.push(() => engine.close());
    recordUsage({ ts: Date.now() - 3_600_000, accountId: 'cx', model: 'default', inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 5 });
    expect(engine.pool()[0]!.state).toBe('offline');
    recordUsage({ ts: Date.now() + 1, accountId: 'cx', model: 'default', inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 5 });
    // the usage log is read again every two seconds
    await vi.waitFor(() => expect(engine.pool()[0]!).toMatchObject({ state: 'ready', reason: undefined }), 5_000);
  });

  it('is left alone while it is switched off, and an API account has no program', () => {
    writeConfig([codex({ enabled: false }), account({ id: 'api' })]);
    expect(new Engine().pool().map((a) => a.state)).toEqual(['disabled', 'ready']);
  });

  it('is explained by add, login, test, list and doctor, each with the install command', () => {
    const added = run('add', 'codex');
    expect(added.status).toBe(0);
    expect(added.stdout).toContain(`codex cannot work yet: ${INSTALL}. Then run: omnitrix login codex`);
    expect(added.stdout).not.toMatch(/^(next|check it with):/m);
    const [login, test, list, doctor] = [run('login', 'codex'), run('test', 'codex'), run('list'), run('doctor')];
    for (const r of [login, test]) expect(r.stderr).toContain(INSTALL);
    expect(list.stdout).toMatch(/^0\/1 accounts available/);
    expect(list.stdout).toContain(INSTALL);
    expect(doctor.stdout).toContain(`FAIL  codex: ${INSTALL}`);
    expect(doctor.status).toBe(1);
    expect(list.stdout + doctor.stdout).not.toContain('omnitrix login');
  }, 60_000);

  it('names a way to get every agent program', () => {
    for (const provider of ['codex', 'claude-code', 'gemini-cli', 'qwen-code', 'antigravity', 'copilot', 'opencode']) expect(missingProgram(codex({ provider })), provider).toMatch(/to install it, (run "npm install -g \S+"|see https:\/\/\S+)$/);
  });
});
