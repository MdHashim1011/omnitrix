import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { missingKey } from '../src/drivers/http.js';
import { Engine } from '../src/engine.js';
import { loadJob } from '../src/job-file.js';
import { describeAccount } from '../src/mcp.js';
import { files, loadHealth, looksLikeKey, redact } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';
import { installPrograms } from './programs.js';

// A key pasted after --key-env, where the name of a variable belongs, was saved in config.json and then shown by
// every command that names the variable. The keys here are made up.
const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const KEYS = {
  prefixed: 'sk-made0up1key2for3this4test5',
  groq: 'gsk_made0up1key2for3this4test5',
  plain: 'q7Zk2Lm9Xw4Rt6Yb1Nc8Vd3Hf5Js0PaG',
  digit: '7fZk2Lm9Xw4Rt6Yb1Nc8Vd3Hf5Js0PaG',
  dotted: '1f2e3d4c5b6a.Zk2Lm9Xw4Rt6Yb1N',
  underscored: 'tgp_v1_Zk2Lm9Xw4Rt6Yb1Nc8Vd3Hf5',
};

let home = '';
beforeEach(() => {
  home = tempHome();
});
const run = (args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', ...env }, encoding: 'utf8', timeout: 30_000 });
  return { ...r, all: r.stdout + r.stderr };
};
const saved = () => fs.readdirSync(home).filter((f) => f.endsWith('.json')).map((f) => fs.readFileSync(path.join(home, f), 'utf8')).join('\n');

describe('a key given where the name of a variable belongs', () => {
  it.each(Object.entries(KEYS))('is refused by add and set, and neither saved nor shown (%s)', (_, key) => {
    writeConfig([account({ id: 'own', apiKey: 'env:OWN_DEMO_KEY' })]);
    for (const args of [['add', 'deepseek', '--key-env', key, '--model', 'm1'], ['set', 'own', '--key-env', key]]) {
      const r = run(args);
      expect(r.status).toBe(1);
      expect(r.all).not.toContain(key);
      expect(r.stderr).toMatch(/--key-env takes the name of a variable, such as \w+_API_KEY/);
    }
    expect(saved()).not.toContain(key);
    expect(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).accounts.map((a: { apiKey: string }) => a.apiKey)).toEqual(['env:OWN_DEMO_KEY']);
  }, 60_000);

  it('does not stop ordinary names, nor an unusual one that is set', () => {
    for (const name of ['DEEPSEEK_API_KEY', 'ACME_LOGIN', 'mykey', '_K2', 'COMPANY_OPENAI_KEY_FOR_TEAM_2026', 'COMPANYOPENAIACCOUNTKEY', 'COMPANY_3D_TEAM_OPENAI_KEY', 'my_openai_key_for_team_2026', 'myCompanyOpenAiApiKey', 'my_3d_team_key']) expect(looksLikeKey(name), name).toBe(false);
    expect(looksLikeKey('my-odd-name')).toBe(true);
    process.env['my-odd-name'] = 'x';
    try {
      expect(looksLikeKey('my-odd-name')).toBe(false);
    } finally {
      delete process.env['my-odd-name'];
    }
  });
});

describe.each(Object.entries(KEYS))('a key that an older version saved as a name (%s)', (_, key) => {
  beforeEach(() => {
    writeConfig([account({ id: 'old', provider: 'deepseek', apiKey: `env:${key}` }), account({ id: 'agent', provider: 'gemini-cli', driver: 'cli', apiKey: `env:${key}` })]);
    // what that version wrote after the first request
    fs.writeFileSync(files.health(), JSON.stringify({ old: { state: 'auth_error', reason: `no API key for old: ${key} is not set where omnitrix runs` } }));
  });

  it('is shown by no command, and doctor says how to put it right', () => {
    for (const args of [['list'], ['list', '--json'], ['doctor'], ['statusline'], ['route', 'hi'], ['test', 'old'], ['team', 'status'], ['settings']]) expect(run(args).all, args.join(' ')).not.toContain(key);
    const doctor = run(['doctor']);
    expect(doctor.status).toBe(1);
    expect(doctor.stdout).toMatch(/FAIL {2}old: .*may be the key itself.*omnitrix set old --key-env NAME/);
    expect(doctor.stdout).toMatch(/FAIL {2}agent: .*omnitrix set agent --key-env NAME/);
  }, 90_000);

  it('is not in what pool_status, the dashboard and a job read', () => {
    const uninstall = installPrograms('gemini');
    const pool = new Engine().pool();
    uninstall();
    // also for an account that nothing has been sent to yet
    expect(pool[1]).toMatchObject({ id: 'agent', state: 'auth_error', reason: expect.stringContaining('omnitrix set agent --key-env NAME') });
    expect(JSON.stringify(pool)).not.toContain(key);
    expect(pool.map(describeAccount).join('\n')).not.toContain(key);
    expect(JSON.stringify(new Engine().preview({ title: 't', type: 'writing', prompt: 'p' }))).not.toContain(key);
    expect(missingKey(account({ id: 'old', apiKey: `env:${key}` }))).toMatch(/^no API key for old: .*omnitrix set old --key-env NAME/);
    expect(loadHealth().old!.reason).toMatch(/^no API key for old: \S*\*\*\*/);
    expect(redact(`an error with ${key} in it`)).not.toContain(key);
    fs.mkdirSync(files.jobs(), { recursive: true });
    const error = `all attempts failed. last error: no API key for old: ${key} is not set where omnitrix runs`;
    fs.writeFileSync(path.join(files.jobs(), 'j1a2b3c4.json'), JSON.stringify({ id: 'j1a2b3c4', status: 'failed', createdAt: 1, task: { title: 't', type: 'writing', prompt: 'p' }, attempts: [{ accountId: 'old', model: 'm', startedAt: 1, ok: false, error }], error }));
    const job = loadJob('j1a2b3c4')!;
    expect(job.error).toContain('no API key for old');
    expect(JSON.stringify(job)).not.toContain(key);
  });

  it('is gone from every file once the account names a variable', () => {
    expect(run(['set', 'old', '--key-env', 'NEW_DEMO_KEY']).status).toBe(0);
    expect(run(['set', 'agent', '--key-env', 'NEW_DEMO_KEY']).status).toBe(0);
    expect(saved()).not.toContain(key);
  }, 60_000);
});
