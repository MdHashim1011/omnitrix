import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractJson } from '../src/schema.js';
import { INLINE_CHARS, isClaudeCode, longestWait, LONG_WAIT_S, onlyJson, REST_GRACE_MS, SHORT_WAIT_S, waitSeconds, wholeResults } from '../src/collect.js';
import { Engine } from '../src/engine.js';
import { buildServer, type ServerHooks } from '../src/mcp.js';
import type { Job } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// Measured on 73 dispatches of real use: each took Claude 6.3 requests, because a wait ended after 110 seconds
// while the median job needs 183, and because a result over 1,500 characters needed a second call to read it.

const CLAUDE_VARS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'MCP_TOOL_TIMEOUT', 'CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT', 'CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS', 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS'];
let saved: Record<string, string | undefined> = {};
let provider: Awaited<ReturnType<typeof mockProvider>> | undefined;
let client: Client | undefined;

beforeEach(() => {
  saved = Object.fromEntries(CLAUDE_VARS.map((k) => [k, process.env[k]]));
  for (const k of CLAUDE_VARS) delete process.env[k];
});
afterEach(async () => {
  await client?.close();
  await provider?.close();
  client = provider = undefined;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function start(reply: Parameters<typeof mockProvider>[0], name = 'claude-code', hooks: ServerHooks = {}) {
  tempHome();
  provider = await mockProvider(reply);
  writeConfig([account({ id: 'worker', baseUrl: provider.url, local: true, concurrency: 4 })]);
  const engine = new Engine();
  const server = buildServer(engine, hooks);
  const [one, two] = InMemoryTransport.createLinkedPair();
  client = new Client({ name, version: '1.0.0' });
  await Promise.all([server.connect(one), client.connect(two)]);
  const call = async (tool: string, args: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<any> => client!.callTool({ name: tool, arguments: args }, options as any);
  return { engine, call };
}

const task = (title: string) => ({ title, type: 'writing', prompt: `write ${title}` });

describe('who may wait long', () => {
  it('knows Claude Code by the name it gives, and by its environment only when no name was given', () => {
    expect(isClaudeCode('claude-code', {})).toBe(true);
    expect(isClaudeCode(undefined, { CLAUDECODE: '1' })).toBe(true);
    expect(isClaudeCode(undefined, { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' })).toBe(true);
    expect(isClaudeCode(undefined, {})).toBe(false);
    // another agent started from Claude Code's shell inherits the variables, but ends a call after a minute
    expect(isClaudeCode('opencode', { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' })).toBe(false);
  });

  it('stays below a shorter limit on tool calls that the user set', () => {
    expect(longestWait('claude-code', {})).toBe(LONG_WAIT_S);
    expect(longestWait('claude-code', { MCP_TOOL_TIMEOUT: '600000' })).toBe(590);
    expect(longestWait('claude-code', { CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '300000' })).toBe(290);
    // 0 means no idle limit; text that is no number sets none
    expect(longestWait('claude-code', { CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0', MCP_TOOL_TIMEOUT: 'soon' })).toBe(LONG_WAIT_S);
    expect(longestWait('claude-code', { MCP_TOOL_TIMEOUT: '5000' })).toBe(1);
    expect(longestWait('cursor', {})).toBe(SHORT_WAIT_S);
    // where the user turned the background off, a long call would hold Claude until it ends
    for (const env of [{ CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' }, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' }, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: 'true' }]) {
      expect(longestWait('claude-code', env)).toBe(SHORT_WAIT_S);
      expect(waitSeconds(undefined, 'claude-code', env)).toBe(SHORT_WAIT_S);
      expect(longestWait('claude-code', { ...env, MCP_TOOL_TIMEOUT: '60000' })).toBe(50);
    }
    for (const env of [{ CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '' }, { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '60000' }, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0' }]) expect(longestWait('claude-code', env)).toBe(LONG_WAIT_S);
    // Claude Code ends a silent call to a local server after 30 minutes
    expect(LONG_WAIT_S).toBeLessThan(30 * 60);
  });
});

describe('results that come back whole', () => {
  const job = (id: string, chars: number, status = 'done') => ({ id, status, outputChars: chars }) as Job;

  it('gives the shortest results whole until the room is used', () => {
    expect([...wholeResults([job('big', INLINE_CHARS), job('a', 2000), job('b', 3000)])].sort()).toEqual(['a', 'b']);
    expect([...wholeResults([job('one', INLINE_CHARS)])]).toEqual(['one']);
    expect([...wholeResults([job('one', INLINE_CHARS + 1)])]).toEqual([]);
    expect([...wholeResults([job('x', 100, 'running'), job('y', 100)])]).toEqual(['y']);
    // an answer sent twice, as text and as the parsed value, needs twice the room
    expect([...wholeResults([job('json', INLINE_CHARS / 2 + 1)], () => true)]).toEqual([]);
    expect([...wholeResults([job('json', INLINE_CHARS / 2 + 1), job('text', INLINE_CHARS / 2 + 2)], (j) => j.id === 'json')]).toEqual(['text']);
  });

  it('knows an answer that is only JSON from one that says more', () => {
    for (const s of ['{"a":1}', ' [1, 2]\n', '```json\n{\n  "a": "x y"\n}\n```', '```\n[]\n```', '{"a":"```"}']) expect(onlyJson(s), s).toBe(true);
    // words around it, a number that JavaScript would change, a repeated key, two values, no JSON at all
    for (const s of ['Here: {"a":1}', '```json\n{"a":1}\n```\nI left out b.', '{"id":12345678901234567890}', '{"a":1,"a":2}', '{"a":1} {"a":2}', 'a', '']) expect(onlyJson(s), s).toBe(false);
    // from a review: fences inside the value are part of it, not the edges of another one
    const inside = '```json\n"a ```\\n[1]\\n``` b"\n```';
    expect(onlyJson(inside)).toBe(true);
    expect(extractJson(inside)).toEqual({ value: 'a ```\n[1]\n``` b' });
  });

  // Measured on the recorded hand-overs: 55% of the characters of all answers were JSON that went along twice.
  const listed = { ...task('list'), output_schema: { type: 'array' } };
  const items = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => `item number ${i}`), null, 1);

  it('sends an answer that is only JSON once, as the parsed value', async () => {
    const json = items(1400);
    // twice this would not fit in one answer, and once does
    expect(json.length).toBeGreaterThan(INLINE_CHARS / 2);
    expect(json.length).toBeLessThan(INLINE_CHARS);
    const { call } = await start(() => ({ json: chatReply(json) }));
    const sent = await call('dispatch', { wait: true, tasks: [listed] });
    const [job] = sent.structuredContent.results.jobs;
    expect(job.structured).toEqual({ status: 'valid', value: JSON.parse(json) });
    expect(job).not.toHaveProperty('result');
    expect(job).not.toHaveProperty('truncated');
  });

  it('keeps the text of an answer that says more than its JSON, or whose JSON does not match', async () => {
    let reply = 'I left out item 3.\n["a"]';
    const { call } = await start(() => ({ json: chatReply(reply) }));
    const more = (await call('dispatch', { wait: true, tasks: [listed] })).structuredContent.results.jobs[0];
    expect(more).toMatchObject({ result: reply, structured: { status: 'valid', value: ['a'] } });
    reply = '{"a":1}';
    const wrong = (await call('dispatch', { wait: true, tasks: [listed] })).structuredContent.results.jobs[0];
    expect(wrong).toMatchObject({ result: reply, structured: { status: 'invalid' } });
  });

  it('counts an answer with words around its JSON twice, since it goes along twice', async () => {
    const { call } = await start(() => ({ json: chatReply(`The list:\n${items(1400)}`) }));
    const sent = await call('dispatch', { wait: true, tasks: [listed] });
    expect(sent.structuredContent.results.jobs[0].truncated).toMatch(/call read_output/);
  });

  it('needs no read_output for a result longer than the preview', async () => {
    const long = `${'word '.repeat(1200)}THE END`;
    const { call } = await start(() => ({ json: chatReply(long) }));
    const sent = await call('dispatch', { tasks: [task('a')] });
    const got = await call('get_results', { job_ids: sent.structuredContent.job_ids, wait_seconds: 10 });
    expect(got.structuredContent.jobs[0].result).toMatch(/THE END$/);
    expect(got.structuredContent.jobs[0].truncated).toBeUndefined();
  });

  it('gives two long reviews whole, in an answer that Claude Code does not move to a file', async () => {
    const long = `${'a "word"\n'.repeat(1600)}THE END`;
    const { call } = await start(() => ({ json: chatReply(long) }));
    const sent = await call('dispatch', { wait: true, tasks: [task('a'), task('b')] });
    expect(sent.structuredContent.results.jobs.map((j: any) => j.result)).toEqual([long, long]);
    // Claude Code reads the structured part, and its documentation names 50,000 characters as the limit
    expect(JSON.stringify(sent.structuredContent).length).toBeLessThan(50_000);
  });

  it('keeps the preview when the length in a job file is missing or damaged', () => {
    for (const chars of [undefined, -5, 'many', NaN]) expect([...wholeResults([job('x', chars as number), job('y', 100)])]).toEqual(['y']);
  });

  it('gives a short result whole beside many others, whose room for full outputs it does not need', async () => {
    const long = `${'word '.repeat(1200)}THE END`;
    const { call } = await start((c) => ({ json: chatReply(JSON.stringify(c.body).includes('write long') ? long : 'ok') }));
    const ids = [];
    for (const n of [30, 20]) ids.push(...(await call('dispatch', { tasks: Array.from({ length: n }, (_, i) => task(n === 30 && i === 0 ? 'long' : `t${n}-${i}`)) })).structuredContent.job_ids);
    const got = await call('get_results', { job_ids: ids, wait_seconds: 60 });
    expect(got.structuredContent.pending).toBe(0);
    expect(got.structuredContent.jobs[0].result).toMatch(/THE END$/);
  }, 90_000);

  it('keeps the preview for a result that is too long', async () => {
    const { call } = await start(() => ({ json: chatReply(`${'word '.repeat(INLINE_CHARS / 5 + 10)}THE END`) }));
    const sent = await call('dispatch', { tasks: [task('a')] });
    const got = await call('get_results', { job_ids: sent.structuredContent.job_ids, wait_seconds: 10 });
    expect(got.structuredContent.jobs[0].result.length).toBeLessThanOrEqual(1500);
    // the note starts after the preview and asks for all that is left, so one more call brings the rest and nothing twice
    const [, offset, length] = /call read_output with offset (\d+) and length (\d+) for the rest/.exec(got.structuredContent.jobs[0].truncated)!;
    const rest = await call('read_output', { job_id: sent.structuredContent.job_ids[0], offset: Number(offset), length: Number(length) });
    expect(rest.isError).toBeFalsy();
    const whole = got.structuredContent.jobs[0].result + rest.content[1].text;
    expect(whole).toBe(`${'word '.repeat(INLINE_CHARS / 5 + 10)}THE END`);
  });

  it('names a length that read_output takes when only a few characters are left', async () => {
    const text = 'x'.repeat(1550);
    const { call } = await start(() => ({ json: chatReply(text) }));
    // one more than fits, so the last one is cut to its preview of 1,500 characters
    const n = Math.floor(INLINE_CHARS / text.length) + 1;
    const got = await call('dispatch', { wait: true, tasks: Array.from({ length: n }, (_, i) => task(`t${i}`)) });
    const cut = got.structuredContent.results.jobs.filter((j: any) => j.truncated);
    expect(cut).toHaveLength(1);
    const [, offset, length] = /offset (\d+) and length (\d+)/.exec(cut[0].truncated)!;
    const rest = await call('read_output', { job_id: cut[0].job_id, offset: Number(offset), length: Number(length) });
    expect(rest.isError).toBeFalsy();
    expect(rest.content[1].text).toBe('x'.repeat(50));
  }, 60_000);
});

describe('a retry that waits', () => {
  const twice = async () => {
    let n = 0;
    const s = await start(() => ({ json: chatReply(n++ ? 'better' : 'poor') }));
    // a retry goes to another account, so one alone would have nobody left to send it to
    writeConfig(['one', 'two', 'three'].map((id) => account({ id, baseUrl: provider!.url, local: true })));
    const id = (await s.call('dispatch', { wait: true, tasks: [task('a')] })).structuredContent.job_ids[0];
    return { ...s, id };
  };

  it('brings the new result in the same answer, and only when asked', async () => {
    const { call, id } = await twice();
    const got = await call('rate_result', { job_id: id, accepted: false, note: 'too short', retry: true, wait: true });
    expect(got.isError).toBeFalsy();
    expect(got.content[0].text).toMatch(/^recorded: .* rejected for writing\nretry: \w+ -> /);
    expect(got.content[0].text).toContain('"result":"better"');
    expect(got.content[0].text).not.toMatch(/Call get_results/);
    const next = /retry: (\w+)/.exec(got.content[0].text)![1];
    const plain = await call('rate_result', { job_id: next, accepted: false, note: 'still short', retry: true });
    expect(plain.content[0].text).toMatch(/Call get_results with \w+\.$/);
    expect(plain.content[0].text).not.toContain('"result"');
  });

  it('gives the new job id when only the collecting fails', async () => {
    const { engine, call, id } = await twice();
    engine.wait = () => Promise.reject(new Error('disk gone'));
    const got = await call('rate_result', { job_id: id, accepted: false, note: 'too short', retry: true, wait: true });
    expect(got.isError).toBeFalsy();
    expect(got.content[0].text).toMatch(/Call get_results with \w+\.$/);
  });

  it('refuses wait without a retry, and records nothing', async () => {
    const { engine, call, id } = await twice();
    const got = await call('rate_result', { job_id: id, accepted: true, wait: true });
    expect(got.isError).toBe(true);
    expect(engine.getJob(id)!.verdict).toBeUndefined();
  });
});

describe('a dispatch that waits', () => {
  it('returns every result in the same answer', async () => {
    const { call } = await start(() => ({ json: chatReply('ready'), delayMs: 300 }));
    const sent = await call('dispatch', { wait: true, tasks: [task('a'), task('b')] });
    expect(sent.isError).toBeFalsy();
    expect(sent.structuredContent.job_ids).toHaveLength(2);
    // each job stands there once, in the results
    expect(sent.structuredContent.jobs).toBeUndefined();
    expect(sent.structuredContent.results.jobs).toMatchObject([{ job_id: sent.structuredContent.job_ids[0], title: 'a', status: 'done', account: expect.any(String), model: expect.any(String) }, { title: 'b', status: 'done' }]);
    expect(sent.content[0].text.split(sent.structuredContent.job_ids[0])).toHaveLength(2);
    expect(sent.structuredContent.results.pending).toBe(0);
    expect(sent.structuredContent.results.jobs.map((j: any) => j.result)).toEqual(['ready', 'ready']);
    // Claude Code shows Claude only the structured part, so what to do next stands there
    expect(sent.structuredContent.next).toMatch(/rate_result/);
    expect(sent.content[0].text).toContain('"result":"ready"');
    expect(sent.content[0].text).not.toMatch(/Call get_results with these job ids/);
  });

  it('answers at once without wait, as before', async () => {
    const { call } = await start(() => ({ json: chatReply('ready'), delayMs: 1500 }));
    const sent = await call('dispatch', { tasks: [task('a')] });
    expect(sent.structuredContent.results).toBeUndefined();
    expect(sent.content[0].text).toMatch(/Call get_results with these job ids/);
  });

  it('gives the job ids and no error when only the collecting fails, so that nothing is sent twice', async () => {
    const { engine, call } = await start(() => ({ json: chatReply('ready') }));
    engine.wait = () => Promise.reject(new Error('disk gone'));
    const sent = await call('dispatch', { wait: true, tasks: [task('a')] });
    expect(sent.isError).toBeFalsy();
    expect(sent.structuredContent.job_ids).toHaveLength(1);
    expect(sent.structuredContent.next).toMatch(/get_results/);
  });

  // From a review: a job's test runs the worker's code, which can rewrite the job file. An answer that breaks its
  // schema becomes an error without the job ids, and Claude would send the whole batch again.
  it.each([
    ['a state', { verify: { files: [], test: { command: 't', status: 'hacked' } } }],
    ['an account', { accountId: 5 }],
    ['a title', { task: { title: 5, type: 'writing', prompt: 'p' } }],
  ])('gives the job ids and no error when a job file holds %s no answer allows', async (_what, bad) => {
    const { engine, call } = await start(() => ({ json: chatReply('ready') }));
    const real = engine.getJob.bind(engine);
    engine.getJob = (id) => {
      const j = real(id);
      return j?.status === 'done' ? ({ ...j, ...bad } as any) : j;
    };
    const sent = await call('dispatch', { wait: true, tasks: [task('a')] });
    expect(sent.isError).toBeFalsy();
    expect(sent.structuredContent.job_ids).toHaveLength(1);
    expect(sent.structuredContent.results).toBeUndefined();
    expect(sent.structuredContent.next).toMatch(/get_results/);
  });

  it('gives the job ids at once for more jobs than one answer can hold', async () => {
    const { engine, call } = await start(() => ({ json: chatReply('ready') }));
    const one = engine.dispatch.bind(engine);
    // copies turn 30 tasks into as many as 150 jobs
    engine.dispatch = (specs) => Array.from({ length: 51 }, () => one(specs)[0]!);
    const sent = await call('dispatch', { wait: true, tasks: [task('a')] });
    expect(sent.structuredContent.job_ids).toHaveLength(51);
    expect(sent.structuredContent.results).toBeUndefined();
  });

  // From two reviews: a job whose accounts keep resting held back every finished result for the whole 25 minutes.
  // The engine names a time at most two minutes ahead, again and again, so only how long the rest lasts tells.
  it('hands finished results over when every other job only rests', async () => {
    const { engine, call } = await start(() => ({ json: chatReply('ready') }));
    const ids = (await call('dispatch', { tasks: [task('quick'), task('rests'), task('parent')] })).structuredContent.job_ids as string[];
    await engine.wait(ids, 20);
    const real = engine.getJob.bind(engine);
    let state: Partial<Job> = {};
    let parent0: Partial<Job> = { escalatedTo: ids[1] };
    engine.getJob = (id) => {
      const j = real(id);
      if (j?.task.title === 'parent') return { ...j, ...parent0 };
      return j?.task.title === 'rests' ? { ...j, status: 'queued', waitingUntil: Date.now() + 60_000, ...state } : j;
    };
    const took = async (which: string[], early?: number) => {
      const began = Date.now();
      await engine.wait(which, 1.5, undefined, early);
      return Date.now() - began;
    };
    const [quick, rests, parent] = ids as [string, string, string];
    expect(await took([quick, rests], 300)).toBeLessThan(1400);
    expect(await took([quick, rests], 300)).toBeGreaterThan(290);
    // a finished job whose stronger attempt rests counts as resting too
    expect(await took([quick, parent], 300)).toBeLessThan(1400);
    // so does one whose check rests, but not while its test still runs
    parent0 = { check: { status: 'pending', jobId: ids[1] } };
    expect(await took([quick, parent], 300)).toBeLessThan(1400);
    parent0 = { ...parent0, verify: { files: [], test: { command: 't', status: 'running' } } };
    expect(await took([quick, parent], 300)).toBeGreaterThan(1400);
    // an answer that broke its schema escalates while its check still runs
    parent0 = { escalatedTo: ids[1], check: { status: 'pending', jobId: ids[0] } };
    expect(await took([quick, parent], 300)).toBeGreaterThan(1400);
    // asked for by name, the job is waited for, or Claude would ask again and again
    expect(await took([quick, rests])).toBeGreaterThan(1400);
    // with nothing finished there is nothing to hand over yet
    expect(await took([rests], 300)).toBeGreaterThan(1400);
    // a job that waits for a busy account, or runs, can end any moment
    state = { waitingFor: 'worker' };
    expect(await took([quick, rests], 300)).toBeGreaterThan(1400);
    state = { status: 'running' };
    expect(await took([quick, rests], 300)).toBeGreaterThan(1400);
  }, 30_000);

  it('counts the time a dispatch took before the wait', async () => {
    process.env.MCP_TOOL_TIMEOUT = '60000';
    const { engine, call } = await start(() => ({ json: chatReply('ready') }), 'claude-code', { dashboardNote: () => new Promise((r) => setTimeout(() => r(undefined), 2500)) });
    const waits: number[] = [];
    const real = engine.wait.bind(engine);
    engine.wait = (ids, sec, signal, early) => { waits.push(sec); return real(ids, sec, signal, early); };
    await call('dispatch', { wait: true, tasks: [task('a')] });
    expect(waits[0]).toBeLessThanOrEqual(48);
    expect(waits[0]).toBeGreaterThan(30);
  });

  // Since protocol 2026-07-28 there is no handshake: a client names itself with each request. Another agent started
  // from Claude Code's shell was taken for Claude Code, whose calls may last 25 minutes, and gave up long before.
  it('knows a client that names itself with each request', async () => {
    process.env.CLAUDECODE = '1';
    const waits: number[] = [];
    for (const name of ['opencode', 'claude-code']) {
      const { engine } = await start(() => ({ json: chatReply('ready') }));
      const real = engine.wait.bind(engine);
      engine.wait = (ids, sec, signal, early) => { waits.push(sec); return real(ids, sec, signal, early); };
      const [one, two] = InMemoryTransport.createLinkedPair();
      const handle = serveStdio(() => buildServer(engine), { transport: one });
      const modern = new Client({ name, version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
      await modern.connect(two);
      await modern.callTool({ name: 'dispatch', arguments: { wait: true, tasks: [task('a')] } });
      await modern.close();
      await handle.close();
      await client!.close();
      await provider!.close();
    }
    expect(waits[0]).toBeLessThanOrEqual(45);
    expect(waits[1]).toBeGreaterThan(LONG_WAIT_S - 30);
  });

  it('lets only a dispatch that waits return early', async () => {
    const { engine, call } = await start(() => ({ json: chatReply('ready') }));
    const seen: (number | undefined)[] = [];
    const real = engine.wait.bind(engine);
    engine.wait = (ids, sec, signal, early) => { seen.push(early); return real(ids, sec, signal, early); };
    const sent = await call('dispatch', { wait: true, tasks: [task('a')] });
    await call('get_results', { job_ids: sent.structuredContent.job_ids });
    expect(seen).toEqual([REST_GRACE_MS, undefined]);
  });

  it('returns what is done and names the rest when the time is up', async () => {
    const { engine, call } = await start((c) => ({ json: chatReply('ready'), delayMs: JSON.stringify(c.body ?? '').includes('write slow') ? 6000 : 0 }));
    const real = engine.wait.bind(engine);
    engine.wait = (ids, _s, signal) => real(ids, 2, signal);
    const sent = await call('dispatch', { wait: true, tasks: [task('quick'), task('slow')] });
    expect(sent.structuredContent.results).toMatchObject({ pending: 1, jobs: [{ status: 'done', result: 'ready' }, { status: 'running' }] });
    expect(sent.structuredContent.next).toMatch(/1 still working; call get_results again/);
    expect((await call('list_jobs', {})).content[0].text).toMatch(/slow {2}\(running for \d+ s, /);
  });

  it('waits only as long as the client allows', async () => {
    const { engine, call } = await start(() => ({ json: chatReply('ready') }), 'cursor');
    const waits: number[] = [];
    const real = engine.wait.bind(engine);
    engine.wait = (ids, s, signal) => {
      waits.push(s);
      return real(ids, Math.min(s, 5), signal);
    };
    await call('dispatch', { wait: true, tasks: [task('a')] });
    const id = engine.listJobs(1)[0]!.id;
    await call('get_results', { job_ids: [id] });
    await call('get_results', { job_ids: [id], wait_seconds: 900 });
    expect(waits).toEqual([45, 45, SHORT_WAIT_S]);
  });

  it('waits for the end by default in Claude Code, which moves a long call to the background', async () => {
    const { engine, call } = await start(() => ({ json: chatReply('ready') }));
    const waits: number[] = [];
    const real = engine.wait.bind(engine);
    engine.wait = (ids, s, signal) => {
      waits.push(s);
      return real(ids, Math.min(s, 5), signal);
    };
    await call('dispatch', { wait: true, tasks: [task('a')] });
    const id = engine.listJobs(1)[0]!.id;
    await call('get_results', { job_ids: [id] });
    await call('get_results', { job_ids: [id], wait_seconds: 20 });
    expect(waits).toEqual([LONG_WAIT_S, LONG_WAIT_S, 20]);
  });

  it('stops waiting when the call is cancelled, and leaves the job running', async () => {
    const { engine, call } = await start(() => ({ json: chatReply('ready'), delayMs: 3000 }));
    let ended = false;
    const real = engine.wait.bind(engine);
    engine.wait = (ids, s, signal) => real(ids, s, signal).finally(() => (ended = true));
    const stop = new AbortController();
    const asked = call('dispatch', { wait: true, tasks: [task('a')] }, { signal: stop.signal }).catch(() => undefined);
    await expect.poll(() => engine.listJobs(1)[0]?.status, { timeout: 5000 }).toBe('running');
    stop.abort();
    await asked;
    await expect.poll(() => ended, { timeout: 2500 }).toBe(true);
    expect(engine.listJobs(1)[0]!.status).toBe('running');
  });

  // The owner wants to watch the jobs: the request to open the dashboard must not arrive after they are done.
  it('answers the first time at once when the dashboard is still to be opened, then waits', async () => {
    const { call } = await start(() => ({ json: chatReply('ready') }), 'claude-code', { dashboardNote: async () => 'Open the dashboard.' });
    const first = await call('dispatch', { wait: true, tasks: [task('a')] });
    expect(first.structuredContent.results).toBeUndefined();
    expect(first.structuredContent.next).toMatch(/^Open the dashboard\. .*get_results/);
    const second = await call('dispatch', { wait: true, tasks: [task('b')] });
    expect(second.structuredContent.results.jobs[0].result).toBe('ready');
    expect(second.structuredContent.next).toMatch(/Open the dashboard\./);
  });

  it('waits at the first dispatch too when pool_status already asked for the dashboard', async () => {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop';
    const { call } = await start(() => ({ json: chatReply('ready') }), 'claude-code', { dashboardNote: async () => 'Open the dashboard.' });
    expect((await call('pool_status', {})).structuredContent.next).toBe('Open the dashboard.');
    const sent = await call('dispatch', { wait: true, tasks: [task('a')] });
    expect(sent.structuredContent.results.jobs[0].result).toBe('ready');
  });
});
