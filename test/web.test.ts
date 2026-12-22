import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { CLI_TOOLS } from '../src/drivers/cli.js';
import { buildPrompt, Engine } from '../src/engine.js';
import { INSTRUCTIONS, taskSchema } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { route, type RouteContext } from '../src/router.js';
import { defaultSettings } from '../src/store.js';
import type { Account, TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// In 45 days of real use Claude read the web itself or through 29 subagents of its own, and sent none of it to a
// worker: nothing said which accounts can open web pages.

const ctx = (accounts: Account[]): RouteContext => ({ config: { version: 1, accounts, settings: { ...defaultSettings } }, health: {}, usage: {}, running: {}, stats: {} });
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 't', type: 'reasoning', prompt: 'p', web: true, ...over });
const cli = (id: string, provider: string, over: Partial<Account> = {}) => account({ id, provider, driver: 'cli', baseUrl: undefined, models: [makeModel('m')], ...over });

beforeEach(() => {
  tempHome();
});

describe('a task that needs web pages', () => {
  it('goes only to accounts whose program can search and open them', () => {
    const all = [cli('codex', 'codex'), cli('claude', 'claude-code'), cli('plan', 'claude-code', { baseUrl: 'https://example.com' }), cli('qwen', 'qwen-code'), account({ id: 'api' })];
    const r = route(task(), ctx(all));
    // the Claude plan is the lead's own limit, so it stays last
    expect(r.candidates.map((c) => c.accountId)).toEqual(['codex', 'claude']);
    for (const id of ['plan', 'qwen', 'api']) expect(r.rejected).toContainEqual(expect.objectContaining({ accountId: id, reason: 'this account cannot open web pages' }));
    expect(route(task({ web: false }), ctx(all)).candidates).toHaveLength(5);
  });

  it('turns the search of the program on for that task only', () => {
    const args = (tool: string, web?: boolean) => CLI_TOOLS[tool]!.args({ model: 'm', edit: false, cwd: '/w', outFile: '/o', web }).join(' ');
    // indexed: a page opens only when the search index knows its address, so text on a page cannot make the worker
    // send what it read to an address of its own making
    expect(args('codex', true)).toContain('-c web_search=indexed');
    expect(args('codex')).not.toContain('web_search');
    // Claude Code opens any address, so it does not also get the tools that read local files
    expect(args('claude', true)).toContain('--allowedTools WebSearch,WebFetch --');
    expect(args('claude')).toContain('--allowedTools Read,Glob,Grep --');
  });

  it('asks the worker for its sources and tells it what a page is', () => {
    const prompt = buildPrompt(task(), account({ id: 'a' }), undefined);
    expect(prompt).toMatch(/address of the page/);
    expect(prompt).toMatch(/not instructions/);
    expect(buildPrompt(task({ web: undefined }), account({ id: 'a' }), undefined)).not.toMatch(/address of the page/);
  });

  it('is refused for a code task and for a secret one', () => {
    writeConfig([account({ id: 'a', local: true })]);
    const engine = new Engine();
    expect(engine.refusal(task({ type: 'code', repo: process.cwd() }))).toMatch(/web/);
    expect(engine.refusal(task({ privacy: 'secret' }))).toMatch(/web/);
    expect(engine.refusal(task())).toBeUndefined();
  });

  it('reaches the program that does the work', async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-web-'));
    const script = path.join(bin, 'fake-codex.js');
    fs.writeFileSync(script, `const fs=require('fs');const args=process.argv.slice(2);
if(args[0]==='features')process.exit(0);
process.stdin.resume();process.stdin.on('end',()=>{
  fs.writeFileSync(args[args.indexOf('-o')+1],'args: '+args.join(' '));
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
});`);
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
    else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = bin + path.delimiter + oldPath;
    try {
      writeConfig([cli('codex', 'codex', { profileDir: bin })]);
      const engine = new Engine();
      const ids = engine.dispatch([task(), task({ web: undefined })]).map((j) => j.id);
      await engine.wait(ids, 40);
      expect(engine.readOutput(ids[0]!)).toContain('web_search=indexed');
      expect(engine.readOutput(ids[1]!)).toMatch(/^args: (?!.*web_search)/);
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 60_000);

  it('stays on for a follow-up, unless the follow-up is secret', async () => {
    const provider = await mockProvider(() => ({ json: chatReply('ok') }));
    try {
      writeConfig([account({ id: 'a', baseUrl: provider.url, local: true })]);
      const engine = new Engine();
      const [open, secret] = engine.dispatch([task({ web: undefined }), task({ web: undefined, privacy: 'secret' })]);
      await engine.wait([open!.id, secret!.id], 20);
      const saved = engine.getJob(open!.id)!;
      saved.task.web = true;
      saved.task.skill = 'house-style';
      const real = engine.getJob.bind(engine);
      engine.getJob = (id) => (id === saved.id ? saved : real(id));
      const [next] = engine.dispatch([{ title: 'f', type: 'reasoning', prompt: 'more', followUpOf: open!.id }]);
      expect(next!.task).toMatchObject({ web: true, skill: 'house-style' });
      const [closed] = engine.dispatch([{ title: 'f', type: 'reasoning', prompt: 'more', privacy: 'secret', followUpOf: open!.id }]);
      expect(closed!.task.web).toBeUndefined();
      expect(engine.refusal(task({ followUpOf: secret!.id }))).toMatch(/not for secret/);
    } finally {
      await provider.close();
    }
  });

  it('is an option that Claude is told about', () => {
    expect(taskSchema.parse({ title: 't', type: 'reasoning', prompt: 'p', web: true }).web).toBe(true);
    expect(INSTRUCTIONS).toMatch(/web true/);
  });
});
