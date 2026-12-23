import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPrompt, Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import type { TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// In a trial, 25,000 characters of finished text went through Claude's context only to be saved in a file. With
// to_file the answer names the file that omnitrix keeps, and Claude copies that.

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const TEXT = `# Reference\n\n${'One line of the reference.\n'.repeat(1000)}`;

async function connect(reply: (n: number) => string = () => TEXT) {
  const p = await mockProvider((_call, n) => ({ json: chatReply(reply(n)) }));
  cleanups.push(p.close);
  writeConfig([account({ id: 'a', baseUrl: p.url, local: true }), account({ id: 'b', baseUrl: p.url, local: true, models: [makeModel('other-model')] })]);
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([buildServer(new Engine()).connect(one), client.connect(two)]);
  cleanups.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown>): Promise<any> => client.callTool({ name, arguments: args });
  return { p, call };
}
const task = { title: 'reference', type: 'writing', prompt: 'Write the reference.' };

describe('a task with to_file', () => {
  it('answers with a preview, the size and the file that holds the whole text', async () => {
    const { call } = await connect();
    const res = await call('dispatch', { wait: true, tasks: [{ ...task, to_file: true }] });
    const job = res.structuredContent.results.jobs[0];
    expect(job.result).toBe(TEXT.slice(0, 1500));
    expect(job.truncated).toContain(`${TEXT.length} characters in total`);
    // a hint to read the rest would bring back what the option is there to avoid
    expect(job.truncated).not.toContain('for the rest');
    expect(path.isAbsolute(job.file)).toBe(true);
    expect(job.file).not.toContain('\\');
    expect(fs.readFileSync(job.file, 'utf8')).toBe(TEXT);
    expect(JSON.stringify(res.structuredContent).length).toBeLessThan(3000);
    expect(res.content[0].text).toContain(job.file);
  });

  it('leaves the room for whole results to the other jobs, and the other jobs as they were', async () => {
    const { call } = await connect();
    const res = await call('dispatch', { wait: true, tasks: [{ ...task, to_file: true }, task] });
    const [filed, plain] = res.structuredContent.results.jobs;
    expect(filed.result).toHaveLength(1500);
    expect(plain.result).toBe(TEXT);
    expect(plain).not.toHaveProperty('file');
  });

  it('gives a short answer whole, and any answer whole when asked with full', async () => {
    const { call } = await connect((n) => (n === 1 ? 'Short.' : TEXT));
    const short = (await call('dispatch', { wait: true, tasks: [{ ...task, to_file: true }] })).structuredContent.results.jobs[0];
    expect(short.result).toBe('Short.');
    expect(short.truncated).toBeUndefined();
    expect(fs.readFileSync(short.file, 'utf8')).toBe('Short.');
    const sent = (await call('dispatch', { wait: true, tasks: [{ ...task, to_file: true }] })).structuredContent;
    const full = (await call('get_results', { job_ids: sent.job_ids, full: true })).structuredContent.jobs[0];
    expect(full.result).toBe(TEXT);
  });

  it('names no file once the text is no longer saved', async () => {
    const { call } = await connect();
    const [id] = (await call('dispatch', { wait: true, tasks: [{ ...task, to_file: true }] })).structuredContent.job_ids;
    fs.rmSync(path.join(files.outputs(), `${id}.md`));
    const job = (await call('get_results', { job_ids: [id] })).structuredContent.jobs[0];
    expect(job).not.toHaveProperty('file');
    expect(job.result).toBe(TEXT.slice(0, 1500));
    expect(job.truncated).not.toContain('"file"');
  });

  it('keeps the option for a retry, which has a file of its own', async () => {
    const { call } = await connect((n) => (n === 1 ? TEXT : `${TEXT}Better.`));
    const first = (await call('dispatch', { wait: true, tasks: [{ ...task, to_file: true }] })).structuredContent.results.jobs[0];
    const again = await call('rate_result', { job_id: first.job_id, accepted: false, note: 'too thin', retry: true, wait: true });
    expect(again.content[0].text.length).toBeLessThan(4000);
    const id = /retry: (j\w+)/.exec(again.content[0].text)![1];
    const second = (await call('get_results', { job_ids: [id] })).structuredContent.jobs[0];
    expect(second.file).not.toBe(first.file);
    expect(fs.readFileSync(second.file, 'utf8')).toBe(`${TEXT}Better.`);
    expect(fs.readFileSync(first.file, 'utf8')).toBe(TEXT);
  });

  it('keeps the option for the stronger attempt of an escalation', async () => {
    const body = TEXT.slice(0, 8000);
    // the first text, a check that fails it, the text of the stronger model and a check that passes it
    const { call } = await connect((n) => ['Thin.', 'FAIL\ntoo thin', body, 'PASS\nfine'][n - 1]!);
    const res = await call('dispatch', { wait: true, tasks: [{ ...task, to_file: true, escalate: true, check: true, acceptance: 'complete' }] });
    const [cheap, strong] = res.structuredContent.results.jobs;
    expect(cheap.escalated_to).toBe(strong.job_id);
    expect(strong.check.status).toBe('pass');
    expect(fs.readFileSync(strong.file, 'utf8')).toBe(body);
    expect(JSON.stringify(res.structuredContent).length).toBeLessThan(5000);
  });

  it('tells the worker that its answer becomes the file, and only then', () => {
    const spec = task as TaskSpec;
    expect(buildPrompt({ ...spec, toFile: true }, account({ id: 'a' }), undefined)).toMatch(/saved as a file exactly as you write it/);
    expect(buildPrompt(spec, account({ id: 'a' }), undefined)).not.toMatch(/saved as a file/);
  });

  it('is refused for a code task, whose work is on a branch', async () => {
    const { call, p } = await connect();
    const res = await call('dispatch', { tasks: [{ ...task, type: 'code', repo: process.cwd(), to_file: true }] });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('to_file');
    const preview = await call('route_preview', { tasks: [{ ...task, type: 'code', repo: process.cwd(), to_file: true }] });
    expect(preview.content[0].text).toContain('dispatch would refuse it');
    expect(p.calls).toHaveLength(0);
  });

  it('is refused together with output_schema, whose answer may hold more than the JSON', async () => {
    const { call, p } = await connect();
    const res = await call('dispatch', { tasks: [{ ...task, to_file: true, output_schema: { type: 'object' } }] });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/to_file and output_schema cannot be combined/);
    expect(p.calls).toHaveLength(0);
  });
});
