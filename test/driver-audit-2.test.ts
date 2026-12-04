import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyCliError } from '../src/drivers/cli.js';
import { classifyStatus, postJson } from '../src/drivers/http.js';
import { DriverError } from '../src/types.js';
import { outsideFiles } from '../src/verify.js';

describe('errors a provider or CLI reports', () => {
  it('treats a 429 that says the quota or credit is used up as quota, not a short wait', () => {
    expect(classifyCliError('HTTP 429: You exceeded your current quota, please check your plan and billing details')).toBe('quota');
    expect(classifyCliError('error 429 insufficient_quota')).toBe('quota');
    // a plain rate limit is still a short wait, even though "exceeded" also appears in quota messages
    expect(classifyCliError('429 Too Many Requests: rate limit exceeded')).toBe('rate_limit');
  });

  it('reads "Limit 0" without a colon as no allowance for the model', () => {
    expect(classifyStatus(429, 'Request too large for model example on tokens per minute (TPM): Limit 0, Requested 100')).toBe('model_gone');
  });

  it('recognises a missing model in an answer that carries the standard "param": null field', () => {
    const body = JSON.stringify({ error: { message: 'The model `gpt-x` does not exist or you do not have access to it.', type: 'invalid_request_error', param: null, code: 'model_not_found' } });
    expect(classifyStatus(404, body)).toBe('model_gone');
    // a parameter the model refuses is still the request's problem
    const param = JSON.stringify({ error: { message: 'The model `gpt-x` does not support parameter temperature.', param: 'temperature', code: 'unsupported_parameter' } });
    expect(classifyStatus(400, param)).not.toBe('model_gone');
  });

  it('reports a malformed provider address as a network error', async () => {
    const err = await postJson('http://[broken', {}, {}, 5000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect((err as DriverError).kind).toBe('network');
  });
});

describe('files a task names', () => {
  it('counts every change as inside when the task names the whole repository', () => {
    const root = path.resolve('repo-root');
    const task = (files: string[]) => ({ title: 't', type: 'code' as const, prompt: 'p', files });
    expect(outsideFiles(['src/index.ts'], task(['.']), root)).toEqual([]);
    expect(outsideFiles(['src/index.ts'], task(['./']), root)).toEqual([]);
    expect(outsideFiles(['src/index.ts'], task([root]), root)).toEqual([]);
    expect(outsideFiles(['src/index.ts', 'README.md'], task(['src']), root)).toEqual(['README.md']);
  });
});
