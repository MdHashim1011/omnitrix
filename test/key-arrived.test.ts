import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { accessHelp, missingKey } from '../src/drivers/http.js';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { renderStatusLine } from '../src/statusline.js';
import { loadHealth, saveHealth } from '../src/store.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

const NAME = 'OMNITRIX_TEST_LATE_KEY';
const KEY = 'sk-late-0123456789abcdef';
const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
  delete process.env[NAME];
});
afterEach(async () => {
  delete process.env[NAME];
  while (cleanups.length) await cleanups.pop()!();
});

async function ask(engine: Engine) {
  const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'Say hi.' }]);
  return (await engine.wait([job!.id], 20))[0]!;
}

it('an account refused for a missing key variable takes tasks again once omnitrix runs with it', async () => {
  const api = await mockProvider(() => ({ json: chatReply('hello') }));
  cleanups.push(() => api.close());
  writeConfig([account({ id: 'late', baseUrl: api.url, apiKey: `env:${NAME}` })]);
  const before = new Engine();
  cleanups.push(() => before.close());
  expect((await ask(before)).status).toBe('failed');
  expect(before.pool()[0]!.state).toBe('auth_error');
  expect((await ask(before)).error).toMatch(/^no account can take this task/);
  expect(renderStatusLine('')).toContain('0/1 ready');

  process.env[NAME] = KEY;
  const after = new Engine();
  cleanups.push(() => after.close());
  expect(after.pool()[0]).toMatchObject({ state: 'ready', reason: undefined });
  // there is a key now, but only an answer shows that it works
  expect(renderStatusLine('')).toContain('0/1 ready · late not checked');
  expect((await ask(after)).status).toBe('done');
  expect(renderStatusLine('')).toContain('1/1 ready');
  expect(loadHealth().late!.state).toBe('ready');
  expect(fs.readFileSync(path.join(home, 'health.json'), 'utf8')).not.toContain(KEY);
}, 60_000);

it('a key that the provider refused stays refused after a restart', () => {
  writeConfig([account({ id: 'late', apiKey: `env:${NAME}` })]);
  process.env[NAME] = KEY;
  saveHealth({ late: { state: 'auth_error', reason: 'check its API key, then run "omnitrix test late": HTTP 401' } });
  expect(new Engine().pool()[0]!.state).toBe('auth_error');
  expect(new Engine().preview({ title: 't', type: 'writing', prompt: 'p' }).candidates).toEqual([]);
});

it('an account switched to another kind of key, or without the variable, stays refused', () => {
  const late = account({ id: 'late', apiKey: `env:${NAME}` });
  saveHealth({ late: { state: 'auth_error', reason: missingKey(late) } });
  writeConfig([late]);
  expect(new Engine().pool()[0]!.state).toBe('auth_error');
  process.env[NAME] = KEY;
  writeConfig([{ ...late, apiKey: 'secret' }]);
  expect(new Engine().pool()[0]!.state).toBe('auth_error');
});

it('a refusal by an agent program names the missing variable, and the key itself is never in the advice', () => {
  const gem = account({ id: 'gem', provider: 'gemini-cli', driver: 'cli', apiKey: `env:${NAME}`, models: [makeModel('default')] });
  expect(accessHelp(gem, 'gemini exited with code 41')).toMatch(new RegExp(`^no API key for gem: ${NAME} is not set where omnitrix runs`));
  process.env[NAME] = KEY;
  expect(accessHelp(gem, 'gemini exited with code 41')).toBe('check its API key, then run "omnitrix test gem"');
});

it('omnitrix doctor no longer reports the old refusal', () => {
  const late = account({ id: 'late', apiKey: `env:${NAME}` });
  writeConfig([late]);
  saveHealth({ late: { state: 'auth_error', reason: missingKey(late) } });
  const doctor = (key: string) => spawnSync(process.execPath, [cli, 'doctor'], { env: { ...process.env, OMNITRIX_HOME: home, [NAME]: key }, encoding: 'utf8', timeout: 20_000 }).stdout;
  expect(doctor('')).toContain('late: last request failed');
  const set = doctor(KEY);
  expect(set).not.toContain('last request failed');
  expect(set).not.toContain(KEY);
}, 60_000);
