import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyStatus } from '../src/drivers/http.js';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { files, readJson } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A sign-in error takes an account out until the owner fixes it by hand. Only a refusal that is about the key
// or the account's rights may do that; a block page, a moderation refusal or a program that is missing for a
// moment must not.

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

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

describe('an agent program that is not installed', () => {
  it('rests the account for a while instead of taking it out until a manual fix', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-no-path-'));
    const oldPath = process.env.PATH;
    process.env.PATH = empty;
    cleanups.push(() => {
      process.env.PATH = oldPath;
      fs.rmSync(empty, { recursive: true, force: true });
    });
    writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
    const until = Date.now() + 10_000;
    while (!engine.getJob(job!.id)!.attempts[0]?.error && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    const mine = engine.getJob(job!.id)!;
    expect(mine.attempts[0]!.error).toMatch(/not installed or not on PATH/);
    // the account is back soon, so the job waits for it rather than fail
    expect(mine.status).toBe('queued');
    engine.cancel(job!.id);
    const health = readJson<Record<string, { state: string; until?: number }>>(files.health(), {})['cx']!;
    expect(health.state).not.toBe('auth_error');
    expect(health.until).toBeGreaterThan(Date.now());
    expect(health.until! - Date.now()).toBeLessThanOrEqual(10 * 60_000);
  }, 20_000);
});
