import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { renderStatusLine } from '../src/statusline.js';
import { loadHealth, saveHealth } from '../src/store.js';
import { fingerprint } from '../src/team.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A PATH with only a fake codex, which prints this text and ends with this code (and cmd.exe, to start it). */
function onlyCodex(says: string, code: number): string {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-first-'));
  cleanups.push(() => fs.rmSync(bin, { recursive: true, force: true }));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `process.stdin.resume();process.stderr.write(${JSON.stringify(says)});process.exitCode=${code};`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  return [bin, ...(process.platform === 'win32' ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')] : [])].join(path.delimiter);
}
const codex = (home: string) => account({ id: 'cx', provider: 'codex', driver: 'cli', baseUrl: undefined, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') });

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const run = (home: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1' }, encoding: 'utf8', timeout: 20_000 });
// "omnitrix init" finds what is installed and says what it would connect; "omnitrix add" alone stops with an error
const START = /omnitrix init/;

describe('a new user with no accounts is pointed to omnitrix init', () => {
  it('by omnitrix list', () => {
    const r = run(tempHome(), 'list');
    expect(r.stdout).toMatch(START);
    expect(r.stdout).toContain('omnitrix providers');
  });

  it('by omnitrix doctor, which also says what is wrong', () => {
    const r = run(tempHome(), 'doctor');
    expect(r.stdout).toMatch(/FAIL\s+0 accounts: run "omnitrix init"/);
  });

  it('by the error of a task that no account can take', async () => {
    tempHome();
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'Say hi.' }]);
    const [done] = await engine.wait([job!.id], 10);
    expect(done!.status).toBe('failed');
    expect(done!.error).toMatch(START);
    expect(done!.error).not.toMatch(/"omnitrix add"/);
  });

  it('by the status line, with a command that works as it is written', () => {
    tempHome();
    // "omnitrix add" alone stops with an error
    expect(renderStatusLine('')).toBe('omnitrix: no accounts (omnitrix init --apply)');
  });

  it('while doctor counts one account in the singular', () => {
    const home = tempHome();
    writeConfig([account({ id: 'a', enabled: false })]);
    expect(run(home, 'doctor').stdout).toMatch(/ ok \s+1 account\b(?!s)/);
  });
});

describe('an agent CLI that nobody signed in', () => {
  /** init with only the fake codex and no key; a local model server that runs on this computer is found as well. */
  function init(home: string, PATH: string) {
    const env: Record<string, string> = { OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', PATH, HOME: home, USERPROFILE: home };
    for (const name of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) if (process.env[name]) env[name] = process.env[name]!;
    return spawnSync(process.execPath, [cli, 'init', '--apply', '--no-open'], { env, encoding: 'utf8', timeout: 30_000 });
  }

  it('is named at the very end of init --apply, until it signs in', () => {
    const home = tempHome();
    const PATH = onlyCodex('', 0);
    const last = (out: string) => out.trimEnd().split(/\r?\n/).at(-1);
    expect(last(init(home, PATH).stdout)).toBe('  omnitrix login codex');
    // the plugin brings what setup-claude adds, so its users are not sent there
    expect(init(home, PATH).stdout).toContain('if you did not install the omnitrix plugin there, run "omnitrix setup-claude" once');
    // a second look still says so
    expect(last(init(home, PATH).stdout)).toBe('  omnitrix login codex');
    saveHealth({ codex: { state: 'auth_error', reason: 'refused' } });
    expect(last(init(home, PATH).stdout)).toBe('  omnitrix login codex');
    saveHealth({ codex: { state: 'ready' } });
    expect(init(home, PATH).stdout).not.toContain('omnitrix login codex');
  }, 120_000);

  it('is named again when it was removed and added with a new, empty profile', () => {
    const home = tempHome();
    const PATH = onlyCodex('', 0);
    init(home, PATH);
    saveHealth({ codex: { state: 'ready' }, 'codex/m': { state: 'cooling', until: Date.now() + 3600_000 }, other: { state: 'ready' } });
    run(home, 'remove', 'codex', '--purge');
    expect(Object.keys(loadHealth())).toEqual(['other']);
    // switching it on is no sign-in
    init(home, PATH);
    run(home, 'enable', 'codex');
    expect(init(home, PATH).stdout).toMatch(/omnitrix login codex\s*$/);
  }, 120_000);

  it('keeps the advice to restart when omnitrix had no key to send', async () => {
    tempHome();
    writeConfig([account({ id: 'deepseek', provider: 'deepseek', apiKey: 'env:NOT_SET_HERE_KEY' })]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const [done] = await engine.wait([engine.dispatch([{ title: 't', type: 'writing', prompt: 'Say hi.' }])[0]!.id], 20);
    expect(done!.error).toMatch(/^all attempts failed\. last error: no API key for deepseek/);
    expect(loadHealth().deepseek!.reason).toMatch(/^no API key for deepseek: .*restart Claude Code/);
  }, 30_000);

  it('gives the command in the error of the job, in the pool and in the next refusal', async () => {
    const home = tempHome();
    const oldPath = process.env.PATH;
    process.env.PATH = onlyCodex(`Error: not logged in ${'x'.repeat(400)}\n`, 1);
    cleanups.push(() => { process.env.PATH = oldPath; });
    writeConfig([codex(home)]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const ask = async () => (await engine.wait([engine.dispatch([{ title: 't', type: 'writing', prompt: 'Say hi.' }])[0]!.id], 20))[0]!;
    const first = await ask();
    expect(first.status).toBe('failed');
    expect(first.error).toMatch(/^all attempts failed\. refused: cx: run "omnitrix login cx" in a terminal to sign in\. last error: .*not logged in/s);
    expect(engine.pool()[0]!.reason).toMatch(/^run "omnitrix login cx" in a terminal to sign in: /);
    expect(loadHealth().cx!.reason!.length).toBeLessThanOrEqual(160);
    expect((await ask()).error).toMatch(/^no account can take this task\. cx: auth_error: run "omnitrix login cx"/);
  }, 60_000);
});

describe('an account whose provider may train on prompts', () => {
  const alone = () => account({ id: 'gem', provider: 'gemini', trainsOnData: true });
  async function refusal(accounts = [alone()], settings = {}, task = {}) {
    tempHome();
    writeConfig(accounts, settings);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'Say hi.', ...task }]);
    const [done] = await engine.wait([job!.id], 10);
    expect(done!.status).toBe('failed');
    return done!.error!;
  }

  it('still takes no private task, and the error says what the user can decide', async () => {
    const error = await refusal();
    expect(error).toMatch(/gem: private task: this provider may train on prompts\. Every task is private unless it says otherwise, so ask the user/);
    expect(error).toContain('privacy "public"');
    expect(error).toContain('"omnitrix set gem --no-trains-on-data"');
  });

  it('is not explained when training is not what stops the task', async () => {
    expect(await refusal([alone()], {}, { privacy: 'secret' })).not.toMatch(/ask the user|--no-trains-on-data/);
    expect(await refusal([account({ id: 'off', enabled: false })])).not.toMatch(/ask the user|--no-trains-on-data/);
  });

  it('names no command for a team account, whose flag follows the team file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-team-first-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'omnitrix.team.json');
    const text = JSON.stringify({ version: 1, name: 'Acme', accounts: [{ id: 'acme', provider: 'gemini', keyEnv: 'ACME_FIRST_KEY', models: ['m'] }] });
    fs.writeFileSync(file, text);
    const error = await refusal([], { team: { file, user: 'dev', sha256: fingerprint(text) } });
    expect(error).toContain('acme: private task: this provider may train on prompts');
    expect(error).toContain('ask the user');
    expect(error).not.toContain('omnitrix set');
  });

  it('is explained once when it is added, and an ordinary account is not', () => {
    const home = tempHome();
    const added = run(home, 'add', 'mistral', '--key-env', 'NOT_SET_HERE', '--model', 'm1').stdout;
    expect(added).toMatch(/note: omnitrix gives mistral only tasks marked public, .*omnitrix set mistral --no-trains-on-data/);
    expect(run(home, 'add', 'deepseek', '--key-env', 'NOT_SET_HERE', '--model', 'm1').stdout).not.toContain('marked public');
    // the note is about the protection, which stays on
    expect(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).accounts[0].trainsOnData).toBe(true);
    run(home, 'settings', '--protect-private', 'off');
    expect(run(home, 'add', 'gemini', '--key-env', 'NOT_SET_HERE', '--model', 'm1').stdout).not.toContain('marked public');
  }, 60_000);
});
