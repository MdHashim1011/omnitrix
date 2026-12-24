import { describe, expect, it } from 'vitest';
import { classifyStatus } from '../src/drivers/http.js';

// A sign-in error takes an account out until the owner fixes it by hand. Only a refusal that is about the key
// or the account's rights may do that; a block page or a moderation refusal must not. A program that is missing
// is covered in program-missing.test.ts.

describe('an HTTP 403', () => {
  it('is a sign-in error when it names the key, the credentials or a missing permission', () => {
    expect(classifyStatus(403, '{"error":{"message":"Invalid API key provided"}}')).toBe('auth');
    expect(classifyStatus(403, '{"error":{"code":403,"message":"The caller does not have permission","status":"PERMISSION_DENIED"}}')).toBe('auth');
    expect(classifyStatus(403, '{"error":{"message":"Unauthorized: invalid token"}}')).toBe('auth');
    expect(classifyStatus(401, '')).toBe('auth');
  });

  it('is not a sign-in error for a block page or an empty answer', () => {
    expect(classifyStatus(403, '<html><body><h1>Access denied</h1>You have been blocked by the firewall.</body></html>')).toBe('network');
    expect(classifyStatus(403, '')).toBe('network');
    expect(classifyStatus(403, "<!DOCTYPE HTML><html><head><title>403 Forbidden</title></head><body><p>You don't have permission to access this resource.</p></body></html>")).toBe('network');
    expect(classifyStatus(403, '{"error":{"message":"This service is not available in your region"}}')).toBe('network');
  });

  it("is the prompt's fault when moderation flagged it", () => {
    expect(classifyStatus(403, '{"error":{"code":403,"message":"Your input was flagged by moderation","metadata":{"reasons":["harassment"]}}}')).toBe('bad_request');
  });
});
