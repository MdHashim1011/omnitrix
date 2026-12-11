import { describe, expect, it } from 'vitest';
import { classifyCliError } from '../src/drivers/cli.js';

// An agent program's 403 takes the account out until a manual fix only when it is about the login or the key,
// as for an HTTP account: a block page or a region block passes, and the account only rests.

describe("a 403 in an agent program's output", () => {
  it('is a sign-in error when it names the key, the login or a missing permission', () => {
    expect(classifyCliError('{"error":{"code":403,"message":"The caller does not have permission"}}')).toBe('auth');
    expect(classifyCliError('Error: insufficient permissions for this resource (403)')).toBe('auth');
    expect(classifyCliError('Request failed with status code 403: invalid api key')).toBe('auth');
    expect(classifyCliError('HTTP 401 Unauthorized')).toBe('auth');
    expect(classifyCliError('Error: 403 Forbidden: this API key is not allowed to use model x')).toBe('auth');
    expect(classifyCliError('unexpected status 403 Forbidden: Your refresh token has expired. Please log out and sign in again.')).toBe('auth');
  });

  it('only rests the account when it says nothing about the login', () => {
    expect(classifyCliError('Error: Request failed with status code 403')).toBe('network');
    expect(classifyCliError('stream error: 403 Forbidden <html><title>Attention Required! | Cloudflare</title></html>')).toBe('network');
    expect(classifyCliError('unexpected status 403 Forbidden: This service is not available in your region')).toBe('network');
  });

  it('is still a used-up plan or a stack trace line when it is one', () => {
    expect(classifyCliError('Error 403: You have hit your usage limit for this plan')).toBe('quota');
    expect(classifyCliError('TypeError: x is undefined\n    at run (C:\\tools\\agent\\main.js:403:12)')).toBe('unknown');
  });
});
