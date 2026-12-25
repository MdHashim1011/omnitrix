import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { files, redact } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

// "add" and "set" refuse such an address, but an older version saved it, and people write config.json by hand.
const [password, key, token] = ['Zq7xPlk2', 'hR4tWm9b', 'Vn3sKd8c'];
const secrets = new RegExp([password, key, token].join('|'));

it('hides the password and the key of a saved address, wherever it appears', () => {
  tempHome();
  writeConfig([
    account({ id: 'a', baseUrl: `https://me:${password}@h.example.com/v1?api-version=2&api_key=${key}#x` }),
    account({ id: 'b', baseUrl: `https://${token}@h.example.com/v1` }),
    account({ id: 'c', baseUrl: `not an address ?token=${key}` }),
    account({ id: 'd', baseUrl: `https://h.example.com/v2?sig=${token}&part=1` }),
  ]);
  expect(redact(`GET https://me:${password}@h.example.com/v1/models?api-version=2&api_key=${key} failed`)).toBe('GET https://***@h.example.com/v1/models?api-version=2&api_key=*** failed');
  expect(redact(`https://${token}@h.example.com/v1 and ?token=${key}`)).toBe('https://***@h.example.com/v1 and ?token=***');
  expect(redact(`https://h.example.com/v2/models?sig=${token}&part=3`)).toBe('https://h.example.com/v2/models?sig=***&part=3');
  // the same words elsewhere are not touched
  expect(redact('me and v1?api-version=2, h.example.com')).toBe('me and v1?api-version=2, h.example.com');
});

it('hides them in the form that a program gives the address, and long ones by themselves', () => {
  tempHome();
  const written = `https://me:pass word ${password}@h.example.com/v1`;
  writeConfig([account({ id: 'a', baseUrl: `${written}?key=${key}${key}` })]);
  expect(redact(written)).toBe('https://***@h.example.com/v1');
  expect(redact(new URL(written).href)).toBe('https://***@h.example.com/v1');
  expect(redact(`the key ${key}${key} and pass word ${password}.`)).toBe('the key *** and ***.');
});

it('keeps them out of the saved state, the dashboard and the commands, and doctor warns', async () => {
  const home = tempHome();
  const url = `http://me:${password}@127.0.0.1:1/v1?key=${key}`;
  writeConfig([account({ id: 'near', local: true, baseUrl: url }), account({ id: 'plain', local: true, baseUrl: 'http://127.0.0.1:1/v1?api-version=1' })]);
  const engine = new Engine();
  await engine.checkLocal();
  const health = fs.readFileSync(files.health(), 'utf8');
  expect(health).toContain('not answering at http://***@127.0.0.1:1/v1');
  expect(health).not.toMatch(secrets);
  expect(JSON.stringify(engine.pool())).not.toMatch(secrets);
  const run = (...args: string[]) => spawnSync(process.execPath, [path.resolve('dist/cli.js'), ...args], { env: { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1' }, encoding: 'utf8', timeout: 60_000 });
  for (const args of [['list'], ['list', '--json'], ['test', 'near'], ['models', 'near', '--refresh']]) {
    const r = run(...args);
    expect(r.stdout + r.stderr, args.join(' ')).not.toMatch(secrets);
  }
  const doctor = run('doctor').stdout;
  expect(doctor).not.toMatch(secrets);
  expect(doctor).toMatch(/note {2}near: its saved address holds a password or a key .*omnitrix set near --base-url/);
  expect(doctor).not.toContain('plain: its saved address');
}, 120_000);
