import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { saveHealth, setSecret } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const run = (home: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [cli, 'doctor'], { env: { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', ...env }, encoding: 'utf8', timeout: 20_000 });

describe('omnitrix doctor', () => {
  it('exits with 1 when a check fails', () => {
    const r = run(tempHome());
    expect(r.stdout).toMatch(/FAIL\s+0 accounts/);
    expect(r.status).toBe(1);
  });

  it('exits with 0 when every check passes', () => {
    const home = tempHome();
    writeConfig([account({ id: 'k', apiKey: 'secret' })]);
    setSecret('k', 'sk-demo-key-0123456789');
    const r = run(home);
    expect(r.stdout).not.toMatch(/FAIL/);
    expect(r.stdout).toMatch(/ ok \s+k: API key saved/);
    expect(r.status).toBe(0);
  });

  it('looks for a saved key in the secrets file instead of trusting the config', () => {
    const home = tempHome();
    writeConfig([account({ id: 'k', apiKey: 'secret' })]);
    const r = run(home);
    expect(r.stdout).toMatch(/FAIL\s+k: no key saved for k in secrets\.json/);
    expect(r.stdout).not.toContain('sk-');
    expect(r.status).toBe(1);
  });

  it('checks the key of an agent CLI account that has one, and only notes a missing variable, since the CLI may sign in', () => {
    const home = tempHome();
    writeConfig([account({ id: 'g', provider: 'gemini-cli', driver: 'cli', apiKey: 'env:DOCTOR_TEST_GEMINI_KEY' })]);
    const missing = run(home, { DOCTOR_TEST_GEMINI_KEY: '' });
    expect(missing.stdout).toMatch(/^note\s+g: DOCTOR_TEST_GEMINI_KEY is not set; this is fine if g signs in instead/m);
    expect(missing.stdout).not.toMatch(/g: API key/);
    const set = run(home, { DOCTOR_TEST_GEMINI_KEY: 'demo-gemini-key-0123456789' });
    expect(set.stdout).toMatch(/ ok \s+g: API key from DOCTOR_TEST_GEMINI_KEY/);
    writeConfig([account({ id: 'g', provider: 'gemini-cli', driver: 'cli', apiKey: 'secret' })]);
    expect(run(home).stdout).toMatch(/FAIL\s+g: no key saved for g in secrets\.json/);
  });

  it('fails an API account whose key variable is not set', () => {
    const home = tempHome();
    writeConfig([account({ id: 'e', apiKey: 'env:DOCTOR_TEST_API_KEY' })]);
    const missing = run(home, { DOCTOR_TEST_API_KEY: '' });
    expect(missing.stdout).toMatch(/FAIL\s+e: API key from DOCTOR_TEST_API_KEY/);
    expect(missing.status).toBe(1);
    const set = run(home, { DOCTOR_TEST_API_KEY: 'demo-api-key-0123456789' });
    expect(set.stdout).toMatch(/ ok \s+e: API key from DOCTOR_TEST_API_KEY/);
    expect(set.status).toBe(0);
  });

  it('says that a damaged secrets file is damaged', () => {
    const home = tempHome();
    writeConfig([account({ id: 'k', apiKey: 'secret' })]);
    fs.writeFileSync(`${home}/secrets.json`, '{');
    const r = run(home);
    expect(r.stdout).toMatch(/FAIL\s+the secrets file .* is not valid JSON/);
    expect(r.status).toBe(1);
  });

  it('does not fail because of an account that is switched off', () => {
    const home = tempHome();
    writeConfig([account({ id: 'k', apiKey: 'secret' }), account({ id: 'off', apiKey: 'env:DOCTOR_TEST_OFF_KEY', enabled: false, models: [] }), account({ id: 'gone', provider: 'gemini-cli', driver: 'cli', enabled: false })]);
    setSecret('k', 'sk-demo-key-0123456789');
    saveHealth({ off: { state: 'auth_error', reason: 'key refused' } });
    const r = run(home, { DOCTOR_TEST_OFF_KEY: '', PATH: path.dirname(process.execPath) });
    expect(r.stdout).not.toMatch(/FAIL/);
    expect(r.stdout).toMatch(/^note\s+off: disabled, so not checked; "omnitrix enable off" switches it on$/m);
    expect(r.stdout).toMatch(/^note\s+gone: disabled/m);
    expect(r.stdout).toMatch(/ ok \s+k: API key saved/);
    expect(r.status).toBe(0);
  });

  it('notes an account that is cooling down', () => {
    const home = tempHome();
    writeConfig([account({ id: 'k', apiKey: 'secret' })]);
    setSecret('k', 'sk-demo-key-0123456789');
    saveHealth({ k: { state: 'cooling', until: Date.now() + 2 * 3600_000, reason: 'too many requests' } });
    const r = run(home);
    expect(r.stdout).toMatch(/note\s+k: resting until .*: too many requests/);
    expect(r.status).toBe(0);
    // the rest is over
    saveHealth({ k: { state: 'cooling', until: Date.now() - 1000, reason: 'too many requests' } });
    expect(run(home).stdout).not.toContain('too many requests');
  });

  it('notes an account that rests until a set time, and fails one that needs a person', () => {
    const home = tempHome();
    writeConfig([account({ id: 'k', apiKey: 'secret' })]);
    setSecret('k', 'sk-demo-key-0123456789');
    saveHealth({ k: { state: 'exhausted', until: Date.now() + 3600_000, reason: 'quota used up' } });
    const resting = run(home);
    expect(resting.stdout).toMatch(/note\s+k: resting until .*: quota used up/);
    expect(resting.status).toBe(0);
    saveHealth({ k: { state: 'exhausted', reason: 'quota used up' } });
    expect(run(home).status).toBe(1);
    saveHealth({ k: { state: 'auth_error', reason: 'key refused' } });
    const refused = run(home);
    expect(refused.stdout).toMatch(/FAIL\s+k: last request failed: key refused/);
    expect(refused.status).toBe(1);
  });
});
