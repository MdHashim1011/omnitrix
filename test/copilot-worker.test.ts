import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { childEnv, classifyCopilotError, confirmCopilotSignIn, copilotStep, neverSignedIn, parseCopilot, resolveCommand, runCli } from '../src/drivers/cli.js';
import { COPILOT_ACCOUNT_FILE, hiddenWithGh, savedAccount, withoutCopilotSettings } from '../src/copilot.js';
import { Engine } from '../src/engine.js';
import { detect } from '../src/init.js';
import { makeModel } from '../src/models.js';
import { getProvider, PROVIDERS } from '../src/providers.js';
import { loadQuotas, saveQuota } from '../src/quota.js';
import type { WorkerStep } from '../src/types.js';
import { fakeProgram } from './fake-program.js';
import { account, tempHome, writeConfig } from './helpers.js';

// GitHub's Copilot CLI, by its command reference and the event reference of its SDK:
// https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference
// https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/streaming-events

let home = '';
let program: ReturnType<typeof fakeCopilot> | undefined;
let gh: ReturnType<typeof fakeProgram> | undefined;
const userPath = process.env.PATH;
const variables = ['COPILOT_ALLOW_ALL', 'COPILOT_GH_HOST', 'COPILOT_PROVIDER_TYPE', 'GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_ASKPASS'];
// GitHub sets dozens of these where it runs the tests, and the stand-in notes all that it gets
for (const name of Object.keys(process.env)) if (/COPILOT|^GH_|^GITHUB_/i.test(name)) delete process.env[name];
beforeEach(() => {
  home = tempHome();
  // the stand-in asks gh for a token, so the real gh and copilot of this computer must be out of reach whatever the code does
  if (process.platform === 'win32') process.env.PATH = userPath!.split(path.delimiter).filter((dir) => !['gh', 'copilot'].some((name) => ['.exe', '.cmd', '.bat', '.com'].some((ext) => fs.existsSync(path.join(dir, name + ext))))).join(path.delimiter);
  gh = fakeProgram('gh', `process.stdout.write('TOKEN');`);
});
afterEach(() => {
  program?.remove();
  program = undefined;
  gh?.remove();
  gh = undefined;
  process.env.PATH = userPath;
  for (const v of variables) delete process.env[v];
});

const OWN = { host: 'https://github.com', login: 'octo' };
const SIGNED_IN = { isAuthenticated: true, authType: 'user', ...OWN };
/**
 * A stand-in that prints these events and notes its arguments, its input and some of its environment. Started as the
 * SDK starts it, it answers which account it would use: `status`, or nothing at all with "silent".
 */
const fakeCopilot = (events: object[], more: { stderr?: string; code?: number; status?: object | 'silent' } = {}) => {
  const copilot = fakeProgram('copilot', `
const args = process.argv.slice(2);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /COPILOT|^GH_|^GITHUB_/.test(k)));
const gh = require('child_process').spawnSync('gh', ['auth', 'token'], { shell: true, encoding: 'utf8' }).stdout;
if (args[0] === 'login') { note({ login: true, env }); return; }
if (args.includes('--headless')) {
  const status = ${JSON.stringify(more.status ?? SIGNED_IN)};
  note({ asked: args, env, gh });
  if (status === 'silent') process.exit(1);
  const send = (o) => { const t = JSON.stringify({ jsonrpc: '2.0', ...o }); process.stdout.write('Content-Length: ' + Buffer.byteLength(t) + '\\r\\n\\r\\n' + t); };
  process.stdin.on('data', (d) => {
    // an old version: it does not know "connect"
    if (String(d).includes('"connect"')) { send({ method: 'log', params: { text: 'é' } }); send({ id: 1, error: { code: -32601, message: 'Unhandled method connect' } }); }
    if (String(d).includes('"auth.getStatus"')) send({ id: 2, result: status });
  });
  return;
}
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  note({ args, stdin, env, gh });
  for (const e of ${JSON.stringify(events)}) process.stdout.write(JSON.stringify(e) + '\\n');
  process.stderr.write(${JSON.stringify(more.stderr ?? '')});
  process.exitCode = ${more.code ?? 0};
});
`);
  return { ...copilot, notes: () => copilot.notes().filter((n) => n.args), asked: () => copilot.notes().filter((n) => n.asked), logins: () => copilot.notes().filter((n) => n.login) };
};
const message = (content: string, tools: object[] = []) => ({ type: 'assistant.message', data: { messageId: 'm', content, toolRequests: tools } });
const usage = (more: object = {}) => ({ type: 'assistant.usage', ephemeral: true, data: { model: 'gpt-6-luna', inputTokens: 900, cacheReadTokens: 700, outputTokens: 50, reasoningTokens: 20, finishReason: 'stop', ...more } });
const meters = (percentRemaining: number | null, more: object = {}) => ({ quota: { meters: [{ id: 'completions', percentRemaining: 1, unlimited: false }, { id: 'premium_interactions', percentRemaining, unlimited: false, ...more }] } });
const failed = (errorType: string, text: string, more: object = {}) => ({ type: 'session.error', data: { errorType, message: text, ...more } });
const parse = (events: object[], now?: number) => parseCopilot(events.map((e) => JSON.stringify(e)).join('\n'), now);

const acc = () => {
  const profileDir = path.join(home, 'profiles', 'cop');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, COPILOT_ACCOUNT_FILE), JSON.stringify(OWN));
  return account({ id: 'cop', provider: 'copilot', driver: 'cli', models: [makeModel('default')], profileDir });
};
const run = (edit = false, more: object = {}) => runCli({ account: acc(), model: 'default', prompt: 'say "hi" & 100%\nnow', timeoutMs: 60_000, ...more }, edit);
const option = (args: string[], name: string) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1).split(',');

describe('a task for the Copilot CLI', () => {
  it('goes in through standard input, and the last message is the answer', async () => {
    program = fakeCopilot([message('Let me look.', [{ name: 'view' }]), usage(), message('hello'), usage(), { type: 'result', exitCode: 0 }]);
    expect(await run()).toMatchObject({ text: 'hello', inputTokens: 1800, outputTokens: 100 });
    const [start] = program.notes();
    expect(start.stdin).toBe('say "hi" & 100%\nnow');
    for (const never of ['-p', '--prompt']) expect(start.args).not.toContain(never);
    expect(start.args.slice(0, 2)).toEqual(['--output-format', 'json']);
    // the one choice that the free plan has as well
    expect(start.args.slice(-2)).toEqual(['--model', 'auto']);
    expect(start.env.COPILOT_HOME).toBe(acc().profileDir);
  }, 120_000);

  it('uses the model that the user named', async () => {
    program = fakeCopilot([message('ok')]);
    await run(false, { model: 'claude-haiku-5.5' });
    expect(program.notes()[0].args.slice(-2)).toEqual(['--model', 'claude-haiku-5.5']);
  }, 120_000);

  it('is never read as a command, nor handed to the cloud agent', async () => {
    program = fakeCopilot([message('ok')]);
    for (const prompt of [' /logout', '& fix it', '!whoami']) await run(false, { prompt });
    for (const start of program.notes()) expect(start.stdin).toMatch(/^Task: /);
  }, 120_000);

  it('may only read in a review and only edit files in a code task', async () => {
    program = fakeCopilot([message('ok')]);
    await run(false);
    await run(true);
    const [read, edit] = program.notes().map((n) => n.args as string[]);
    expect(option(read!, '--available-tools')).toEqual(['view', 'grep', 'rg', 'glob']);
    expect(option(read!, '--deny-tool')).toEqual(['shell', 'url', 'memory', 'write']);
    expect(option(read!, '--allow-tool')).toBeUndefined();
    expect(read).toContain('--no-custom-instructions');
    expect(option(edit!, '--available-tools')).toEqual(['view', 'grep', 'rg', 'glob', 'create', 'edit', 'apply_patch']);
    expect(option(edit!, '--deny-tool')).toEqual(['shell', 'url', 'memory']);
    expect(option(edit!, '--allow-tool')).toEqual(['write']);
    expect(edit).not.toContain('--no-custom-instructions');
    for (const args of [read!, edit!]) {
      for (const always of ['--no-ask-user', '--no-auto-update', '--disallow-temp-dir', '--disable-builtin-mcps', '--sync-session=off', '--max-ai-credits=200']) expect(args).toContain(always);
      expect(args[args.indexOf('--disable-mcp-server') + 1]).toBe('computer-use');
      expect(args.join(' ')).not.toMatch(/--allow-all|--yolo|--trust-folder|--add-dir|--share|--autopilot/);
    }
  }, 120_000);

  it('does not see the settings and tokens of the terminal that omnitrix runs in', async () => {
    program = fakeCopilot([message('ok')]);
    for (const v of variables) process.env[v] = 'x';
    await run();
    expect(Object.keys(program.notes()[0].env).sort()).toEqual(['COPILOT_GH_HOST', 'COPILOT_HOME']);
  }, 120_000);

  it('changes nothing in what other programs get', () => {
    const env = Object.fromEntries(variables.map((v) => [v, 'x']));
    expect(Object.keys(withoutCopilotSettings({ ...env, PATH: 'p' })).sort()).toEqual(['COPILOT_GH_HOST', 'GH_TOKEN', 'GITHUB_TOKEN', 'PATH']);
    // a project whose own tests use such a name keeps it; tokens stay out for every program
    expect(Object.keys(childEnv(env, {})).sort()).toEqual(['COPILOT_ALLOW_ALL', 'COPILOT_GH_HOST', 'COPILOT_PROVIDER_TYPE', 'GITHUB_ASKPASS', 'GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS']);
  });

  it('reports its tools while it works, without what they printed', async () => {
    const start = { type: 'tool.execution_start', data: { toolCallId: 't1', toolName: 'view', arguments: { path: 'src/a.ts' } } };
    program = fakeCopilot([start, { type: 'tool.execution_complete', data: { toolCallId: 't1', success: true, result: { content: 'SECRET' } } }, message('done')]);
    const seen: WorkerStep[] = [];
    await run(false, { onOutput: (s?: WorkerStep) => { if (s) seen.push(s); } });
    expect(seen).toEqual([{ text: 'Used tool: view, src/a.ts', id: 't1' }]);
    expect(copilotStep({ type: 'tool.execution_start', data: { toolName: 'grep', arguments: { pattern: 'x' } } })).toEqual({ text: 'Used tool: grep, x' });
    expect(copilotStep({ type: 'tool.execution_start' })).toBeUndefined();
  }, 120_000);
});

describe('the sign-in that Copilot uses', () => {
  const refused = async (status: object | 'silent', kind: string, said: RegExp) => {
    program = fakeCopilot([message('ok')], { status });
    await expect(run()).rejects.toMatchObject({ kind, message: expect.stringMatching(said) });
    expect(program.notes(), 'a task was started').toEqual([]);
    program.remove();
    program = undefined;
  };

  it('is checked before the task, without a prompt and with the environment of the task', async () => {
    program = fakeCopilot([message('ok')]);
    for (const v of variables) process.env[v] = 'x';
    await run();
    const [asked] = program.asked();
    expect(asked.asked).toEqual(['--headless', '--no-auto-update', '--stdio']);
    expect(asked.env).toEqual(program.notes()[0].env);
    expect(Object.keys(asked.env).sort()).toEqual(['COPILOT_GH_HOST', 'COPILOT_HOME']);
  }, 120_000);

  it('is never the one of the GitHub CLI, nor one of another account', async () => {
    await refused({ ...SIGNED_IN, authType: 'gh-cli' }, 'auth', /GitHub CLI \(gh\).*not started; run: omnitrix login cop/);
    await refused({ ...SIGNED_IN, authType: 'env' }, 'auth', /not made for this account/);
    await refused({ isAuthenticated: true }, 'auth', /not made for this account/);
    await refused({ ...SIGNED_IN, login: 'someone' }, 'auth', /account someone, but this account was signed in as octo/);
    await refused({ ...SIGNED_IN, host: 'https://x.ghe.com' }, 'auth', /not started/);
    // Neither is proof of a lost sign-in, since a moment without internet may look the same: the account only rests
    await refused({ ...SIGNED_IN, isAuthenticated: false, statusMessage: 'fetch failed' }, 'network', /not signed in \(fetch failed\).*not started; if this stays so, run: omnitrix login cop/);
    await refused('silent', 'network', /did not say which GitHub account/);
  }, 120_000);

  it('is asked for again after a moment in which Copilot could not tell', async () => {
    program = fakeCopilot([message('ok')], { status: { isAuthenticated: false, statusMessage: 'fetch failed: getaddrinfo ENOTFOUND api.github.com' } });
    writeConfig([acc()]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'review', prompt: 'p', privacy: 'public' }]);
    await vi.waitFor(() => expect(engine.getJob(job!.id)!.attempts.at(-1)?.errorKind).toBe('network'), { timeout: 60_000 });
    const rests = engine.pool().find((a) => a.id === 'cop')!;
    expect(rests.state).toBe('offline');
    expect(rests.until).toBeGreaterThan(Date.now());
    engine.cancel(job!.id);
  }, 120_000);

  it('must have been made with omnitrix', async () => {
    program = fakeCopilot([message('ok')]);
    const own = acc();
    fs.rmSync(path.join(own.profileDir!, COPILOT_ACCOUNT_FILE));
    expect(neverSignedIn(own, undefined)).toBe(true);
    await expect(runCli({ account: own, model: 'default', prompt: 'x', timeoutMs: 60_000 }, false)).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining('omnitrix login cop') });
    expect([...program.asked(), ...program.notes()]).toEqual([]);
    expect(neverSignedIn(acc(), undefined)).toBe(false);
  }, 120_000);

  it('cannot come from gh, which Copilot does not find', async () => {
    expect(spawnSync('gh', ['auth', 'token'], { shell: true, encoding: 'utf8' }).stdout).toBe('TOKEN');
    program = fakeCopilot([message('ok')]);
    await run();
    expect([program.asked()[0].gh, program.notes()[0].gh]).toEqual(['', '']);
  }, 120_000);

  it.runIf(process.platform === 'win32')('says when hiding gh hides git or node too, at the sign-in and in a failure', async () => {
    const shims = fs.mkdtempSync(path.join(os.tmpdir(), 'shims-'));
    const other = path.join(shims, 'other');
    fs.mkdirSync(other);
    const put = (dir: string, ...names: string[]) => names.forEach((n) => fs.writeFileSync(path.join(dir, `${n}.cmd`), ''));
    const oldPath = process.env.PATH;
    try {
      put(shims, 'git', 'node');
      process.env.PATH = [shims, other].join(path.delimiter);
      expect(hiddenWithGh()).toBeUndefined();
      const alone = path.join(shims, 'alone');
      fs.mkdirSync(alone);
      put(alone, 'gh');
      process.env.PATH = alone;
      expect(hiddenWithGh(), 'nothing but gh was there').toBeUndefined();
      process.env.PATH = [shims, other].join(path.delimiter);
      put(shims, 'gh');
      expect(hiddenWithGh()).toMatch(/hides gh from Copilot.*git and node/);
      // Copilot still finds this one
      put(other, 'node');
      expect(hiddenWithGh()).toMatch(/with it git,/);
      put(other, 'git');
      expect(hiddenWithGh()).toBeUndefined();
      fs.rmSync(path.join(other, 'git.cmd'));

      process.env.PATH = [shims, path.dirname(process.execPath)].join(path.delimiter);
      program = fakeCopilot([], { code: 1, stderr: 'spawn failed' });
      await expect(run()).rejects.toThrow(/spawn failed.*with it git,/s);
      const own = acc();
      writeConfig([own]);
      const login = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), 'login', 'cop'], { encoding: 'utf8' });
      expect(login.stdout).toMatch(/signed in as octo[^]*with it git,/);
      program.remove();
      // a failure that Copilot explains itself does not need it
      program = fakeCopilot([failed('quota', 'used up')], { code: 1 });
      await expect(run()).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining('hides gh') }));
      program.remove();
      program = fakeCopilot([], { status: 'silent' });
      await expect(run()).rejects.toThrow(/did not say which GitHub account.*with it git,/);
    } finally {
      program?.remove();
      program = undefined;
      process.env.PATH = oldPath;
      fs.rmSync(shims, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 120_000);

  it('is noted by omnitrix login, which fails when Copilot would use another one', () => {
    const own = acc();
    fs.rmSync(path.join(own.profileDir!, COPILOT_ACCOUNT_FILE));
    writeConfig([own]);
    const login = () => spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), 'login', 'cop'], { encoding: 'utf8' });
    program = fakeCopilot([]);
    for (const v of variables) process.env[v] = 'x';
    const good = login();
    expect(program.logins().map((n) => Object.keys(n.env).sort())).toEqual([['COPILOT_GH_HOST', 'COPILOT_HOME']]);
    expect(good.stdout + good.stderr).toMatch(/cop is signed in as octo/);
    expect(good.status).toBe(0);
    expect(savedAccount(own.profileDir!)).toEqual(OWN);
    program.remove();
    program = fakeCopilot([], { status: { ...SIGNED_IN, authType: 'gh-cli' } });
    const bad = login();
    expect(bad.stderr).toMatch(/GitHub CLI \(gh\).*gives it no tasks/);
    expect(bad.status).toBe(1);
    expect(savedAccount(own.profileDir!)).toBeUndefined();
  }, 120_000);

  it('of another account forgets what the plan of the one before had left', () => {
    const own = acc();
    writeConfig([own]);
    const login = () => spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), 'login', 'cop'], { encoding: 'utf8' }).status;
    const used = { at: 1, windows: [{ name: 'this month', minutes: 44_640, usedPercent: 100, resetsAt: Date.now() + 1e9 }] };
    saveQuota('cop', used);
    program = fakeCopilot([]);
    expect(login()).toBe(0);
    expect(loadQuotas().cop, 'the same account').toMatchObject(used);
    program.remove();
    program = fakeCopilot([], { status: { ...SIGNED_IN, login: 'second' } });
    expect(login()).toBe(0);
    expect(loadQuotas().cop).toBeUndefined();
  }, 120_000);

  it('is noted only when Copilot names the account and the user signed in there', async () => {
    const own = acc();
    for (const status of [{ ...SIGNED_IN, authType: 'gh-cli' }, { ...SIGNED_IN, isAuthenticated: false }, { isAuthenticated: true, authType: 'user' }, 'silent' as const]) {
      program = fakeCopilot([], { status });
      await expect(confirmCopilotSignIn(own)).rejects.toThrow(/gives it no tasks/);
      expect(savedAccount(own.profileDir!)).toBeUndefined();
      program.remove();
    }
    program = fakeCopilot([]);
    expect(await confirmCopilotSignIn(own)).toBe('octo');
    expect(savedAccount(own.profileDir!)).toEqual(OWN);
  }, 120_000);
});

describe('a Copilot run that did not finish', () => {
  it('fails with what Copilot said and rests the account when the credits are used up', async () => {
    program = fakeCopilot([failed('quota', 'You have used your monthly AI credits.', { statusCode: 402 })], { code: 1 });
    await expect(run()).rejects.toMatchObject({ kind: 'quota', message: expect.stringContaining('monthly AI credits') });
  }, 120_000);

  it('fails when the error came after a message, also with a clean exit', async () => {
    program = fakeCopilot([message('I will look at the files first.'), failed('quota', 'You have used your monthly AI credits.', { statusCode: 402 })]);
    await expect(run()).rejects.toMatchObject({ kind: 'quota' });
    await expect(run(true)).rejects.toMatchObject({ kind: 'quota' });
    expect(parse([message('one'), failed('session_limits', 'over'), { type: 'assistant.message', data: { content: ' ' } }, usage()]).error).toBe('[session_limits] over');
    expect(parse([message('one'), failed('rate_limit', 'Slow down'), message('two'), usage()]).error).toBeUndefined();
  }, 120_000);

  it('is a failure when nothing was written, also with a clean exit, but an error it got over is not', () => {
    expect(parse([failed('rate_limit', 'Slow down')]).error).toBe('[rate_limit] Slow down');
    expect(parse([failed('rate_limit', 'Slow down'), message('answer')])).toMatchObject({ text: 'answer', error: undefined, failure: '[rate_limit] Slow down' });
    expect(parse([message('half an'), usage({ finishReason: 'length' })]).cut).toBe(true);
    expect(parse([usage({ finishReason: 'length' }), message('whole'), usage()]).cut).toBeUndefined();
    expect(parse([{ type: 'assistant.message' }, { type: 'session.error', data: { errorType: {}, message: 5 } }]).error).toBe('[error] error');
  });

  it('is sorted by the category that Copilot gives', () => {
    const kind = (type: string, more: object = {}, text = 'x') => classifyCopilotError(parse([failed(type, text, more)]).error!)?.kind;
    expect(kind('quota')).toBe('quota');
    expect(kind('rate_limit', { errorCode: 'rate_limited' })).toBe('rate_limit');
    expect(kind('rate_limit', { errorCode: 'user_weekly_rate_limited' })).toBe('quota');
    expect(kind('rate_limit', { errorCode: 'user_model_rate_limited' })).toBe('model_quota');
    for (const t of ['authentication', 'authorization']) expect(kind(t), t).toBe('auth');
    // no loose word may keep the account out for good
    expect(kind('policy')).toBe('network');
    expect(kind('policy', { errorCode: 'cyber_policy' })).toBe('bad_request');
    expect(kind('session_limits', { errorCode: 'ai_credit_soft_cap_exhausted' })).toBe('bad_request');
    expect(kind('context_limit')).toBe('bad_request');
    expect(kind('capacity')).toBe('server');
    expect(kind('query', { statusCode: 503 })).toBe('server');
    expect(kind('query', { statusCode: 400 }, 'the prompt speaks of a quota, please log in, model x is not supported')).toBe('unknown');
    expect(classifyCopilotError('Error: Model "gpt-9" from --model flag is not available.')?.kind).toBe('model_gone');
    expect(classifyCopilotError('something else')).toBeUndefined();
  });
});

describe('what a Copilot plan has left', () => {
  const NOW = Date.UTC(2026, 11, 24, 12);
  const month = { name: 'this month', minutes: 31 * 24 * 60, resetsAt: Date.UTC(2027, 0, 1) };

  it('comes with the answer, for the AI credits only', () => {
    expect(parse([message('ok'), usage(meters(80)), usage(meters(75)), usage()], NOW).quota).toEqual({ at: NOW, windows: [{ ...month, usedPercent: 25 }] });
    const old = (more: object) => usage({ quotaSnapshots: { premium_interactions: { isUnlimitedEntitlement: false, entitlementRequests: 1500, usedRequests: 300, remainingPercentage: 0.8, ...more } } });
    expect(parse([message('ok'), old({})], NOW).quota!.windows[0]!.usedPercent).toBe(20);
    // more than the plan holds, on a budget for additional usage
    expect(parse([message('ok'), old({ usedRequests: 1800 })], NOW).quota!.windows[0]!.usedPercent).toBe(100);
    for (const none of [usage(), usage(meters(null)), usage(meters(50, { unlimited: true })), old({ isUnlimitedEntitlement: true }), old({ entitlementRequests: 0 })]) expect(parse([message('ok'), none], NOW).quota).toBeUndefined();
  });

  it('is saved by the engine, and a used-up month gets no more tasks', async () => {
    program = fakeCopilot([message('ok'), usage(meters(0))]);
    writeConfig([acc()]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'review', prompt: 'p', privacy: 'public' }]);
    await engine.wait([job!.id], 60_000);
    expect(engine.getJob(job!.id)!.status).toBe('done');
    expect(loadQuotas().cop!.windows[0]!.usedPercent).toBe(100);
    expect(engine.pool().find((a) => a.id === 'cop')!.usage.percentUsed).toBe(100);
  }, 120_000);

  it('is not replaced by an older reading', () => {
    saveQuota('cop', { at: 2, windows: [{ ...month, usedPercent: 50 }] });
    saveQuota('cop', { at: 1, windows: [{ ...month, usedPercent: 10 }] });
    expect(loadQuotas().cop!.windows[0]!.usedPercent).toBe(50);
  });
});

describe('the command named copilot', () => {
  it('that VS Code puts on PATH is not the program', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-'));
    const oldPath = process.env.PATH;
    try {
      const file = process.platform === 'win32' ? 'copilot.exe' : 'copilot';
      for (const folder of ['copilot-shim', 'copilotCli', 'real']) {
        const dir = path.join(root, folder);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, file), '', { mode: 0o755 });
      }
      const launchers = [path.join(root, 'copilot-shim'), path.join(root, 'copilotCli')].join(path.delimiter);
      process.env.PATH = launchers;
      expect(resolveCommand('copilot')).toBeUndefined();
      process.env.PATH = launchers + path.delimiter + path.join(root, 'real');
      expect(resolveCommand('copilot')!.file).toContain('real');
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('connecting Copilot', () => {
  it('is left to the user, who is told what a task costs before the first one', async () => {
    const [found] = await detect({ accounts: [], settings: {} } as any, { env: {}, has: (c) => c === 'copilot', reachable: async () => false, providers: PROVIDERS });
    expect(found).toMatchObject({ provider: 'copilot', action: 'skip' });
    for (const said of [/allows other tools/, /never with a real account/, /AI credits of your plan, up to about 200/, /may train/, /omnitrix add copilot --login/]) expect(found!.reason).toMatch(said);
    expect(getProvider('copilot')!.trainsOnData).toBe(true);
    const add = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), 'add', 'copilot', '--owner', 'friend'], { encoding: 'utf8' });
    expect(add.stdout.match(/only with a stand-in, never with a real Copilot account/g)).toHaveLength(1);
    expect(add.stdout).toMatch(/about 200 credits/);
    expect(add.stdout).toMatch(/only tasks marked public/);
    expect(add.stdout).toMatch(/GitHub do not allow letting other people/);
  }, 60_000);
});
