import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { errorMessage } from '../src/drivers/http.js';
import { Engine } from '../src/engine.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A key with no familiar prefix, so only the list of keys omnitrix handed out can hide it.
const KEY = 'plainkeyvalue0123456789abcdefXYZ';
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
  tempHome();
  process.env.OMNITRIX_REDACT_TEST_KEY = KEY;
  cleanups.push(() => delete process.env.OMNITRIX_REDACT_TEST_KEY);
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function runOne(reply: Parameters<typeof mockProvider>[0]) {
  const p = await mockProvider(reply);
  cleanups.push(p.close);
  writeConfig([account({ id: 'a', baseUrl: p.url, apiKey: 'env:OMNITRIX_REDACT_TEST_KEY' })]);
  const engine = new Engine();
  const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'p' }]);
  const [done] = await engine.wait([job!.id], 20);
  return { engine, done: done! };
}

describe('keys in what a worker sends back', () => {
  it('hides the account key in an answer before it is saved or shown', async () => {
    // an agent that can read its environment can be told to print its key
    const { engine, done } = await runOne(() => ({ json: chatReply(`here it is: ${KEY} done`) }));
    expect(done.status).toBe('done');
    const saved = fs.readFileSync(done.outputFile!, 'utf8');
    expect(saved).toContain('here it is: *** done');
    expect(saved).not.toContain(KEY);
    expect(engine.readOutput(done.id)).not.toContain(KEY);
    expect(JSON.stringify(engine.getJob(done.id))).not.toContain(KEY);
  });

  it('hides a key that a provider error splits at the length limit', async () => {
    // the key starts 390 characters in, so a cut at 400 before hiding would leave its first 10 characters
    const message = `${'x'.repeat(390)}${KEY}`;
    const { done } = await runOne(() => ({ status: 400, json: { error: { message } } }));
    expect(done.status).toBe('failed');
    const said = JSON.stringify(done.attempts);
    expect(said).not.toContain(KEY.slice(0, 10));
  });
});

it('turns control and direction characters in a provider error into spaces', () => {
  const raw = JSON.stringify({ error: { message: 'bad\u001b[31mred\u0007 \u202etxt.exe\u2066x\u200f' } });
  const text = errorMessage(raw);
  expect(text).not.toMatch(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
  expect(text).toContain('bad [31mred');
  expect(errorMessage('plain\u001btext')).toBe('plain text');
});
