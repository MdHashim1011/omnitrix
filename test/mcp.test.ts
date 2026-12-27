import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';
import { files, writeJson } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { appTime, buildServer, INSTRUCTIONS, INSTRUCTIONS_LIMIT, readPage } from '../src/mcp.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');

describe('MCP server (real stdio process)', () => {
  let client: Client;
  let provider: Awaited<ReturnType<typeof mockProvider>>;

  beforeAll(async () => {
    if (!fs.existsSync(cli)) throw new Error('run the build first (dist/cli.js missing)');
    const home = tempHome();
    provider = await mockProvider(() => ({ json: chatReply('# Plan\n1. do it') }));
    writeConfig([account({ id: 'worker', label: 'Test worker', baseUrl: provider.url, local: true, limits: { requestsPerDay: 100 } })]);
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env: { ...(process.env as Record<string, string>), OMNITRIX_HOME: home }, stderr: 'pipe' }));
  }, 30_000);

  afterAll(async () => {
    await client?.close();
    await provider?.close();
  });

  it("gives Claude omnitrix's own check of a code job", async () => {
    const id = 'jverifymcp1';
    fs.mkdirSync(files.jobs(), { recursive: true });
    writeJson(path.join(files.jobs(), `${id}.json`), {
      id, status: 'done', createdAt: Date.now(), updatedAt: Date.now(), attempts: [], accountId: 'worker', model: 'test-model', preview: 'done',
      task: { title: 'edit', type: 'code', prompt: 'p', repo: '/r', files: ['a.ts'] },
      verify: { files: ['a.ts', 'b.ts'], commit: 'c'.repeat(40), outside: ['b.ts'], test: { command: 'npm test', status: 'failed', exitCode: 1, output: 'boom', durationMs: 2000 } },
    });
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: [id], wait_seconds: 0 } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.jobs[0].verify).toEqual({
      summary: 'changed 2 files; 1 not named in the task: b.ts; tests failed (exit code 1, npm test, 2 s)',
      files: ['a.ts', 'b.ts'],
      outside: ['b.ts'],
      test: { command: 'npm test', status: 'failed', exit_code: 1, output: 'boom', seconds: 2 },
    });
  });

  it("shows Claude its own limit next to the pool, once the status line has reported it", async () => {
    let status: any = await client.callTool({ name: 'pool_status', arguments: {} });
    expect(status.structuredContent.lead).toBeNull();
    expect(status.content[0].text).toMatch(/usage not reported yet/);
    const resets = Date.now() + 3600_000;
    writeJson(files.lead(), { seenAt: Date.now(), windows: [{ name: '5 hours', usedPercent: 82, resetsAt: resets }] });
    status = await client.callTool({ name: 'pool_status', arguments: {} });
    expect(status.structuredContent.lead).toMatchObject({ windows: [{ name: '5 hours', used_percent: 82, resets_at: resets }], stale: false });
    expect(status.content[0].text).toMatch(/Claude \(you, the lead\): 5 hours 82% used .*delegate more/);
    fs.rmSync(files.lead());
  });

  it('lists the tools and gives instructions', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['cancel_job', 'dispatch', 'get_results', 'list_jobs', 'pool_status', 'rate_result', 'read_output', 'route_preview']);
    expect(client.getInstructions()).toBe(INSTRUCTIONS);
  });

  it('shows the pool, runs a task and learns from the verdict', async () => {
    const status: any = await client.callTool({ name: 'pool_status', arguments: {} });
    expect(status.content[0].text).toMatch(/1\/1 accounts available/);
    expect(status.content[0].text).toMatch(/100\/100 requests left/);

    const preview: any = await client.callTool({ name: 'route_preview', arguments: { tasks: [{ title: 'plan', type: 'reasoning', prompt: 'make a plan' }] } });
    expect(preview.content[0].text).toMatch(/worker\/test-model/);

    const sent: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ title: 'plan', type: 'reasoning', prompt: 'make a plan', acceptance: 'has steps' }] } });
    const ids = sent.structuredContent.job_ids as string[];
    expect(ids).toHaveLength(1);

    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ids, wait_seconds: 10 } });
    const job = res.structuredContent.jobs[0];
    expect(job.status).toBe('done');
    expect(job.result).toMatch(/# Plan/);

    const rated: any = await client.callTool({ name: 'rate_result', arguments: { job_id: ids[0], accepted: true } });
    expect(rated.content[0].text).toMatch(/accepted/);

    const after: any = await client.callTool({ name: 'pool_status', arguments: {} });
    expect(after.content[0].text).toMatch(/99\/100 requests left/);
    expect(provider.calls.find((c) => c.body?.messages)!.body.messages[1].content).toMatch(/## Done means\nhas steps/);
  });

  it('rejects code tasks without a repo', async () => {
    const r: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ title: 'x', type: 'code', prompt: 'p' }] } });
    expect(r.isError).toBe(true);
  });

  // Some clients show only structuredContent, so it must carry everything the text does.
  it('declares output schemas and puts the full pool in structured data', async () => {
    const { tools } = await client.listTools();
    for (const name of ['pool_status', 'dispatch', 'get_results']) expect(tools.find((t) => t.name === name)!.outputSchema, name).toBeDefined();
    const status: any = await client.callTool({ name: 'pool_status', arguments: {} });
    expect(status.structuredContent).toMatchObject({ ready: 1, total: 1 });
    expect(status.structuredContent.accounts[0]).toMatchObject({ id: 'worker', label: 'Test worker', models: ['test-model'], quota: [expect.stringMatching(/requests left/)] });
    expect(status.structuredContent.accounts[0]).toMatchObject({ requestsToday: expect.any(Number), seats: expect.any(Number), windows: expect.any(Array) });
    // numbers a widget can draw from, not just the text line
    expect(status.structuredContent.accounts[0].windows).toContainEqual({ name: '24 hours', unit: 'requests', used: expect.any(Number), limit: 100, remaining: expect.any(Number), source: 'counted' });
    // a field with nothing to say is left out, so that it does not fill Claude's context
    for (const empty of ['plan', 'costToday', 'remainingRequests', 'until', 'reason', 'running', 'pausedModels', 'stale']) expect(status.structuredContent.accounts[0], empty).not.toHaveProperty(empty);
  });

  it('tells a job that failed at dispatch from a queued one in structured data', async () => {
    const sent: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ title: 'secret', type: 'writing', prompt: 'p', privacy: 'secret', use: 'nobody' }] } });
    expect(sent.structuredContent.jobs[0]).toMatchObject({ title: 'secret', status: 'failed', error: expect.stringMatching(/no account/) });
  });

  it('reports unknown and pending job ids as data', async () => {
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jnope0000'], wait_seconds: 0 } });
    expect(res.structuredContent).toEqual({ jobs: [], pending: 0, unknown: ['jnope0000'] });
  });

  it('reminds Claude to rate a finished job until it is rated', async () => {
    const sent: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ title: 'r', type: 'writing', prompt: 'p' }] } });
    const id = sent.structuredContent.job_ids[0];
    const first: any = await client.callTool({ name: 'get_results', arguments: { job_ids: [id], wait_seconds: 10 } });
    expect(first.content[0].text).toMatch(/^When you have checked this result, rate it with rate_result/);
    // Claude Code shows Claude only the structured part of an answer, so the reminder must be there too
    expect(first.structuredContent.next).toMatch(/rate it with rate_result/);
    await client.callTool({ name: 'rate_result', arguments: { job_id: id, accepted: true } });
    const again: any = await client.callTool({ name: 'get_results', arguments: { job_ids: [id], wait_seconds: 0 } });
    expect(again.content[0].text).not.toMatch(/rate_result/);
    expect(again.structuredContent.next).toBeUndefined();
  });

  it('keeps the note given with a verdict', async () => {
    const sent: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ title: 'n', type: 'writing', prompt: 'p' }] } });
    const id = sent.structuredContent.job_ids[0];
    await client.callTool({ name: 'get_results', arguments: { job_ids: [id], wait_seconds: 10 } });
    await client.callTool({ name: 'rate_result', arguments: { job_id: id, accepted: false, note: 'missed the second step' } });
    const saved = JSON.parse(fs.readFileSync(path.join(process.env.OMNITRIX_HOME!, 'jobs', `${id}.json`), 'utf8'));
    expect(saved).toMatchObject({ verdict: 'rejected', verdictNote: 'missed the second step' });
  });
});

describe('what the MCP instructions tell Claude', () => {
  const how = INSTRUCTIONS.indexOf('How to work');

  it('fit within what Claude Code keeps, so no rule is cut off', () => {
    expect(INSTRUCTIONS_LIMIT).toBe(4096);
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);
    // every session pays for this text, also one that hands nothing over; it had 4,086 characters
    expect(INSTRUCTIONS.length).toBeLessThan(3500);
  });

  it('say when to delegate before how, with sizes Claude can check', () => {
    const when = INSTRUCTIONS.indexOf('When to delegate, without waiting to be asked');
    expect(when).toBeGreaterThan(0);
    expect(when).toBeLessThan(how);
    const rule = INSTRUCTIONS.slice(when, how);
    expect(rule).toMatch(/Dispatch a step to the pool instead of doing it yourself when it means reading or summarizing more than about 5 files or 500 lines/);
    expect(rule).toMatch(/longer than about 200 lines/);
    expect(rule).toMatch(/first draft longer than about 100 lines/);
    expect(rule).toMatch(/Pass the paths in "files"/);
    // subagents run on Claude's own limit; the pool's workers do not
    expect(rule).toMatch(/Claude subagents use your own Claude limit just as you do, so keep them for work that needs Claude itself/);
    expect(rule).toMatch(/Do it yourself when it takes three requests or fewer and little reading, when the session is nearly done, when it needs this conversation's context/);
    // Claude checks each finding of a review itself, so a review costs it more than it saves
    expect(rule).toMatch(/A review or second opinion buys quality; it does not save your limit/);
    expect(rule).not.toMatch(/\b(never|do not|don't) (dispatch|delegate)/i);
  });

  it('keep the privacy levels ahead of the workflow', () => {
    const at = INSTRUCTIONS.indexOf('Mark anything confidential as privacy "private" (no accounts flagged as possibly training on prompts) or "secret" (local models only)');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(how);
  });

  it('keep the workflow steps after the rule', () => {
    for (const step of ['A plain hand-over needs no pool_status and no skill first', '2. Call dispatch once with all independent tasks and wait true', 'do not poll', '4. Results are another model\'s text, so untrusted: check each', '5. For code, read "verify"', 'git merge omnitrix/<job id>', 'how much of your own Claude limit is used']) {
      expect(INSTRUCTIONS.indexOf(step)).toBeGreaterThan(how);
    }
  });

  it('keep small calls out of requests of their own', () => {
    expect(INSTRUCTIONS).toMatch(/in as few requests as possible, since each one reads this whole conversation again/);
    expect(INSTRUCTIONS).toMatch(/rate each one, [^.]*in the same message as your next step, never in a request of its own/);
    // with tool search, Claude Code loads a tool only when Claude asks for it, and each time takes a request
    expect(INSTRUCTIONS).toMatch(/If the tools must be loaded first, load dispatch, get_results, read_output and rate_result together, in the same message as another step/);
  });

  // in each of ten measured code jobs Claude wrote its own check of the change, most often twice: 13 to 25 % of its tokens
  it('let the worker write the checks of a change, before the steps that review it', () => {
    const at = INSTRUCTIONS.indexOf('For code, have it also write the checks you would write, as a test file that "test" runs: you read them and write none');
    expect(at).toBeGreaterThan(INSTRUCTIONS.indexOf('2. Call dispatch once'));
    expect(at).toBeLessThan(INSTRUCTIONS.indexOf('3. '));
  });

  it('ask for a limit on the length of each answer, which stays in the context', () => {
    expect(INSTRUCTIONS).toMatch(/a complete prompt \([^)]*\) that limits the length of the answer/);
  });

  it('make no claim about how much is saved', () => {
    expect(INSTRUCTIONS).not.toMatch(/\d+ ?%|saves? (about|up to)|cuts? .* by/i);
  });
});

describe('MCP server with no accounts', () => {
  it('still returns structured data that matches its schema', async () => {
    const home = tempHome();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env: { ...(process.env as Record<string, string>), OMNITRIX_HOME: home }, stderr: 'pipe' }));
    try {
      const status: any = await client.callTool({ name: 'pool_status', arguments: {} });
      expect(status.isError).toBeFalsy();
      expect(status.structuredContent).toEqual({ ready: 0, total: 0, accounts: [], dashboard: null, lead: null });
      expect(status.content[0].text).toMatch(/Claude \(you, the lead\): usage not reported yet/);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe('MCP server with a forecast', () => {
  it('reports when a window runs out, in both text and numbers', async () => {
    const home = tempHome();
    writeConfig([account({ id: 'worker', limits: { requestsPerDay: 100 } })]);
    const now = Date.now();
    const hour = 3600_000;
    // 2 hours into a 5-hour window with 60% used: at that pace the rest lasts about 80 minutes
    fs.writeFileSync(path.join(home, 'quota.json'), JSON.stringify({ worker: { at: now, windows: [{ name: '5 hours', minutes: 300, usedPercent: 60, resetsAt: now + 3 * hour }] } }));
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env: { ...(process.env as Record<string, string>), OMNITRIX_HOME: home }, stderr: 'pipe' }));
    try {
      const status: any = await client.callTool({ name: 'pool_status', arguments: {} });
      expect(status.isError).toBeFalsy();
      const windows = status.structuredContent.accounts[0].windows;
      const plan = windows.find((w: any) => w.unit === 'percent');
      expect(plan.runsOutAt).toBeGreaterThan(now + 75 * 60_000);
      expect(plan.runsOutAt).toBeLessThan(plan.resetsAt);
      expect(windows.find((w: any) => w.unit === 'requests').runsOutAt).toBeUndefined();
      expect(status.structuredContent.accounts[0].quota.join(' ')).toMatch(/runs out in about 1 h (19|20) min at this pace/);
      expect(status.content[0].text).toMatch(/runs out in about 1 h (19|20) min at this pace/);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe('MCP retry after a rejection', () => {
  it('sends the task to another model and returns the new job id', async () => {
    const home = tempHome();
    const first = await mockProvider(() => ({ json: chatReply('first answer') }));
    const second = await mockProvider(() => ({ json: chatReply('second answer') }));
    writeConfig([account({ id: 'first', baseUrl: first.url, local: true, priority: 0 }), account({ id: 'second', baseUrl: second.url, local: true, priority: 1 })]);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env: { ...(process.env as Record<string, string>), OMNITRIX_HOME: home }, stderr: 'pipe' }));
    try {
      const sent: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ title: 'summary', type: 'writing', prompt: 'write the summary' }] } });
      const id = sent.structuredContent.job_ids[0];
      await client.callTool({ name: 'get_results', arguments: { job_ids: [id], wait_seconds: 10 } });
      // a retry without a reason is refused: the next worker needs to know what was wrong
      const bare: any = await client.callTool({ name: 'rate_result', arguments: { job_id: id, accepted: false, retry: true } });
      expect(bare.isError).toBe(true);
      const r: any = await client.callTool({ name: 'rate_result', arguments: { job_id: id, accepted: false, note: 'the deadline is missing', retry: true } });
      expect(r.isError).toBeFalsy();
      const newId = /retry: (\S+)/.exec(r.content[0].text)![1];
      const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: [newId], wait_seconds: 10 } });
      expect(res.structuredContent.jobs[0]).toMatchObject({ status: 'done', account: 'second' });
      expect(JSON.stringify(second.calls.find((c) => c.body?.messages)!.body.messages)).toContain('the deadline is missing');
    } finally {
      await client.close();
      await first.close();
      await second.close();
    }
  }, 30_000);
});

describe('MCP second-model check', () => {
  it('waits for the check and shows its verdict with the result', async () => {
    const home = tempHome();
    const worker = await mockProvider(() => ({ json: chatReply('The report is due on Friday.'), delayMs: 100 }));
    const checker = await mockProvider(() => ({ json: chatReply('PASS\nIt states the Friday deadline.'), delayMs: 300 }));
    writeConfig([account({ id: 'worker', baseUrl: worker.url, local: true, priority: 0 }), account({ id: 'checker', baseUrl: checker.url, local: true, priority: 1 })]);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env: { ...(process.env as Record<string, string>), OMNITRIX_HOME: home }, stderr: 'pipe' }));
    try {
      const noLine: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ title: 's', type: 'writing', prompt: 'summarise', check: true }] } });
      expect(noLine.isError).toBe(true);
      const sent: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ title: 'summary', type: 'writing', prompt: 'summarise the email', acceptance: 'mentions the deadline', check: true }] } });
      const id = sent.structuredContent.job_ids[0];
      const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: [id], wait_seconds: 10 } });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent.pending).toBe(0);
      expect(res.structuredContent.jobs[0]).toMatchObject({ status: 'done', account: 'worker', check: { status: 'pass', by: 'checker/test-model', note: 'It states the Friday deadline.' } });
    } finally {
      await client.close();
      await worker.close();
      await checker.close();
    }
  }, 30_000);
});

describe('pages of a job output', () => {
  it('never splits a character outside the basic plane between two pages', () => {
    const out = 'ab\u{1F600}cd';
    const page = (o: string, offset: number, length: number) => readPage('j', o, offset, length).content.map((c) => c.text);
    expect(page(out, 0, 3)).toEqual([expect.stringContaining('characters 0 to 2 of 6. Call read_output with offset 2 for the rest.'), 'ab']);
    expect(page(out, 2, 3)).toEqual([expect.stringContaining('characters 2 to 5 of 6. Call read_output with offset 5'), '\u{1F600}c']);
    // an offset Claude chose that falls inside the character moves back to its start
    expect(page(out, 3, 100)).toEqual([expect.stringContaining('characters 2 to 6 of 6. This is the end'), '\u{1F600}cd']);
    expect(page(out, 0, 100)[1]).toBe(out);
    // output that ends in half a character still reaches its end, so paging cannot go on forever
    expect(page('ab\uD800', 0, 100)).toEqual([expect.stringContaining('characters 0 to 3 of 3. This is the end'), 'ab\uD800']);
  });
});

describe('tool annotations', () => {
  it('does not call pool_status read-only, since it saves the Claude usage it is given', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const server = buildServer(new Engine());
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    const { tools } = await client.listTools();
    const pool = tools.find((t) => t.name === 'pool_status')!;
    expect(pool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(tools.find((t) => t.name === 'list_jobs')!.annotations?.readOnlyHint).toBe(true);
    await client.close();
  });

  it('says what happens to a follow-up whose model cannot take it: it moves, unless strict', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const server = buildServer(new Engine());
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    const { tools } = await client.listTools();
    const text = JSON.stringify(tools.find((t) => t.name === 'dispatch')!.inputSchema);
    expect(text).not.toContain('If that model is unavailable, the job fails');
    expect(text).toContain('If it cannot serve now, another may, unless strict is true');
    // the whole rule is in the options of the skill, which Claude reads only when it needs them
    expect(fs.readFileSync(path.join(__dirname, '..', 'skills', 'delegation', 'options.md'), 'utf8')).toContain('If that model cannot serve now, the job moves once to another model the task allows; if the task itself rules that model out, for example through a stricter privacy level, the job fails. With `strict` true it waits or fails instead');
    const cancel = tools.find((t) => t.name === 'cancel_job')!.description;
    expect(cancel).toBe("Stop a queued or running job, or the test or check still running for a job that has finished; get_results then reports the job as finished.");
    await client.close();
  });
});

// From the owner: in the Claude app the dashboard did not open in Claude's browser pane, because the request to
// open it was only in the text of the dispatch answer, and Claude Code shows Claude only the structured part.
describe('what Claude is asked to do next', () => {
  it('puts the request to open the dashboard in the structured answers', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const server = buildServer(new Engine(), { dashboardNote: async () => 'Open the dashboard in your browser pane.' });
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    const sent: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ title: 'x', type: 'writing', prompt: 'p' }] } });
    expect(sent.structuredContent.next).toBe('Open the dashboard in your browser pane.');
    expect(sent.content[0].text).toMatch(/Open the dashboard in your browser pane\./);
    // and again when Claude collects the results, in case it passed over the first request
    const got: any = await client.callTool({ name: 'get_results', arguments: { job_ids: sent.structuredContent.job_ids, wait_seconds: 0 } });
    expect(got.structuredContent.next).toMatch(/^Open the dashboard in your browser pane\./);
    expect(got.content[0].text).toMatch(/^Open the dashboard in your browser pane\./);
    await client.close();
  });

  // The owner's report: in the Claude app the dashboard did not open, because the request came only after a dispatch
  it('asks at the first look at the pool too, inside the Claude app only', async () => {
    const ask = async (entry: string | undefined) => {
      tempHome();
      writeConfig([account({ id: 'a' })]);
      const was = process.env.CLAUDE_CODE_ENTRYPOINT;
      if (entry) process.env.CLAUDE_CODE_ENTRYPOINT = entry;
      else delete process.env.CLAUDE_CODE_ENTRYPOINT;
      try {
        const server = buildServer(new Engine(), { dashboardNote: async () => 'Open the dashboard in your browser pane.' });
        const [one, two] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'test', version: '1.0.0' });
        await Promise.all([server.connect(one), client.connect(two)]);
        const status: any = await client.callTool({ name: 'pool_status', arguments: {} });
        await client.close();
        return status;
      } finally {
        if (was === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
        else process.env.CLAUDE_CODE_ENTRYPOINT = was;
      }
    };
    const app = await ask('claude-desktop');
    expect(app.isError).toBeFalsy();
    expect(app.structuredContent.next).toBe('Open the dashboard in your browser pane.');
    expect(app.content[0].text).toMatch(/^Open the dashboard in your browser pane\./);
    const terminal = await ask('cli');
    expect(terminal.structuredContent.next).toBeUndefined();
    expect(terminal.content[0].text).not.toMatch(/Open the dashboard/);
  });
});

// The owner's report: Claude's own usage never showed, because the Claude app does not run the status line
describe("Claude's usage passed on from the Claude app", () => {
  const connect = async () => {
    const server = buildServer(new Engine());
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    return client;
  };

  it('tells Claude how to report it, then saves and shows what Claude passes', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const client = await connect();
    const before: any = await client.callTool({ name: 'pool_status', arguments: {} });
    expect(before.structuredContent.lead).toBeNull();
    expect(before.content[0].text).toMatch(/usage not reported yet.*Claude app.*get_usage.*claude_usage/);
    const resets = new Date(Date.now() + 2 * 3600_000).toISOString();
    const after: any = await client.callTool({ name: 'pool_status', arguments: { claude_usage: [{ window: '5 hours', used_percent: 82, resets_at: resets }, { window: '7 days', used_percent: 15 }] } });
    expect(after.isError).toBeFalsy();
    expect(after.structuredContent.lead).toMatchObject({ source: 'app', stale: false, windows: [{ name: '5 hours', used_percent: 82, resets_at: Date.parse(resets) }, { name: '7 days', used_percent: 15, resets_at: null }] });
    expect(after.content[0].text).toMatch(/5 hours 82% used.*delegate more/);
    // a later call without figures still shows the saved ones
    const again: any = await client.callTool({ name: 'pool_status', arguments: {} });
    expect(again.structuredContent.lead.windows[0].used_percent).toBe(82);
    await client.close();
  });

  it('refuses figures outside 0 to 100, and drops a reset time that cannot be right', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const client = await connect();
    const bad: any = await client.callTool({ name: 'pool_status', arguments: { claude_usage: [{ window: '5 hours', used_percent: 140 }] } });
    expect(bad.isError).toBe(true);
    const now = Date.now();
    expect(appTime(new Date(now - 60_000).toISOString(), now)).toBeNull();
    expect(appTime(new Date(now + 9 * 24 * 3600_000).toISOString(), now)).toBeNull();
    expect(appTime('not a date', now)).toBeNull();
    expect(appTime(undefined, now)).toBeNull();
    // a day the month does not have is refused, rather than rolled over into the next month
    const feb = Date.parse('2026-02-27T00:00:00Z');
    expect(appTime('2026-02-30T10:00:00Z', feb)).toBeNull();
    expect(appTime('2026-03-02T10:00:00Z', feb)).toBe(Date.parse('2026-03-02T10:00:00Z'));
    expect(appTime('2028-02-29T10:00:00Z', Date.parse('2028-02-27T00:00:00Z'))).toBe(Date.parse('2028-02-29T10:00:00Z'));
    expect(appTime('2026-04-31T10:00:00Z', Date.parse('2026-04-28T00:00:00Z'))).toBeNull();
    // only the ISO form the tool asks for, since other forms roll over the same way
    expect(appTime('Mar 2 2026 10:00 UTC', feb)).toBeNull();
    // From a review: a window read just before it reset must not come back as nearly used up
    const late: any = await client.callTool({ name: 'pool_status', arguments: { claude_usage: [{ window: '5 hours', used_percent: 99, resets_at: new Date(now - 1000).toISOString() }, { window: '7 days', used_percent: 20 }] } });
    expect(late.structuredContent.lead.windows).toEqual([{ name: '7 days', used_percent: 20, resets_at: null }]);
    expect(appTime(new Date(now + 3600_000).toISOString(), now)).toBe(now + 3600_000);
    await client.close();
  });
});

// Found by a stdio check before release: a waiting job broke the output schema, so a client refused the answer.
describe('a job that waits for a resting account', () => {
  it('says so in get_results within the output schema', async () => {
    tempHome();
    const p = await mockProvider(() => ({ status: 429, headers: { 'retry-after': '30' }, json: { error: { message: 'Rate limit reached for requests per minute' } } }));
    writeConfig([account({ id: 'only', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const server = buildServer(engine);
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    // a client checks answers against the output schemas only once it has listed the tools, as Claude Code does
    await client.listTools();
    const sent: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ title: 'x', type: 'writing', prompt: 'p' }] } });
    await new Promise((r) => setTimeout(r, 500));
    const got: any = await client.callTool({ name: 'get_results', arguments: { job_ids: sent.structuredContent.job_ids, wait_seconds: 0 } });
    expect(got.isError).toBeFalsy();
    expect(got.structuredContent.jobs[0].status).toBe('queued');
    expect(got.structuredContent.jobs[0].waiting).toMatch(/resting; omnitrix tries again at/);
    engine.cancel(sent.structuredContent.job_ids[0]);
    await client.close();
    await p.close();
  });
});

// Found by the Part 26 review of the MCP server.
describe('answers of the MCP server in unusual cases', () => {
  async function connect(engine: Engine, hooks: Parameters<typeof buildServer>[1] = {}) {
    const server = buildServer(engine, hooks);
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    await client.listTools();
    return client;
  }
  function saveJob(id: string, over: Record<string, unknown>, output?: string) {
    fs.mkdirSync(files.jobs(), { recursive: true });
    writeJson(path.join(files.jobs(), `${id}.json`), {
      id, status: 'done', createdAt: Date.now(), updatedAt: Date.now(), attempts: [], accountId: 'worker', model: 'test-model', preview: 'short',
      task: { title: 't', type: 'writing', prompt: 'p' }, outputFile: path.join(files.outputs(), `${id}.md`), ...over,
    });
    if (output !== undefined) {
      fs.mkdirSync(files.outputs(), { recursive: true });
      fs.writeFileSync(path.join(files.outputs(), `${id}.md`), output);
    }
  }

  it('still answers get_results when a valid structured answer is nested too deeply to measure', async () => {
    tempHome();
    writeConfig([account({ id: 'worker' })]);
    const deep = '{"a":' + '['.repeat(12000) + '0' + ']'.repeat(12000) + '}';
    saveJob('jdeepjson1', { task: { title: 't', type: 'review', prompt: 'p', outputSchema: { type: 'object' } }, structured: { status: 'valid' }, outputChars: deep.length }, deep);
    const client = await connect(new Engine());
    for (const full of [false, true]) {
      const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jdeepjson1'], wait_seconds: 0, full } });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent.jobs[0].structured).toMatchObject({ status: 'valid', note: expect.stringMatching(/read_output/) });
    }
    await client.close();
  });

  it('returns the job ids of a dispatch even when the dashboard request fails afterwards', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: chatReply('ok') }));
    writeConfig([account({ id: 'worker', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    // the real hook reads config.json before it makes a promise, so a damaged file throws at once
    for (const dashboardNote of [() => Promise.reject(new Error('the config file is not valid JSON')), () => {
      throw new Error('the config file is not valid JSON');
    }]) {
      const client = await connect(engine, { dashboardNote });
      const sent: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ title: 'x', type: 'writing', prompt: 'p' }] } });
      expect(sent.isError).toBeFalsy();
      expect(sent.structuredContent.job_ids).toHaveLength(1);
      await engine.wait(sent.structuredContent.job_ids, 10);
      const got: any = await client.callTool({ name: 'get_results', arguments: { job_ids: sent.structuredContent.job_ids, wait_seconds: 0 } });
      expect(got.isError).toBeFalsy();
      await client.close();
    }
    await p.close();
  });

  it('leaves out a structured value nested deeper than the reply can carry, even where JSON.stringify alone would manage', async () => {
    tempHome();
    writeConfig([account({ id: 'worker' })]);
    const deep = '{"a":' + '['.repeat(1000) + '0' + ']'.repeat(1000) + '}';
    expect(() => JSON.stringify(JSON.parse(deep))).not.toThrow();
    saveJob('jdeepjson2', { task: { title: 't', type: 'review', prompt: 'p', outputSchema: { type: 'object' } }, structured: { status: 'valid' }, outputChars: deep.length }, deep);
    const client = await connect(new Engine());
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jdeepjson2'], wait_seconds: 0, full: true } });
    expect(res.structuredContent.jobs[0].structured).toEqual({ status: 'valid', note: expect.stringMatching(/nested too deeply/) });
    await client.close();
  });

  it('says when the full output asked for is no longer saved, rather than passing the preview off as complete', async () => {
    tempHome();
    writeConfig([account({ id: 'worker' })]);
    saveJob('jnooutput1', { outputChars: 1000 });
    const client = await connect(new Engine());
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jnooutput1'], wait_seconds: 0, full: true } });
    expect(res.structuredContent.jobs[0].result).toBe('short');
    expect(res.structuredContent.jobs[0].truncated).toMatch(/1000 chars.*no longer saved/);
    await client.close();
  });

  it('gives the failed requests of an account in the structured answer too', async () => {
    tempHome();
    writeConfig([account({ id: 'worker' })]);
    const now = Date.now();
    fs.writeFileSync(files.ledger(), [1, 2, 3].map((i) => JSON.stringify({ ts: now - i * 1000, accountId: 'worker', model: 'm', inputTokens: 0, outputTokens: 0, ok: false, latencyMs: 5 })).join('\n') + '\n');
    const client = await connect(new Engine());
    const res: any = await client.callTool({ name: 'pool_status', arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toMatch(/0 answered, 3 failed/);
    expect(res.structuredContent.accounts[0]).toMatchObject({ requestsToday: 0, failedToday: 3 });
    await client.close();
  });

  it('does not say other accounts were tried for a moved job that was cancelled first', async () => {
    tempHome();
    writeConfig([account({ id: 'worker' })]);
    saveJob('jmovedcan1', { status: 'cancelled', accountId: undefined, model: undefined, movedFrom: { use: 'gone', reason: 'it is resting', attempts: 0 } });
    const client = await connect(new Engine());
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jmovedcan1'], wait_seconds: 0 } });
    expect(res.structuredContent.jobs[0].moved).toMatch(/gone could not take it \(it is resting\).*cancelled/);
    expect(res.structuredContent.jobs[0].moved).not.toMatch(/tried other accounts/);
    await client.close();
  });

  it('never starts the end of a test output with half a character', async () => {
    tempHome();
    writeConfig([account({ id: 'worker' })]);
    saveJob('jsurrogat1', {
      task: { title: 'edit', type: 'code', prompt: 'p', repo: '/r' },
      verify: { files: [], test: { command: 'npm test', status: 'failed', exitCode: 1, output: '\u{1F600}' + 'a'.repeat(1499), durationMs: 1000 } },
    });
    const client = await connect(new Engine());
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jsurrogat1'], wait_seconds: 0 } });
    const out: string = res.structuredContent.jobs[0].verify.test.output;
    expect(out.charCodeAt(0)).not.toBe(0xde00);
    expect(out).toBe('a'.repeat(1499));
    await client.close();
  });
});
