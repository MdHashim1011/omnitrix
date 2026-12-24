import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyAgyError, CLI_TOOLS, resolveCommand, runCli } from '../src/drivers/cli.js';
import { makeModel } from '../src/models.js';
import type { WorkerStep } from '../src/types.js';
import { agyError, answer, failed, fakeAgy, type FakeAgy } from './fake-agy.js';
import { account, tempHome } from './helpers.js';

// The documented headless mode of Google's agy: https://antigravity.google/docs/cli/headless

let home = '';
let agy: FakeAgy | undefined;
beforeEach(() => {
  home = tempHome();
});
afterEach(() => {
  agy?.remove();
  agy = undefined;
});

const acc = () => {
  const profileDir = path.join(home, 'profiles', 'ag');
  fs.mkdirSync(profileDir, { recursive: true });
  return account({ id: 'ag', provider: 'antigravity', driver: 'cli', models: [makeModel('default')], profileDir });
};
const run = (edit = false, more: object = {}) => runCli({ account: acc(), model: 'gemini-4-neon-high', prompt: 'say "hi" & 100%\nnow', timeoutMs: 60_000, ...more }, edit);

describe('a task for the Antigravity CLI', () => {
  it('arrives as one user message on standard input, because agy ignores plain input next to -p', async () => {
    agy = fakeAgy({ events: answer('hello') });
    expect(await run()).toMatchObject({ text: 'hello', inputTokens: 10418, outputTokens: 589 });
    const [start] = agy.starts();
    expect(start!.args).toEqual(expect.arrayContaining(['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'gemini-4-neon-high']));
    expect(start!.args).not.toContain('-p');
    expect(start!.stdin.endsWith('\n')).toBe(true);
    expect(start!.stdin.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(start!.stdin)).toEqual({ event: 'user', message: { content: 'say "hi" & 100%\nnow' } });
    expect(start!.home).toBe(acc().profileDir);
  }, 120_000);

  it('is never read as a command of the program', async () => {
    agy = fakeAgy({ events: answer('ok') });
    await run(false, { prompt: ' /logout now' });
    expect(JSON.parse(agy.starts()[0]!.stdin).message.content).not.toMatch(/^\s*\//);
    expect(agy.starts()[0]!.args).toContain('--disable-slash-commands');
  }, 120_000);

  it('may only read when it is not a code task, whatever mode agy would choose itself', async () => {
    agy = fakeAgy({ events: answer('ok') });
    await run(false);
    await run(true);
    const [read, edit] = agy.starts();
    // a headless run without a mode takes "auto", which edits files and runs commands
    expect(read!.settings).toMatchObject({ agentMode: '', toolPermission: 'request-review', allowNonWorkspaceAccess: false, useG1Credits: false });
    expect(read!.settings.permissions.deny).toEqual(expect.arrayContaining(['write_file(*)', 'command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)']));
    expect(edit!.args).toEqual(expect.arrayContaining(['--mode', 'accept-edits']));
    expect(edit!.settings).toMatchObject({ agentMode: 'accept-edits', useG1Credits: false });
    expect(edit!.settings.permissions.deny).toContain('command(*)');
    expect(edit!.settings.permissions.deny).not.toContain('write_file(*)');
    for (const s of [read!, edit!]) {
      expect(s.args).not.toContain('--dangerously-skip-permissions');
      // the file with the settings goes when the run ends
      expect(fs.existsSync(s.args[s.args.indexOf('--settings') + 1]!)).toBe(false);
    }
  }, 120_000);

  it('reports its tools while it works, without what a command printed', async () => {
    const tool = (state: string, name: string, info: object) => ({ event: 'step_update', step_update: { step_index: 4, state, step_type: 'tool', tool_name: name, tool_info: { name, ...info } } });
    agy = fakeAgy({ events: [
      tool('ACTIVE', 'run_command', { parameters: { CommandLine: 'npm test' } }),
      tool('DONE', 'run_command', { parameters: { CommandLine: 'npm test' }, output: 'SECRET OUTPUT' }),
      tool('DONE', 'write_to_file', { error: { type: 'denied', message: 'not allowed' } }),
      ...answer('done'),
    ] });
    const seen: WorkerStep[] = [];
    await run(true, { onOutput: (s?: WorkerStep) => { if (s) seen.push(s); } });
    expect(seen.map((s) => s.text)).toEqual(['Ran: npm test', 'Tool failed: write_to_file']);
  }, 120_000);
});

describe('a run of the Antigravity CLI that did not finish', () => {
  it('is no answer, even when it wrote part of one', () => {
    const parse = (events: object[]) => CLI_TOOLS.agy!.parse(events.map((e) => JSON.stringify(e)).join('\n'), '');
    expect(parse(answer('half', { status: 'ERROR', error: 'boom' })).error).toBe('boom');
    expect(parse(answer('half', { status: 'WAITING' })).error).toMatch(/waiting/i);
    expect(parse(answer('x').slice(0, 3)).error).toMatch(/without a result/);
    expect(parse(answer('whole')).error).toBeUndefined();
  });

  it('names a used-up allowance with the time it comes back', async () => {
    agy = fakeAgy({ events: failed('Individual quota reached.'), stderr: agyError('RESOURCE_EXHAUSTED (code 429): Individual quota reached. Contact your administrator to enable overages. Resets in 1h1m35s.', 429), code: 3 });
    await expect(run()).rejects.toMatchObject({ kind: 'model_quota', retryAfterMs: 3_695_000 });
  }, 120_000);

  it('is sorted by what agy said', () => {
    const kind = (t: string) => classifyAgyError(t)?.kind;
    expect(kind('Error: authentication required')).toBe('auth');
    expect(kind('You are not logged into Antigravity')).toBe('auth');
    expect(kind('PERMISSION_DENIED (code 403): this service has been disabled in this account for violation of Terms of Service')).toBe('auth');
    // healthy windows and still a 429: a short rest, not a used-up plan
    expect(kind('RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).')).toBe('rate_limit');
    expect(kind('NOT_FOUND (code 404): Requested entity was not found.')).toBe('server');
    expect(kind('UNAVAILABLE (code 503): The service is currently unavailable.')).toBe('server');
    expect(kind('invalid model selection (--model "x"): model x is not recognized as a known model')).toBe('model_gone');
    expect(kind('Gemini 4 Neon is not available on your plan')).toBe('paid_model');
    expect(kind('Upgrade to Google AI Pro for more')).toBe('paid_model');
    expect(kind('Please accept the Terms of Service first')).toBe('auth');
    expect(kind('Your account was suspended')).toBe('auth');
    // words that say nothing about the account
    for (const t of ['A new version of agy is available. Upgrade to 1.7.0\nconnection reset', 'The prompt may violate our terms of service', 'error in user_account.ts: the account is disabled', 'something else']) expect(kind(t), t).toBeUndefined();
    // a time no allowance can have
    expect(classifyAgyError('Individual quota reached. Resets in 99999d')!.retryAfterMs).toBe(8 * 24 * 3600_000);
    expect(classifyAgyError('Individual quota reached. Resets in 2d3h.')).toEqual({ kind: 'model_quota', retryAfterMs: 51 * 3600_000 });
    expect(classifyAgyError('Individual quota reached.')).toEqual({ kind: 'model_quota', retryAfterMs: undefined });
  });
});

describe('the sign-in of the Antigravity CLI', () => {
  it('is one for the whole computer, so a second account is warned about', () => {
    const add = (id: string) => spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), 'add', 'antigravity', '--id', id], { encoding: 'utf8' });
    expect(add('one').stdout).not.toContain('Keep only one');
    expect(add('two').stdout).toContain('would all use the same Google plan. Keep only one.');
  }, 60_000);

  it('is left to its own login command', () => {
    expect(CLI_TOOLS.agy!.loginArgs).toEqual(['login']);
    expect(CLI_TOOLS.agy!.loginFile).toBeUndefined();
  });
});

describe('the command named agy', () => {
  // Early versions of the Antigravity editor installed a launcher of that name, which opens the editor's window.
  it('of the Antigravity editor is not the command line program', () => {
    const app = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-app-'));
    const oldPath = process.env.PATH;
    try {
      const launcher = path.join(app, 'bin', process.platform === 'win32' ? 'agy.cmd' : 'agy');
      fs.mkdirSync(path.dirname(launcher));
      fs.writeFileSync(launcher, '@echo off\r\n', { mode: 0o755 });
      const out = path.join(app, 'resources', 'app', 'out');
      fs.mkdirSync(out, { recursive: true });
      process.env.PATH = path.dirname(launcher);
      expect(resolveCommand('agy')).toBeDefined();
      fs.writeFileSync(path.join(out, 'cli.js'), '');
      process.env.PATH = path.dirname(launcher) + path.delimiter;
      expect(resolveCommand('agy')).toBeUndefined();
      // the real program is still found after it on PATH
      process.env.PATH = path.dirname(launcher) + path.delimiter + oldPath;
      agy = fakeAgy({});
      process.env.PATH = path.dirname(launcher) + path.delimiter + process.env.PATH;
      expect([resolveCommand('agy')!.file, ...resolveCommand('agy')!.prefix].join()).toMatch(/fake-agy/);
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(app, { recursive: true, force: true });
    }
  });
});
