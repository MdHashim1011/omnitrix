import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sizeLimit } from '../src/drivers/http.js';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { files, readJson, writeJson } from '../src/store.js';
import type { TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A task of size large asks for 32,000 tokens. A model that writes at most 16,384 refused that with HTTP 400 and was
// left out for the rest of the job, so the task went to a weaker model, although a shorter answer would have done.

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const says = (message: string) => JSON.stringify({ error: { message } });
const skills = (n: number) => ({ coding: n, reasoning: n, writing: n, longContext: n, speed: 5, vision: 0 });

/** One account whose strong model answers only up to `most` tokens and refuses more in the given words, and a weak model. */
async function start(refusal: (asked: number) => string, most: number) {
  const p = await mockProvider((c) => {
    const asked = Number(c.body?.max_tokens);
    if (c.body?.model === 'strong' && asked > most) return { status: 400, json: JSON.parse(says(refusal(asked))) };
    return { json: chatReply(`from ${c.body?.model}`, { prompt_tokens: 20000, completion_tokens: 5 }) };
  });
  cleanups.push(p.close);
  writeConfig([account({ id: 'a', baseUrl: p.url, local: true, models: [makeModel('strong', { skills: skills(9) }), makeModel('weak', { skills: skills(3) })] })]);
  const engine = new Engine();
  const run = async (over: Partial<TaskSpec> = {}) => {
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'write it', size: 'large', ...over }]);
    return (await engine.wait([job!.id], 15))[0]!;
  };
  const asked = () => p.calls.filter((c) => c.body?.model === 'strong').map((c) => Number(c.body.max_tokens));
  return { engine, run, asked };
}

describe('the limit in a refusal', () => {
  it('is read from the words of the providers', () => {
    const answer = (n: number) => ({ answer: n });
    expect(sizeLimit(says('max_tokens is too large: 32000. This model supports at most 16384 completion tokens, whereas you provided 32000.'))).toEqual(answer(16384));
    expect(sizeLimit(says('max_tokens is too large: 32,000. This model supports at most 16,384 completion tokens.'))).toEqual(answer(16384));
    expect(sizeLimit(says('`max_tokens` must be less than or equal to `8192`, the maximum value for `max_tokens` is less than the `context_window` for this model'))).toEqual(answer(8192));
    expect(sizeLimit(says('max_tokens: 32000 > 8192, which is the maximum allowed number of output tokens for claude-x'))).toEqual(answer(8192));
    expect(sizeLimit(says('Invalid max_tokens value, the valid range of max_tokens is [1, 8192]'))).toEqual(answer(8192));
    // no number, or one that is about something else
    expect(sizeLimit(says('max_tokens is too large: 99999'))).toEqual(answer(16000));
    expect(sizeLimit(says('max_tokens is too large; temperature must be at most 2'))).toEqual(answer(16000));
  });

  it('is what prompt and answer share, when the message shows that the prompt fits', () => {
    const shared = { shared: 32768 };
    expect(sizeLimit(says("This model's maximum context length is 32768 tokens. However, you requested 33000 tokens (1000 in the messages, 32000 in the completion)."))).toEqual(shared);
    expect(sizeLimit(says("This endpoint's maximum context length is 32768 tokens. However, you requested about 40000 tokens (8000 of text input, 32000 in the output)."))).toEqual(shared);
    expect(sizeLimit(says("'max_tokens' is too large: 32000. This model's maximum context length is 32768 tokens and your request has 5000 input tokens"))).toEqual(shared);
    expect(sizeLimit(says('input length and `max_tokens` exceed context limit: 190000 + 32000 > 200000, decrease input length or `max_tokens` and try again'))).toEqual({ shared: 200000 });
  });

  it('is none when a shorter answer would not help', () => {
    expect(sizeLimit(says("This model's maximum context length is 32768 tokens. However, you requested 72000 tokens (40000 in the messages, 32000 in the completion)."))).toBeUndefined();
    expect(sizeLimit(says("This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens."))).toBeUndefined();
    expect(sizeLimit(says('prompt is too long: 210000 tokens > 200000 maximum'))).toBeUndefined();
    expect(sizeLimit(says("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."))).toBeUndefined();
    expect(sizeLimit(says('reasoning_effort must be one of low, medium'))).toBeUndefined();
  });
});

describe('a model that refuses the size of the answer', () => {
  it('is asked once more for what it names, and from then on at once', async () => {
    const { run, asked, engine } = await start((n) => `max_tokens is too large: ${n}. This model supports at most 16384 completion tokens.`, 16384);
    expect(await run()).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toEqual([32000, 16384]);
    expect(await run()).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toEqual([32000, 16384, 16384]);
    expect(engine.pool()[0]).toMatchObject({ state: 'ready', pausedModels: [] });
  });

  it('is asked for 16,000 when it names no number, and no third time', async () => {
    const fits = await start(() => 'max_tokens is too large', 16000);
    expect(await fits.run()).toMatchObject({ status: 'done', model: 'strong' });
    expect(fits.asked()).toEqual([32000, 16000]);
    tempHome();
    const never = await start(() => 'max_tokens is too large', 4000);
    expect(await never.run()).toMatchObject({ status: 'done', model: 'weak' });
    expect(never.asked()).toEqual([32000, 16000]);
  });

  it('is asked for what its prompt leaves of the context', async () => {
    const prompt = 'word '.repeat(5000);
    const { run, asked } = await start((n) => `This model's maximum context length is 36000 tokens. However, you requested ${n + 6250} tokens (6250 in the messages, ${n} in the completion).`, 29750);
    expect(await run({ prompt })).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toHaveLength(2);
    // about 8,400 prompt tokens, counted high, and a tenth kept free
    expect(asked()[1]).toBeGreaterThan(24000);
    expect(asked()[1]).toBeLessThan(25000);
    // a prompt that leaves no room is not sent there again
    expect(await run({ prompt: 'word '.repeat(22000) })).toMatchObject({ status: 'done', model: 'weak' });
    expect(asked()).toHaveLength(2);
  });

  it('is not asked again for a prompt that is too long', async () => {
    const { run, asked } = await start((n) => `This model's maximum context length is 32768 tokens. However, you requested ${n + 40000} tokens (40000 in the messages, ${n} in the completion).`, 0);
    expect(await run()).toMatchObject({ status: 'done', model: 'weak' });
    expect(asked()).toEqual([32000]);
  });

  it('keeps a limit for a minute that was learned before', async () => {
    const { asked } = await start(() => 'max_tokens must be less than or equal to 8192', 8192);
    const until = Date.now() + 3600_000;
    writeJson(files.health(), { 'a/strong#minute': { state: 'ready', minuteTokens: 20000, minuteOutputOnly: true, until } });
    const fresh = new Engine();
    const [job] = fresh.dispatch([{ title: 't', type: 'writing', prompt: 'write it', size: 'large' }]);
    expect((await fresh.wait([job!.id], 15))[0]).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toEqual([18000, 8192]);
    expect(readJson<Record<string, object>>(files.health(), {})['a/strong#minute']).toMatchObject({ minuteTokens: 20000, minuteOutputOnly: true, answerTokens: 8192 });
  });
});
