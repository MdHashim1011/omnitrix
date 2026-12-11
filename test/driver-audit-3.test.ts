import { afterEach, describe, expect, it } from 'vitest';
import { classifyCliError, CLI_TOOLS, launch } from '../src/drivers/cli.js';
import { classifyStatus, postJson } from '../src/drivers/http.js';
import { listOpenAIModels, runOpenAI } from '../src/drivers/openai.js';
import { DriverError } from '../src/types.js';
import { account, mockProvider, tempHome } from './helpers.js';

process.env.OMNITRIX_AUDIT3_KEY = 'test-key-0123456789';
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('a CLI failure that is not a used-up plan', () => {
  it('does not rest the account for a crash or a retry limit', () => {
    expect(classifyCliError('RangeError: Maximum call stack size exceeded')).not.toBe('quota');
    expect(classifyCliError('fatal: insufficient memory to start the worker')).not.toBe('quota');
    expect(classifyCliError('stream error: exceeded retry limit, last status: 503 Service Unavailable')).not.toBe('quota');
  });

  it('still reads used-up plans as such', () => {
    expect(classifyCliError("You've hit your usage limit. Upgrade to Pro")).toBe('quota');
    expect(classifyCliError('Quota exceeded for this project')).toBe('quota');
    expect(classifyCliError('You have exceeded your monthly included usage')).toBe('quota');
    expect(classifyCliError('Error: insufficient credits on this account')).toBe('quota');
    expect(classifyCliError('insufficient balance')).toBe('quota');
  });
});

describe('a prompt longer than the model takes', () => {
  it('is read as too long, so another model can take the task', () => {
    expect(classifyStatus(400, JSON.stringify({ error: { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 200000 tokens.", type: 'invalid_request_error', param: 'messages', code: 'context_length_exceeded' } }))).toBe('too_long');
    expect(classifyStatus(400, JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 250000 tokens > 200000 maximum' } }))).toBe('too_long');
    // an answer size that omnitrix set is more than this model takes; another model may take it
    expect(classifyStatus(400, JSON.stringify({ error: { message: 'max_tokens is too large: 99999', param: 'max_tokens' } }))).toBe('too_long');
  });
});

describe('a limit per day named beside one per minute', () => {
  it('ignores the short wait for an account-wide quota too', async () => {
    tempHome();
    const p = await mockProvider(() => ({
      status: 429,
      headers: { 'retry-after': '20' },
      json: { error: { message: 'You exceeded your current quota: 60 requests per minute and 1000 requests per day. Check your plan and billing details.' } },
    }));
    cleanups.push(p.close);
    const err = await postJson(`${p.url}/chat/completions`, {}, {}, 5000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect((err as DriverError).kind).toBe('quota');
    expect((err as DriverError).retryAfterMs).toBeUndefined();
  });
});

describe('an answer that is only thinking, cut off at the length limit', () => {
  it('is a failure, not a finished answer', async () => {
    tempHome();
    const p = await mockProvider(() => ({
      json: { choices: [{ index: 0, message: { role: 'assistant', content: '<think>first I will look at the files and then' }, finish_reason: 'length' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    }));
    cleanups.push(p.close);
    const err = await runOpenAI({ account: account({ id: 'a', baseUrl: p.url, apiKey: 'env:OMNITRIX_AUDIT3_KEY' }), model: 'test-model', prompt: 'p', timeoutMs: 5000 } as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect((err as Error).message).toMatch(/whole answer allowance/);
  });
});

describe('model ids from a provider', () => {
  it('drops ids with control characters or of absurd length', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: { data: [{ id: 'good-model' }, { id: 'bad\u001b[2Jmodel' }, { id: 'x'.repeat(10_000) }, { id: 'org/model:free' }] } }));
    cleanups.push(p.close);
    expect(await listOpenAIModels(account({ id: 'a', baseUrl: p.url, apiKey: 'env:OMNITRIX_AUDIT3_KEY' }))).toEqual(['good-model', 'org/model:free']);
  });
});

describe('the cmd.exe fallback', () => {
  it('keeps a trailing backslash from escaping the closing quotation mark', () => {
    const l = launch({ file: 'C:\\tools\\x.cmd', prefix: [], shell: true }, ['-C', 'C:\\', 'next']);
    expect(l.args.at(-1)).toContain('"C:\\\\" "next"');
  });
});

describe('token counts from an agent CLI', () => {
  it('count a value that is not a number as none, never as NaN', () => {
    const claude = CLI_TOOLS.claude!.parse(JSON.stringify({ result: 'ok', usage: { input_tokens: 'lots', output_tokens: null, cache_read_input_tokens: 5 } }), '');
    expect([claude.inputTokens, claude.outputTokens]).toEqual([5, 0]);
    const gemini = CLI_TOOLS.gemini!.parse(JSON.stringify({ response: 'ok', stats: { models: { m: { tokens: { prompt: 'x', candidates: 7, thoughts: 'y' } } } } }), '');
    expect([gemini.inputTokens, gemini.outputTokens]).toEqual([0, 7]);
    const codex = CLI_TOOLS.codex!.parse(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 'a', output_tokens: 3 } })}\n`, '');
    expect([codex.inputTokens, codex.outputTokens]).toEqual([0, 3]);
  });
});
