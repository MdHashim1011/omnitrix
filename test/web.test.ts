import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
afterEach(() => {
  vi.unstubAllEnvs();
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
    // --allowedTools only approves tools beforehand: the real program (2.1.353) then still has Read, Glob, Grep and
    // the user's MCP servers. With these two flags it reports WebFetch and WebSearch and no server
    expect(args('claude', true)).toContain('--strict-mcp-config --tools WebSearch,WebFetch --allowedTools WebSearch,WebFetch');
    expect(args('claude')).not.toMatch(/--tools|--strict-mcp-config/);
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
      // a skill of the earlier job's project is found again only through that project
      saved.task.skill = 'house-style';
      const project = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-web-'));
      const claude = path.join(project, 'home');
      for (const [base, name] of [[path.join(project, '.claude'), 'house-style'], [claude, 'own-style']] as const) {
        fs.mkdirSync(path.join(base, 'skills', name), { recursive: true });
        fs.writeFileSync(path.join(base, 'skills', name, 'SKILL.md'), 'Rules.');
      }
      vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
      saved.task.repo = project;
      const real = engine.getJob.bind(engine);
      engine.getJob = (id) => (id === saved.id ? saved : real(id));
      const [next] = engine.dispatch([{ title: 'f', type: 'reasoning', prompt: 'more', followUpOf: open!.id }]);
      expect(next!.task).toMatchObject({ web: true, skill: 'house-style', repo: project });
      // the user's own skill needs no project, which would keep the follow-up to that project's files
      saved.task.skill = 'own-style';
      expect(engine.dispatch([{ title: 'f', type: 'reasoning', prompt: 'more', followUpOf: open!.id }])[0]!.task).toMatchObject({ skill: 'own-style', repo: undefined });
      const other = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-web-other-'));
      execFileSync('git', ['init', '-q'], { cwd: other });
      // another project does not have the skill, which is said before the job runs
      saved.task.skill = 'house-style';
      expect(engine.refusal({ title: 'f', type: 'reasoning', prompt: 'more', repo: other, followUpOf: open!.id })).toMatch(/no skill "house-style"/);
      const [offline] = engine.dispatch([{ title: 'f', type: 'reasoning', prompt: 'more', web: false, followUpOf: open!.id }]);
      expect(offline!.task.web).toBe(false);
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
