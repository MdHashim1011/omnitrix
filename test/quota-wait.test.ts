import { afterEach, describe, expect, it } from 'vitest';
import { classifyStatus, postJson } from '../src/drivers/http.js';
import { DriverError } from '../src/types.js';
import { mockProvider } from './helpers.js';

// A used-up allowance comes back in hours, not seconds. A short wait sent with it is about another limit: a
// counter per minute in the headers, or Gemini's retryDelay beside a limit per day. Taken as the rest, it sends
// every new job back to the empty account or model a few seconds later.

const closers: (() => unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function refusal(status: number, json: unknown, headers: Record<string, string> = {}): Promise<DriverError> {
  const p = await mockProvider(() => ({ status, json, headers }));
  closers.push(p.close);
  const err = await postJson(`${p.url}/chat/completions`, {}, {}, 5000).catch((e) => e);
  expect(err).toBeInstanceOf(DriverError);
  return err as DriverError;
}

const perDay = { error: { code: 429, message: 'You exceeded your current quota. Quota exceeded for metric: x, limit: 250', details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }, { retryDelay: '17s' }] } };
const emptyPlan = { error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota' } };

describe('the wait sent with a used-up allowance', () => {
  it("is not taken from Gemini's retryDelay beside a limit per day", async () => {
    const err = await refusal(429, perDay);
    expect(err.kind).toBe('model_quota');
    expect(err.retryAfterMs).toBeUndefined();
  });

  it('is not taken from a per-minute counter in the headers when the plan is empty', async () => {
    const err = await refusal(429, emptyPlan, { 'x-ratelimit-reset-requests': '2s' });
    expect(err.kind).toBe('quota');
    expect(err.retryAfterMs).toBeUndefined();
  });

  it('is not taken from a short Retry-After when the plan is empty', async () => {
    const err = await refusal(429, emptyPlan, { 'retry-after': '20' });
    expect(err.retryAfterMs).toBeUndefined();
  });

  it('is kept when it is longer than the hour omnitrix would rest anyway', async () => {
    const err = await refusal(429, emptyPlan, { 'retry-after': '7200' });
    expect(err.kind).toBe('quota');
    expect(err.retryAfterMs).toBe(7_200_000);
  });

  it('is kept for a limit per minute', async () => {
    const err = await refusal(429, { error: { message: 'Rate limit reached for requests per minute' } }, { 'retry-after': '3' });
    expect(err.kind).toBe('rate_limit');
    expect(err.retryAfterMs).toBe(3000);
  });

  it("is kept for OpenRouter's free requests per minute, even beside an offer of credits", async () => {
    const err = await refusal(429, { error: { message: 'Rate limit exceeded: free-models-per-min. Add 10 credits to unlock 1000 free model requests per day', code: 429 } }, { 'retry-after': '30' });
    expect(err.kind).toBe('rate_limit');
    expect(err.retryAfterMs).toBe(30_000);
  });

  it('is kept for a plain rate limit that names a day', async () => {
    const err = await refusal(429, { error: { message: 'Too many requests: 100 per day for this route', details: [{ retryDelay: '40s' }] } });
    expect(err.kind).toBe('rate_limit');
    expect(err.retryAfterMs).toBe(40_000);
  });

  it('takes "per-min" with a hyphen for a limit per minute', () => {
    expect(classifyStatus(429, '{"error":{"message":"Quota exceeded: requests per-min"}}')).toBe('rate_limit');
    expect(classifyStatus(429, '{"error":{"message":"Quota exceeded: requests per-min and per-day"}}')).toBe('model_quota');
  });

  it('is kept for an allowance of one model that names no day', async () => {
    const err = await refusal(429, { error: { message: 'Resource has been exhausted (e.g. check quota).', details: [{ retryDelay: '30s' }] } });
    expect(err.kind).toBe('model_quota');
    expect(err.retryAfterMs).toBe(30_000);
  });
});
