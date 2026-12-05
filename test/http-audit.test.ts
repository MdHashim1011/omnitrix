import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { beforeEach, describe, expect, it } from 'vitest';
import { runAnthropic } from '../src/drivers/anthropic.js';
import { classifyStatus, joinUrl, minuteLimit, postJson, readRateHeaders, retryAfterMs } from '../src/drivers/http.js';
import { localModels, modelSizes } from '../src/drivers/ollama.js';
import { runOpenAI, withoutThinking } from '../src/drivers/openai.js';
import { account, chatReply, mockProvider, tempHome } from './helpers.js';

beforeEach(() => {
  tempHome();
});

describe('a broken compressed answer', () => {
  it('closes the connection instead of leaving it open after the request has failed', async () => {
    let closed = false;
    const server = http.createServer((req, res) => {
      req.socket.on('close', () => (closed = true));
      req.resume();
      // says gzip, sends bytes that are not, and never ends the answer
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.write('not gzip at all');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat`;
    try {
      const err = await postJson(url, {}, {}, 20_000).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      for (let i = 0; i < 100 && !closed; i++) await new Promise((r) => setTimeout(r, 20));
      expect(closed).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('reading a long error body', () => {
  it('finds a minute limit without scanning the body again for every repeated phrase', () => {
    const t = Date.now();
    expect(minuteLimit('request too large '.repeat(40_000))).toBeUndefined();
    // the old pattern took about 30 s here, during which the whole server stood still
    expect(Date.now() - t).toBeLessThan(3000);
    expect(minuteLimit('Request too large for model `m` in organization on tokens per minute (TPM): Limit 6000, Requested 16400')).toEqual({ tokens: 6000, outputOnly: false });
  });
});

describe('an answer of an unexpected shape', () => {
  const key = 'sk-test-0123456789abcdef';

  it('never shows a key the provider echoed back (OpenAI format)', async () => {
    const p = await mockProvider(() => ({ json: { error: { key } } }));
    try {
      const err = await runOpenAI({ account: account({ id: 'a', baseUrl: p.url, local: true }), model: 'test-model', prompt: 'p', timeoutMs: 5000 }).catch((e: Error) => e);
      expect(String(err)).toMatch(/unexpected response/);
      expect(String(err)).not.toContain(key);
    } finally {
      await p.close();
    }
  });

  it("never shows a key the provider echoed back (Ollama's own chat endpoint)", async () => {
    const p = await mockProvider((call) => ({ json: call.path.endsWith('/api/chat') ? { error: { authorization: `Bearer ${key}` }, note: key } : {} }));
    try {
      // a prompt longer than Ollama's usual working size goes to its own endpoint, which takes a size
      const err = await runOpenAI({ account: account({ id: 'o', provider: 'ollama', baseUrl: p.url, local: true }), model: 'llama3.2:3b', prompt: 'x'.repeat(20_000), timeoutMs: 5000 }).catch((e: Error) => e);
      expect(p.calls.some((c) => c.path.endsWith('/api/chat'))).toBe(true);
      expect(String(err)).toMatch(/unexpected response/);
      expect(String(err)).not.toContain(key);
    } finally {
      await p.close();
    }
  });

  it('never shows a key the provider echoed back (Anthropic format)', async () => {
    const p = await mockProvider(() => ({ json: { error: { 'x-api-key': key } } }));
    process.env.OMNITRIX_TEST_ANTHROPIC_KEY = key;
    try {
      const err = await runAnthropic({ account: account({ id: 'a', provider: 'anthropic', driver: 'anthropic', baseUrl: p.root, apiKey: 'env:OMNITRIX_TEST_ANTHROPIC_KEY' }), model: 'm', prompt: 'p', timeoutMs: 5000 }).catch((e: Error) => e);
      expect(String(err)).toMatch(/unexpected response/);
      expect(String(err)).not.toContain(key);
    } finally {
      delete process.env.OMNITRIX_TEST_ANTHROPIC_KEY;
      await p.close();
    }
  });
});

describe('errors a provider reports', () => {
  it('takes an Anthropic credit balance that is too low as the account being used up', () => {
    const body = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' } });
    expect(classifyStatus(400, body)).toBe('quota');
  });

  it('knows a missing model even when the error names "model" as its parameter', () => {
    const body = JSON.stringify({ error: { message: 'The model `gpt-x` does not exist', type: 'invalid_request_error', param: 'model', code: 'model_not_found' } });
    expect(classifyStatus(404, body)).toBe('model_gone');
  });

  it('reads a limit of 0 at the end of a sentence as no allowance', () => {
    expect(classifyStatus(429, 'Quota exceeded for metric generate_content_free_tier_requests, limit: 0.')).toBe('model_gone');
    expect(classifyStatus(429, 'Request too large for model m on tokens per minute (TPM): Limit 0. Requested 100')).toBe('model_gone');
    // a fraction is still not a zero
    expect(classifyStatus(429, 'Request too large for model m on tokens per minute: limit 0.5 requested 100')).toBe('too_long');
  });

  it('takes a completion that ended in an error as a failure, not as a cut answer', async () => {
    const reply = chatReply('The first half of');
    reply.choices[0]!.finish_reason = 'error';
    const p = await mockProvider(() => ({ json: reply }));
    try {
      const err = await runOpenAI({ account: account({ id: 'a', baseUrl: p.url, local: true }), model: 'test-model', prompt: 'p', timeoutMs: 5000 }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as { kind?: string }).kind).toBe('server');
    } finally {
      await p.close();
    }
  });
});

describe('rate-limit headers', () => {
  it('waits for the later of the request and token resets', () => {
    expect(retryAfterMs(new Headers({ 'x-ratelimit-reset-requests': '1s', 'x-ratelimit-reset-tokens': '30s' }))).toBe(30_000);
    expect(retryAfterMs(new Headers({ 'x-ratelimit-reset-tokens': '6m0s' }))).toBe(360_000);
  });

  it('skips an empty counter and keeps a reset time finite', () => {
    const now = 1_000_000;
    expect(readRateHeaders(new Headers({ 'x-ratelimit-remaining-requests': '', 'x-ratelimit-remaining': '7' }), now)?.remainingRequests).toBe(7);
    const far = readRateHeaders(new Headers({ 'x-ratelimit-remaining-requests': '1', 'x-ratelimit-reset-requests': '9'.repeat(400) }), now);
    expect(Number.isFinite(far?.resetAt)).toBe(true);
    expect(far!.resetAt! - now).toBeLessThanOrEqual(24 * 3600_000);
  });
});

describe('provider addresses', () => {
  it('puts the endpoint before a query string in the base URL', () => {
    expect(joinUrl('https://h.example/openai/deployments/d?api-version=2024-10-21', 'chat/completions')).toBe('https://h.example/openai/deployments/d/chat/completions?api-version=2024-10-21');
    expect(joinUrl('https://h.example/v1/', '/models')).toBe('https://h.example/v1/models');
  });
});

describe('token counts from a provider', () => {
  it('are whole numbers of zero or more, whatever the provider sends', async () => {
    const p = await mockProvider(() => ({ json: chatReply('hi', { prompt_tokens: 'many', completion_tokens: -5 } as never) }));
    try {
      const r = await runOpenAI({ account: account({ id: 'a', baseUrl: p.url, local: true }), model: 'test-model', prompt: 'p', timeoutMs: 5000 });
      expect(r.inputTokens).toBe(0);
      expect(r.outputTokens).toBe(0);
    } finally {
      await p.close();
    }
  });

  it('are checked in the Anthropic format too', async () => {
    const p = await mockProvider(() => ({ json: { content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 'x', output_tokens: 3, cache_read_input_tokens: -1 } } }));
    process.env.OMNITRIX_TEST_ANTHROPIC_KEY = 'k-0123456789';
    try {
      const r = await runAnthropic({ account: account({ id: 'a', provider: 'anthropic', driver: 'anthropic', baseUrl: p.root, apiKey: 'env:OMNITRIX_TEST_ANTHROPIC_KEY' }), model: 'm', prompt: 'p', timeoutMs: 5000 });
      expect(r.inputTokens).toBe(0);
      expect(r.outputTokens).toBe(3);
    } finally {
      delete process.env.OMNITRIX_TEST_ANTHROPIC_KEY;
      await p.close();
    }
  });
});

describe('thinking before an answer', () => {
  it('keeps the indentation of the first line of the answer', () => {
    expect(withoutThinking('<think>plan</think>\n    def f():\n        pass')).toBe('    def f():\n        pass');
    expect(withoutThinking('<think>plan</think>   Answer')).toBe('Answer');
    // an answer that is only thinking is kept whole, not cut to blank space that would pass as an answer
    expect(withoutThinking('<think>x</think>\n\n  ')).toBe('<think>x</think>\n\n  ');
  });
});

describe('the Ollama model list', () => {
  it('describes the other models when one entry is not an object', async () => {
    const p = await mockProvider((call) => (call.path.endsWith('/api/tags') ? { json: { models: [null, { name: 'llama3.2:3b', digest: 'a'.repeat(64) }] } } : { json: { capabilities: ['completion'] } }));
    try {
      const models = await localModels(p.url, ['llama3.2:3b']);
      expect(models.map((m) => m.id)).toEqual(['llama3.2:3b']);
      expect(models[0]!.digest).toBe('a'.repeat(64));
      expect(await modelSizes(p.url)).toEqual({});
    } finally {
      await p.close();
    }
    const q = await mockProvider(() => ({ json: { models: [null, { name: 'llama3.2:3b', size: 2_000_000_000 }] } }));
    try {
      expect(await modelSizes(q.url)).toEqual({ 'llama3.2:3b': 2_000_000_000 });
    } finally {
      await p.close();
    }
  });
});
