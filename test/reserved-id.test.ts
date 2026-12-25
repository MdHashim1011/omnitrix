import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { files, loadConfig, uniqueAccountId } from '../src/store.js';
import { parseTeam } from '../src/team.js';
import { tempHome, writeConfig } from './helpers.js';

// Every JavaScript object already has something under these names, so a list by account id finds that instead of
// nothing. "list", routing and the server ended with "Cannot read properties of undefined".
it.each(['__proto__', 'constructor', 'toString'])('names an account whose id cannot be used: %s', (id) => {
  tempHome();
  fs.writeFileSync(files.config(), JSON.stringify({ version: 1, accounts: [{ id: 'a', provider: 'x', driver: 'openai' }, { id, provider: 'x', driver: 'openai' }], settings: {} }));
  expect(() => loadConfig()).toThrow(/^account number 2 in the config file .* has the id ".*", which cannot be used; give it another one$/);
  expect(() => loadConfig()).toThrow(`"${id}"`);
});

it('adds an account under another id when the name asked for is one of them', () => {
  const home = tempHome();
  const cfg = writeConfig([]);
  expect(uniqueAccountId(cfg, 'constructor')).toBe('constructor-2');
  expect(uniqueAccountId(cfg, 'my constructor')).toBe('my-constructor');
  const run = (...args: string[]) => spawnSync(process.execPath, [path.resolve('dist/cli.js'), ...args], { env: { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', RESERVED_TEST_KEY: 'demo-key-0123456789' }, encoding: 'utf8', timeout: 30_000 });
  expect(run('add', 'custom-openai', '--id', 'constructor', '--base-url', 'https://h.example.com/v1', '--model', 'm', '--key-env', 'RESERVED_TEST_KEY').status).toBe(0);
  const list = run('list');
  expect(list.stderr).toBe('');
  expect(list.stdout).toContain('constructor-2');
});

it('refuses a team file with such an id', () => {
  const team = (id: string) => () => parseTeam(JSON.stringify({ version: 1, name: 'Acme', accounts: [{ id, provider: 'openai', keyEnv: 'ACME_OPENAI_KEY', models: ['m'] }], prices: { m: { input: 1, output: 1 } } }));
  expect(team('constructor')).toThrow(/id "constructor" cannot be used/);
  expect(team('constructors')).not.toThrow();
});
