import { spawnSync } from 'node:child_process';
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
/** Only the programs in `bin`, and every home folder a temporary one. */
function start(args: string[], answer?: string, program = cli) {
  const env = { SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, TEMP: os.tmpdir(), TMPDIR: os.tmpdir(), PATH: bin, OMNITRIX_HOME: home, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: path.join(home, 'codex'), OMNITRIX_NO_BROWSER: '1', NODE_OPTIONS: `--require "${path.join(bin, 'offline.cjs').replace(/\\/g, '/')}"`, ...(answer === undefined ? {} : { PRETEND_TTY: '1' }) };
  const r = spawnSync(process.execPath, [program, ...args], { env: env as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 60_000, input: answer ?? '' });
  return { status: r.status, all: r.stdout + r.stderr };
}
const init = (answer: string | undefined, ...flags: string[]) => start(['init', '--apply', '--no-open', ...flags], answer);
const QUESTION = 'Connect omnitrix to Claude Code? [Y/n]';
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
  it.each([['\n', true], ['y\n', true], ['n\n', false], ['', false]])('asks once in a terminal: the answer %j', (answer, takes) => {
    const fake = fakeClaude();
    const r = init(answer);
    expect(r.status, r.all).toBe(0);
    expect(r.all.split(QUESTION)).toHaveLength(2);
    expect(r.all).toContain('"omnitrix setup-claude --remove" takes all of it out again');
    expect(fake.registered()).toBe(takes);
    expect(files().sort()).toEqual(takes ? ['settings.json', 'skills'] : []);
    expect(r.all.includes(BY_HAND)).toBe(!takes);
    if (!takes) return;
    // once is enough: the next init neither asks nor changes anything
    const before = fake.calls().length;
    expect(init('\n').all).not.toContain(QUESTION);
    expect(fake.calls()).toHaveLength(before);
  }, 120_000);

  it('changes nothing where nobody can answer, and does it with the flag; --remove takes it all back', () => {
    const fake = fakeClaude();
    const silent = init(undefined);
    expect(silent.all).toContain(BY_HAND);
    expect(silent.all).not.toContain(QUESTION);
    expect(init('\n', '--no-setup-claude').all).not.toContain(QUESTION);
    expect(start(['init', '--setup-claude'], '\n').all).not.toContain(QUESTION);
    expect(fake.calls()).toEqual([]);
    expect(files()).toEqual([]);

    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ theme: 'mine' }));
    expect(init(undefined, '--setup-claude').status).toBe(0);
    expect(fake.registered()).toBe(true);
    const now = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
    expect(Object.keys(now).sort()).toEqual(['hooks', 'statusLine', 'theme']);
    expect(start(['setup-claude', '--remove']).status).toBe(0);
    expect(fake.registered()).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'))).toEqual({ theme: 'mine' });
    expect(fs.existsSync(path.join(claude, 'skills', 'omnitrix-delegation'))).toBe(false);
  }, 120_000);

  it('does not ask when Claude Code has the plugin, or when there is no claude command', () => {
    // something to find, or init ends before it comes to Claude Code
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'gemini.cmd'), '@exit /b 1\r\n');
    else fs.writeFileSync(path.join(bin, 'gemini'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const none = init('\n');
    expect(none.all).toContain(BY_HAND);
    expect(none.all).not.toContain(QUESTION);
    expect(files()).toEqual([]);
    const fake = fakeClaude();
    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'omnitrix@omnitrix': true } }));
    for (const r of [init('\n'), init(undefined, '--setup-claude')]) {
      expect(r.all).toContain('Claude Code has the omnitrix plugin');
      expect(r.all).not.toContain(QUESTION);
    }
    expect(fake.calls()).toEqual([]);
    // one that is turned off brings nothing
    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'omnitrix@omnitrix': false } }));
    expect(init('n\n').all).toContain(QUESTION);
  }, 120_000);

  it('never sends Claude Code to the folder of npx, which does not stay', () => {
    const fake = fakeClaude();
    fs.mkdirSync(path.join(home, '_npx'));
    fs.symlinkSync(path.dirname(cli), path.join(home, '_npx', 'dist'), 'junction');
    const r = start(['init', '--apply', '--no-open', '--setup-claude'], '\n', path.join(home, '_npx', 'dist', 'cli.js'));
    expect(r.all).toContain('run "npm install -g omnitrix" and then "omnitrix setup-claude"');
    expect(fake.calls()).toEqual([]);
    expect(files()).toEqual([]);
  }, 60_000);

  it('goes on to the sign-ins when the settings of Claude Code cannot be changed', () => {
    fakeClaude();
    fs.writeFileSync(path.join(claude, 'settings.json'), '[]');
    const r = init(undefined, '--setup-claude');
    expect(r.status).toBe(1);
    expect(r.all).toContain('is not valid JSON');
    // the dashboard comes after it
    expect(r.all).toMatch(/dashboard/i);
    expect(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')).toBe('[]');
  }, 60_000);
});
