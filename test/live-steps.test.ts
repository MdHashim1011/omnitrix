import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanOld } from '../src/clean.js';
import { PAGE, recentJobs } from '../src/dashboard.js';
import { codexStep, openCodeStep, stepReader } from '../src/drivers/cli.js';
import { Engine } from '../src/engine.js';
import { readSteps, stepWriter } from '../src/live.js';
import { jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { OWNER } from '../src/owner.js';
import { files } from '../src/store.js';
import type { Job, WorkerStep } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A running job showed when its worker last printed something, but not what the worker was doing.

const ID = 'jlivesteps1';
const START = 1_700_000_000_000;
const live = (id = ID) => path.join(files.jobs(), `${id}.live`);
const job = (over: Record<string, unknown> = {}, privacy?: string): Job =>
  ({ id: ID, task: { title: 't', type: 'writing', prompt: 'p', ...(privacy ? { privacy } : {}) }, status: 'running', owner: OWNER, pid: process.pid, createdAt: START, updatedAt: START, attempts: [{ accountId: 'a', model: 'm', startedAt: START }], ...over }) as unknown as Job;
const save = (j: Job) => fs.writeFileSync(path.join(files.jobs(), `${j.id}.json`), JSON.stringify(j));
const leave = (steps: unknown, startedAt = START, id = ID) => fs.writeFileSync(live(id), JSON.stringify({ startedAt, steps }));
const texts = (j = job()) => readSteps(j).map((s) => s.text);

beforeEach(() => {
  tempHome();
  writeConfig([account({ id: 'a' })]);
  fs.mkdirSync(files.jobs(), { recursive: true });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the steps in the events of the agent programs', () => {
  it('reads those of Codex, without what a command printed', () => {
    const item = (type: string, i: object) => codexStep({ type, item: { id: 'i1', ...i } });
    expect(item('item.started', { type: 'command_execution', command: 'npm test', aggregated_output: '' })).toEqual({ id: 'i1', text: 'Started: npm test' });
    expect(item('item.completed', { type: 'command_execution', command: 'npm test', aggregated_output: 'PRINTED', exit_code: 1 })).toEqual({ id: 'i1', text: 'Ran: npm test (exit code 1)' });
    expect(item('item.completed', { type: 'command_execution', command: 'npm test', exit_code: 0 })?.text).toBe('Ran: npm test');
    expect(item('item.started', { type: 'command_execution', command: '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command \'Get-Content a.ts\'' })?.text).toBe("Started: 'Get-Content a.ts'");
    expect(item('item.started', { type: 'command_execution', command: "/bin/bash -lc 'cat a.ts'" })?.text).toBe("Started: 'cat a.ts'");
    expect(item('item.completed', { type: 'file_change', changes: [{ path: 'a.ts', kind: 'add' }, { path: 'b.ts' }, null] })?.text).toBe('Changed: a.ts, b.ts');
    expect(item('item.completed', { type: 'agent_message', text: 'I read it.' })?.text).toBe('Message: I read it.');
    expect(item('item.completed', { type: 'reasoning', text: 'Look first' })?.text).toBe('Thought: Look first');
    expect(item('item.completed', { type: 'web_search', query: 'vitest' })?.text).toBe('Searched the web: vitest');
    expect(item('item.started', { type: 'mcp_tool_call', server: 's', tool: 'x' })?.text).toBe('Started tool: s, x');
  });

  it('reads those of OpenCode', () => {
    const tool = (name: string, input?: object) => openCodeStep({ type: 'tool_use', part: { type: 'tool', tool: name, state: { status: 'completed', input, output: 'PRINTED' } } })?.text;
    expect(tool('bash', { command: 'ls' })).toBe('Ran: ls');
    expect(tool('read', { filePath: 'a.ts' })).toBe('Read: a.ts');
    expect(tool('edit', { filePath: 'a.ts' })).toBe('Changed: a.ts');
    expect(tool('write', { filePath: 'a.ts' })).toBe('Changed: a.ts');
    expect(tool('grep', { pattern: 'TODO' })).toBe('Used tool: grep, TODO');
    expect(tool('todowrite')).toBe('Used tool: todowrite');
    expect(openCodeStep({ type: 'text', part: { text: 'Done.' } })?.text).toBe('Message: Done.');
  });

  it('says nothing about an event it does not know', () => {
    const odd = [null, 1, 'x', [], {}, { type: 'turn.started' }, { type: 'item.completed' }, { type: 'item.completed', item: { type: 'new_kind', text: 'x' } }, { type: 'item.completed', item: { type: 'agent_message', text: { a: 1 } } }, { type: 'item.completed', item: { type: 'agent_message', text: ' ' } }, { type: 'item.updated', item: { type: 'command_execution', command: 'x' } }, { type: 'item.completed', item: { type: 'file_change', changes: 'x' } }, { type: 'item.started', item: { type: 'file_change', changes: [{ path: 'a' }] } }, { type: 'item.started', item: { type: 'agent_message', text: 'x' } }, { type: 'tool_use' }, { type: 'tool_use', part: { tool: 'bash' } }, { type: 'text' }];
    for (const e of odd) expect([codexStep(e), openCodeStep(e)], JSON.stringify(e)).toEqual([undefined, undefined]);
  });

  it('reads whole lines only, over any cut, and leaves out one that is too long', () => {
    const found: string[] = [];
    const read = stepReader(codexStep, (s: WorkerStep) => found.push(s.text));
    const line = (text: string) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
    const all = `noise\n${line('one')}\r\n${line('two')}\r`;
    for (const c of all) read(c);
    expect(found).toEqual(['Message: one', 'Message: two']);
    read(line('three'));
    expect(found).toHaveLength(2);
    read('\n');
    expect(found.at(-1)).toBe('Message: three');
    // the rest of a line that was given up must not pass for a line of its own
    read(' '.repeat(4_000_001));
    read(`${line('hidden')}\n${line('four')}\n`);
    expect(found.slice(3)).toEqual(['Message: four']);
  });
});

describe('the kept steps', () => {
  const written = (...steps: WorkerStep[]) => {
    fs.rmSync(live(), { force: true });
    vi.useFakeTimers();
    const w = stepWriter(job(), START);
    for (const s of steps) w.add(s);
    vi.runAllTimers();
    return texts();
  };

  it('hides keys before it cuts, also one with an invisible character inside', () => {
    const key = `sk-${'a1B2'.repeat(10)}`;
    expect(written({ text: `${'x'.repeat(148)} ${key}` })[0]).not.toContain('sk-a1');
    expect(written({ text: `${key.slice(0, 9)}\u200b${key.slice(9)}` })).toEqual(['sk-***']);
    expect(written({ text: `${' '.repeat(19_990)}${key}` })).toEqual(['sk-***']);
    expect(fs.readFileSync(live(), 'utf8')).not.toContain('a1B2');
  });

  it('are short single lines of plain text', () => {
    expect(written({ text: 'a\nb\t\u001b[31mc\u001b[0m\u0007\u202ed' })).toEqual(['a b cd']);
    expect(written({ text: '😀'.repeat(500) })).toEqual([`${'😀'.repeat(160)}...`]);
    expect(written({ text: '\u200b' })).toEqual([]);
  });

  it('are the last five, and the end of a command takes the place of its start', () => {
    expect(written(...['1', '2', '3', '4', '5', '6'].map((text) => ({ text })))).toEqual(['2', '3', '4', '5', '6']);
    expect(JSON.parse(fs.readFileSync(live(), 'utf8')).steps).toHaveLength(5);
    expect(written({ id: 'a', text: 'Started: x' }, { id: 'b', text: 'Started: y' }, { id: 'a', text: 'Ran: x' })).toEqual(['Started: y', 'Ran: x']);
  });

  it('are written at most every two seconds, the last one always', () => {
    vi.useFakeTimers();
    const w = stepWriter(job(), START);
    w.add({ text: '1' });
    vi.advanceTimersByTime(1);
    expect(texts()).toEqual(['1']);
    w.add({ text: '2' });
    w.add({ text: '3' });
    vi.advanceTimersByTime(1900);
    expect(texts()).toEqual(['1']);
    vi.advanceTimersByTime(200);
    expect(texts()).toEqual(['1', '2', '3']);
    w.add({ text: '4' });
    w.end();
    vi.runAllTimers();
    expect(fs.existsSync(live())).toBe(false);
  });

  it('are not written for a task marked private or secret', () => {
    vi.useFakeTimers();
    for (const [privacy, there] of [['private', false], ['secret', false], ['Secret', false], ['public', true], [undefined, true]] as const) {
      const w = stepWriter(job({}, privacy), START);
      w.add({ text: 'x' });
      vi.runAllTimers();
      expect(fs.existsSync(live()), privacy).toBe(there);
      w.end();
    }
    leave([{ at: 1, text: 'x' }]);
    expect(texts(job({}, 'private'))).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')('are for the user only', () => {
    written({ text: 'x' });
    expect(fs.statSync(live()).mode & 0o777).toBe(0o600);
  });

  it('are read only for the attempt that runs, and whatever the file holds', () => {
    leave([{ at: 1, text: 'x' }]);
    expect(texts()).toEqual(['x']);
    expect(texts(job({ status: 'done' }))).toEqual([]);
    expect(texts(job({ attempts: [{ startedAt: START + 1 }] }))).toEqual([]);
    leave([null, 1, { at: 'x', text: 'x' }, { at: 1, text: 2 }, { at: 1, text: '\u001b[2Jy' }]);
    expect(texts()).toEqual(['y']);
    for (const bad of ['', 'null', '[]', '{"startedAt":1700000000000,"steps":"x"}']) {
      fs.writeFileSync(live(), bad);
      expect(texts()).toEqual([]);
    }
  });

  it('go when an engine starts and their job runs no more, and with a removed job', () => {
    save(job({ pid: 999_999_999, owner: undefined }));
    save(job({ id: 'jlivedone1', status: 'done' }));
    save(job({ id: 'jliveruns1' }));
    for (const id of [ID, 'jlivedone1', 'jliveruns1', 'jlivegone1']) leave([{ at: 1, text: 'x' }], START, id);
    new Engine();
    expect(fs.readdirSync(files.jobs()).filter((n) => n.endsWith('.live'))).toEqual(['jliveruns1.live']);
    leave([], START, 'jlivedone1');
    expect(cleanOld({ days: 1 }).jobs).toBeGreaterThan(0);
    expect(fs.existsSync(live('jlivedone1'))).toBe(false);
  });
});

/** One function of the page, by its braces. */
function cut(name: string): string {
  const start = PAGE.indexOf(`function ${name}(`);
  let depth = 0;
  for (let i = PAGE.indexOf('{', start); i < PAGE.length; i++) {
    if (PAGE[i] === '{') depth++;
    else if (PAGE[i] === '}' && --depth === 0) return PAGE.slice(start, i + 1);
  }
  throw new Error(`no ${name} in the page`);
}
const vars = [/^var esc=.*$/m, /^var clock=.*$/m].map((re) => PAGE.match(re)![0]);
const workingHtml = new Function(`${vars.join('\n')}\n${cut('workingHtml')}\nreturn workingHtml;`)() as (w: unknown) => string;

describe('the dashboard', () => {
  const shown = () => workingHtml(JSON.parse(JSON.stringify(recentJobs(new Engine())[0]!.working)));

  it('lists the steps as text, never as markup', () => {
    save(job({ lastOutputAt: START }));
    expect(shown()).not.toContain('<ol');
    leave([{ at: START, text: 'Ran: echo "<img src=x onerror=alert(1)>" & \'x\'' }]);
    expect(shown()).toContain('<ol class="steps" aria-label="Last steps of the worker"><li><span>');
    expect(shown()).toContain('Ran: echo &quot;&lt;img src=x onerror=alert(1)&gt;&quot; &amp; &#39;x&#39;</li></ol>');
  });

  it('says why a confidential task shows none', () => {
    save(job({ lastOutputAt: START }, 'private'));
    expect(shown()).toContain('Its steps are not shown, because the task is marked confidential.');
    save(job({ lastOutputAt: START }));
    expect(shown()).not.toContain('confidential');
  });
});

it('lists the open jobs and their steps in the terminal', () => {
  const jobs = () => spawnSync(process.execPath, [path.join(__dirname, '..', 'dist', 'cli.js'), 'jobs'], { encoding: 'utf8' }).stdout;
  expect(jobs()).toBe('no job is running or waiting\n');
  save(job({ accountId: 'a', model: 'm', lastOutputAt: START }));
  save(job({ id: 'jlivedone1', status: 'done' }));
  save(job({ id: 'jlivehide1', lastOutputAt: START }, 'secret'));
  leave([{ at: START, text: 'Ran: npm test' }]);
  const out = jobs();
  expect(out).toMatch(/jlivesteps1  a\/m  t\n  running for \d+ min, last output .*\n  .*  Ran: npm test\n/);
  expect(out).toMatch(/jlivehide1 .*\n  running for .*\n  its steps are not shown, because the task is marked confidential\n/);
  expect(out).not.toContain('jlivedone1');
}, 60_000);

it('shows the steps of a worker to another process while it runs, and not to Claude', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-live-'));
  const go = path.join(bin, 'go');
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `const fs=require('fs');const args=process.argv.slice(2);
if(args[0]==='features')process.exit(0);
console.log(JSON.stringify({type:'item.started',item:{id:'i1',type:'command_execution',command:'npm test'}}));
process.stdin.resume();
const t=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(go)}))return;clearInterval(t);
  fs.writeFileSync(args[args.indexOf('-o')+1],'fine');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));process.exit(0)},50);`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  try {
    writeConfig([account({ id: 'codex', provider: 'codex', driver: 'cli', baseUrl: undefined, models: [makeModel('m')], profileDir: bin })]);
    const engine = new Engine();
    const [sent] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'p' }]);
    const id = sent!.id;
    const until = Date.now() + 30_000;
    const seen = () => readSteps(new Engine().getJob(id)!).map((s) => s.text);
    while (!seen().length && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    expect(seen()).toEqual(['Started: npm test']);
    expect(JSON.stringify(jobView(engine.getJob(id)!, false, engine))).not.toContain('npm test');
    expect(fs.readFileSync(path.join(files.jobs(), `${id}.json`), 'utf8')).not.toContain('npm test');
    fs.writeFileSync(go, '');
    await engine.wait([id], 40);
    expect(engine.getJob(id)).toMatchObject({ status: 'done' });
    expect(fs.existsSync(live(id))).toBe(false);
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
  }
}, 90_000);
