import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { fromNpx } from '../src/installed.js';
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

describe('an account that rests', () => {
  async function ask(engine: Engine) {
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'Say hi.' }]);
    return (await engine.wait([job!.id], 20))[0]!;
  }

  it('keeps the reason in every later refusal', async () => {
    writeConfig([account({ id: 'api', apiKey: 'env:FIRST_TEST_KEY' })]);
    saveHealth({ api: { state: 'exhausted', until: Date.now() + 5 * 3600_000, reason: 'HTTP 429: try again in 5h' } });
    const engine = new Engine();
    cleanups.push(() => engine.close());
    expect((await ask(engine)).error).toMatch(/api: exhausted until .* \(HTTP 429: try again in 5h\)/);
  }, 30_000);

  it.each([[402, 'Insufficient Balance', true], [400, 'Your credit balance is too low to access the API', true], [429, 'You exceeded your current quota, please check your plan and billing details', false]])('asks for credit only when it is used up (HTTP %i, %s)', async (status, message, credit) => {
    const api = await mockProvider(() => ({ status, json: { error: { message } } }));
    cleanups.push(() => api.close());
    writeConfig([account({ id: 'api', baseUrl: api.url, apiKey: 'env:FIRST_TEST_KEY' })]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    await ask(engine);
    const { reason } = loadHealth().api!;
    if (credit) expect(reason).toMatch(/^no credit left; add some at the provider, then run "omnitrix test api": /);
    else expect(reason).not.toContain('no credit');
    expect(reason).toContain(message.slice(0, 20));
  }, 30_000);
});

describe('omnitrix add for an agent program that is connected already', () => {
  it('names the sign-in instead of making a second, empty account', () => {
    program('codex', 1);
    writeConfig([codex()]);
    const again = run(['add', 'codex', '--login']);
    expect(again.status).toBe(1);
    expect(again.stderr).toMatch(/codex already connects ChatGPT \/ Codex CLI\. To sign it in, run: omnitrix login codex\. .*--label "My second account" --login/);
    const ids = () => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).accounts.map((a: { id: string }) => a.id);
    expect(ids()).toEqual(['codex']);
    // on purpose it still works, and so does another provider
    expect(run(['add', 'codex', '--label', 'Second']).status).toBe(0);
    expect(run(['add', 'codex', '--id', 'third']).status).toBe(0);
    expect(run(['add', 'qwen-code']).status).toBe(0);
    expect(ids()).toEqual(['codex', 'second', 'third', 'qwen-code']);
  }, 60_000);
});

describe('small messages', () => {
  it('names the accounts that exist when an id does not', () => {
    writeConfig([account({ id: 'my-chatgpt-plus' }), account({ id: 'b' })]);
    for (const args of [['test', 'codex'], ['login', 'codex'], ['models', 'codex']]) expect(run(args).stderr, args[0]).toContain('no account "codex"; the accounts are: my-chatgpt-plus, b');
  }, 30_000);

  it('tells a user without accounts how to start', () => {
    expect(run(['route', 'hi']).stdout).toMatch(/nobody can take this task: no accounts yet\. Run "omnitrix init"/);
    expect(run(['test', 'x']).stderr).toMatch(/no account "x": no accounts yet\. Run "omnitrix init"/);
    // with accounts, the reason is another one
    writeConfig([account({ id: 'gem', trainsOnData: true })]);
    const other = run(['route', 'hi']).stdout;
    expect(other).toContain('nobody can take this task');
    expect(other).not.toContain('no accounts yet');
  }, 30_000);

  it('knows an omnitrix that npx started', () => {
    expect(fromNpx(String.raw`C:\Users\x\AppData\Local\npm-cache\_npx\1a2b\node_modules\omnitrix\dist\cli.js`)).toBe(true);
    expect(fromNpx('/home/x/.npm/_npx/1a2b/node_modules/omnitrix/dist/cli.js')).toBe(true);
    expect(fromNpx(cli)).toBe(false);
    expect(fromNpx('/usr/lib/node_modules/omnitrix/dist/cli.js')).toBe(false);
  });

  it('gives the port of a dashboard on another port with the command that stops it', () => {
    const port = 47_000 + (process.pid % 900);
    const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const started = run(['dashboard', '--port', String(port), '--no-open'], env);
    const stop = /stop it with "omnitrix (dashboard --stop --port \d+)"/.exec(started.stdout)?.[1];
    const stopped = run((stop ?? `dashboard --stop --port ${port}`).split(' '), env);
    expect(stop).toBe(`dashboard --stop --port ${port}`);
    expect(stopped.stdout).toContain('dashboard stopped');
    expect(run(['dashboard', '--stop', '--port', String(port)], env).stdout).toMatch(/no dashboard of this data folder was stopped: none answered on port \d+\. For one on another port, add --port/);
  }, 90_000);
});

describe('setup-claude', () => {
  const file = () => path.join(claude, 'settings.json');
  const settings = () => JSON.parse(fs.readFileSync(file(), 'utf8'));

  it('makes no copy of settings that omnitrix has already changed', () => {
    program('claude');
    const first = run(['setup-claude', '--no-skill']);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).not.toContain('a copy from before');
    expect(first.stdout).toContain('omnitrix setup-claude --remove');
    run(['setup-claude', '--no-skill']);
    expect(fs.existsSync(`${file()}.bak-omnitrix`)).toBe(false);
    // one of the two entries is enough to know
    for (const key of ['hooks', 'statusLine']) {
      fs.writeFileSync(file(), JSON.stringify({ [key]: settings()[key] }));
      run(['setup-claude', '--no-skill']);
      expect(fs.existsSync(`${file()}.bak-omnitrix`), key).toBe(false);
    }
    fs.writeFileSync(file(), JSON.stringify({ theme: 'mine' }));
    expect(run(['setup-claude', '--no-skill']).stdout).toContain(`a copy from before the first setup is in ${file()}.bak-omnitrix`);
    expect(JSON.parse(fs.readFileSync(`${file()}.bak-omnitrix`, 'utf8'))).toEqual({ theme: 'mine' });
    // the first copy stays, whatever happens to the settings later
    fs.writeFileSync(file(), JSON.stringify({ theme: 'later' }));
    run(['setup-claude', '--no-skill']);
    expect(JSON.parse(fs.readFileSync(`${file()}.bak-omnitrix`, 'utf8'))).toEqual({ theme: 'mine' });
  }, 90_000);

  it('reads settings that PowerShell saved with a mark at the start', () => {
    program('claude');
    fs.writeFileSync(file(), '\uFEFF{"theme":"mine"}');
    expect(run(['setup-claude', '--no-skill']).status).toBe(0);
    expect(settings()).toMatchObject({ theme: 'mine', statusLine: { type: 'command' } });
    fs.writeFileSync(file(), '[]');
    expect(run(['setup-claude', '--no-skill']).status).toBe(1);
    expect(fs.readFileSync(file(), 'utf8')).toBe('[]');
  }, 60_000);

  it('names the program that is missing, and how to keep a status line of your own', () => {
    fs.writeFileSync(file(), JSON.stringify({ statusLine: { type: 'command', command: 'my-line' } }));
    const r = run(['setup-claude', '--no-skill']);
    expect(r.stdout).toMatch(/"claude" command was not found\..*npm install -g @anthropic-ai\/claude-code/);
    expect(r.stdout).toMatch(/already have a status line \(my-line\).*"omnitrix statusline"/);
    expect(r.stderr).toContain('omnitrix mcp-config');
  }, 30_000);
});

describe('omnitrix init', () => {
  // no name can be looked up, so nothing leaves this computer and no local model server is found
  const offline = () => {
    const file = path.join(bin, 'offline.cjs');
    fs.writeFileSync(file, `const fail=(h,o,cb)=>process.nextTick(typeof o==='function'?o:cb,Object.assign(new Error('getaddrinfo ENOTFOUND '+h),{code:'ENOTFOUND'}));require('node:dns').lookup=fail;require('node:module').syncBuiltinESMExports();`);
    return { NODE_OPTIONS: `--require "${file.replaceAll('\\', '/')}"` };
  };

  it('names two ways to start when it finds nothing', () => {
    const r = run(['init'], offline());
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Nothing to connect was found\. Two ways to start:\n.*npm install -g @openai\/codex.*\n.*(setx GROQ_API_KEY "your-key"|~\/\.\w+rc 'export GROQ_API_KEY="your-key"'), open a new terminal/);
  }, 30_000);

  it('names them last too when Claude Code or a skipped tool is all there is, and does not call the lead a find', () => {
    const START = /Nothing here can work for omnitrix yet\. Two ways to start:\n.*npm install -g @openai\/codex.*\n.*GROQ_API_KEY.*\n.*omnitrix providers.*$/;
    program('claude');
    for (const args of [['init', '--apply', '--no-open'], ['init']]) {
      const r = run(args, offline());
      expect(r.stdout.trimEnd()).toMatch(START);
      expect(r.stdout).not.toMatch(/Found on this computer|Claude Code CLI|marked with/);
      const token = run(args, { ...offline(), GITHUB_TOKEN: 'ghp_not_a_real_token' });
      expect(token.stdout).toMatch(/- GitHub Models .*not added/);
      expect(token.stdout.trimEnd()).toMatch(START);
    }
    // one account is enough, also when a key was refused or nobody signed in: the lines about that are the next step
    program('codex', 1);
    expect(run(['init'], offline()).stdout).not.toContain('Two ways to start');
    expect(run(['init', '--apply', '--no-open'], offline()).stdout).not.toContain('Two ways to start');
    fs.rmSync(path.join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'));
    expect(run(['init', '--apply', '--no-open'], offline()).stdout).not.toContain('Two ways to start');
  }, 90_000);

  it('repeats at the end what it could not connect', () => {
    const r = run(['init', '--apply', '--no-open'], { ...offline(), DEEPSEEK_API_KEY: 'demo-key-0123456789' });
    expect(r.stdout).toContain('could not list models (cannot reach api.deepseek.com');
    expect(r.stdout.trimEnd().split('\n').at(-1)).toMatch(/^Not connected: DeepSeek\. The reason is given above/);
    expect(r.status).toBe(1);
  }, 60_000);

  it('says at the end which accounts nothing has checked yet', () => {
    writeConfig([account({ id: 'api', apiKey: 'env:FIRST_TEST_KEY' })]);
    program('codex', 1);
    const env = { ...offline(), FIRST_TEST_KEY: 'demo-key-0123456789' };
    const first = run(['init', '--apply', '--no-open'], env).stdout;
    expect(first).toMatch(/Not checked yet: api\. "omnitrix test --all" sends each account one small request\./);
    // it connected codex in the same run
    expect(first).toContain('codex');
    expect(first).not.toContain('Not connected');
    saveHealth({ api: { state: 'ready' } });
    expect(run(['init', '--apply', '--no-open'], env).stdout).not.toContain('Not checked yet');
  }, 60_000);
});
