import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI_TOOLS, childEnv, classifyCliError, cliStartLimitMs, forgetCodexFeatures, parseOpenCode, profileEnv, runCli, stripTerminalCodes } from '../src/drivers/cli.js';
import { makeModel } from '../src/models.js';
import { account, tempHome } from './helpers.js';

const cleanups: (() => void)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
  forgetCodexFeatures();
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  forgetCodexFeatures();
});

/** A fake agent CLI called `name`: `body` runs once standard input has ended, with `args` and `fs` at hand. */
function fakeTool(name: string, body: string): string {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), `fake-${name}-`));
  const script = path.join(bin, `fake-${name}.js`);
  fs.writeFileSync(script, `const fs=require('fs');const cp=require('child_process');const args=process.argv.slice(2);
process.stdin.resume();process.stdin.on('end',()=>{
${body}
});`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, `${name}.cmd`), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  cleanups.push(() => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });
  return bin;
}

const acc = (provider: string) => account({ id: provider, provider, driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', provider) });

describe('the environment of an agent CLI', () => {
  it('drops passwords and authorization headers in variables with ordinary names', () => {
    const env = childEnv({
      MYSQL_PWD: 'example-db-password',
      ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Bearer demo-credential',
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20demo-credential',
      PIP_INDEX_URL: 'https://demo-credential@pypi.example.org/simple/',
      PWD: '/home/me/project',
      OLDPWD: '/home/me',
      DOCS_URL: 'https://example.org/docs?page=2',
      PLAIN: 'kept',
    }, {}, new Set());
    expect(env).toEqual({ PWD: '/home/me/project', OLDPWD: '/home/me', DOCS_URL: 'https://example.org/docs?page=2', PLAIN: 'kept' });
  });

  it('gives a tool that lives in a home folder its own data and settings folders too', () => {
    const parent = { XDG_DATA_HOME: '/me/.local/share', XDG_CONFIG_HOME: '/me/.config', XDG_STATE_HOME: '/me/.local/state', XDG_CACHE_HOME: '/me/.cache' };
    const env = childEnv(parent, profileEnv(CLI_TOOLS.opencode!, '/profiles/oc'), new Set());
    expect(env.XDG_DATA_HOME).toBe(path.join('/profiles/oc', '.local', 'share'));
    expect(env.XDG_CONFIG_HOME).toBe(path.join('/profiles/oc', '.config'));
    expect(env.XDG_STATE_HOME).toBe(path.join('/profiles/oc', '.local', 'state'));
    expect(env.XDG_CACHE_HOME).toBe(path.join('/profiles/oc', '.cache'));
  });
});

describe('errors an agent CLI prints', () => {
  it('removes colour codes written with colons', () => {
    expect(stripTerminalCodes('\u001b[38:5:196minvalid api key\u001b[0m')).toBe('invalid api key');
  });

  it('takes a used-up daily allowance as quota even beside a 429', () => {
    expect(classifyCliError("429: Quota exceeded for quota metric 'Gemini 2.5 Pro Requests' and limit 'Gemini 2.5 Pro Requests per day'")).toBe('quota');
    expect(classifyCliError('HTTP 429 Too Many Requests')).toBe('rate_limit');
  });

  it('does not read a line number in a stack trace as an HTTP status', () => {
    expect(classifyCliError('TypeError: x is undefined\n    at run (C:\\tools\\agent\\main.js:403:12)')).toBe('unknown');
    expect(classifyCliError('    at next (/opt/agent/lib.js:429:7)')).toBe('unknown');
    expect(classifyCliError('    at next (/opt/agent/lib.js:429)')).toBe('unknown');
    expect(classifyCliError('Request failed with status code 401')).toBe('auth');
  });

  it('reads a status number in compact JSON', () => {
    expect(classifyCliError('{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}')).toBe('rate_limit');
    expect(classifyCliError('{"error":{"code":403,"message":"The caller does not have permission"}}')).toBe('auth');
  });

  it('takes too many tokens per minute as a rate limit, not as a prompt that is too long', () => {
    expect(classifyCliError('Rate limit reached: too many tokens per minute, please retry')).toBe('rate_limit');
    expect(classifyCliError('prompt is too long: 250000 tokens > 200000 maximum')).toBe('bad_request');
  });
});

describe('answers an agent CLI prints', () => {
  it('keeps the indentation of an OpenCode answer and the status of its error', () => {
    const out = [
      JSON.stringify({ type: 'text', part: { text: '    indented code\n' } }),
      JSON.stringify({ type: 'error', error: { name: 'APIError', data: { message: 'Provider returned error', statusCode: 429 } } }),
    ].join('\n');
    const parsed = parseOpenCode(out);
    expect(parsed.text).toBe('    indented code');
    expect(classifyCliError(parsed.error ?? '')).toBe('rate_limit');
  });

  it('reads an event that follows progress text ended by a bare carriage return', () => {
    expect(parseOpenCode(`working...\r${JSON.stringify({ type: 'text', part: { text: 'hi' } })}\n`).text).toBe('hi');
  });

  it('counts the thinking tokens Gemini reports as output', () => {
    const out = JSON.stringify({ response: 'ok', stats: { models: { m: { tokens: { prompt: 10, candidates: 5, thoughts: 80 } } } } });
    expect(CLI_TOOLS.gemini!.parse(out, '')).toMatchObject({ inputTokens: 10, outputTokens: 85 });
  });

  it('takes an upper-case SUCCESS status as success', () => {
    expect(CLI_TOOLS.agy!.parse(JSON.stringify({ status: 'SUCCESS' }), '').error).toBeUndefined();
  });

  it('turns an error that is not text into text', () => {
    const parsed = CLI_TOOLS.gemini!.parse(JSON.stringify({ error: { message: { toString: null } } }), '');
    expect(typeof parsed.error).toBe('string');
    const codex = CLI_TOOLS.codex!.parse(JSON.stringify({ type: 'turn.failed', error: { message: { toString: null } } }), path.join(home, 'missing.txt'));
    expect(typeof codex.error).toBe('string');
    const open = parseOpenCode(JSON.stringify({ type: 'error', error: { data: { message: { toString: null } } } }));
    expect(typeof open.error).toBe('string');
  });
});

describe('running an agent CLI', () => {
  it('reports a run whose error is not text as a failure, without stopping omnitrix', async () => {
    fakeTool('gemini', "process.stdout.write(JSON.stringify({error:{message:{toString:null}}})+'\\n');process.exitCode=1;");
    const err = await runCli({ account: acc('gemini-cli'), model: 'default', prompt: 'p', timeoutMs: 20_000 }, false).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'DriverError' });
  }, 30_000);

  it('finishes soon after the tool exits, even when a helper it left behind keeps its output open', async () => {
    fakeTool('claude', `process.stdout.write(JSON.stringify({result:'done'})+'\\n');
cp.spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{detached:true,stdio:['ignore','ignore','inherit']}).unref();`);
    const started = Date.now();
    await expect(runCli({ account: acc('claude-code'), model: 'default', prompt: 'p', timeoutMs: 25_000 }, false)).resolves.toMatchObject({ text: 'done' });
    expect(Date.now() - started).toBeLessThan(14_000);
  }, 30_000);

  it('refuses a model name that would read as an option', async () => {
    await expect(runCli({ account: acc('gemini-cli'), model: '--help', prompt: 'p', timeoutMs: 20_000 }, false)).rejects.toThrow(/unsafe model name/);
  });

  it('classifies a failure by what the tool printed, also when it printed an answer first', async () => {
    fakeTool('codex', `console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'partial answer'}}));
console.log(JSON.stringify({type:'turn.failed',error:{message:'You have hit your usage limit'}}));process.exitCode=1;`);
    const err = await runCli({ account: acc('codex'), model: 'default', prompt: 'p', timeoutMs: 20_000 }, false).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'quota' });
  }, 30_000);

  it('classifies a plain-text failure that went to standard output', async () => {
    fakeTool('opencode', "process.stdout.write('401 Unauthorized\\n');process.exitCode=1;");
    const err = await runCli({ account: acc('opencode'), model: 'default', prompt: 'p', timeoutMs: 20_000 }, false).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'auth' });
  }, 30_000);

  it('keeps time limits that are longer than a timer can hold', async () => {
    const saved = process.env.OMNITRIX_CLI_START_SEC;
    process.env.OMNITRIX_CLI_START_SEC = '3000000';
    try {
      expect(cliStartLimitMs(CLI_TOOLS.codex!)).toBeLessThanOrEqual(2_147_483_647);
      fakeTool('codex', `setTimeout(()=>{fs.writeFileSync(args[args.indexOf('-o')+1],'late answer');
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));},300);`);
      await expect(runCli({ account: acc('codex'), model: 'default', prompt: 'p', timeoutMs: 3_000_000_000 }, false)).resolves.toMatchObject({ text: 'late answer' });
    } finally {
      if (saved === undefined) delete process.env.OMNITRIX_CLI_START_SEC;
      else process.env.OMNITRIX_CLI_START_SEC = saved;
    }
  }, 30_000);

  it('asks Codex for its features again after a failed attempt', async () => {
    const log = path.join(home, 'codex-args.log');
    const tried = path.join(home, 'features-tried');
    fakeTool('codex', `if (args[0]==='features') {
  if (!fs.existsSync(${JSON.stringify(tried)})) { fs.writeFileSync(${JSON.stringify(tried)}, ''); process.exitCode=1; return; }
  console.log('apps   experimental   true'); return;
}
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ')+'\\n');
fs.writeFileSync(args[args.indexOf('-o')+1],'answer');
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));`);
    const run = () => runCli({ account: acc('codex'), model: 'default', prompt: 'p', timeoutMs: 20_000, lean: true }, false);
    await run();
    // within a few minutes the failed list is kept, so a broken probe does not slow every run
    await run();
    const later = Date.now() + 11 * 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      await run();
    } finally {
      clock.mockRestore();
    }
    const runs = fs.readFileSync(log, 'utf8').trim().split('\n');
    expect(runs[0]).not.toContain('features.apps=false');
    expect(runs[1]).not.toContain('features.apps=false');
    expect(runs[2]).toContain('features.apps=false');
  }, 30_000);

  it.skipIf(process.platform === 'win32')('does not hang when the answer file is a pipe nobody writes to', async () => {
    fakeTool('codex', `const out=args[args.indexOf('-o')+1];fs.rmSync(out,{force:true});cp.spawnSync('mkfifo',[out]);
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'streamed answer'}}));`);
    await expect(runCli({ account: acc('codex'), model: 'default', prompt: 'p', timeoutMs: 20_000 }, false)).resolves.toMatchObject({ text: 'streamed answer' });
  }, 30_000);
});
