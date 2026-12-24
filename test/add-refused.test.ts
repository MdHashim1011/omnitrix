import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mockProvider, tempHome } from './helpers.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

/** Adds a provider whose model list is answered this way. Not spawnSync, which would stop the mock server too. */
async function add(provider: string, reply: { status?: number; json: unknown }, ...more: string[]) {
  const home = tempHome();
  const server = await mockProvider(() => reply);
  closers.push(server.close);
  const child = spawn(process.execPath, [cli, 'add', provider, '--base-url', server.url, ...more], { env: { ...process.env, OMNITRIX_HOME: home, WRONG_KEY: 'sk-wrongkey0123456789' } });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const code = await new Promise((resolve) => child.on('close', resolve));
  const read = (name: string) => (fs.existsSync(path.join(home, name)) ? fs.readFileSync(path.join(home, name), 'utf8') : '');
  const accounts = read('config.json') ? JSON.parse(read('config.json')).accounts.length : 0;
  return { code, out, accounts, secrets: read('secrets.json') };
}
const refused = { status: 401, json: { error: { message: 'Incorrect API key provided' } } };

describe('omnitrix add', () => {
  it('adds nothing when the provider refuses the key, also when omnitrix knows its models', async () => {
    // DeepSeek has a built-in model list, OpenAI has none
    for (const provider of ['deepseek', 'openai']) {
      const r = await add(provider, refused, '--key-env', 'WRONG_KEY');
      expect(r.code, provider).toBe(1);
      expect(r.out).toContain('the provider refused this key, so nothing was added. Check the key in WRONG_KEY');
      expect(r.out).not.toContain('--model');
      expect(r.accounts).toBe(0);
    }
  }, 180_000);

  it('keeps no copy of a refused key', async () => {
    const r = await add('deepseek', refused, '--key', 'sk-wrongkey0123456789');
    expect(r.code).toBe(1);
    expect(r.secrets).not.toContain('wrongkey');
    expect(r.out).not.toContain('wrongkey');
  }, 180_000);

  it('still offers --model when a key may only not list models', async () => {
    const r = await add('openai', { status: 403, json: { error: { message: 'You have insufficient permissions for this operation' } } }, '--key-env', 'WRONG_KEY');
    expect(r.code).toBe(1);
    expect(r.out).toContain('may not list models, name them with --model');
    expect((await add('deepseek', { status: 403, json: { error: { message: 'insufficient permissions' } } }, '--key-env', 'WRONG_KEY')).accounts).toBe(1);
  }, 180_000);

  it('tells the user of a new Ollama to pull a model', async () => {
    const r = await add('ollama', { json: { object: 'list', data: null } });
    expect(r.code).toBe(1);
    expect(r.out).toContain('ollama pull <model>');
    expect(r.out).not.toContain('--model');
    // another local server has no such command
    expect((await add('lmstudio', { json: { data: [] } })).out).toContain('pass them with --model');
  }, 180_000);
});
