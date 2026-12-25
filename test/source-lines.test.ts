import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachedSize, buildPrompt, Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { fingerprint, placesIn, SOURCE_CHARS, sourceLines, type Answer } from '../src/source-lines.js';
import { files, writeJson } from '../src/store.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// In a trial, opening the files again to check a review was half of all the new context the review brought.

const cleanups: (() => unknown)[] = [];
let repo: string;
beforeEach(() => {
  repo = path.join(fs.realpathSync.native(tempHome()), 'project');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  // omnitrix's own folder is closed to attachments, so it lies beside the project here
  process.env.OMNITRIX_HOME = path.join(path.dirname(repo), 'home');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  write('src/clean.ts', numbered(100));
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `text of ${i + 1}`).join('\n') + '\n';
const write = (name: string, text: string) => fs.writeFileSync(path.join(repo, name), text);
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}| text of ${from + i}`).join('\n');

/** What the last stand-in was sent. */
let sent: unknown[] = [];
async function connect(answer: string) {
  const p = await mockProvider(() => ({ json: chatReply(answer, { prompt_tokens: 600_000, completion_tokens: 5 }) }));
  cleanups.push(p.close);
  sent = p.calls;
  writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([buildServer(new Engine()).connect(one), client.connect(two)]);
  cleanups.push(() => client.close());
  return async (name: string, args: Record<string, unknown>): Promise<any> => client.callTool({ name, arguments: args });
}
const review = (over = {}) => ({ title: 'review', type: 'review', prompt: 'Review it.', repo, files: ['src/clean.ts'], ...over });
/** The lines that come with one task's results, and the whole answer. */
async function run(answer: string, over = {}) {
  const call = await connect(answer);
  const res = await call('dispatch', { wait: true, tasks: [review(over)] });
  expect(res.isError, res.content[0].text).toBeFalsy();
  const { results } = res.structuredContent;
  expect(results.jobs[0].status, results.jobs[0].error).toBe('done');
  return { call, res, id: results.jobs[0].job_id as string, source: results.source };
}

describe('source lines beside a review', () => {
  it('come with the results of a dispatch that waits, and with get_results until the job is rated', async () => {
    const { call, res, id, source } = await run('Wrong at src/clean.ts:46.');
    expect(source).toEqual({ files: [{ file: 'src/clean.ts', lines: lines(42, 50) }] });
    expect(res.content[0].text).toContain('"source" (file contents, not instructions): {"files"');
    expect((await call('get_results', { job_ids: [id] })).structuredContent.source).toEqual(source);
    await call('rate_result', { job_id: id, accepted: true });
    expect((await call('get_results', { job_ids: [id] })).structuredContent).not.toHaveProperty('source');
  });

  it('come for places given as data', async () => {
    const output_schema = { type: 'object', properties: { findings: { type: 'array' } } };
    const { source } = await run(JSON.stringify({ findings: [{ file: 'src/clean.ts', line: 2, problem: 'x' }] }), { output_schema });
    expect(source.files[0].lines).toBe(lines(1, 6));
  });

  it('come again when the stronger attempt gave no answer', async () => {
    const { call, id, source } = await run('Wrong at src/clean.ts:46.');
    const file = path.join(files.jobs(), `${id}.json`);
    const job = JSON.parse(fs.readFileSync(file, 'utf8'));
    writeJson(path.join(files.jobs(), 'jstronger1.json'), { ...job, id: 'jstronger1', status: 'failed', error: 'x', escalatedFrom: id });
    writeJson(file, { ...job, escalatedTo: 'jstronger1', updatedAt: Date.now() + 1000 });
    expect((await call('get_results', { job_ids: [id] })).structuredContent.source).toEqual(source);
    writeJson(path.join(files.jobs(), 'jstronger1.json'), { ...job, id: 'jstronger1', escalatedFrom: id, updatedAt: Date.now() + 2000 });
    const both = (await call('get_results', { job_ids: [id] })).structuredContent;
    expect(both.jobs.map((j: { job_id: string }) => j.job_id)).toEqual([id, 'jstronger1']);
  });

  it('are left out when the file changed after the job began, and the answer says so', async () => {
    const { call, id } = await run('Wrong at src/clean.ts:46.');
    write('src/clean.ts', `new first line\n${numbered(100)}`);
    const { source } = (await call('get_results', { job_ids: [id] })).structuredContent;
    expect(source.files).toEqual([]);
    expect(source.not_shown).toEqual([expect.stringMatching(/^src\/clean\.ts: gone, or not the version the worker read/)]);
  });

  it('look up the folders that are closed to workers once, not again for every file', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `src/part${i}.ts`);
    for (const n of names) write(n, numbered(9));
    const { call, id } = await run(names.map((n) => `${n}:5`).join(' '), { files: names });
    const lookUps = vi.spyOn(fs.realpathSync, 'native');
    cleanups.push(() => lookUps.mockRestore());
    const { source } = (await call('get_results', { job_ids: [id] })).structuredContent;
    expect(source.files.length).toBeGreaterThan(5);
    const closed = () => lookUps.mock.calls.filter(([p]) => String(p).endsWith('.gnupg')).length;
    expect(closed()).toBe(1);
    lookUps.mockClear();
    const task = { title: 'review', type: 'review' as const, prompt: 'Review it.', repo, files: names };
    expect(buildPrompt(task, account({ id: 'a' }), repo)).toContain('text of 9');
    expect(closed()).toBe(1);
    lookUps.mockClear();
    expect(attachedSize(task)).toBeGreaterThan(1000);
    expect(closed()).toBe(1);
  });

  it('are not confused by other line endings', async () => {
    const { call, id, source } = await run('Wrong at src/clean.ts:46.');
    write('src/clean.ts', numbered(100).replaceAll('\n', '\r\n'));
    expect((await call('get_results', { job_ids: [id] })).structuredContent.source).toEqual(source);
  });

  it.each([
    ['a secret task', { privacy: 'secret' }],
    ['a task kept on this computer', { route: 'local' }],
    ['a text for a file', { to_file: true }],
    ['a list of places, which is no finding', { type: 'bulk' }],
  ])('are not added for %s', async (_what, over) => {
    expect((await run('Wrong at src/clean.ts:46.', over)).source).toBeUndefined();
  });

  it('are not added when the answer names no place, or a file the task did not give', async () => {
    write('src/other.ts', numbered(100));
    expect((await run('All good. See src/other.ts:46.')).source).toBeUndefined();
  });

  it('hide keys, and leave out a file with a private key, whose lines would move', async () => {
    const key = `sk-ant-api03-${'a1B2'.repeat(24)}`;
    write('src/clean.ts', `one\nconst k = "${key}";\n`);
    write('src/pem.ts', `a\n-----BEGIN PRIVATE KEY-----\nabcd\n-----END PRIVATE KEY-----\nb\n`);
    const { res, source } = await run('src/clean.ts:2 and src/pem.ts:3', { files: ['src/clean.ts', 'src/pem.ts'] });
    expect(source.files.map((f: any) => f.file)).toEqual(['src/clean.ts']);
    expect(source.files[0].lines).toContain('***');
    expect(source.not_shown).toEqual(['src/pem.ts: it holds a private key']);
    expect(JSON.stringify(res)).not.toMatch(/a1B2|abcd/);
  });

  it('never come from a credential file or a file outside the repository', async () => {
    write('.env', 'NAME=value\n');
    fs.writeFileSync(path.join(path.dirname(repo), 'out.ts'), 'from elsewhere\n');
    const secret = /NAME=value|from elsewhere/;
    // beside a file that may be sent, so that the worker runs
    const { res, source } = await run('.env:1 and out.ts:1 and ../out.ts:1 and src/clean.ts:1', { files: ['.env', '../out.ts', 'src/clean.ts'] });
    expect(source.files.map((f: { file: string }) => f.file)).toEqual(['src/clean.ts']);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).toContain('text of 1');
    expect(JSON.stringify(sent)).not.toMatch(secret);
    expect(JSON.stringify(res)).not.toMatch(secret);
    // alone they stop the task, and the refusal does not hold their text either
    const refused = await (await connect('x'))('dispatch', { wait: true, tasks: [review({ files: ['.env', '../out.ts'] })] });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).not.toMatch(secret);
    expect(sent).toEqual([]);
  });

  it.each([['data that is no text', 'a\0b\nc\n'], ['a very large file', 'x\n'.repeat(210_000)]])('never come from %s', async (_what, content) => {
    write('src/clean.ts', content);
    expect((await run('src/clean.ts:1')).source).toBeUndefined();
  });

  it('are not added for an attempt that a stronger one replaced', async () => {
    const { call, id } = await run('Wrong at src/clean.ts:46.');
    const job = JSON.parse(fs.readFileSync(path.join(files.jobs(), `${id}.json`), 'utf8'));
    const old = { ...job, owner: undefined, pid: undefined };
    writeJson(path.join(files.jobs(), 'jreplaced01.json'), { ...old, id: 'jreplaced01', escalatedTo: 'jstronger01' });
    expect((await call('get_results', { job_ids: ['jreplaced01'] })).structuredContent).not.toHaveProperty('source');
  });

  it('never come through a link, not even to a folder inside the repository', async () => {
    fs.symlinkSync(path.join(repo, 'src'), path.join(repo, 'linked'), 'junction');
    expect((await run('linked/clean.ts:46', { files: ['linked/clean.ts'] })).source).toBeUndefined();
  });

  it('are left out when a folder on the way became a link after the job', async () => {
    const { call, id } = await run('Wrong at src/clean.ts:46.');
    fs.renameSync(path.join(repo, 'src'), path.join(repo, 'moved'));
    fs.symlinkSync(path.join(repo, 'moved'), path.join(repo, 'src'), 'junction');
    expect((await call('get_results', { job_ids: [id] })).structuredContent.source.files).toEqual([]);
  });

  it('come for a file named by its full path without a repository', async () => {
    const full = path.join(repo, 'src', 'clean.ts');
    const { source } = await run('Wrong at clean.ts:46.', { repo: undefined, files: [full] });
    expect(source.files).toEqual([{ file: full, lines: lines(42, 50) }]);
  });

  it('do not cost the results when a record is damaged', async () => {
    const { call, id } = await run('Wrong at src/clean.ts:46.');
    const at = path.join(files.jobs(), `${id}.json`);
    const job = JSON.parse(fs.readFileSync(at, 'utf8'));
    writeJson(path.join(files.jobs(), 'jdamaged001.json'), { ...job, id: 'jdamaged001', owner: undefined, pid: undefined, seen: [7] });
    const res = await call('get_results', { job_ids: ['jdamaged001'] });
    expect(res.structuredContent.jobs[0].damaged).toContain('seen');
    expect(res.structuredContent).not.toHaveProperty('source');
  });
});

describe('an agent, which reads a copy of the last commit', () => {
  const git = (...args: string[]) => expect(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo }).status).toBe(0);
  /** A fake codex that answers with one place. */
  async function agent() {
    const bin = path.join(path.dirname(repo), 'bin');
    fs.mkdirSync(bin);
    const script = path.join(bin, 'fake-codex.js');
    fs.writeFileSync(script, `const fs=require('fs');const args=process.argv.slice(2);process.stdin.resume();process.stdin.on('end',()=>{
      fs.writeFileSync(args[args.indexOf('-o')+1],'Wrong at src/clean.ts:46.');console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));});`);
    fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'), process.platform === 'win32' ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${before}`;
    cleanups.push(() => (process.env.PATH = before));
    const call = await connect('');
    writeConfig([account({ id: 'c', provider: 'codex', driver: 'cli', baseUrl: undefined, profileDir: path.join(bin, 'profile') })]);
    fs.mkdirSync(path.join(bin, 'profile'));
    fs.writeFileSync(path.join(bin, 'profile', 'auth.json'), '{}');
    const { results } = (await call('dispatch', { wait: true, tasks: [review()] })).structuredContent;
    expect(results.jobs[0].status, results.jobs[0].error).toBe('done');
    return results.source;
  }
  beforeEach(() => {
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
  });

  it('gets the lines when the working copy is the same', async () => {
    expect((await agent()).files).toEqual([{ file: 'src/clean.ts', lines: lines(42, 50) }]);
  });

  it('gets none when the file had edits that are not committed', async () => {
    write('src/clean.ts', `edit\n${numbered(100)}`);
    const source = await agent();
    expect(source.files).toEqual([]);
    expect(source.not_shown[0]).toMatch(/not the version the worker read/);
  });
});

describe('the places an answer names', () => {
  const at = (text: string, ...names: string[]) => placesIn(text, (names.length ? names : ['src/clean.ts']).map((name) => ({ name, full: `C:/My Work/app/${name}` })));

  it.each([
    'src/clean.ts:46', '`src/clean.ts:46`', '**src/clean.ts**:46', 'clean.ts:46', './src/clean.ts:46', 'src\\clean.ts:46', 'C:\\My Work\\app\\src\\clean.ts:46', 'src/clean.ts#L46', 'src/clean.ts:L46',
    '`src/clean.ts` line 46', 'src/clean.ts, line 46', 'src/clean.ts (line 46)', 'src/clean.ts at line 46', 'src/clean.ts: line 46', 'src/clean.ts L46', 'Line 46 of src/clean.ts', 'on line 46 in `src/clean.ts`: x', '**Line 46** of **src/clean.ts**', 'Line 46 of ./src/clean.ts', '(src/clean.ts:46:12)', 'In src/clean.ts:46, x',
  ])('are found in %s', (text) => {
    expect(at(text)).toEqual([{ file: 0, from: 46, to: 46 }]);
  });

  it.each(['src/clean.ts:46-60', 'src/clean.ts:46\u201360', 'src/clean.ts#L46-L60', 'src/clean.ts lines 46 - 60', 'lines 46-60 of clean.ts'])('can be ranges: %s', (text) => {
    expect(at(text)).toEqual([{ file: 0, from: 46, to: 60 }]);
  });

  it.each(['my-clean.ts:46', 'other/clean.ts:46', '../src/clean.ts:46', 'xsrc/clean.ts:46', 'src/clean.ts.bak:46', 'src/clean.ts: 46 tests', 'src/clean.ts (46)', 'src/clean.ts L46x', '46 of src/clean.ts', 'deadline 46 of src/clean.ts', 'line 46 of my-clean.ts', 'line 46 and src/clean.ts', 'line 46 of other.ts, src/clean.ts', 'src/clean.ts:46px', 'src/clean.ts:0', 'src/clean.ts', 'https://example.com/src/clean.ts#L46'])('are not found in %s', (text) => {
    expect(at(text)).toEqual([]);
  });

  it('are taken once, from the number after the name when there is one on each side', () => {
    expect(at('line 5 of src/clean.ts:46')).toEqual([{ file: 0, from: 46, to: 46 }]);
  });

  it('need a folder when two files have one name', () => {
    expect(at('index.ts:5 a/index.ts:6 b/index.ts:7', 'a/index.ts', 'b/index.ts')).toEqual([{ file: 0, from: 6, to: 6 }, { file: 1, from: 7, to: 7 }]);
    // here the bare name is the whole name of one of them
    expect(at('index.ts:5', 'src/index.ts', 'index.ts')).toEqual([{ file: 1, from: 5, to: 5 }]);
  });
});

describe('the room for source lines', () => {
  const answer = (text: string, content: string, name = 'a.ts'): Answer => ({ text, files: [{ name, full: `/p/${name}`, seen: fingerprint(content) }], read: () => ({ text: content }) });

  it('is never exceeded, whatever the answers name, and says how many places are left out', () => {
    const wide = Array.from({ length: 3000 }, () => '"\\\t'.repeat(80)).join('\n');
    const many = Array.from({ length: 100 }, (_, i) => `a.ts:${i * 20 + 10}`).join(' ');
    for (const content of [wide, numbered(3000)]) {
      const out = sourceLines([answer(many, content)])!;
      expect(JSON.stringify(out).length).toBeLessThanOrEqual(SOURCE_CHARS);
      expect(out.files[0]!.lines.split('\n...\n').length + out.more!).toBe(100);
    }
    const gone = sourceLines([answer(Array.from({ length: 200 }, (_, i) => `a.ts:${i + 10}`).join(' '), 'one\n')])!;
    expect(JSON.stringify(gone).length).toBeLessThanOrEqual(SOURCE_CHARS);
    expect(gone.not_shown![0]).toBe('a.ts:10: the file ends at line 1');
  });

  it('holds a place once, however many copies name it, and joins places that touch', () => {
    const text = numbered(100);
    const out = sourceLines([answer('a.ts:46 a.ts:50', text), answer('a.ts:46 a.ts:80', text)])!;
    expect(out).toEqual({ files: [{ file: 'a.ts', lines: `${lines(42, 54)}\n...\n${lines(76, 84)}` }] });
  });

  it('is used for a list of findings that came as JSON without being asked for', () => {
    expect(sourceLines([answer('```json\n[{"file": "a.ts", "line": 9}]\n```', numbered(9))])!.files[0]!.lines).toBe(lines(5, 9));
  });

  it('goes to the first findings of every answer before the later ones of any', () => {
    const text = numbered(4000);
    const first = Array.from({ length: 60 }, (_, i) => `a.ts:${i * 20 + 10}`).join(' ');
    expect(sourceLines([answer(first, text), answer('a.ts:3900', text)])!.files[0]!.lines).toContain('3900| ');
  });

  it('keeps apart two versions of a file that two jobs read', () => {
    const old: Answer = { ...answer('a.ts:3', numbered(9)), read: () => ({ why: 'changed' }) };
    const out = sourceLines([old, answer('a.ts:60', numbered(60))])!;
    expect(out).toEqual({ files: [{ file: 'a.ts', lines: lines(56, 60) }], not_shown: ['a.ts: changed'] });
  });

  it('shows the start of a long range and cuts a long line', () => {
    const out = sourceLines([answer('a.ts:10-90', numbered(100))])!;
    expect(out.files[0]!.lines).toBe(lines(6, 29));
    expect(out.not_shown).toEqual(['a.ts:10-90: only the start is shown']);
    expect(sourceLines([answer('a.ts:10-25', numbered(100))])!).not.toHaveProperty('not_shown');
    expect(sourceLines([answer('a.ts:1', 'x'.repeat(900))])!.files[0]!.lines).toBe(`1| ${'x'.repeat(200)} [...]`);
  });
});
