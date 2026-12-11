import { describe, expect, it } from 'vitest';
import { classifyCliError } from '../src/drivers/cli.js';

// A crash report names line numbers, and a used-up plan may mention a permission. Neither is a sign that the
// account's login is gone or that it must rest.

describe('a line number in a crash report', () => {
  it('is no status', () => {
    expect(classifyCliError('Traceback (most recent call last):\n  File "agent.py", line 403, in run\nValueError: bad input')).toBe('unknown');
    expect(classifyCliError('  File "client.py", line 429, in send\nKeyError: x')).toBe('unknown');
    expect(classifyCliError('  File "auth.py", line 401, in check\nTypeError: y')).toBe('unknown');
    expect(classifyCliError('SyntaxError at Line 403: unexpected token')).toBe('unknown');
    expect(classifyCliError('error near line\t403 and lineno=429, lines 401-403')).toBe('unknown');
  });

  it('is no status when it is a column, a character or a position', () => {
    expect(classifyCliError("json.decoder.JSONDecodeError: Expecting ',' delimiter: line 1 column 429 (char 428)")).toBe('unknown');
    expect(classifyCliError('Expecting value: line 1 column 401 (char 400)')).toBe('unknown');
    expect(classifyCliError('Error("expected value", line: 1, column: 403)')).toBe('unknown');
    expect(classifyCliError('SyntaxError: Unexpected token < in JSON at position 401')).toBe('unknown');
  });

  it('leaves real statuses as they were', () => {
    expect(classifyCliError('HTTP 429 Too Many Requests')).toBe('rate_limit');
    expect(classifyCliError('error 401: expired')).toBe('auth');
    expect(classifyCliError('403 Forbidden: The caller does not have permission')).toBe('auth');
    expect(classifyCliError('403 Forbidden')).toBe('network');
  });
});

describe('a used-up plan that mentions a permission', () => {
  it('is a used-up plan, not a lost login', () => {
    expect(classifyCliError('403: you have hit your usage limit and no longer have permission to use this model until it resets')).toBe('quota');
    expect(classifyCliError('Error 403: permission denied, quota exceeded for this project')).toBe('quota');
  });

  it('is not Google asking for a quota project, which is about the login', () => {
    expect(classifyCliError('403 PERMISSION_DENIED: the caller does not have permission; this API requires a quota project')).toBe('auth');
  });

  it('is still a lost login when it asks to sign in', () => {
    expect(classifyCliError('403: not logged in. Please log in again')).toBe('auth');
  });
});
