import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAnthropic } from '../src/drivers/anthropic.js';
import { CLI_TOOLS, parseOpenCode } from '../src/drivers/cli.js';
import { runOpenAI } from '../src/drivers/openai.js';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { loadStats } from '../src/stats.js';
import { setSecret } from '../src/store.js';
import type { TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig, type MockCall } from './helpers.js';

// A model that reaches its limit stops in the middle of a word, and the provider says so beside the text. The text
// was taken without that word, so half a document looked like a whole one.

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const chat = (text: string, reason: string) => {
  const r = chatReply(text);
  r.choices[0]!.finish_reason = reason;
  return r;
};
const ask = (over: Record<string, unknown>) => ({ model: 'm', prompt: 'p', timeoutMs: 5000, account: account({ id: 'a', ...over }) });

describe('a driver says that the answer was cut', () => {
  it('from finish_reason of Chat Completions', async () => {
    const p = await mockProvider((_c, n) => ({ json: chat('half a wor', n === 1 ? 'length' : 'stop') }));
    cleanups.push(p.close);
    const req = ask({ baseUrl: p.url, local: true });
    expect((await runOpenAI(req)).cut).toBe(true);
    expect((await runOpenAI(req)).cut).toBeFalsy();
  });

  it('from stop_reason of the Messages format', async () => {
    const reasons = ['max_tokens', 'model_context_window_exceeded', 'end_turn'];
    const p = await mockProvider((_c, n) => ({ json: { content: [{ type: 'text', text: 'half' }], stop_reason: reasons[n - 1], usage: {} } }));
    cleanups.push(p.close);
    setSecret('a', 'sk-test-123456789012345');
    const req = ask({ baseUrl: p.root, driver: 'anthropic', apiKey: 'secret' });
    expect((await runAnthropic(req)).cut).toBe(true);
    expect((await runAnthropic(req)).cut).toBe(true);
    expect((await runAnthropic(req)).cut).toBeFalsy();
  });

  it("from done_reason of Ollama's own endpoint", async () => {
    let reason = 'length';
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url === '/api/show') return void res.end(JSON.stringify({ model_info: { 'llama.context_length': 131072 } }));
        if (req.url === '/api/chat') return void res.end(JSON.stringify({ message: { content: 'half' }, done: true, done_reason: reason, prompt_eval_count: 9000, eval_count: 3 }));
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => server.close(r)));
    const req = { ...ask({ provider: 'ollama', local: true, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }), prompt: 'long text '.repeat(3000) };
    expect((await runOpenAI(req)).cut).toBe(true);
    reason = 'stop';
    expect((await runOpenAI(req)).cut).toBeFalsy();
  });

  it('from the result of Claude Code and the last step of OpenCode', () => {
    const claude = (stop_reason: string) => CLI_TOOLS.claude!.parse(JSON.stringify({ type: 'result', subtype: 'success', result: 'half', stop_reason, usage: {} }), '');
    expect(claude('max_tokens').cut).toBe(true);
    expect(claude('end_turn').cut).toBeFalsy();
    const steps = (...reasons: string[]) => parseOpenCode(reasons.flatMap((reason) => [{ type: 'text', part: { text: 'half' } }, { type: 'step_finish', part: { reason, tokens: {} } }]).map((e) => JSON.stringify(e)).join('\n'));
    expect(steps('tool-calls', 'length').cut).toBe(true);
    expect(steps('length', 'stop').cut).toBeFalsy();
  });
});

const skills = (n: number) => ({ coding: n, reasoning: n, writing: n, longContext: n, speed: 5, vision: 0 });
const asked = (c: MockCall) => JSON.stringify(c.body.messages);
const isCheck = (c: MockCall) => asked(c).includes("Check whether a worker's result");
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 'draft', type: 'writing', prompt: 'write it', ...over });

/** A free account that stops at its limit, and a paid, stronger one that finishes. Each passes whatever it checks. */
async function pool(cheapText = 'half a wor', strongFails = false) {
  const reply = (own: object, fails = false) => (c: MockCall) => (isCheck(c) ? { json: chatReply('PASS\nfine') } : fails ? { status: 400, json: { error: { message: 'bad request' } } } : { json: own });
  const cheap = await mockProvider(reply(chat(cheapText, 'length')));
  const strong = await mockProvider(reply(chatReply('the whole text'), strongFails));
  cleanups.push(cheap.close, strong.close);
  writeConfig([
    account({ id: 'cheap', baseUrl: cheap.url, local: true, models: [makeModel('small', { skills: skills(8) })] }),
    account({ id: 'strong', baseUrl: strong.url, apiKey: 'secret', models: [{ ...makeModel('big', { skills: skills(9) }), inputPrice: 3, outputPrice: 15 }] }),
  ]);
  setSecret('strong', 'sk-test-123456789012345');
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  const engine = new Engine();
  await Promise.all([buildServer(engine).connect(one), client.connect(two)]);
  cleanups.push(() => client.close());
  const results = async (ids: string[]) => ((await client.callTool({ name: 'get_results', arguments: { job_ids: ids, wait_seconds: 20 } })) as any).structuredContent.jobs;
  return { cheap, strong, engine, results };
}

describe('a job whose answer was cut', () => {
  it('is done, says that the end is missing, and counts as no failure of the model', async () => {
    const { engine, results } = await pool();
    const [cut, whole] = engine.dispatch([task({ use: 'cheap' }), task({ use: 'strong' })]);
    const [a, b] = await results([cut!.id, whole!.id]);
    expect(a).toMatchObject({ status: 'done', result: 'half a wor', cut: expect.stringMatching(/length limit.*end of this answer is missing/) });
    expect(b).toMatchObject({ status: 'done', result: 'the whole text' });
    expect(b).not.toHaveProperty('cut');
    expect(engine.getJob(cut!.id)!.attempts).toMatchObject([{ ok: true }]);
    expect(engine.pool().find((x) => x.id === 'cheap')).toMatchObject({ state: 'ready', pausedModels: [] });
    expect(loadStats()).toEqual({});
  });

  it('advises the size large only when the task did not have it', async () => {
    const { engine, results } = await pool();
    const jobs = engine.dispatch([task({ use: 'cheap' }), task({ use: 'cheap', size: 'large' })]);
    const [plain, large] = await results(jobs.map((j) => j.id));
    expect(plain.cut).toMatch(/again with "size" large, or split it into parts$/);
    expect(large.cut).toMatch(/size was "large" already, so split the task into parts$/);
  });

  it('is checked by a model that knows it', async () => {
    const { engine, results, strong } = await pool();
    const [job] = engine.dispatch([task({ use: 'cheap', check: true, acceptance: 'complete' })]);
    expect((await results([job!.id]))[0].check.status).toBe('pass');
    expect(asked(strong.calls.find(isCheck)!)).toMatch(/stopped at its length limit/);
  });

  it('with escalate goes to the stronger model at once, with more room and the reason', async () => {
    const { engine, results, strong } = await pool();
    const [job] = engine.dispatch([task({ escalate: true, check: true, acceptance: 'complete' })]);
    const [first, second] = await results([job!.id]);
    expect(first.escalated_to).toBe(second.job_id);
    expect(first).not.toHaveProperty('check');
    expect(second).toMatchObject({ result: 'the whole text', check: { status: 'pass' } });
    expect(strong.calls.filter(isCheck)).toHaveLength(0);
    const sent = strong.calls.find((c) => !isCheck(c))!;
    expect(asked(sent)).toMatch(/stopped at a length limit/);
    expect(sent.body.max_tokens).toBe(32000);
  });

  it('tells a follow-up that its end is missing', async () => {
    const { engine, results, cheap } = await pool();
    const [job] = engine.dispatch([task({ use: 'cheap' })]);
    await results([job!.id]);
    const [more] = engine.dispatch([task({ followUpOf: job!.id, prompt: 'go on' })]);
    await results([more!.id]);
    expect(asked(cheap.calls.at(-1)!)).toMatch(/stopped at a length limit, so its end is missing/);
  });

  it('with escalate stays when the value is complete all the same', async () => {
    const { engine, results } = await pool('{"a":1}');
    const [job] = engine.dispatch([task({ escalate: true, outputSchema: { type: 'object' } })]);
    const jobs = await results([job!.id]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ structured: { status: 'valid', value: { a: 1 } } });
    // nothing is missing from a value that is complete
    expect(jobs[0]).not.toHaveProperty('cut');
  });

  it('keeps its note and goes to the stronger model when the value it holds may be a draft', async () => {
    const draft = 'First thoughts:\n```json\n{"found":[]}\n```\n';
    // the rest is cut off in the final value, and in the words before it
    for (const rest of ['Final:\n```json\n{"found":[{"line":3},{"li', 'But on second thought, the check of the']) {
      const { engine, results, strong } = await pool(draft + rest);
      const schema = { type: 'object', required: ['found'] };
      const [alone] = engine.dispatch([task({ use: 'cheap', outputSchema: schema })]);
      const [a] = await results([alone!.id]);
      expect(a.cut).toMatch(/length limit/);
      expect(a.result).toContain('First thoughts');
      const [job] = engine.dispatch([task({ escalate: true, outputSchema: schema })]);
      const jobs = await results([job!.id]);
      expect(jobs[0].escalated_to).toBe(jobs[1].job_id);
      expect(strong.calls).toHaveLength(1);
    }
  });

  it('gets its check after all when the stronger attempt fails', async () => {
    const { engine, results, strong } = await pool('half a wor', true);
    const [job] = engine.dispatch([task({ escalate: true, check: true, acceptance: 'complete' })]);
    const [first, second] = await results([job!.id]);
    expect(second).toMatchObject({ status: 'failed' });
    expect(first).toMatchObject({ status: 'done', result: 'half a wor', cut: expect.any(String), escalated_to: second.job_id, check: { status: 'pass' } });
    expect(strong.calls.filter(isCheck)).toHaveLength(1);
  });

  it('gets no check that nobody asked for when the stronger attempt fails', async () => {
    const { engine, results } = await pool('half a wor', true);
    const [job] = engine.dispatch([task({ escalate: true, outputSchema: { type: 'object' } })]);
    const [first, second] = await results([job!.id]);
    expect(second).toMatchObject({ status: 'failed' });
    expect(first).not.toHaveProperty('check');
  });

  it('gets more room when Claude sends it again', async () => {
    const { engine, results, strong } = await pool();
    const [job] = engine.dispatch([task({ use: 'cheap' })]);
    await results([job!.id]);
    const again = engine.retry(job!.id, 'the end is missing')!;
    await results([again.id]);
    expect(strong.calls.at(-1)!.body.max_tokens).toBe(32000);
  });
});
