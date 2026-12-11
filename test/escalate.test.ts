import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { buildServer, jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { route, type RouteContext } from '../src/router.js';
import { defaultSettings, files, setSecret } from '../src/store.js';
import type { Account, TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig, type MockCall } from './helpers.js';

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const skills = (n: number) => ({ coding: n, reasoning: n, writing: n, longContext: n, speed: 5, vision: 0 });
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 'summary', type: 'writing', prompt: 'summarise the email', acceptance: 'names the deadline', check: true, escalate: true, ...over });
const asked = (c: MockCall) => JSON.stringify(c.body.messages);
const isCheck = (c: MockCall) => asked(c).includes("Check whether a worker's result");

/**
 * A free account whose answer fails the check and a paid, stronger one whose answer passes. Each also
 * checks the other's work, and passes only the strong account's answer.
 */
async function cheapAndStrong(strongAnswer = 'draft B, due Friday', cheapAnswer = 'draft A') {
  const verdict = (c: MockCall) => chatReply(asked(c).includes('due Friday') ? 'PASS\nIt names the deadline.' : 'FAIL\nIt never names the deadline.');
  const cheap = await mockProvider((c) => ({ json: isCheck(c) ? verdict(c) : chatReply(cheapAnswer) }));
  const strong = await mockProvider((c) => ({ json: isCheck(c) ? verdict(c) : chatReply(strongAnswer) }));
  cleanups.push(cheap.close, strong.close);
  writeConfig([
    account({ id: 'cheap', baseUrl: cheap.url, local: true, models: [makeModel('small', { skills: skills(8) })] }),
    account({ id: 'strong', baseUrl: strong.url, apiKey: 'secret', models: [{ ...makeModel('big', { skills: skills(9) }), inputPrice: 3, outputPrice: 15 }] }),
  ]);
  setSecret('strong', 'sk-test-123456789012345');
  return { cheap, strong };
}

describe('what a checker is sent', () => {
  it('hides a private key in a long result even when the cut falls inside it', async () => {
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7'.repeat(20);
    const answer = `${'x'.repeat(19_500)}\n-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
    const worker = await mockProvider((c) => ({ json: isCheck(c) ? chatReply('PASS\nfine') : chatReply(answer) }));
    // the check prompt is long, so the checker reports reading all of it
    const checker = await mockProvider((c) => ({ json: isCheck(c) ? chatReply('PASS\nfine', { prompt_tokens: 8000, completion_tokens: 5 }) : chatReply('other') }));
    cleanups.push(worker.close, checker.close);
    writeConfig([
      account({ id: 'w', baseUrl: worker.url, local: true, priority: 0, models: [makeModel('m1', { skills: skills(8) })] }),
      account({ id: 'c', baseUrl: checker.url, local: true, priority: 1, models: [makeModel('m2', { skills: skills(8) })] }),
    ]);
    const engine = new Engine();
    const [job] = engine.dispatch([task({ escalate: undefined, use: 'w' })]);
    const [done] = await engine.wait([job!.id], 15);
    expect(done!.check).toMatchObject({ status: 'pass' });
    const sent = checker.calls.filter(isCheck).map(asked).join('\n');
    expect(sent).toContain("Check whether a worker's result");
    expect(sent).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEF');
  });
});

describe('cheap first, then a stronger model', () => {
  it('ranks the first attempt as the cheap route does', () => {
    const paid = account({ id: 'paid', models: [{ ...makeModel('big', { skills: skills(9) }), inputPrice: 3, outputPrice: 15 }] });
    const free = account({ id: 'free', models: [makeModel('small', { skills: skills(6) })] });
    const ctx: RouteContext = { config: { version: 1, accounts: [paid, free], settings: { ...defaultSettings } }, health: {}, usage: {}, running: {}, stats: {} };
    const scores = (t: TaskSpec) => route(t, ctx).candidates.map((c) => [c.accountId, c.score.toFixed(6)]);
    expect(scores(task())).toEqual(scores(task({ escalate: undefined, route: 'cheap' })));
    expect(scores(task())[0]![0]).toBe('free');
  });

  it('sends a task whose check fails to the strongest model once, with the reason', async () => {
    const { strong } = await cheapAndStrong();
    const engine = new Engine();
    const [first] = engine.dispatch([task()]);
    // waiting for the first job also waits for the attempt that replaced it
    const [done] = await engine.wait([first!.id], 20);
    expect(done!.accountId).toBe('cheap');
    expect(done!.check).toMatchObject({ status: 'fail', note: 'It never names the deadline.' });
    const second = engine.getJob(done!.escalatedTo!)!;
    expect(second).toMatchObject({ status: 'done', accountId: 'strong', escalatedFrom: first!.id });
    expect(second.check).toMatchObject({ status: 'pass' });
    expect(second.task.escalate).toBeUndefined();
    expect(second.task.route).toBe('deep');
    const prompt = strong.calls.filter((c) => !isCheck(c)).map(asked).join('\n');
    expect(prompt).toContain('summarise the email');
    expect(prompt).toContain('It never names the deadline.');
    // the worker sees why, not the failed answer, which would only anchor it to the same mistake
    expect(prompt).not.toContain('draft A');
    // a check is advice; only Claude's own verdict counts for the router's records
    expect(done!.verdict).toBeUndefined();
    // the stronger attempt already replaced it, so a retry would run the task a third time beside it
    const jobs = engine.listJobs(100).length;
    expect(engine.retry(first!.id, 'wrong deadline')).toBeUndefined();
    expect(engine.listJobs(100)).toHaveLength(jobs);
    const server = buildServer(engine);
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    cleanups.push(() => client.close());
    const rated: any = await client.callTool({ name: 'rate_result', arguments: { job_id: first!.id, accepted: false, note: 'wrong deadline', retry: true } });
    expect(rated.isError).toBe(true);
    expect(rated.content[0].text).toBe(`job ${first!.id} was already sent to a stronger model as ${second.id}; rate that job instead`);
    expect(engine.listJobs(100)).toHaveLength(jobs);
  }, 30_000);

  it('escalates a failed check that another process settled first', async () => {
    await cheapAndStrong();
    const engine = new Engine();
    const [first] = engine.dispatch([task()]);
    const file = path.join(files.jobs(), `${first!.id}.json`);
    const real = fs.readFileSync;
    let settled = false;
    // get_results in another Claude window reads the finished check before this process does, and saves the FAIL
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) => {
      if (!settled && String(p) === file) {
        const j = JSON.parse(real(file, 'utf8'));
        let c: any;
        try {
          c = j.check?.jobId && JSON.parse(real(path.join(files.jobs(), `${j.check.jobId}.json`), 'utf8'));
        } catch {
          c = undefined;
        }
        if (j.check?.status === 'pending' && c?.status === 'done') {
          settled = true;
          j.check = { status: 'fail', note: 'It never names the deadline.', jobId: c.id, by: `${c.accountId}/${c.model}` };
          fs.writeFileSync(file, JSON.stringify(j));
        }
      }
      return real(p as never, o as never);
    }) as typeof fs.readFileSync);
    cleanups.push(() => vi.restoreAllMocks());
    const [done] = await engine.wait([first!.id], 20);
    expect(settled).toBe(true);
    expect(done!.check).toMatchObject({ status: 'fail' });
    expect(done!.escalatedTo).toBeDefined();
    expect(engine.getJob(done!.escalatedTo!)).toMatchObject({ status: 'done', accountId: 'strong' });
  }, 30_000);

  it('does not escalate a job that Claude has rated', async () => {
    await cheapAndStrong('draft B, due Friday', 'draft A, due Friday');
    const engine = new Engine();
    const [first] = engine.dispatch([task()]);
    const [done] = await engine.wait([first!.id], 20);
    expect(done!.check).toMatchObject({ status: 'pass' });
    // Claude rated it; then a check FAIL turns up for it, as one saved by another process would
    engine.verdict(first!.id, true);
    engine.getJob(first!.id)!.check = { ...done!.check!, status: 'fail' };
    // any later save of the finished check job, such as a rating of the check itself, settles the check again
    engine.verdict(done!.check!.jobId!, true);
    expect(engine.getJob(first!.id)!.escalatedTo).toBeUndefined();
  }, 30_000);

  it('does not escalate a result that passes its check', async () => {
    const { strong } = await cheapAndStrong(undefined, 'draft A, due Friday');
    const engine = new Engine();
    const [first] = engine.dispatch([task()]);
    const [done] = await engine.wait([first!.id], 20);
    expect(done).toMatchObject({ accountId: 'cheap', check: { status: 'pass' } });
    expect(done!.escalatedTo).toBeUndefined();
    // the strong account only checked; it was never asked to do the task
    expect(strong.calls.every(isCheck)).toBe(true);
  }, 30_000);

  it('escalates only once, even when the stronger answer fails too', async () => {
    await cheapAndStrong('draft C');
    const engine = new Engine();
    const [first] = engine.dispatch([task()]);
    const [done] = await engine.wait([first!.id], 20);
    const second = engine.getJob(done!.escalatedTo!)!;
    expect(second.check).toMatchObject({ status: 'fail' });
    expect(second.escalatedTo).toBeUndefined();
    expect(engine.listJobs(50).filter((j) => !j.checkOf)).toHaveLength(2);
  }, 30_000);

  it('does not escalate when the check could not decide', async () => {
    const cheap = await mockProvider((c) => ({ json: chatReply(isCheck(c) ? 'Hard to say.' : 'draft A') }));
    const strong = await mockProvider((c) => ({ json: chatReply(isCheck(c) ? 'Hard to say.' : 'draft B') }));
    cleanups.push(cheap.close, strong.close);
    writeConfig([
      account({ id: 'cheap', baseUrl: cheap.url, local: true, models: [makeModel('small', { skills: skills(8) })] }),
      account({ id: 'strong', baseUrl: strong.url, apiKey: 'secret', models: [{ ...makeModel('big', { skills: skills(9) }), inputPrice: 3, outputPrice: 15 }] }),
    ]);
    setSecret('strong', 'sk-test-123456789012345');
    const engine = new Engine();
    const [first] = engine.dispatch([task()]);
    const [done] = await engine.wait([first!.id], 20);
    expect(done!.check).toMatchObject({ status: 'unclear' });
    expect(done!.escalatedTo).toBeUndefined();
  }, 30_000);

  it('shows the escalation in get_results on both jobs', async () => {
    await cheapAndStrong();
    const engine = new Engine();
    const [first] = engine.dispatch([task()]);
    const [done] = await engine.wait([first!.id], 20);
    const view = jobView(done!, false, engine);
    expect(view.escalated_to).toBe(done!.escalatedTo);
    const second = jobView(engine.getJob(done!.escalatedTo!)!, false, engine);
    expect(second.escalated_from).toBe(first!.id);
  }, 30_000);

  it('needs something that can fail: a check, or a test for a code task', () => {
    writeConfig([account({ id: 'a' })]);
    const engine = new Engine();
    expect(() => engine.dispatch([task({ check: undefined })])).toThrow(/escalate.*needs "check"/);
    expect(() => engine.dispatch([task({ copies: 2 })])).toThrow(/escalate/);
    expect(() => engine.dispatch([task({ use: 'a' })])).toThrow(/escalate/);
    expect(() => engine.dispatch([task({ route: 'deep' })])).toThrow(/escalate/);
  });
});

describe('a code task whose test fails', () => {
  /** A fake codex that writes "good" into hello.txt only when told an earlier attempt did not pass. */
  function fakeCodex(): void {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-escalate-'));
    const script = path.join(bin, 'fake-codex.js');
    fs.writeFileSync(script, `const fs=require('fs'),path=require('path');const args=process.argv.slice(2);let stdin='';
process.stdin.on('data',d=>stdin+=d);process.stdin.on('end',()=>{
  const cwd=args[args.indexOf('-C')+1];
  fs.writeFileSync(path.join(cwd,'hello.txt'),stdin.includes('An earlier attempt did not pass')?'good':'bad');
  fs.writeFileSync(args[args.indexOf('-o')+1],'done');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
});`);
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
    else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = bin + path.delimiter + oldPath;
    cleanups.push(() => {
      process.env.PATH = oldPath;
      fs.rmSync(bin, { recursive: true, force: true });
    });
  }

  function repo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-escalate-'));
    const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
    g('init', '-q');
    fs.writeFileSync(path.join(dir, 'README.md'), 'r');
    g('add', '-A');
    g('commit', '-q', '-m', 'init');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it('runs the task again on another model, which is told how the test failed', async () => {
    fakeCodex();
    const models = [makeModel('small', { skills: skills(6) }), makeModel('big', { skills: skills(9) })];
    writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models, profileDir: path.join(home, 'profiles', 'cx') }) as Account]);
    const engine = new Engine();
    const test = [process.execPath, '-e', "const t=require('fs').readFileSync('hello.txt','utf8');if(t!=='good'){console.log('hello.txt says '+t);process.exit(3)}"];
    const [first] = engine.dispatch([{ title: 'hello', type: 'code', prompt: 'write hello.txt', repo: repo(), test, escalate: true }]);
    const [done] = await engine.wait([first!.id], 60);
    expect(done!.verify!.test).toMatchObject({ status: 'failed', exitCode: 3 });
    const second = engine.getJob(done!.escalatedTo!)!;
    expect(second.verify!.test).toMatchObject({ status: 'passed' });
    expect(second.model).not.toBe(done!.model);
    expect(second.task.prompt).toMatch(/An earlier attempt did not pass[\s\S]*exit code 3[\s\S]*hello\.txt says bad/);
    expect(second.task.prompt).toMatch(/<<<(TEST-[0-9a-f]{12})\n[\s\S]*hello\.txt says bad\s*\1>>>/);
  }, 90_000);
});
