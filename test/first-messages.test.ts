import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { describeAccount } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { renderStatusLine } from '../src/statusline.js';
import { loadHealth, saveHealth } from '../src/store.js';
import type { Account } from '../src/types.js';
import { account, mockProvider, tempHome, writeConfig } from './helpers.js';

// What a new user reads in the first hour: each message has to be true and name the next step.
const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const cleanups: (() => unknown)[] = [];
let home = '';
let claude = '';
let bin = '';
beforeEach(() => {
  home = tempHome();
  claude = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-first-claude-'));
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-first-bin-'));
  cleanups.push(() => [claude, bin].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  process.env.FIRST_TEST_KEY = 'demo-key-0123456789';
  cleanups.push(() => { delete process.env.FIRST_TEST_KEY; });
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
/** With no key and no agent program of this computer. */
const run = (args: string[], env: Record<string, string> = {}) => {
  const base: Record<string, string> = { OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', CLAUDE_CONFIG_DIR: claude, HOME: home, USERPROFILE: home, PATH: bin };
  for (const name of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) if (process.env[name]) base[name] = process.env[name]!;
  return spawnSync(process.execPath, [cli, ...args], { env: { ...base, ...env }, encoding: 'utf8', timeout: 30_000 });
};
const program = (name: string, code = 0) => (process.platform === 'win32' ? fs.writeFileSync(path.join(bin, `${name}.cmd`), `@exit /b ${code}\r\n`) : fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 }));
const codex = (over: Partial<Account> = {}) => account({ id: 'codex', provider: 'codex', driver: 'cli', baseUrl: undefined, models: [makeModel('default')], ...over });

describe('an account that takes only public tasks', () => {
  it('says so in the list, in pool_status and in the status line', () => {
    const gem = account({ id: 'gem', provider: 'gemini', trainsOnData: true, apiKey: 'env:FIRST_TEST_KEY' });
    saveHealth({ gem: { state: 'ready' } });
    writeConfig([gem]);
    const a = new Engine().pool()[0]!;
    expect(a.publicOnly).toBe(true);
    expect(describeAccount(a)).toContain('takes only tasks marked public, because the provider may train on prompts');
    expect(renderStatusLine('')).toMatch(/gem .*\(public tasks only\)$/);
    // the user gave the protection up, so the account takes any task
    writeConfig([gem], { protectPrivate: false });
    expect(describeAccount(new Engine().pool()[0]!)).not.toContain('marked public');
    expect(renderStatusLine('')).not.toContain('public');
  });
});
