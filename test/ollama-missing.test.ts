import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyStatus } from '../src/drivers/http.js';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { loadConfig, loadHealth } from '../src/store.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A model that Ollama has not pulled yet is missing, so the job moves on to another model. One "ollama pull"
// brings it back, so it is paused for a while and stays in the account, rather than being dropped for good.

const NOT_PULLED = (model: string) => ({ error: `model "${model}" not found, try pulling it first` });

const cleanups: (() => unknown)[] = [];
beforeEach(() => tempHome());
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('a model Ollama has not pulled', () => {
  it('is read as a missing model', () => {
    expect(classifyStatus(404, JSON.stringify(NOT_PULLED('llama9')))).toBe('model_gone');
  });

  it('sends the job to another model, and stays in the account, paused for an hour', async () => {
    const p = await mockProvider((call) => {
      if (call.path.endsWith('/api/show')) return { json: {} };
      if (call.path.endsWith('/api/ps')) return { json: { models: [] } };
      if (call.body?.model === 'missing:7b') return { status: 404, json: NOT_PULLED('missing:7b') };
      if (call.path.endsWith('/api/chat')) return { json: { model: call.body?.model, message: { role: 'assistant', content: 'from here' }, done: true, prompt_eval_count: 10, eval_count: 5 } };
      return { json: chatReply('from here') };
    });
    cleanups.push(p.close);
    // an Ollama server added as a custom account answers the same way
    writeConfig([account({ id: 'ol', provider: 'custom', baseUrl: p.url, local: true, models: [makeModel('missing:7b'), makeModel('here:3b')] })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q', use: 'ol/missing:7b' }]);
    const [done] = await engine.wait([job!.id], 15);
    expect(done!.status).toBe('done');
    expect(done!.attempts[0]).toMatchObject({ model: 'missing:7b', errorKind: 'model_gone' });
    expect(done!.attempts.at(-1)!.model).toBe('here:3b');
    expect(loadConfig().accounts.find((a) => a.id === 'ol')!.models.map((m) => m.id)).toContain('missing:7b');
    const pause = loadHealth()['ol/missing:7b']!;
    expect(pause.state).toBe('cooling');
    expect(pause.until! - Date.now()).toBeLessThanOrEqual(60 * 60_000);
    expect(pause.until! - Date.now()).toBeGreaterThan(50 * 60_000);
  }, 20_000);
});
