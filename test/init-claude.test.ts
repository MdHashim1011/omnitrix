import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { tempHome } from './helpers.js';

// Connecting omnitrix to Claude Code was a command of its own that a new user had to find and type.
const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
let claude = '';
let bin = '';
let home = '';
beforeEach(() => {
  home = tempHome();
  claude = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-init-'));
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-init-bin-'));
  // no name can be looked up, so nothing leaves this computer; the terminal is only pretended
  fs.writeFileSync(path.join(bin, 'offline.cjs'), `const fail=(h,o,cb)=>process.nextTick(typeof o==='function'?o:cb,Object.assign(new Error('getaddrinfo ENOTFOUND '+h),{code:'ENOTFOUND'}));require('node:dns').lookup=fail;require('node:module').syncBuiltinESMExports();
if(process.env.PRETEND_TTY)process.stdin.isTTY=process.stdout.isTTY=true;`);
});
const QUESTION = 'Connect omnitrix to Claude Code? [y/N]';
const LOGIN = 'Sign in now? [y/N]';
const SIGN_IN = 'Use that sign-in for omnitrix, without your Codex settings? [y/N]';

/** Only the programs in `bin`, and every home folder a temporary one. With an answer, the terminal is pretended and each question gets it once it is shown. */
function start(args: string[], answer?: string | { signIn: string; claude: string; early?: string; login?: string }, program = cli) {
  const env = { SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, TEMP: os.tmpdir(), TMPDIR: os.tmpdir(), PATH: bin, OMNITRIX_HOME: home, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: path.join(home, 'codex'), OMNITRIX_NO_BROWSER: '1', NODE_OPTIONS: `--require "${path.join(bin, 'offline.cjs').replace(/\\/g, '/')}"`, ...(answer === undefined ? {} : { PRETEND_TTY: '1' }) };
  const { signIn, claude: last, early, login } = typeof answer === 'object' ? answer : { signIn: 'n\n', claude: answer ?? '' };
  return new Promise<{ status: number | null; all: string }>((done) => {
    const child = spawn(process.execPath, [program, ...args], { env: env as NodeJS.ProcessEnv, timeout: 60_000 });
    if (early) child.stdin.write(early);
    let all = '';
    const heard = (d: Buffer) => {
      const before = all;
      all += d;
      const asks = (question: string) => !before.includes(question) && all.includes(question);
      if (asks(SIGN_IN)) signIn === 'END' ? child.stdin.end() : child.stdin.write(signIn);
      if (asks(QUESTION)) child.stdin.write(last, () => login === undefined && child.stdin.end());
      if (asks(LOGIN)) child.stdin.end(login);
      // a pipe that stays open keeps the program going, so it ends when the last question did not come
      if (login !== undefined && all.includes('omnitrix dashboard')) setTimeout(() => child.stdin.end(), 5_000).unref();
    };
    child.stdout.on('data', heard);
    child.stderr.on('data', heard);
    child.on('close', (status) => done({ status, all }));
    if (answer === undefined) child.stdin.end();
  });
}
const init = (answer: Parameters<typeof start>[1], ...flags: string[]) => start(['init', '--apply', '--no-open', ...flags], answer);
// the same words as in existing-signin.test.ts, for "omnitrix add codex"
const READS = 'It does not copy or save the sign-in. Before and after each task and test, it reads the tokens in that file, in memory only, to notice and hide them if a worker prints them.';
const BY_HAND = 'run "omnitrix setup-claude" once';

/**
 * A claude command that keeps one registration in a file, as "mcp add", "mcp get" and "mcp remove" do, and notes every
 * call. `entry` is what "mcp get" says the server runs.
 */
function fakeClaude(entry = `Args: ${cli} mcp`, scope = 'User'): { calls: () => string[]; registered: () => boolean } {
  const script = path.join(bin, 'fake-claude.cjs');
  const [log, reg] = [path.join(bin, 'calls.txt'), path.join(bin, 'registered')];
  fs.writeFileSync(script, `const fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},a.join(' ')+'\\n');
const reg=${JSON.stringify(reg)};const has=fs.existsSync(reg);
if(a[1]==='add'){if(has)process.exit(1);fs.writeFileSync(reg,'');}
else if(a[1]==='get'){if(!has)process.exit(1);console.log('omnitrix:\\n  Scope: ${scope} config\\n  Type: stdio\\n  Command: node\\n  '+${JSON.stringify(entry)});}
else if(a[1]==='remove'){if(!has)process.exit(1);fs.rmSync(reg);}`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return { calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []), registered: () => fs.existsSync(reg) };
}

const files = () => fs.readdirSync(claude);

describe('init --apply and Claude Code', () => {
  it.each([['y\n', true], ['\n', false], ['n\n', false], ['', false]])('asks once in a terminal: the answer %j', async (answer, takes) => {
    const fake = fakeClaude();
    const r = await init(answer);
    expect(r.status, r.all).toBe(0);
    expect(r.all.split(QUESTION)).toHaveLength(2);
    expect(r.all).toContain('"omnitrix setup-claude --remove" takes all of it out again');
    expect(fake.registered()).toBe(takes);
    expect(files().sort()).toEqual(takes ? ['settings.json', 'skills'] : []);
    expect(r.all.includes(BY_HAND)).toBe(!takes);
    if (!takes) return;
    // once is enough: the next init neither asks nor changes anything
    const before = fake.calls().length;
    expect((await init('y\n')).all).not.toContain(QUESTION);
    expect(fake.calls()).toHaveLength(before);
  }, 120_000);

  it.each([['y\ny\n', '\n', false], ['\n', 'y\n', true]])('asks after the question about the Codex sign-in, and takes no answer from there: %j, then %j', async (signIn, last, takes) => {
    const fake = fakeClaude();
    // the kind of sign-in, and the flags that omnitrix asks for
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), '@echo Logged in using ChatGPT 1>&2\r\n@echo --ignore-user-config --ignore-rules\r\n');
    else fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\necho Logged in using ChatGPT >&2\necho --ignore-user-config --ignore-rules\n', { mode: 0o755 });
    fs.mkdirSync(path.join(home, 'codex'));
    fs.writeFileSync(path.join(home, 'codex', 'auth.json'), 'x');
    const r = await init({ signIn, claude: last });
    expect(r.all.split(SIGN_IN), r.all).toHaveLength(2);
    expect(r.all.split(QUESTION), r.all).toHaveLength(2);
    expect(fake.registered()).toBe(takes);
    expect(r.all.includes('codex uses the Codex sign-in that you already have')).toBe(!takes);
  }, 120_000);

  /** A codex whose "login" writes the sign-in, or fails with that code; it notes the folder of each login. */
  function loginCodex(code = 0) {
    const script = path.join(bin, 'fake-codex.cjs');
    const log = path.join(bin, 'logins.txt');
    fs.writeFileSync(script, `const fs=require('fs'),dir=process.env.CODEX_HOME,a=process.argv.slice(2);
if(a[0]==='login'&&a.length===1){fs.appendFileSync(${JSON.stringify(log)},dir+'\\n');if(!${code})fs.writeFileSync(dir+'/auth.json','own');process.exit(${code});}
if(a[0]==='login')console.error('Logged in using ChatGPT');else console.log('--ignore-user-config --ignore-rules');`);
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    else fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  }

  it.each([['y\n', 0, true], ['y\n', 3, false], ['\n', 0, false]])('offers the sign-in of a new Codex account: the answer %j, and codex ends with %d', async (login, code, signedIn) => {
    fakeClaude();
    const logins = loginCodex(code);
    const r = await init({ signIn: '', claude: 'n\n', login });
    expect(r.status, r.all).toBe(0);
    expect(r.all.split(LOGIN), r.all).toHaveLength(2);
    expect(logins()).toEqual(login === 'y\n' ? [path.join(home, 'profiles', 'codex')] : []);
    // only a sign-in that worked takes the command off the list
    expect(r.all.includes('  omnitrix login codex')).toBe(!signedIn);
    if (signedIn) expect((await init({ signIn: '', claude: 'n\n', login: 'y\n' })).all).not.toContain(LOGIN);
  }, 120_000);

  it('never signs in where nobody can answer, and never into the Codex of the user', async () => {
    fakeClaude();
    const logins = loginCodex();
    const silent = await init(undefined);
    expect(silent.all).toContain('  omnitrix login codex');
    expect(silent.all).not.toContain('needs a sign-in of its own');
    fs.rmSync(path.join(home, 'config.json'));
    fs.mkdirSync(path.join(home, 'codex'));
    fs.writeFileSync(path.join(home, 'codex', 'auth.json'), 'x');
    // the user's own sign-in was taken, and is refused later: that one is theirs to renew
    await init({ signIn: 'y\n', claude: 'n\n' });
    fs.writeFileSync(path.join(home, 'health.json'), JSON.stringify({ codex: { state: 'auth_error', reason: 'refused', signIn: path.join(home, 'codex') } }));
    const again = await init({ signIn: '', claude: 'n\n', login: 'y\n' });
    expect(again.all).toContain('  codex login');
    expect(again.all).not.toContain(LOGIN);
    expect(logins()).toEqual([]);
  }, 120_000);

  it('goes on to its last line when the input closes at the first question', async () => {
    fakeClaude();
    const logins = loginCodex();
    fs.mkdirSync(path.join(home, 'codex'));
    fs.writeFileSync(path.join(home, 'codex', 'auth.json'), 'x');
    const r = await init({ signIn: 'END', claude: '' });
    expect(r.all).toContain(SIGN_IN);
    expect(r.all).toContain(BY_HAND);
    expect(r.all).toContain('  omnitrix login codex');
    expect(logins()).toEqual([]);
    expect(files()).toEqual([]);
  }, 60_000);

  it('stays short, says what it will do before it asks, and ends with what to do next', async () => {
    fakeClaude();
    loginCodex();
    fs.mkdirSync(path.join(home, 'codex'));
    fs.writeFileSync(path.join(home, 'codex', 'auth.json'), 'x');
    const lines = (all: string) => all.split(/\r?\n/).filter((l) => l.trim());
    const r = await init({ signIn: 'y\n', claude: 'y\n' });
    expect(lines(r.all).length, r.all).toBeLessThanOrEqual(16);
    // what the yes allows, once and before the question
    expect(r.all.split(READS)).toHaveLength(2);
    expect(r.all.indexOf(READS)).toBeLessThan(r.all.indexOf(SIGN_IN));
    expect(r.all).not.toMatch(/tip: |statusLine in|claude mcp add|not checked yet; check it/);
    expect(r.all).toContain('Connected: the server, a status line, a reminder hook and a skill');
    expect(lines(r.all).at(-1)).toMatch(/^Now restart Claude Code and ask it: Use omnitrix to review /);
    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'my-line' } }));
    expect((await init(undefined, '--setup-claude')).all).toMatch(/left it alone[^]*Connected: the server, a reminder hook and a skill\./);
    // connected already: nothing asks to connect it again
    expect((await init(undefined)).all).not.toContain(BY_HAND);
    // the command on its own still shows every change
    expect((await start(['setup-claude'])).all).toMatch(/1\. claude mcp add[^]*2\. statusLine in[^]*3\. a hook in[^]*4\. the delegation skill in/);
  }, 120_000);

  it('shows the whole line to run by hand when Claude Code did not take the server', async () => {
    fakeClaude();
    fs.writeFileSync(path.join(bin, 'fake-claude.cjs'), 'process.exit(1)');
    loginCodex();
    const r = await init(undefined, '--setup-claude');
    expect(r.status).toBe(1);
    expect(r.all).toMatch(/claude mcp add --scope user omnitrix -- .*cli\.js"? mcp/);
    expect(r.all).not.toMatch(/Connected: the server|restart Claude Code and ask it/);
  }, 60_000);

  it('takes no answer that was typed before the question', async () => {
    const fake = fakeClaude();
    const r = await init({ signIn: 'n\n', claude: '\n', early: 'y\n' });
    expect(r.all.split(QUESTION), r.all).toHaveLength(2);
    expect(fake.registered()).toBe(false);
  }, 120_000);

  it('changes nothing where nobody can answer, and does it with the flag; --remove takes it all back', async () => {
    const fake = fakeClaude();
    const silent = await init(undefined);
    expect(silent.all).toContain(BY_HAND);
    expect(silent.all).not.toContain(QUESTION);
    expect((await init('\n', '--no-setup-claude')).all).not.toContain(QUESTION);
    expect((await start(['init', '--setup-claude'], '\n')).all).not.toContain(QUESTION);
    expect(fake.calls()).toEqual([]);
    expect(files()).toEqual([]);

    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ theme: 'mine' }));
    expect((await init(undefined, '--setup-claude')).status).toBe(0);
    expect(fake.registered()).toBe(true);
    const now = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
    expect(Object.keys(now).sort()).toEqual(['hooks', 'statusLine', 'theme']);
    expect((await start(['setup-claude', '--remove'])).status).toBe(0);
    expect(fake.registered()).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'))).toEqual({ theme: 'mine' });
    expect(fs.existsSync(path.join(claude, 'skills', 'omnitrix-delegation'))).toBe(false);
  }, 120_000);

  it('does not ask when Claude Code has the plugin, or when there is no claude command', async () => {
    // something to find, or init ends before it comes to Claude Code
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'gemini.cmd'), '@exit /b 1\r\n');
    else fs.writeFileSync(path.join(bin, 'gemini'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const none = await init('\n');
    expect(none.all).toContain(BY_HAND);
    expect(none.all).not.toContain(QUESTION);
    expect(files()).toEqual([]);
    const fake = fakeClaude();
    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'omnitrix@omnitrix': true } }));
    for (const r of [await init('\n'), await init(undefined, '--setup-claude')]) {
      expect(r.all).toContain('Claude Code has the omnitrix plugin');
      expect(r.all).not.toContain(QUESTION);
    }
    expect(fake.calls()).toEqual([]);
    // one that is turned off brings nothing
    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'omnitrix@omnitrix': false } }));
    expect((await init('n\n')).all).toContain(QUESTION);
  }, 120_000);

  it('never sends Claude Code to the folder of npx, which does not stay', async () => {
    const fake = fakeClaude();
    fs.mkdirSync(path.join(home, '_npx'));
    fs.symlinkSync(path.dirname(cli), path.join(home, '_npx', 'dist'), 'junction');
    const r = await start(['init', '--apply', '--no-open', '--setup-claude'], '\n', path.join(home, '_npx', 'dist', 'cli.js'));
    expect(r.all).toContain('run "npm install -g omnitrix" and then "omnitrix setup-claude"');
    expect(fake.calls()).toEqual([]);
    expect(files()).toEqual([]);
  }, 60_000);

  it('puts npx in front of its commands for someone who has only the plugin', async () => {
    fakeClaude();
    loginCodex();
    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'omnitrix@omnitrix': true } }));
    fs.mkdirSync(path.join(home, '_npx'));
    fs.symlinkSync(path.dirname(cli), path.join(home, '_npx', 'dist'), 'junction');
    const npx = path.join(home, '_npx', 'dist', 'cli.js');
    const first = (await start(['init', '--apply', '--no-open'], undefined, npx)).all;
    expect(first).toContain('  npx omnitrix login codex');
    expect(first).not.toMatch(/(?<!npx )omnitrix (login|test|init|dashboard)/);
    // a mistake is answered in the same way, and the installed omnitrix keeps its own name
    expect((await start(['login', 'nobody'], undefined, npx)).all).toContain('no account "nobody"; the accounts are: codex');
    fs.rmSync(path.join(home, 'config.json'));
    expect((await start(['login', 'nobody'], undefined, npx)).all).toContain('Run "npx omnitrix init"');
    expect((await start(['login', 'nobody'])).all).toContain('Run "omnitrix init"');
    // this one works only after "npm install -g omnitrix", which the line names first
    fs.rmSync(path.join(claude, 'settings.json'));
    expect((await start(['init', '--apply', '--no-open'], undefined, npx)).all).toContain('and then "omnitrix setup-claude"');
  }, 90_000);

  it('goes on to the sign-ins when the settings of Claude Code cannot be changed', async () => {
    fakeClaude();
    fs.writeFileSync(path.join(claude, 'settings.json'), '[]');
    const r = await init(undefined, '--setup-claude');
    expect(r.status).toBe(1);
    expect(r.all).toContain('is not valid JSON');
    // the dashboard comes after it
    expect(r.all).toMatch(/dashboard/i);
    expect(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')).toBe('[]');
  }, 60_000);
});
