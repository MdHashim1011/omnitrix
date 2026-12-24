import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { loadHealth, saveHealth } from '../src/store.js';
import type { AccountHealth } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';
import { installPrograms } from './programs.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
let home = '';
let bin = '';
beforeEach(() => {
  home = tempHome();
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-login-'));
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', baseUrl: undefined, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
});
afterEach(() => fs.rmSync(bin, { recursive: true, force: true }));

/** Runs "omnitrix login cx" with a codex whose sign-in ends with this exit code. */
function login(code: number, ...args: string[]) {
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nexit /b ${code}\r\n`);
  else fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
  return spawnSync(process.execPath, [cli, ...(args.length ? args : ['login', 'cx'])], { env: { ...process.env, OMNITRIX_HOME: home, PATH: bin + path.delimiter + process.env.PATH }, encoding: 'utf8', timeout: 20_000 });
}
const before = (h: AccountHealth) => saveHealth({ cx: { ...h, at: Date.now() - 5000 } });

it('a refused account takes tasks again after a sign-in that worked, also in a server that runs already', async () => {
  before({ state: 'auth_error', reason: 'not logged in' });
  const uninstall = installPrograms('codex');
  const server = new Engine();
  try {
    expect(server.pool()[0]!.state).toBe('auth_error');
    expect(login(0).status).toBe(0);
    const until = Date.now() + 10_000;
    while (server.pool()[0]!.state !== 'ready' && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    expect(server.pool()[0]!.state).toBe('ready');
  } finally {
    await server.close();
    uninstall();
  }
}, 40_000);

it('a refused account stays refused after a sign-in that failed', () => {
  before({ state: 'auth_error', reason: 'not logged in' });
  expect(login(3).status).toBe(3);
  expect(loadHealth().cx!.state).toBe('auth_error');
}, 30_000);

it('a sign-in does not clear the refusal of an account that uses a key', () => {
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', baseUrl: undefined, apiKey: 'env:SOME_KEY', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
  before({ state: 'auth_error', reason: 'wrong key' });
  expect(login(0).status).toBe(0);
  expect(loadHealth().cx!.state).toBe('auth_error');
}, 30_000);

it('a tool that only opens, without a sign-in command, is not taken as signed in', () => {
  writeConfig([account({ id: 'cx', provider: 'qwen-code', driver: 'cli', baseUrl: undefined, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
  before({ state: 'auth_error', reason: 'not logged in' });
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'qwen.cmd'), '@exit /b 0\r\n');
  else fs.writeFileSync(path.join(bin, 'qwen'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const r = login(0);
  expect(r.stdout).toContain('omnitrix test cx');
  expect(loadHealth().cx!.state).toBe('auth_error');
}, 30_000);

it('a sign-in does not end a rest for a used-up quota', () => {
  before({ state: 'exhausted', until: Date.now() + 3600_000, reason: 'usage limit reached' });
  expect(login(0).status).toBe(0);
  expect(loadHealth().cx).toMatchObject({ state: 'exhausted', reason: 'usage limit reached' });
}, 30_000);

it('an account that is added again under its old id and signed in at once is not refused', () => {
  writeConfig([]);
  before({ state: 'auth_error', reason: 'not logged in' });
  expect(login(0, 'add', 'codex', '--id', 'cx', '--login').status).toBe(0);
  expect(loadHealth().cx!.state).toBe('ready');
}, 30_000);
