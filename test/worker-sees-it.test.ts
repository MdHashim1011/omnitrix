import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPrompt, Engine } from '../src/engine.js';
import { jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import type { Account, TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A task can name something that its worker cannot open. Such a task goes to another account, is refused, or comes back
// with a note; it never looks like one that was done with everything in view.

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()!();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}
const put = (dir: string, name: string, text: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};
function repoWith(names: Record<string, string>): string {
  const dir = tempDir('omnitrix-sees-');
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir });
  git('init', '-q');
  // the copies hold the same line endings on every system
  git('config', 'core.autocrlf', 'false');
  for (const [name, text] of Object.entries(names)) put(dir, name, text);
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  return dir;
}

const PROGRAMS = { codex: 'codex', 'claude-code': 'claude', 'gemini-cli': 'gemini', 'qwen-code': 'qwen', antigravity: 'agy', opencode: 'opencode' } as const;
type Program = keyof typeof PROGRAMS;
/** One stand-in for every agent program: it notes its prompt and what lies in its folder, and answers in that program's format. */
function standIns(): (n?: number) => { prompt: string; price: string | null; names: string[] } {
  const bin = tempDir('omnitrix-sees-bin-');
  const notes = tempDir('omnitrix-sees-notes-');
  const script = path.join(bin, 'worker.js');
  fs.writeFileSync(script, `const fs=require('fs');const [as,...args]=process.argv.slice(2);let prompt='';
if(args[0]==='features')process.exit(0);
process.stdin.on('data',d=>prompt+=d);process.stdin.on('end',()=>{
  // a question about the program itself, such as its version
  if(!prompt.includes('# Task:'))return;
  let price=null;try{price=fs.readFileSync('src/price.js','utf8')}catch{}
  fs.writeFileSync(${JSON.stringify(notes + path.sep)}+fs.readdirSync(${JSON.stringify(notes)}).length,JSON.stringify({prompt,price,names:fs.readdirSync('.')}));
  const say=(o)=>console.log(JSON.stringify(o));
  if(as==='codex'){fs.writeFileSync(args[args.indexOf('-o')+1],'done');if(args.includes('--approve-for-me'))fs.writeFileSync('made.txt','x');say({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}});}
  else if(as==='opencode')say({type:'text',part:{text:'done'}});
  else if(as==='agy')say({event:'result',result:{status:'SUCCESS',response:'done'}});
  else say({result:'done',response:'done'});
});`);
  for (const as of Object.values(PROGRAMS)) {
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, `${as}.cmd`), `@ECHO off\r\nnode "${script}" ${as} %*\r\n`);
    else fs.writeFileSync(path.join(bin, as), `#!/bin/sh\nexec node "${script}" ${as} "$@"\n`, { mode: 0o755 });
  }
  vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
  return (n = 0) => JSON.parse(fs.readFileSync(path.join(notes, String(n)), 'utf8'));
}
const agent = (provider: Program, over: Partial<Account> = {}) => account({ id: provider, provider, driver: 'cli', baseUrl: undefined, models: [makeModel('default')], profileDir: path.join(home, 'profiles', provider), ...over });
async function server(reply = 'done') {
  // a server that counts fewer tokens than were sent would look like one that cut the prompt
  const s = await mockProvider(() => ({ json: chatReply(reply, { prompt_tokens: 150_000, completion_tokens: 5 }) }));
  cleanups.push(() => s.close());
  return s;
}
const review = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 'r', type: 'review', prompt: 'Find the mistake.', privacy: 'public', ...over });
async function done(engine: Engine, task: TaskSpec) {
  const [j] = engine.dispatch([task]);
  const [job] = await engine.wait([j!.id], 90);
  expect({ status: job!.status, error: job!.error }).toEqual({ status: 'done', error: undefined });
  return { job: job!, notSeen: jobView(job!, false, engine).not_seen as string | undefined };
}
const PRICE = { 'src/price.js': 'const tax = 1.9;\n' };

describe('a task that names a repository and no files', () => {
  it('is refused when every account that could take it gets only text', () => {
    const repo = repoWith(PRICE);
    const local = account({ id: 'ollama', provider: 'ollama', local: true });
    // able to read pictures, so that a vision task lacks only its files
    const reads = makeModel('test-model');
    writeConfig([account({ id: 'api', models: [{ ...reads, skills: { ...reads.skills, vision: 9 } }] }), local]);
    const engine = new Engine();
    for (const type of ['review', 'reasoning', 'long_context', 'writing', 'bulk', 'code_snippet', 'vision'] as const) {
      expect(() => engine.dispatch([review({ type, repo })]), type).toThrow(/can open "repo"\. Set "files"/);
    }
    expect(engine.refusal(review({ repo, privacy: 'secret' }))).toMatch(/Set "files"/);
    expect(engine.refusal(review({ repo, use: 'api' }))).toMatch(/Set "files"/);
    expect(fs.existsSync(files.jobs()) ? fs.readdirSync(files.jobs()) : []).toEqual([]);
    expect(engine.refusal(review({ repo, files: ['src/price.js'] }))).toBeUndefined();
    expect(engine.refusal(review())).toBeUndefined();
  }, 60_000);

  it('is refused with all that Claude needs, so that the second call works', async () => {
    const api = await server();
    const repo = repoWith(PRICE);
    writeConfig([account({ id: 'api', local: true, baseUrl: api.url })]);
    const engine = new Engine();
    const send = (...over: Partial<TaskSpec>[]) => engine.dispatch(over.map((o, i) => review({ repo, title: `t${i}`, ...o })));
    expect(() => send({}, { files: ['src', 'gone.js'] }, { files: ['src'] }, { files: ['src/price.js'] })).toThrow(
      /^tasks "t0", "t2": no account that may take them can open "repo"\. Set "files" to the paths .*relative to "repo", such as \["src\/app\.ts".*no folders.*If the prompt already holds everything, leave out "repo" instead\. task "t1".*src \(a folder, not sent: name the files in it\).*\. No task of this call was sent/);
    // the other way out: a prompt that holds the diff itself
    expect(engine.refusal(review({ prompt: 'Review this diff: -1 +2' }))).toBeUndefined();
    expect(fs.existsSync(files.jobs()) ? fs.readdirSync(files.jobs()) : []).toEqual([]);
    const jobs = await engine.wait(send({ files: ['src/price.js'] }, { files: [path.join(repo, 'src', 'price.js')] }).map((j) => j.id), 60);
    expect(jobs.map((j) => [j.status, j.notSeen])).toEqual([['done', undefined], ['done', undefined]]);
    for (const c of api.calls) expect(c.body.messages.at(-1).content).toContain('1| const tax = 1.9;');
  }, 60_000);

  it('may be a code task on an API account, whose agent program gets a worktree', () => {
    standIns();
    writeConfig([account({ id: 'api' })]);
    const engine = new Engine();
    const code = review({ type: 'code', repo: repoWith(PRICE) });
    expect(engine.preview(code).candidates.map((c) => c.accountId)).toEqual(['api']);
    expect(engine.refusal(code)).toBeUndefined();
  }, 60_000);

  it('is not promised to work with files when they would not help', async () => {
    writeConfig([account({ id: 'api', trainsOnData: true })]);
    const engine = new Engine();
    const [j] = engine.dispatch([review({ repo: repoWith(PRICE), privacy: 'private' })]);
    const [failed] = await engine.wait([j!.id], 30);
    expect(failed!.error).toMatch(/may train on prompts/);
    expect(failed!.error).not.toMatch(/"files"/);
  }, 60_000);

  it('goes to an agent program, also when an API account is stronger', async () => {
    const seen = standIns();
    const api = await server();
    const repo = repoWith(PRICE);
    writeConfig([account({ id: 'api', local: true, baseUrl: api.url, models: [makeModel('gpt-6.3')] }), agent('codex')]);
    const engine = new Engine();
    const { job, notSeen } = await done(engine, review({ repo }));
    expect(job.accountId).toBe('codex');
    expect(seen().price).toBe(PRICE['src/price.js']);
    expect(notSeen).toBeUndefined();
    expect(api.calls).toHaveLength(0);
  }, 120_000);

  it.each(Object.keys(PROGRAMS) as Program[])('is open to %s in its folder, and files come in the prompt', async (provider) => {
    const seen = standIns();
    const repo = repoWith(PRICE);
    writeConfig([agent(provider)]);
    const engine = new Engine();
    await done(engine, review({ repo }));
    expect(seen(0)).toMatchObject({ price: PRICE['src/price.js'] });
    expect(seen(0).prompt).not.toContain('tax');
    await done(engine, review({ repo, files: ['src/price.js'] }));
    expect(seen(1).prompt).toContain('1| const tax = 1.9;');
  }, 120_000);

  it('may be named by its folders, which an agent program opens', async () => {
    const seen = standIns();
    const api = await server();
    const repo = repoWith({ ...PRICE, 'docs/a.md': 'a' });
    const outside = tempDir('omnitrix-sees-outside-');
    writeConfig([account({ id: 'api', local: true, baseUrl: api.url, models: [makeModel('gpt-6.3')] }), agent('codex')]);
    const engine = new Engine();
    const task = review({ repo, files: ['src', path.join(repo, 'docs')] });
    expect(engine.preview(task).candidates.map((c) => c.accountId)).toEqual(['codex']);
    const { job, notSeen } = await done(engine, task);
    expect(job.accountId).toBe('codex');
    expect(notSeen).toBeUndefined();
    expect(seen()).toMatchObject({ price: PRICE['src/price.js'], prompt: expect.stringMatching(/Find the mistake\.\s+Look in these folders of the repository: src, docs$/) });
    // a folder elsewhere is no part of the repository
    expect(engine.refusal(review({ repo, files: ['src', outside] }))).toMatch(/not allowed/);
    expect(engine.refusal(review({ files: [outside] }))).toMatch(/a folder/);
  }, 120_000);

  it('does not go to Claude Code with web, which then has no tool that reads files', () => {
    const repo = repoWith(PRICE);
    standIns();
    writeConfig([agent('claude-code')]);
    const engine = new Engine();
    expect(engine.refusal(review({ repo, web: true }))).toMatch(/Set "files"/);
    expect(engine.refusal(review({ repo, web: true, files: ['src/price.js'] }))).toBeUndefined();
    expect(engine.refusal(review({ repo }))).toBeUndefined();
    writeConfig([agent('claude-code'), agent('codex')]);
    expect(new Engine().refusal(review({ repo, web: true }))).toBeUndefined();
  }, 60_000);

  it('may name it for a skill of that project only, and Claude hears that nothing else was sent', async () => {
    const api = await server();
    const repo = repoWith({ ...PRICE, '.claude/skills/house/SKILL.md': 'Be short.' });
    const claude = tempDir('omnitrix-sees-claude-');
    put(claude, 'skills/own/SKILL.md', 'Be kind.');
    vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
    writeConfig([account({ id: 'api', local: true, baseUrl: api.url })]);
    const engine = new Engine();
    const { notSeen } = await done(engine, review({ repo, skill: 'house' }));
    expect(JSON.stringify(api.calls[0]!.body)).toContain('Be short.');
    expect(notSeen).toMatch(/the repository, except the skill/);
    expect(engine.refusal(review({ repo, skill: 'own' }))).toMatch(/Set "files"/);
  }, 60_000);

  it('is not refused again as a retry, whose error then gives the reason', async () => {
    standIns();
    const repo = repoWith(PRICE);
    writeConfig([agent('codex')]);
    const first = new Engine();
    const { job } = await done(first, review({ repo }));
    writeConfig([account({ id: 'api', local: true })]);
    const engine = new Engine();
    const again = engine.retry(job.id, 'no')!;
    const [failed] = await engine.wait([again.id], 60);
    expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('api: this account cannot open "repo", and the task names no "files"') });
  }, 120_000);

  it('waits like any other task when the accounts are only switched off', () => {
    writeConfig([account({ id: 'api', enabled: false })]);
    expect(new Engine().refusal(review({ repo: repoWith(PRICE) }))).toBeUndefined();
  }, 60_000);
});

describe('changes that are not committed', () => {
  it('are named to Claude, and counted for a worker that has only the last commit', async () => {
    const seen = standIns();
    const repo = repoWith({ ...PRICE, 'a.txt': 'a' });
    put(repo, 'src/price.js', 'const tax = 0.19;\n');
    put(repo, '.env.local', 'x');
    put(repo, '.claude/settings.local.json', '{}');
    writeConfig([agent('codex')]);
    const engine = new Engine();
    const { notSeen } = await done(engine, review({ repo }));
    expect(notSeen).toMatch(/changes since the last commit in 2 files: .*src\/price\.js/);
    expect(notSeen).toContain('.env.local');
    expect(notSeen).toContain('"files"');
    expect(seen().price).toBe(PRICE['src/price.js']);
    expect(seen().prompt).toMatch(/last commit.*2 files/s);
    expect(seen().prompt).not.toContain('.env.local');
    // named files are read from the working folder, so nothing is missing
    expect((await done(engine, review({ repo, files: ['src/price.js'] }))).notSeen).toBeUndefined();
    expect(seen(1).prompt).toContain('0.19');
    expect(seen(1).prompt).not.toContain('last commit');
  }, 120_000);

  it('are named for the files of a code task, whose branch starts at the last commit', async () => {
    const seen = standIns();
    const repo = repoWith({ ...PRICE, 'src/same.js': 'a\n' });
    put(repo, 'src/price.js', 'const tax = 0.19;\n');
    put(repo, 'src/new.js', 'x');
    writeConfig([agent('codex')]);
    const engine = new Engine();
    // a name that is nowhere yet may be a file that the task is to make
    const { notSeen } = await done(engine, { title: 'c', type: 'code', prompt: 'p', privacy: 'public', repo: path.join(repo, 'src'), files: ['price.js', 'new.js', path.join(repo, 'src', 'same.js'), 'later.js'] });
    expect(notSeen).toMatch(/price\.js \(changed since the last commit/);
    expect(notSeen).toMatch(/new\.js \(not in the last commit/);
    expect(notSeen).not.toMatch(/same|later/);
    expect(seen().prompt).toMatch(/price\.js \(changed since the last commit/);
  }, 120_000);
});

describe('files that cannot be sent', () => {
  const setUp = async () => {
    const api = await server();
    const repo = repoWith({ ...PRICE, 'logo.png': 'x' });
    put(repo, 'report.pdf', Buffer.from('%PDF\0\0\0'));
    writeConfig([account({ id: 'api', local: true, baseUrl: api.url, models: [{ ...makeModel('test-model'), skills: { ...makeModel('test-model').skills, vision: 9 }, pinned: true }] })]);
    return { api, repo, engine: new Engine() };
  };

  it('refuse the task when none is left, each with its reason', async () => {
    const { repo, engine } = await setUp();
    const why = (...names: string[]) => engine.refusal(review({ repo, files: names }));
    expect(why('src', 'gone')).toMatch(/src \(a folder/);
    expect(why('src')).toMatch(/can open "repo"/);
    expect(why('src/prise.js')).toMatch(/src\/prise\.js \(could not read this file/);
    expect(why('logo.png', '../x.txt')).toMatch(/logo\.png \(image, not sent.*x\.txt \(not allowed/);
    expect(why('src', 'src/price.js')).toBeUndefined();
    // a code task may name the files that it is to make
    expect(engine.refusal({ title: 'c', type: 'code', prompt: 'p', repo, files: ['src/new.js'] })).toBeUndefined();
  }, 60_000);

  it('are named to Claude and to the worker when others were sent', async () => {
    const { api, repo, engine } = await setUp();
    const { notSeen } = await done(engine, review({ repo, files: ['src/price.js', 'src', 'gone.js', 'report.pdf'] }));
    const sent = api.calls[0]!.body.messages.at(-1).content as string;
    for (const text of [notSeen!, sent.replace(/### (.*)\n/g, '$1 ')]) {
      expect(text).toMatch(/src \(a folder/);
      expect(text).toMatch(/gone\.js \(could not read this file/);
      expect(text).toMatch(/report\.pdf \(not a text file/);
    }
    expect(notSeen).not.toContain('price.js');
    expect(notSeen).toMatch(/a folder as the files in it, and a file that is not text as a text version of it/);
    expect(sent).not.toContain('%PDF');
    expect((await done(engine, review({ repo, files: ['src/price.js'] }))).notSeen).toBeUndefined();
  }, 60_000);

  it('are named when the size limit cut them or left them out', async () => {
    const { repo, engine } = await setUp();
    put(repo, 'big.log', 'x'.repeat(400_100));
    const { notSeen } = await done(engine, review({ repo, files: ['big.log', 'src/price.js'] }));
    expect(notSeen).toMatch(/the end of big\.log/);
    expect(notSeen).not.toMatch(/text version/);
    expect(notSeen).toMatch(/src\/price\.js \(left out/);
  }, 60_000);

  it('are not called sent when they are pictures beyond the limits', async () => {
    const { api, repo, engine } = await setUp();
    const names = ['1.png', '2.png', 'huge.png', '3.png', '4.png', '5.png'];
    for (const n of names) put(repo, n, n === 'huge.png' ? Buffer.alloc(4 * 1024 * 1024) : 'x');
    const { notSeen } = await done(engine, review({ type: 'vision', repo, files: names }));
    expect(notSeen).toMatch(/huge\.png \(image, not sent: larger than/);
    expect(notSeen).toMatch(/5\.png \(image, not sent: at most 4/);
    expect(notSeen).not.toMatch(/[1-4]\.png/);
    expect(api.calls[0]!.body.messages.at(-1).content.filter((p: any) => p.type === 'image_url')).toHaveLength(4);
  }, 60_000);

  it('are left out of a job record that holds something else there', async () => {
    const { repo, engine } = await setUp();
    const { job } = await done(engine, review({ repo, files: ['src/price.js', 'src'] }));
    const file = path.join(files.jobs(), `${job.id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), notSeen: { join: 5 } }));
    const read = new Engine().getJob(job.id)!;
    expect(read.damaged).toEqual(['notSeen']);
    expect(jobView(read, false, engine).not_seen).toBeUndefined();
  }, 60_000);

  it('are read from the prompt builder in the same words', () => {
    const missed: string[] = [];
    buildPrompt(review({ files: [path.join(home, 'x.txt')] }), account({ id: 'a' }), undefined, undefined, missed);
    expect(missed).toEqual([expect.stringMatching(/x\.txt"? \(not allowed/)]);
  });
});

describe('a follow-up', () => {
  it('does not have the files of the earlier task, and both sides hear it', async () => {
    const api = await server();
    const repo = repoWith(PRICE);
    writeConfig([account({ id: 'api', local: true, baseUrl: api.url })]);
    const engine = new Engine();
    const { job } = await done(engine, review({ repo, files: ['src/price.js'] }));
    const more = await done(engine, review({ prompt: 'And line 1?', followUpOf: job.id }));
    expect(more.notSeen).toMatch(/the files of the earlier task \(src\/price\.js\)/);
    expect(api.calls[1]!.body.messages.at(-1).content).toMatch(/the files of the earlier task \(src\/price\.js\)/);
    expect((await done(engine, review({ prompt: 'And line 1?', followUpOf: job.id, repo, files: ['src/price.js'] }))).notSeen).toBeUndefined();
  }, 60_000);

  it('is refused when only the earlier account may take it and cannot open the repository', async () => {
    const api = await server();
    standIns();
    const repo = repoWith(PRICE);
    writeConfig([account({ id: 'api', local: true, baseUrl: api.url }), agent('codex')]);
    const engine = new Engine();
    const { job } = await done(engine, review({ use: 'api', privacy: 'secret' }));
    // an agent program could take it as a new task, but the follow-up keeps the privacy of the earlier one
    expect(engine.refusal(review({ repo }))).toBeUndefined();
    expect(engine.refusal(review({ repo, followUpOf: job.id }))).toMatch(/can open "repo"\. Set "files"/);
    expect(engine.refusal(review({ repo, followUpOf: job.id, files: ['src/price.js'] }))).toBeUndefined();
  }, 60_000);
});
