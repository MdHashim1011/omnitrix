import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempHome } from './helpers.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function setup() {
  const home = tempHome();
  const claude = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-claude-'));
  // a PATH folder without Claude Code; fakeClaude puts one there
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-nobin-'));
  cleanups.push(() => {
    for (const d of [claude, bin]) fs.rmSync(d, { recursive: true, force: true });
  });
  const env = { ...process.env, OMNITRIX_HOME: home, CLAUDE_CONFIG_DIR: claude, PATH: bin };
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 20_000 });
  const config = () => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  return { run, config, claude, bin, home };
}

/** A claude command that notes its arguments; it ends with `add` for "mcp add" and with `get` for "mcp get". */
function fakeClaude(bin: string, add = 0, get = 1): () => string {
  const out = path.join(bin, 'calls.txt');
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), `@echo off\r\necho %*>> "${out}"\r\nif "%~2"=="get" exit /b ${get}\r\nexit /b ${add}\r\n`);
  else fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "$*" >> "${out}"\n[ "$2" = get ] && exit ${get}\nexit ${add}\n`, { mode: 0o755 });
  return () => fs.readFileSync(out, 'utf8');
}

describe('setup-claude and the registration of the server', () => {
  const RESTART = 'Restart Claude Code, then ask it to "use omnitrix"';

  it('says at the end, with exit code 1, that nothing is registered when there is no claude command', () => {
    const { run } = setup();
    const r = run('setup-claude', '--no-skill', '--no-hook', '--no-statusline');
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain(RESTART);
    expect(r.stderr).toMatch(/omnitrix is not registered in Claude Code yet.*step 1/);
    // only looking is not a failure
    expect(run('setup-claude', '--dry-run').status).toBe(0);
  }, 180_000);

  it('says so too when Claude Code refuses and does not know omnitrix', () => {
    const { run, bin } = setup();
    fakeClaude(bin, 1, 1);
    const r = run('setup-claude', '--no-skill', '--no-hook', '--no-statusline');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('omnitrix is not registered in Claude Code yet');
  }, 180_000);

  it('succeeds on a later run, when omnitrix is registered already', () => {
    const { run, bin } = setup();
    const calls = fakeClaude(bin, 1, 0);
    const r = run('setup-claude', '--no-skill', '--no-hook', '--no-statusline');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('already registered');
    expect(r.stdout).toContain(RESTART);
    expect(calls()).toMatch(/"?mcp"? "?get"? "?omnitrix"?/);
  }, 180_000);

  it('asks Claude Code once when the registration works', () => {
    const { run, bin } = setup();
    const calls = fakeClaude(bin);
    const r = run('setup-claude', '--no-skill', '--no-hook', '--no-statusline');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(RESTART);
    expect(calls().trim().split(/\r?\n/)).toHaveLength(1);
  }, 180_000);
});

describe('numbers given on the command line', () => {
  it('refuses a count that is not a plain whole number, instead of reading its first digits', () => {
    const { run, config } = setup();
    expect(run('add', 'ollama', '--model', 'llama3').status).toBe(0);
    for (const bad of ['1e3', '5abc', '1.5', '0x10', '-2', '']) {
      const r = run('set', 'ollama', '--rpd', bad);
      expect(r.status, bad).not.toBe(0);
      expect(r.stderr).toMatch(/not a whole number/);
    }
    expect(config().accounts[0].limits.requestsPerDay).toBeUndefined();
    expect(run('set', 'ollama', '--rpd', ' 1000 ').status).toBe(0);
    expect(config().accounts[0].limits.requestsPerDay).toBe(1000);
  }, 180_000);

  it('refuses a price that is not a number of zero or more, instead of saving null or a negative cost', () => {
    const { run, config } = setup();
    expect(run('add', 'ollama', '--model', 'llama3').status).toBe(0);
    for (const bad of ['abc', '-1', 'Infinity', '1e400', '']) {
      const r = run('model', 'ollama', 'llama3', '--input-price', bad);
      expect(r.status, bad).not.toBe(0);
      expect(r.stderr).toMatch(/not a price/);
    }
    expect(config().accounts[0].models[0].inputPrice).toBeUndefined();
    expect(run('model', 'ollama', 'llama3', '--input-price', '0.15', '--output-price', '0').status).toBe(0);
    expect(config().accounts[0].models[0]).toMatchObject({ inputPrice: 0.15, outputPrice: 0 });
  }, 180_000);
});

describe('setup-claude and a status line of your own', () => {
  const settings = (claude: string) => JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));

  it('leaves a status line script whose name only contains "statusline"', () => {
    const { run, claude, bin } = setup();
    fakeClaude(bin);
    // the name Claude Code itself gives the script it writes for a custom status line
    const own = { type: 'command', command: 'bash ~/.claude/statusline-command.sh' };
    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ statusLine: own }));
    const r = run('setup-claude', '--no-skill', '--no-hook');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/already have a status line/);
    expect(settings(claude).statusLine).toEqual(own);
  }, 180_000);

  it('still replaces its own status line, also one started by path from another folder name', () => {
    const { run, claude, bin } = setup();
    fakeClaude(bin);
    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: '"C:\\node\\node.exe" "D:\\tools\\swarm\\dist\\cli.js" statusline' } }));
    expect(run('setup-claude', '--no-skill', '--no-hook').status).toBe(0);
    expect(settings(claude).statusLine.command).toBe(`"${process.execPath}" "${cli}" statusline`);
  }, 180_000);

  it('keeps the first backup of the settings when it runs again', () => {
    const { run, claude, bin } = setup();
    fakeClaude(bin);
    const file = path.join(claude, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ theme: 'mine' }));
    expect(run('setup-claude', '--no-skill', '--no-hook').status).toBe(0);
    expect(run('setup-claude', '--no-skill', '--no-hook').status).toBe(0);
    expect(JSON.parse(fs.readFileSync(`${file}.bak-omnitrix`, 'utf8'))).toEqual({ theme: 'mine' });
  }, 180_000);

  it.runIf(process.platform === 'win32')('hands a .cmd Claude Code each path whole, even one with a space and an ampersand', () => {
    const { run, bin } = setup();
    const out = path.join(bin, 'args.txt');
    fs.writeFileSync(path.join(bin, 'claude.cmd'), `@echo off\r\necho %*> "${out}"\r\n`);
    expect(run('setup-claude', '--no-skill', '--no-hook', '--no-statusline').status).toBe(0);
    const line = fs.readFileSync(out, 'utf8');
    expect(line).toContain(`"${cli}" "mcp"`);
    expect(line).toContain(`"${process.execPath}"`);
  }, 180_000);
});

describe('remove --purge', () => {
  it('deletes a profile folder only inside the profiles folder of omnitrix', () => {
    const { run, home } = setup();
    expect(run('add', 'ollama', '--model', 'llama3').status).toBe(0);
    expect(run('add', 'ollama', '--id', 'second', '--model', 'llama3').status).toBe(0);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-mine-'));
    cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));
    const own = path.join(home, 'profiles', 'second');
    fs.mkdirSync(own, { recursive: true });
    const file = path.join(home, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.accounts[0].profileDir = outside;
    cfg.accounts[1].profileDir = own;
    fs.writeFileSync(file, JSON.stringify(cfg));
    expect(run('remove', cfg.accounts[0].id, '--purge').status).toBe(0);
    expect(fs.existsSync(outside)).toBe(true);
    // the profiles folder itself, also written another way, holds every account's login
    expect(run('add', 'ollama', '--id', 'third', '--model', 'llama3').status).toBe(0);
    const again = JSON.parse(fs.readFileSync(file, 'utf8'));
    again.accounts.find((a: { id: string }) => a.id === 'third').profileDir = path.join(home, process.platform === 'win32' ? 'PROFILES' : 'profiles', '.');
    fs.writeFileSync(file, JSON.stringify(again));
    expect(run('remove', 'third', '--purge').status).toBe(0);
    expect(fs.existsSync(own)).toBe(true);
    expect(run('remove', 'second', '--purge').status).toBe(0);
    expect(fs.existsSync(own)).toBe(false);
  }, 180_000);
});
