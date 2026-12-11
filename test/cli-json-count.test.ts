import { describe, expect, it } from 'vitest';
import { classifyCliError } from '../src/drivers/cli.js';

// An agent program's JSON result holds counts (tokens, milliseconds) beside its error. A count that happens to be
// 401, 403 or 429 is no status: it must not log the account out or rest it.

describe('a number in JSON output', () => {
  it('is no status when it is a count', () => {
    expect(classifyCliError('{"type":"result","result":"","usage":{"output_tokens":403},"permission_denials":[]}')).toBe('unknown');
    expect(classifyCliError('{"type":"result","is_error":true,"usage":{"input_tokens":429,"output_tokens":12}}')).toBe('unknown');
    expect(classifyCliError('{"duration_ms":401,"result":"crashed"}')).toBe('unknown');
    // Gemini puts the provider's JSON inside its message
    expect(classifyCliError('{"error":{"message":"{\\"usage\\":{\\"output_tokens\\":403}}"}}')).toBe('unknown');
  });

  it('is still a status under a status or code key', () => {
    expect(classifyCliError('{"error":{"code":429,"message":"slow down"}}')).toBe('rate_limit');
    expect(classifyCliError('{"status":401,"error":"expired"}')).toBe('auth');
    expect(classifyCliError('{"statusCode":403,"message":"Forbidden"}')).toBe('network');
    expect(classifyCliError('{"$metadata":{"httpStatusCode":429},"message":"slow down"}')).toBe('rate_limit');
    expect(classifyCliError('{"error_code":401,"message":"expired"}')).toBe('auth');
    expect(classifyCliError('{"httpStatus":429,"message":"slow down"}')).toBe('rate_limit');
  });
});
