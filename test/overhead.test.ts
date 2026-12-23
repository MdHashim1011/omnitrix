import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { claudeProjectsDir, formatOverhead, measureOverhead } from '../src/overhead.js';
import { files, writeJson } from '../src/store.js';
import { tempHome } from './helpers.js';

const NOW = Date.now();
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const DAY = 24 * 3600_000;

function assistant(id: string, sessionId: string, tools: { name: string; id: string }[], output: number, msAgo = 60_000, text = false) {
  const content = [...(text ? [{ type: 'text', text: 'private words' }] : []), ...tools.map((t) => ({ type: 'tool_use', id: t.id, name: t.name, input: { prompt: 'secret prompt' } }))];
  return JSON.stringify({ type: 'assistant', sessionId, timestamp: at(msAgo), uuid: `u-${id}-${Math.random()}`, message: { id, role: 'assistant', content, usage: { input_tokens: 5, cache_read_input_tokens: 90_000, output_tokens: output } } });
}
function result(toolUseId: string, content: unknown, msAgo = 30_000) {
  return JSON.stringify({ type: 'user', sessionId: 's1', timestamp: at(msAgo), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] } });
}

let claude: string;
beforeEach(() => {
  tempHome();
  claude = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-claude-'));
});

function session(rel: string, lines: string[]) {
  const file = path.join(claude, 'projects', rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

describe("Claude's own work on omnitrix", () => {
  it('counts the omnitrix tool calls, the tokens Claude wrote in those messages and the results it read, once each', async () => {
    const first = [
      assistant('m1', 's1', [{ name: 'mcp__omnitrix__dispatch', id: 'tu1' }], 100),
      // the same reply, split over a second line: its tokens count once
      assistant('m1', 's1', [], 100, 60_000, true),
      assistant('m2', 's2', [{ name: 'mcp__plugin_omnitrix_omnitrix__get_results', id: 'tu2' }], 50),
      // other tools, and a server whose name only contains the word, are not omnitrix
      assistant('m3', 's1', [{ name: 'Bash', id: 'tu3' }], 999),
      assistant('m4', 's1', [{ name: 'mcp__notomnitrix__dispatch', id: 'tu4' }], 999),
      // older than the period
      assistant('m5', 's1', [{ name: 'mcp__omnitrix__dispatch', id: 'tu5' }], 999, 40 * DAY),
      result('tu1', 'x'.repeat(400)),
      result('tu2', [{ type: 'text', text: 'y'.repeat(200) }, { type: 'image', source: {} }]),
      result('tu3', 'z'.repeat(5000)),
      result('tu5', 'z'.repeat(5000)),
      'not json at all, mentioning omnitrix and tool_result',
    ];
    session('proj/s1.jsonl', first);
    // a forked session copies the earlier lines; they are still one call and one reply
    session('proj/s1/subagents/fork.jsonl', first.slice(0, 2).concat(result('tu1', 'x'.repeat(400))));
    const m = await measureOverhead(path.join(claude, 'projects'), NOW - 30 * DAY);
    expect(m).toMatchObject({ calls: 2, byTool: { dispatch: 1, get_results: 1 }, outputTokens: 150, resultChars: 600, sessions: 2, files: 2, unreadable: 0 });
    // all of Claude's work in the period, omnitrix or not: four replies, each counted once, the old one left out
    expect(m.omnitrixRequests).toBe(2);
    expect(m.all).toEqual({ requests: 4, sessions: 2, outputTokens: 2148, inputTokens: 4 * 90_005, cacheWriteTokens: 0, cacheReadTokens: 4 * 90_000, readingRequests: 0, readingInputTokens: 0 });
  });

  it('finds the reminders in the session files and counts those that Claude followed within five steps', async () => {
    const reminder = (uuid: string, text: string, msAgo = 59_000) =>
      JSON.stringify({ type: 'attachment', sessionId: 's1', timestamp: at(msAgo), uuid, attachment: { type: 'hook_additional_context', content: [text], hookEvent: 'PostToolUse' } });
    const read = (id: string) => assistant(id, 's1', [{ name: 'Read', id: `t-${id}` }], 10);
    const lines = [
      // followed: a reading step, then a dispatch in the second step after the reminder, split over two lines
      reminder('n1', 'omnitrix: you have taken 6 reading steps in a row'),
      read('a1'),
      assistant('a2', 's1', [], 10, 60_000, true),
      assistant('a2', 's1', [{ name: 'mcp__omnitrix__dispatch', id: 'd1' }], 10),
      // not followed: five other steps first, so the dispatch in the sixth does not count
      reminder('n2', 'omnitrix: that result was 400 lines'),
      read('b1'),
      read('b2'),
      read('b3'),
      read('b4'),
      read('b5'),
      assistant('b6', 's1', [{ name: 'mcp__omnitrix__dispatch', id: 'd2' }], 10),
      // another hook's context, and a reminder from before the period, are not counted
      reminder('n3', 'lint: 3 warnings'),
      reminder('n4', 'omnitrix: you read 900 lines of that file yourself', 40 * DAY),
      assistant('c1', 's1', [{ name: 'mcp__omnitrix__dispatch', id: 'd3' }], 10),
      // edited: the reading was for an edit, in the third step; an edit in the sixth step does not count
      reminder('n5', 'omnitrix: you have taken 6 reading steps in a row'),
      read('e1'),
      read('e2'),
      assistant('e3', 's1', [{ name: 'Edit', id: 'ed1' }], 10),
      reminder('n6', 'omnitrix: you have taken 6 reading steps in a row'),
      read('f1'),
      read('f2'),
      read('f3'),
      read('f4'),
      read('f5'),
      assistant('f6', 's1', [{ name: 'Write', id: 'ed2' }], 10),
      // a long shell read is a long file, in its own wording
      reminder('n7', 'omnitrix: you read 600 lines of files yourself'),
    ];
    session('p/s1.jsonl', lines);
    // a forked session copies the first reminder and its steps; it is still one reminder, followed once
    session('p/s1/subagents/fork.jsonl', lines.slice(0, 4));
    const m = await measureOverhead(path.join(claude, 'projects'), NOW - 30 * DAY);
    // each kind of reminder is counted on its own, so a change to one can be measured
    expect(m.reminders).toEqual({
      seen: 5,
      followed: 1,
      edited: 1,
      kinds: { steps: { seen: 3, followed: 1, edited: 1 }, output: { seen: 1, followed: 0, edited: 0 }, file: { seen: 1, followed: 0, edited: 0 } },
    });
    expect(JSON.stringify(m)).not.toMatch(/reading steps|lines/);
  });

  it('reads nothing but numbers: no prompt, answer or result text ends up in what it returns', async () => {
    session('p/s.jsonl', [assistant('m1', 's1', [{ name: 'mcp__omnitrix__dispatch', id: 't' }], 10, 60_000, true), result('t', 'secret result')]);
    const m = await measureOverhead(path.join(claude, 'projects'), NOW - DAY);
    expect(JSON.stringify(m)).not.toMatch(/secret|private/);
  });

  // One hand-over took 6.3 requests in real use, each reading the whole conversation, and nothing showed it.
  it('says how many requests one dispatch took, and how many of them did nothing else', async () => {
    session('p/s1.jsonl', [
      assistant('m1', 's1', [{ name: 'mcp__omnitrix__dispatch', id: 't1' }], 10),
      assistant('m2', 's1', [{ name: 'mcp__omnitrix__get_results', id: 't2' }], 10),
      assistant('m3', 's1', [{ name: 'mcp__omnitrix__rate_result', id: 't3' }], 10),
      // the same reply over two lines: it rated a result while it did other work
      assistant('m3', 's1', [{ name: 'Edit', id: 't4' }], 10),
      assistant('m4', 's1', [{ name: 'Bash', id: 't5' }], 10),
      assistant('m5', 's1', [{ name: 'mcp__omnitrix__dispatch', id: 't6' }], 10),
    ]);
    const m = await measureOverhead(path.join(claude, 'projects'), NOW - DAY);
    expect(m).toMatchObject({ omnitrixRequests: 4, omnitrixOnly: { requests: 3, inputTokens: 3 * 90_005 } });
    expect(formatOverhead(m, undefined, 1)).toContain('For each dispatch in this time, omnitrix took 2 requests to Claude on average, 1.5 of them for omnitrix alone; those read 135.0k tokens of conversation.');
    // without a dispatch there is nothing to divide by
    session('p/s1.jsonl', [assistant('m1', 's1', [{ name: 'mcp__omnitrix__pool_status', id: 't1' }], 10)]);
    expect(formatOverhead(await measureOverhead(path.join(claude, 'projects'), NOW - DAY), undefined, 1)).not.toMatch(/each dispatch/);
  });

  it('says so when there are no session files, or no omnitrix calls in them', async () => {
    const none = await measureOverhead(path.join(claude, 'missing'), 0);
    expect(none.found).toBe(false);
    expect(formatOverhead(none, undefined, 30)).toMatch(/No Claude Code session files found/);
    session('p/s.jsonl', [assistant('m1', 's1', [{ name: 'Bash', id: 't' }], 10)]);
    const quiet = await measureOverhead(path.join(claude, 'projects'), NOW - DAY);
    expect(formatOverhead(quiet, undefined, 30)).toMatch(/Claude made no omnitrix tool calls in the last 30 days \(1 session file read\)/);
  });

  it('puts the two sides next to each other without converting one into the other', () => {
    const text = formatOverhead(
      { found: true, files: 3, unreadable: 1, sessions: 2, calls: 12, byTool: { dispatch: 4, get_results: 6, rate_result: 2 }, outputTokens: 45_000, resultChars: 480_000, omnitrixRequests: 10, all: { requests: 4_000, sessions: 9, outputTokens: 2_900_000, inputTokens: 1_270_000_000, cacheWriteTokens: 9_000_000, cacheReadTokens: 1_260_000_000, readingRequests: 1_000, readingInputTokens: 300_000_000 }, nudges: 3, reminders: { seen: 4, followed: 1, edited: 2, kinds: { steps: { seen: 2, followed: 0, edited: 2 }, file: { seen: 2, followed: 1, edited: 0 }, agent: { seen: 1, followed: 1, edited: 0 } } } },
      { tokens: 3_000_000, acceptedTokens: 2_700_000 },
      30,
    );
    expect(text).toContain('Last 30 days, in 2 Claude Code sessions: Claude made 12 omnitrix tool calls (6 get_results, 4 dispatch, 2 rate_result).');
    expect(text).toContain('Claude wrote 45.0k output tokens in those replies, thinking included, and read about 120.0k tokens of omnitrix results.');
    expect(text).toContain('In the same period the workers used 2.7M tokens on work Claude accepted, 3.0M in all answers.');
    expect(text).toMatch(/not converted/);
    expect(text).toMatch(/1 session file could not be read/);
    expect(text).toContain('1,000 requests (25%) only read files or searched the project, and they read 300.0M tokens of conversation (24% of all).');
    expect(text).toContain('The omnitrix hook reminded Claude 3 times to hand such work over.');
    expect(text).toContain('Claude called omnitrix within 5 steps after 1 of the 4 reminders found in the session files (25%), and edited a file within 5 steps, before any omnitrix call, after 2 of them (50%).');
    expect(text).toContain('By kind of reminder: a run of reading steps, omnitrix after 0 of 2 and an edit after 2; a long file, omnitrix after 1 of 2 and an edit after 0; a subagent, omnitrix after 1 of 1 and an edit after 0.');
    // the omnitrix part set against all of Claude's work, which is what the plan limit counts
    expect(text).toContain("All of Claude's work in the last 30 days: Claude Code sent Claude 4,000 requests in 9 sessions, and 10 replies of them (under 1%) called omnitrix.");
    expect(text).toContain('Claude wrote 2.9M output tokens and read 1.27B tokens of conversation, 1.26B of them again from the cache.');
    expect(text).toContain('Each request read about 317.5k tokens on average');
  });

  it('looks in CLAUDE_CONFIG_DIR when it is set, and in ~/.claude otherwise', () => {
    expect(claudeProjectsDir({ CLAUDE_CONFIG_DIR: claude })).toBe(path.join(claude, 'projects'));
    expect(claudeProjectsDir({})).toBe(path.join(os.homedir(), '.claude', 'projects'));
  });

  it('measures for the dashboard in the background, one run at a time, at most once per period', async () => {
    const { overheadReader } = await import('../src/dashboard.js');
    let runs = 0;
    let finish: (v: unknown) => void = () => {};
    const measure = () => {
      runs++;
      return new Promise<any>((resolve) => {
        finish = resolve;
      });
    };
    let now = 1_000_000;
    const read = overheadReader(10 * 60_000, measure, () => now);
    // the page never waits: nothing yet, and one measurement started
    expect(read()).toBeUndefined();
    expect(read()).toBeUndefined();
    expect(runs).toBe(1);
    finish({ found: true, files: 1, unreadable: 0, sessions: 1, calls: 3, byTool: {}, outputTokens: 1200, resultChars: 4000, omnitrixRequests: 2, all: { requests: 50, sessions: 1, outputTokens: 9000, inputTokens: 800_000, cacheWriteTokens: 0, cacheReadTokens: 700_000 } });
    await new Promise((r) => setTimeout(r, 0));
    expect(read()).toEqual({ calls: 3, outputTokens: 1200, resultTokens: 1000, requests: 50, omnitrixRequests: 2, allOutputTokens: 9000, allInputTokens: 800_000 });
    now += 9 * 60_000;
    read();
    expect(runs).toBe(1);
    // after the period, the old figures stay on the page while a new run goes
    now += 2 * 60_000;
    expect(read()).toEqual({ calls: 3, outputTokens: 1200, resultTokens: 1000, requests: 50, omnitrixRequests: 2, allOutputTokens: 9000, allInputTokens: 800_000 });
    expect(runs).toBe(2);
    // even with no waiting period, a run still going is never started twice
    let slow = 0;
    const eager = overheadReader(0, () => {
      slow++;
      return new Promise<any>(() => {});
    }, () => now);
    eager();
    eager();
    expect(slow).toBe(1);
    // a failed run keeps the last figures and does not retry until the next period
    const failing = overheadReader(60_000, () => Promise.reject(new Error('x')), () => now);
    failing();
    await new Promise((r) => setTimeout(r, 0));
    expect(failing()).toBeUndefined();
  });

  it("keeps the dashboard page's script valid JavaScript", async () => {
    // seen while building this: a quote escaped for TypeScript lost its escape in the page and broke it
    const { PAGE } = await import('../src/dashboard.js');
    const scripts = [...PAGE.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script[^>]*>/gi)].map((m) => m[1]!);
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) expect(() => new Function(s)).not.toThrow();
    expect(PAGE).toContain('<span>Claude, all work</span>');
    expect(PAGE).toContain(`<span>Claude, omnitrix calls only</span><span><b>'+esc(fmt(o.outputTokens))+'</b> written &middot; about <b>'+esc(fmt(o.resultTokens))+'</b> read</span>`);
  });

  it('shows nothing on the dashboard when Claude did no work, and all its work when none of it called omnitrix', async () => {
    const { overheadReader } = await import('../src/dashboard.js');
    const read = overheadReader(60_000, async () => ({ found: true, files: 2, unreadable: 0, sessions: 0, calls: 0, byTool: {}, outputTokens: 0, resultChars: 0, omnitrixRequests: 0, all: { requests: 0, sessions: 0, outputTokens: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 } }));
    read();
    await new Promise((r) => setTimeout(r, 0));
    expect(read()).toBeUndefined();
    const busy = overheadReader(60_000, async () => ({ found: true, files: 2, unreadable: 0, sessions: 0, calls: 0, byTool: {}, outputTokens: 0, resultChars: 0, omnitrixRequests: 0, all: { requests: 7, sessions: 1, outputTokens: 70, inputTokens: 7000, cacheWriteTokens: 0, cacheReadTokens: 6000 } }));
    busy();
    await new Promise((r) => setTimeout(r, 0));
    expect(busy()).toEqual({ calls: 0, outputTokens: 0, resultTokens: 0, requests: 7, omnitrixRequests: 0, allOutputTokens: 70, allInputTokens: 7000 });
  });

  it('runs as omnitrix overhead, next to the workers\' accepted tokens, and as JSON', () => {
    session('p/s.jsonl', [assistant('m1', 's1', [{ name: 'mcp__omnitrix__dispatch', id: 't' }], 300), result('t', 'r'.repeat(4000))]);
    writeJson(path.join(files.jobs(), 'jdone0001.json'), {
      id: 'jdone0001', task: { title: 't', type: 'code', prompt: 'p' }, status: 'done', createdAt: NOW - 3600_000, updatedAt: NOW,
      attempts: [{ accountId: 'codex', model: 'm', startedAt: NOW - 3600_000, endedAt: NOW - 3500_000, ok: true }], accountId: 'codex', model: 'm',
      usage: { inputTokens: 9000, outputTokens: 1000 }, verdict: 'accepted',
    });
    writeJson(path.join(files.jobs(), 'jdone0002.json'), {
      id: 'jdone0002', task: { title: 't', type: 'review', prompt: 'p' }, status: 'done', createdAt: NOW - 3600_000, updatedAt: NOW,
      attempts: [{ accountId: 'codex', model: 'm', startedAt: NOW - 3600_000, endedAt: NOW - 3500_000, ok: true }], accountId: 'codex', model: 'm',
      usage: { inputTokens: 4000, outputTokens: 1000 }, verdict: 'rejected',
    });
    const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
    const env = { ...process.env, CLAUDE_CONFIG_DIR: claude };
    const r = spawnSync(process.execPath, [cli, 'overhead'], { env, encoding: 'utf8' });
    expect(r.stdout).toContain('Claude made 1 omnitrix tool call (1 dispatch)');
    expect(r.stdout).toContain('the workers used 10.0k tokens on work Claude accepted, 15.0k in all answers');
    expect(r.stdout).toContain('Claude Code sent Claude 1 request in 1 session, and 1 reply of them (100%) called omnitrix.');
    const j = JSON.parse(spawnSync(process.execPath, [cli, 'overhead', '--json'], { env, encoding: 'utf8' }).stdout);
    expect(j).toMatchObject({ days: 30, claude: { calls: 1, outputTokens: 300, resultTokens: 1000, all: { requests: 1, outputTokens: 300 } }, workers: { acceptedTokens: 10000, tokens: 15000 } });
  }, 30_000);
});
