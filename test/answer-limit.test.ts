import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyStatus, errorMessage, sizeLimit } from '../src/drivers/http.js';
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
async function start(refusal: (asked: number) => string, most: number, status = 400) {
  const p = await mockProvider((c) => {
    const asked = Number(c.body?.max_tokens);
    if (c.body?.model === 'strong' && asked > most) return { status, json: JSON.parse(says(refusal(asked))) };
    return { json: chatReply(`from ${c.body?.model}`, { prompt_tokens: 25000, completion_tokens: 5 }) };
  });
  cleanups.push(p.close);
  writeConfig([account({ id: 'a', baseUrl: p.url, local: true, models: [makeModel('strong', { skills: skills(9) }), makeModel('weak', { skills: skills(3) })] })]);
  const engine = new Engine();
  const run = async (over: Partial<TaskSpec> = {}) => {
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'write it', size: 'large', ...over }]);
    return (await engine.wait([job!.id], 15))[0]!;
  };
  const asked = (model = 'strong') => p.calls.filter((c) => c.body?.model === model).map((c) => Number(c.body.max_tokens));
  return { engine, run, asked };
}

// Real refusals, taken from public issue reports: what each says, and the answer size that is left to ask for.
const REFUSALS: [string, number, string, number | undefined][] = [
  ['OpenAI', 400, says('max_tokens is too large: 11500. This model supports at most 4096 completion tokens, whereas you provided 11500.'), 4096],
  ['Anthropic, longest answer', 400, says('max_tokens: 64000 > 4096, which is the maximum allowed number of output tokens for claude-3-haiku-20240307'), 4096],
  ['Anthropic, context', 400, says('input length and `max_tokens` exceed context limit: 187986 + 21333 > 200000, decrease input length or `max_tokens` and try again'), 12014],
  ['Groq', 400, says('`max_tokens` must be less than or equal to `16384`, the maximum value for `max_tokens` is less than the `context_window` for this model'), 16384],
  ['DeepSeek', 400, says('Invalid max_tokens value, the valid range of max_tokens is [1, 8192]'), 8192],
  ['OpenRouter', 400, says("This endpoint's maximum context length is 262144 tokens. However, you requested about 263575 tokens (27491 of text input, 155 of tool input, 235929 in the output). Please reduce the length of either one."), 234498],
  ['vLLM', 400, says("'max_tokens' or 'max_completion_tokens' is too large: 65535. This model's maximum context length is 32768 tokens and your request has 348 input tokens (65535 > 32768 - 348)."), 32420],
  ['Gemini', 400, says('Unable to submit request because it has a maxOutputTokens value of 65536 but the supported range is from 1 (inclusive) to 65536 (exclusive). Update the value and try again.'), 65535],
  // the rule is described by a client library (req_llm); the exact words are from memory
  ['Fireworks', 400, says('Requests with max_tokens > 4096 must have stream=true'), 4096],
  ['Ollama cloud', 400, says("max_tokens (512000) exceeds model's maximum output tokens (131072) for model minimax-m3:cloud"), 131072],
  ['a gateway, in its message', 422, says('body -> max_tokens: Input should be less than or equal to 128000'), 128000],
  ['a gateway, in a detail list', 422, '{"detail":[{"type":"less_than_equal","loc":["body","max_tokens"],"msg":"Input should be less than or equal to 128000","input":384000,"ctx":{"le":128000}}]}', 128000],
  ['Together, prompt too long', 422, '{"error":"Input validation error: `inputs` tokens + `max_new_tokens` must be <= 32768. Given: 1373257 `inputs` tokens and 1000 `max_new_tokens`"}', undefined],
  ['Together, prompt that fits', 422, '{"error":"Input validation error: `inputs` tokens + `max_new_tokens` must be <= 32768. Given: 2768 `inputs` tokens and 32000 `max_new_tokens`"}', 30000],
  ['OpenRouter, little credit', 402, says('This request requires more credits, or fewer max_tokens. You requested up to 16000 tokens, but can only afford 15154. To increase, visit https://openrouter.ai/settings/credits and upgrade to a paid account'), 15154],
  ['Mistral, prompt too long', 400, says('Prompt contains 152960 tokens and 0 draft tokens, too large for model with 131072 maximum context length'), undefined],
  ['Kimi', 400, says('Invalid request: Your request exceeded model token limit: 262144'), undefined],
  ['Cerebras', 400, says('Please reduce the length of the messages or completion. Current length is 23592 while limit is 8192'), undefined],
];

describe('a refusal of the size', () => {
  it.each(REFUSALS)('from %s lets the job go on, and says what is left to ask for', (_from, status, body, left) => {
    expect(classifyStatus(status, body)).toBe('too_long');
    expect(sizeLimit(body)).toBe(left);
  });

  it('is asked for 16,000 when it names no number', () => {
    expect(sizeLimit(says('max_tokens is too large: 99999'))).toBe(16000);
    expect(sizeLimit(says('max_tokens is too large; temperature must be at most 2'))).toBe(16000);
    expect(sizeLimit(says('max_tokens is too large: 32,000. This model supports at most 16,384 completion tokens.'))).toBe(16384);
  });

  it('leaves nothing to ask for when a shorter answer would not help', () => {
    expect(sizeLimit(says("This model's maximum context length is 32768 tokens. However, you requested 72000 tokens (40000 in the messages, 32000 in the completion)."))).toBeUndefined();
    expect(sizeLimit(says("This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens."))).toBeUndefined();
    expect(sizeLimit(says('prompt is too long: 210000 tokens > 200000 maximum'))).toBeUndefined();
    expect(sizeLimit(says("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."))).toBeUndefined();
    expect(sizeLimit(says('reasoning_effort must be one of low, medium'))).toBeUndefined();
  });
});

describe('a 402 that leaves too little credit', () => {
  const afford = (n: string) => says(`This request requires more credits, or fewer max_tokens. You requested up to 16000 tokens, but can only afford ${n}.`);

  it('counts as no credit below the answer of a small task', () => {
    expect([classifyStatus(402, afford('4000')), sizeLimit(afford('4000'))]).toEqual(['too_long', 4000]);
    expect([classifyStatus(402, afford('3999')), sizeLimit(afford('3999'))]).toEqual(['paid_model', undefined]);
    expect(classifyStatus(402, afford('0'))).toBe('paid_model');
  });

  it('and so does one that names no number, or names it outside its message', () => {
    expect(classifyStatus(402, says('This request requires more credits, or fewer max_tokens.'))).toBe('paid_model');
    expect(classifyStatus(402, JSON.stringify({ error: { message: 'This request requires more credits, or fewer max_tokens.', metadata: 'can only afford 9000' } }))).toBe('paid_model');
  });
});

describe('a 422 that is not about the size', () => {
  it('stays a bad request', () => {
    const list = (...items: [string, string][]) => JSON.stringify({ detail: items.map(([field, msg]) => ({ loc: ['body', field], msg })) });
    expect(classifyStatus(422, list(['temperature', 'Input should be less than or equal to 2']))).toBe('bad_request');
    expect(classifyStatus(422, list(['max_tokens', 'Input should be a valid integer'], ['temperature', 'Input should be less than or equal to 2']))).toBe('bad_request');
    expect(classifyStatus(422, list(['max_completion_tokens', 'Extra inputs are not permitted']))).toBe('bad_request');
    expect(classifyStatus(422, says('Invalid Parameters'))).toBe('bad_request');
    // the request is repeated beside another fault
    expect(classifyStatus(422, '{"detail":[{"loc":["body","messages"],"msg":"Field required","input":{"max_tokens":32000,"note":"at most"}}]}')).toBe('bad_request');
  });

  it('is shown by its field and message', () => {
    expect(errorMessage('{"detail":[{"loc":["body","temperature"],"msg":"Input should be less than or equal to 2"},{"loc":["body","messages",0],"msg":"Field required"}]}')).toBe('body.temperature: Input should be less than or equal to 2; body.messages.0: Field required');
  });
});

describe('a model that refuses the size of the answer', () => {
  it('is asked once more for what it names, and nothing is remembered', async () => {
    const { run, asked, engine } = await start((n) => `max_tokens is too large: ${n}. This model supports at most 16384 completion tokens.`, 16384);
    expect(await run()).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toEqual([32000, 16384]);
    expect(readJson<Record<string, object>>(files.health(), {})['a/strong#minute']).toBeUndefined();
    expect(engine.pool()[0]).toMatchObject({ state: 'ready', pausedModels: [] });
    // the limit can be of the moment, so the next task asks for its full size again
    expect(await run()).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toEqual([32000, 16384, 32000, 16384]);
  });

  it('is asked once more in a task of the usual size when it takes longer answers only as a stream', async () => {
    const { run, asked } = await start(() => 'Requests with max_tokens > 4096 must have stream=true', 4096);
    expect(await run({ size: 'medium' })).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toEqual([16000, 4096]);
  });

  it('is asked once more after a 422 too', async () => {
    const { run, asked } = await start(() => 'body -> max_tokens: Input should be less than or equal to 8192', 8192, 422);
    expect(await run()).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toEqual([32000, 8192]);
  });

  it('is asked once more for what the credit pays for, and the account does not rest', async () => {
    const { run, asked, engine } = await start((n) => `This request requires more credits, or fewer max_tokens. You requested up to ${n} tokens, but can only afford 15154.`, 15154, 402);
    expect(await run()).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toEqual([32000, 15154]);
    expect(engine.pool()[0]).toMatchObject({ state: 'ready', pausedModels: [] });
  });

  it('is asked no third time when the credit shrinks meanwhile, and pauses once it is nearly gone', async () => {
    const shrinks = await start((n) => `You requested up to ${n} tokens, but can only afford ${n - 1000}.`, 0, 402);
    expect(await shrinks.run()).toMatchObject({ status: 'done', model: 'weak' });
    expect(shrinks.asked()).toEqual([32000, 31000]);
    tempHome();
    const gone = await start((n) => `This request requires more credits, or fewer max_tokens. You requested up to ${n} tokens, but can only afford 700.`, 700, 402);
    expect(await gone.run()).toMatchObject({ status: 'done', model: 'weak' });
    expect(gone.asked()).toEqual([32000]);
    expect(gone.engine.pool()[0]).toMatchObject({ state: 'ready', pausedModels: ['strong'] });
  });

  it('pauses after a 402 that asks for fewer tokens without saying how many', async () => {
    const { run, asked, engine } = await start(() => 'This request requires more credits, or fewer max_tokens.', 0, 402);
    expect(await run()).toMatchObject({ status: 'done', model: 'weak', task: { avoid: ['a/strong'] } });
    expect(asked()).toEqual([32000]);
    expect(engine.pool()[0]!.pausedModels).toEqual(['strong']);
  });

  it('is asked for 16,000 when it names no number, and no third time', async () => {
    const fits = await start(() => 'max_tokens is too large', 16000);
    expect(await fits.run()).toMatchObject({ status: 'done', model: 'strong' });
    expect(fits.asked()).toEqual([32000, 16000]);
    tempHome();
    const never = await start(() => 'max_tokens is too large', 4000);
    expect(await never.run()).toMatchObject({ status: 'done', model: 'weak' });
    expect(never.asked()).toEqual([32000, 16000]);
    // the limit was the strong model's own
    expect(never.asked('weak')).toEqual([32000]);
  });

  it('is not asked a third time when it names a smaller number each time', async () => {
    const { run, asked } = await start((n) => `max_tokens must be less than or equal to ${n / 2}`, 0);
    expect(await run()).toMatchObject({ status: 'done', model: 'weak' });
    expect(asked()).toEqual([32000, 16000]);
  });

  it('is asked for exactly what its prompt leaves of the context, and later tasks are not held back', async () => {
    const { run, asked } = await start((n) => `This model's maximum context length is 32768 tokens. However, you requested ${n + 25000} tokens (25000 in the messages, ${n} in the completion).`, 7768);
    const prompt = 'word '.repeat(20000);
    expect(await run({ prompt })).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toEqual([32000, 7768]);
    expect(await run({ prompt, size: 'small' })).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toEqual([32000, 7768, 4000]);
  });

  it('is not asked again for a prompt that is too long', async () => {
    const { run, asked } = await start((n) => `This model's maximum context length is 32768 tokens. However, you requested ${n + 40000} tokens (40000 in the messages, ${n} in the completion).`, 0);
    expect(await run()).toMatchObject({ status: 'done', model: 'weak' });
    expect(asked()).toEqual([32000]);
  });

  it('keeps a limit for a minute that was learned before', async () => {
    const { asked } = await start(() => 'max_tokens must be less than or equal to 8192', 8192);
    const entry = { state: 'ready', minuteTokens: 20000, minuteOutputOnly: true, until: Date.now() + 3600_000 };
    writeJson(files.health(), { 'a/strong#minute': entry });
    const fresh = new Engine();
    const [job] = fresh.dispatch([{ title: 't', type: 'writing', prompt: 'write it', size: 'large' }]);
    expect((await fresh.wait([job!.id], 15))[0]).toMatchObject({ status: 'done', model: 'strong' });
    expect(asked()).toEqual([18000, 8192]);
    expect(readJson<Record<string, object>>(files.health(), {})['a/strong#minute']).toEqual(entry);
  });
});
