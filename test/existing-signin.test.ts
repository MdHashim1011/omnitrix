import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexModels, findExistingSignIn, missingProgram, neverSignedIn, runCli } from '../src/drivers/cli.js';
import { Engine } from '../src/engine.js';
import { saysYes, settingsInTheWay } from '../src/existing-signin.js';
import { describeAccount } from '../src/mcp.js';
import { renderStatusLine } from '../src/statusline.js';
import { DriverError } from '../src/types.js';
import { makeModel } from '../src/models.js';
import { loadQuotas, refreshQuotas } from '../src/quota.js';
import { freeSeat, seatsTaken, takeSeat } from '../src/seats.js';
import { files, loadConfig, loadHealth, saveHealth, writeJson } from '../src/store.js';
import type { Account } from '../src/types.js';
import { recordUsage } from '../src/usage.js';
import { account, tempHome, writeConfig } from './helpers.js';

// Most people who install omnitrix are signed in to Codex already. They can let omnitrix use that sign-in, but their
// own Codex settings, MCP servers, hooks and instructions must stay out of the tasks, as with a profile of its own.
const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
let home = '';
let bin = '';
let user = '';
const old = { PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME };

// A codex that notes how it was started. Like the real one, "login status" names the kind of sign-in on stderr.
const FAKE = `
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2), dir = process.env.CODEX_HOME || '(none)';
fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify({ args, dir }) + '\\n');
const how = fs.existsSync(path.join(__dirname, 'kind')) ? fs.readFileSync(path.join(__dirname, 'kind'), 'utf8') : 'Logged in using ChatGPT';
if (args[0] === 'login' && args[1] === 'status') {
  if (!fs.existsSync(path.join(dir, 'auth.json'))) { console.error('Not logged in'); process.exit(1); }
  console.error(how); process.exit(0);
}
if (args[0] === 'login') {
  if (fs.existsSync(path.join(__dirname, 'refuse'))) process.exit(3);
  fs.writeFileSync(path.join(dir, 'auth.json'), 'own'); process.exit(0);
}
if (args[0] === 'exec' && args[1] === '--help') { console.log(fs.existsSync(path.join(__dirname, 'old')) ? '--json' : '--ignore-user-config --ignore-rules'); process.exit(0); }
if (args[0] === 'exec') {
  process.stdin.resume().on('end', () => console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } })));
} else process.exit(1);
`;

beforeEach(() => {
  home = tempHome();
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-'));
  user = fs.mkdtempSync(path.join(os.tmpdir(), 'user-codex-'));
  fs.writeFileSync(path.join(bin, 'fake.js'), FAKE);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), '@ECHO off\r\n"node" "%dp0%\\fake.js" %*\r\n');
  else fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake.js')}" "$@"\n`, { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + old.PATH;
  process.env.CODEX_HOME = user;
  fs.writeFileSync(path.join(user, 'auth.json'), 'the sign-in of the user');
  fs.writeFileSync(path.join(user, 'config.toml'), '[mcp_servers.mine]\ncommand = "x"\n');
});
afterEach(() => {
  process.env.PATH = old.PATH;
  if (old.CODEX_HOME === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = old.CODEX_HOME;
  for (const d of [bin, user]) fs.rmSync(d, { recursive: true, force: true });
});

const calls = (): { args: string[]; dir: string }[] => (fs.existsSync(path.join(bin, 'calls.jsonl')) ? fs.readFileSync(path.join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
/** Only the fake codex and no key, so init on this computer finds nothing else but a local model server. */
const run = (...args: string[]) => start(args);
const environment = (extra: Record<string, string> = {}) => ({ SystemRoot: process.env.SystemRoot, PATH: bin + path.delimiter + path.dirname(process.execPath), PATHEXT: process.env.PATHEXT, TEMP: os.tmpdir(), TMPDIR: os.tmpdir(), OMNITRIX_HOME: home, CODEX_HOME: user, OMNITRIX_NO_BROWSER: '1', ...extra });
function start(args: string[], extra: Record<string, string> = {}, input = '') {
  const env = environment(extra);
  const r = spawnSync(process.execPath, [cli, ...args], { env: env as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 60_000, input });
  return { status: r.status, out: r.stdout + r.stderr };
}
const codex = (over: Partial<Account> = {}) => account({ id: 'cx', provider: 'codex', driver: 'cli', baseUrl: undefined, models: [makeModel('default')], concurrency: 1, profileDir: path.join(home, 'profiles', 'cx'), existingSignIn: user, ...over });
const task = (a: Account, over = {}) => ({ account: a, model: 'default', prompt: 'hi', timeoutMs: 20_000, ...over }) as Parameters<typeof runCli>[0];
const saved = () => loadConfig().accounts.find((a) => a.provider === 'codex')!;

describe('a refused sign-in', () => {
  const refuse = (engine: Engine, a: Account) => (engine as any).applyFailure(a, new DriverError('401 Unauthorized', 'auth'), 'default');
  const review = { title: 't', type: 'review', prompt: 'x' } as const;

  // omnitrix 0.9.0 knows of no existing sign-in and starts Codex in the empty profile; it can still run in an open Claude
  it('that an omnitrix before this one saved says nothing about the sign-in of the user', () => {
    writeConfig([codex()]);
    saveHealth({ cx: { state: 'auth_error', reason: 'run "omnitrix login cx" in a terminal to sign in: 401' } });
    const engine = new Engine();
    expect(engine.pool()[0]).toMatchObject({ state: 'ready', reason: undefined });
    expect(engine.preview(review).candidates).toHaveLength(1);
    expect(renderStatusLine('')).not.toContain('login?');
    expect(run('doctor').out).not.toMatch(/last request failed|omnitrix login/);
    expect(run('init', '--apply', '--no-open').out).not.toMatch(/Still to do|codex login|omnitrix login/);
    // the same record of an account with a profile of its own still means what it says
    const own = codex({ existingSignIn: undefined });
    fs.mkdirSync(own.profileDir!, { recursive: true });
    fs.writeFileSync(path.join(own.profileDir!, 'auth.json'), 'own');
    writeConfig([own]);
    expect(new Engine().pool()[0]!.state).toBe('auth_error');
  }, 60_000);

  it('of the user stays refused, and the advice keeps their sign-in', () => {
    writeConfig([codex()]);
    const engine = new Engine();
    refuse(engine, codex());
    expect(loadHealth().cx!.signIn).toBe(user);
    const again = new Engine();
    expect(again.pool()[0]).toMatchObject({ state: 'auth_error', reason: expect.stringMatching(/^run "codex login" in a terminal to sign your own Codex in again, then "omnitrix test cx": /) });
    expect(again.preview(review).candidates).toEqual([]);
    expect(run('doctor').out).toContain('run "codex login"');
    expect(run('list').out + run('doctor').out).not.toContain('omnitrix login');
  }, 60_000);

  it('of one folder says nothing about the other', () => {
    const own = codex({ existingSignIn: undefined });
    fs.mkdirSync(own.profileDir!, { recursive: true });
    fs.writeFileSync(path.join(own.profileDir!, 'auth.json'), 'own');
    const states = (refused: Account) => {
      writeConfig([refused]);
      refuse(new Engine(), refused);
      return [own, codex()].map((a) => (writeConfig([a]), new Engine().pool()[0]!.state));
    };
    expect(states(own)).toEqual(['auth_error', 'ready']);
    expect(states(codex())).toEqual(['ready', 'auth_error']);
  });

  it('is saved with its folder by omnitrix test as well', () => {
    fs.writeFileSync(path.join(bin, 'fake.js'), "process.stdin.resume().on('end', () => { console.error('401 Unauthorized'); process.exit(1); });");
    writeConfig([codex()]);
    expect(run('test', 'cx').out).toContain('run "codex login"');
    expect(loadHealth().cx).toMatchObject({ state: 'auth_error', signIn: user });
  }, 60_000);

  it('that is not there at all is made with the own Codex of the user, too', () => {
    writeConfig([codex()]);
    fs.rmSync(path.join(user, 'auth.json'));
    expect(new Engine().pool()[0]!.reason).toBe('not signed in yet: run "codex login" in a terminal to sign your own Codex in, or "omnitrix test cx" if it is signed in already');
    const out = run('doctor').out;
    expect(out).toContain('not signed in yet; run "codex login"');
    expect(out).not.toContain('omnitrix login');
  }, 60_000);
});

describe('a task on the sign-in that the user already had', () => {
  it('starts Codex in that folder without the settings, rules and memories of the user', async () => {
    for (const edit of [false, true]) {
      expect((await runCli(task(codex()), edit)).text).toBe('done');
      const { args, dir } = calls().at(-1)!;
      expect(dir).toBe(user);
      expect(args).toContain('--ignore-user-config');
      expect(args).toContain('--ignore-rules');
      expect(args).toContain('cli_auth_credentials_store=file');
      expect(args).toContain('features.memories=false');
      expect(args).toContain('features.plugins=false');
      // Codex offers the agents in the folder's "agents" to a task, also without the user's settings
      expect(args).toContain('features.multi_agent=false');
    }
  }, 60_000);

  it('leaves an account with a profile of its own as it was', async () => {
    const own = codex({ existingSignIn: undefined });
    fs.mkdirSync(own.profileDir!, { recursive: true });
    await runCli(task(own), false);
    expect(calls().at(-1)!.dir).toBe(own.profileDir);
    expect(calls().at(-1)!.args).not.toContain('--ignore-user-config');
  }, 60_000);

  it.each(['AGENTS.md', 'AGENTS.override.md', '.env', 'hooks.json', 'managed_config.toml'])('does not start while the folder holds %s', async (name) => {
    fs.writeFileSync(path.join(user, name), 'x');
    await expect(runCli(task(codex()), false)).rejects.toThrow(`your Codex folder now holds ${name}`);
    expect(calls()).toEqual([]);
    expect(missingProgram(codex())).toContain('omnitrix login cx');
    fs.writeFileSync(path.join(user, name), '');
    expect(missingProgram(codex())).toBeUndefined();
  }, 60_000);

  it('starts with the skills of the user turned off, and not at all when they cannot be', async () => {
    const mine = path.join(user, 'skills', 'mine', 'SKILL.md');
    fs.mkdirSync(path.dirname(mine), { recursive: true });
    fs.writeFileSync(mine, 'x');
    expect(missingProgram(codex())).toBeUndefined();
    await runCli(task(codex()), false);
    expect(calls().at(-1)!.args.find((a) => a.startsWith('skills.config='))).toContain(`{path='''${fs.realpathSync(mine)}''',enabled=false}`);
    if (process.platform !== 'win32') return;
    // a batch file that is not npm's: omnitrix has to start it through cmd.exe
    const other = path.join(bin, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'codex.cmd'), '@ECHO off\r\nnode "%~dp0..\\fake.js" %*\r\n');
    process.env.PATH = other + path.delimiter + process.env.PATH;
    const before = calls().length;
    await expect(runCli(task(codex()), false)).rejects.toThrow('your Codex folder now holds skills of your own');
    expect(calls()).toHaveLength(before);
    expect(findExistingSignIn()).toEqual({ why: expect.stringContaining('skills of your own') });
  }, 60_000);

  it('gives no task to such an account, and says why', async () => {
    writeConfig([codex()]);
    fs.writeFileSync(path.join(user, 'AGENTS.md'), 'x');
    const engine = new Engine();
    try {
      // also when it answered before the file was there
      recordUsage({ ts: Date.now() + 1, accountId: 'cx', model: 'default', inputTokens: 1, outputTokens: 1, ok: true } as Parameters<typeof recordUsage>[0]);
      expect(engine.pool()[0]).toMatchObject({ state: 'offline', reason: expect.stringContaining('AGENTS.md') });
    } finally {
      await engine.close();
    }
  }, 30_000);

  it('is told apart in the pool, and its model list and limits come from that folder', async () => {
    writeConfig([codex()]);
    fs.writeFileSync(path.join(user, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-x', visibility: 'list' }] }));
    expect(codexModels(codex())).toEqual(['gpt-x']);
    expect(neverSignedIn(codex(), undefined)).toBe(false);
    await refreshQuotas([codex()]);
    expect(calls().at(-1)).toMatchObject({ dir: user, args: ['app-server', '-c', 'cli_auth_credentials_store=file', '-c', 'features.memories=false', '-c', 'features.plugins=false', '-c', 'features.multi_agent=false'] });
    const own = codex({ id: 'own', existingSignIn: undefined });
    fs.mkdirSync(own.profileDir!, { recursive: true });
    await refreshQuotas([own]);
    expect(calls().at(-1)).toMatchObject({ dir: own.profileDir, args: ['app-server'] });
    const engine = new Engine();
    try {
      expect(describeAccount(engine.pool()[0]!)).toContain("uses the user's own Codex sign-in, without their Codex settings");
    } finally {
      await engine.close();
    }
  }, 30_000);
});

describe('one start of Codex at a time on that sign-in', () => {
  it('no limits are read and no test is sent while a task runs, and no task starts while limits are read', async () => {
    writeConfig([codex()]);
    const seat = takeSeat('cx', 1, 'job')!;
    await refreshQuotas([codex()], 0);
    const busy = run('test', 'cx');
    expect(busy.status).toBe(1);
    expect(busy.out).toContain('cx is busy and was not tested');
    expect(calls()).toEqual([]);
    freeSeat(seat);

    const read = refreshQuotas([codex()], 0);
    expect(takeSeat('cx', 1, 'job')).toBeUndefined();
    await read;
    expect(calls().at(-1)!.args[0]).toBe('app-server');
    expect(run('test', 'cx').status).toBe(0);
    // each gave its seat back
    expect(seatsTaken('cx')).toBe(0);
  }, 90_000);

  it('an account with a sign-in of its own is read and tested beside its tasks, as before', async () => {
    const own = codex({ id: 'own', existingSignIn: undefined });
    fs.mkdirSync(own.profileDir!, { recursive: true });
    writeConfig([own]);
    takeSeat('own', 1, 'job');
    await refreshQuotas([own], 0);
    expect(calls().at(-1)!.args[0]).toBe('app-server');
    expect(run('test', 'own').status).toBe(0);
  }, 90_000);
});

describe('finding the sign-in', () => {
  it('takes a ChatGPT sign-in, and asks only the codex program', () => {
    expect(findExistingSignIn()).toEqual({ folder: user });
    expect(calls().every((c) => c.dir === user)).toBe(true);
  }, 30_000);

  it('finds nothing when nobody is signed in, and starts nothing then', () => {
    fs.rmSync(path.join(user, 'auth.json'));
    expect(findExistingSignIn()).toBeUndefined();
    expect(calls()).toEqual([]);
  });

  it('refuses an API key, and never repeats what codex says about it', () => {
    fs.writeFileSync(path.join(bin, 'kind'), 'API key configured - sk-proj-***ABCDE');
    expect(findExistingSignIn()).toEqual({ why: 'your Codex is not signed in with a ChatGPT plan' });
    const r = run('add', 'codex', '--existing-signin');
    expect(r.status).toBe(1);
    expect(r.out).not.toContain('ABCDE');
    expect(loadConfig().accounts).toEqual([]);
  }, 60_000);

  it('refuses a Codex too old to leave the settings out, a folder with instructions, and a folder of omnitrix', () => {
    fs.writeFileSync(path.join(bin, 'old'), '');
    expect(findExistingSignIn()).toEqual({ why: expect.stringContaining('too old') });
    fs.rmSync(path.join(bin, 'old'));
    fs.writeFileSync(path.join(user, 'AGENTS.md'), 'x');
    expect(findExistingSignIn()).toEqual({ why: expect.stringContaining('AGENTS.md') });
    const own = path.join(home, 'profiles', 'cx');
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'auth.json'), 'x');
    process.env.CODEX_HOME = own;
    expect(findExistingSignIn()).toBeUndefined();
  }, 60_000);

  it('reads only a written yes as one', () => {
    expect(['y', 'YES ', 'Y'].every(saysYes)).toBe(true);
    expect(['', ' ', 'n', 'no', 'yesterday', '?'].some(saysYes)).toBe(false);
  });
});

/** What a yes allows: the same words from init, add and login. */
const READS = 'It does not copy or save the sign-in. Before and after each task and test, it reads the tokens in that file, in memory only, to notice and hide them if a worker prints them.';

describe('the commands', () => {
  it('init --apply --existing-signin needs no login, and says whose sign-in it is', () => {
    const r = run('init', '--apply', '--no-open', '--existing-signin');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('codex uses the Codex sign-in that you already have on this computer');
    expect(r.out).toContain(user);
    // the flag brings no question, so it is said here
    expect(r.out).toContain(READS);
    expect(r.out).toContain('To give omnitrix a sign-in of its own later, run: omnitrix login codex');
    expect(r.out).not.toContain('Still to do before the first task');
    expect(saved()).toMatchObject({ existingSignIn: user, concurrency: 1 });
    // an omnitrix that does not know the field uses this folder, where nobody is signed in
    expect(fs.readdirSync(saved().profileDir!)).toEqual(['config.toml']);
    expect(fs.readFileSync(path.join(user, 'auth.json'), 'utf8')).toBe('the sign-in of the user');
  }, 90_000);

  it('without the flag or an answer it takes nothing, and names the command that would', () => {
    const r = run('init', '--apply', '--no-open');
    expect(saved().existingSignIn).toBeUndefined();
    expect(r.out).toContain('to use that sign-in instead, run: omnitrix login codex --existing-signin');
    expect(run('init', '--apply', '--no-open', '--no-existing-signin').out).not.toContain('--existing-signin');
  }, 90_000);

  // answers the question once it is shown; `before` waits in the input from the start
  const inTerminal = (answer: string | undefined, before = '') => new Promise<{ status: number | null; out: string }>((done) => {
    const tty = path.join(bin, 'tty.cjs');
    fs.writeFileSync(tty, 'process.stdin.isTTY = true; process.stdout.isTTY = true;');
    const env = { ...environment(), NODE_OPTIONS: `--require "${tty.replace(/\\/g, '/')}"` };
    const child = spawn(process.execPath, [cli, 'init', '--apply', '--no-open'], { env: env as NodeJS.ProcessEnv });
    let out = '';
    child.stdout.on('data', (d) => {
      const asked = out.includes(QUESTION);
      out += d;
      if (!asked && out.includes(QUESTION)) child.stdin.end(answer);
    });
    child.stderr.on('data', (d) => void (out += d));
    child.on('close', (status) => done({ status, out }));
    if (answer === undefined) child.stdin.end();
    else child.stdin.write(before);
  });
  const QUESTION = 'Use that sign-in for omnitrix, without your Codex settings? [y/N]';

  it.each([['y\n', '', true], ['\n', '', false], ['n\n', '', false], ['', '', false], ['\n', 'y\nyes\n', false], ['\n', 'y', false], ['y\n', 'n\nn', true]])('asks once in a terminal: the answer %j, with %j in the input before', async (answer, before, takes) => {
    const r = await inTerminal(answer, before);
    expect(r.status, r.out).toBe(0);
    expect(r.out.split(QUESTION)).toHaveLength(2);
    // what the yes allows is said before it
    expect(r.out.split(QUESTION)[0]).toContain(READS);
    expect(saved().existingSignIn).toBe(takes ? user : undefined);
  }, 90_000);

  it('takes an input that closes before the question as a no', async () => {
    const r = await inTerminal(undefined);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain(QUESTION);
    expect(saved().existingSignIn).toBeUndefined();
  }, 90_000);

  it('init goes on with a sign-in of its own when the one here cannot be used', () => {
    fs.writeFileSync(path.join(user, 'AGENTS.md'), 'x');
    const r = run('init', '--apply', '--no-open', '--existing-signin');
    expect(r.out).toContain('your Codex folder holds AGENTS.md');
    expect(saved().existingSignIn).toBeUndefined();
    expect(r.out).toContain('omnitrix login codex');
  }, 90_000);

  it('login switches both ways, and never changes the sign-in of the user', () => {
    run('add', 'codex');
    const usedUp = () => {
      const until = Date.now() + 3600_000;
      saveHealth({ codex: { state: 'exhausted', until, reason: 'plan used up' }, 'codex/gpt-x': { state: 'cooling', until, reason: 'x' } });
      writeJson(files.quota(), { codex: { at: Date.now(), windows: [{ name: '5 hours', usedPercent: 100, resetsAt: until }] } });
    };
    usedUp();
    const there = run('login', 'codex', '--existing-signin');
    expect(there.status, there.out).toBe(0);
    expect(there.out).toContain(READS);
    expect(saved().existingSignIn).toBe(user);
    expect(loadHealth()).toEqual({ codex: expect.objectContaining({ state: 'ready', unchecked: true }) });
    expect(loadQuotas()).toEqual({});
    usedUp();

    fs.writeFileSync(path.join(bin, 'refuse'), '');
    expect(run('login', 'codex').status).toBe(3);
    expect(saved().existingSignIn).toBe(user);
    fs.rmSync(path.join(bin, 'refuse'));

    const back = run('login', 'codex');
    expect(back.status, back.out).toBe(0);
    expect(loadHealth()).toEqual({ codex: expect.objectContaining({ state: 'ready' }) });
    expect(loadQuotas()).toEqual({});
    expect(calls().at(-1)).toMatchObject({ args: ['login'], dir: saved().profileDir });
    expect(saved().existingSignIn).toBeUndefined();
    expect(fs.readFileSync(path.join(user, 'auth.json'), 'utf8')).toBe('the sign-in of the user');
  }, 90_000);

  it('gives it to one account only, one job at a time, and remove --purge leaves the folder of the user alone', () => {
    expect(run('add', 'codex', '--existing-signin').status).toBe(0);
    const second = run('add', 'codex', '--id', 'two', '--existing-signin');
    expect(second.status).toBe(1);
    expect(second.out).toContain('codex uses it already');
    expect(run('set', 'codex', '--concurrency', '2').out).toContain('one job at a time');
    expect(saved().concurrency).toBe(1);
    expect(run('rename', 'codex', 'My plan').status).toBe(0);
    expect(saved()).toMatchObject({ label: 'My plan', existingSignIn: user });
    expect(run('remove', 'codex', '--purge').out).toContain('your own Codex is still signed in');
    expect(fs.existsSync(path.join(user, 'auth.json'))).toBe(true);
  }, 90_000);

  it('refuses the flag together with --login, and for other tools', () => {
    expect(run('add', 'codex', '--existing-signin', '--login').out).toContain('use either --existing-signin or --login');
    expect(run('add', 'ollama', '--existing-signin').out).toContain('works for Codex only');
    expect(run('add', 'codex', '--existing-signin', '--concurrency', '3').out).toContain('one job at a time');
    expect(loadConfig().accounts).toEqual([]);
  }, 90_000);
});
