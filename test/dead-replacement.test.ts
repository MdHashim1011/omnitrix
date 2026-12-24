import fs from 'node:fs';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { loadStats } from '../src/stats.js';
import { files } from '../src/store.js';
import type { Job, TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig, type MockCall } from './helpers.js';

// A retry or a stronger attempt that failed left nobody to rate: the first job named it, and it had no result.

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const skills = (n: number) => ({ coding: n, reasoning: n, writing: n, longContext: n, speed: 5, vision: 0 });
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 'draft', type: 'writing', prompt: 'write it', ...over });
const refuse = { status: 400, json: { error: { message: 'bad request' } } };
const file = (id: string) => path.join(files.jobs(), `${id}.json`);
const onDisk = (id: string): Job => JSON.parse(fs.readFileSync(file(id), 'utf8'));
const rejections = () => Math.round(Object.values(loadStats()).reduce((n, c) => n + c.bad, 0));

type Reply = (c: MockCall, n: number) => { status?: number; json: unknown };
/** One account for each reply, the strongest first. */
async function pool(...replies: Reply[]) {
  const made = await Promise.all(replies.map((r) => mockProvider(r)));
  cleanups.push(...made.map((p) => p.close));
  writeConfig(made.map((p, i) => account({ id: `a${i}`, baseUrl: p.url, local: true, models: [makeModel(`m${i}`, { skills: skills(9 - i / 10) })] })));
  const engine = new Engine();
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([buildServer(engine).connect(one), client.connect(two)]);
  cleanups.push(() => client.close());
  const rate = async (id: string) => {
    const r: any = await client.callTool({ name: 'rate_result', arguments: { job_id: id, accepted: false, note: 'wrong', retry: true, wait: true } });
    return { text: r.content[0].text as string, isError: !!r.isError };
  };
  return { made, engine, rate };
}
const answer = (text: string): Reply => () => ({ json: chatReply(text) });
const refused: Reply = () => refuse;

describe('a job whose retry failed', () => {
  it('can be retried again, on a model that has not refused the task, and its verdict counts once', async () => {
    const { engine, rate, made } = await pool(answer('bad'), refused, refused, answer('good'));
    const [job] = engine.dispatch([task()]);
    await engine.wait([job!.id], 10);
    await rate(job!.id);
    const first = engine.getJob(job!.id)!.retriedAs!;
    expect(engine.getJob(first)!.status).toBe('failed');
    const dead = await rate(first);
    expect(dead).toMatchObject({ isError: true });
    expect(dead.text).toContain(`call rate_result for job ${job!.id} with accepted false, retry true`);
    await rate(job!.id);
    engine.verdict(job!.id, false, 'still wrong');
    const last = await rate(job!.id);
    expect(last.isError).toBe(false);
    const again = engine.getJob(job!.id)!.retriedAs!;
    expect(engine.getJob(again)).toMatchObject({ status: 'done', accountId: 'a3', retryOf: job!.id });
    expect(made.map((p) => p.calls.length)).toEqual([1, 1, 1, 1]);
    expect(rejections()).toBe(1);
    // the new one has an answer, so now it stands for the job
    expect((await rate(job!.id)).text).toBe(`job ${job!.id} was already retried as ${again}; rate that job instead`);
    // and the failed one no longer points back at the first
    expect((await rate(first)).text).not.toContain('call rate_result');
  }, 30_000);

  it('asks the only other model again, although it refused before', async () => {
    const { engine, rate } = await pool(answer('bad'), (_c, n) => (n === 1 ? refuse : { json: chatReply('good') }));
    const [job] = engine.dispatch([task()]);
    await engine.wait([job!.id], 10);
    await rate(job!.id);
    await rate(job!.id);
    expect(engine.getJob(engine.getJob(job!.id)!.retriedAs!)).toMatchObject({ status: 'done', accountId: 'a1' });
  }, 30_000);

  it('can be retried after a cancelled retry, but not beside one that still runs', async () => {
    let hold = true;
    const { engine } = await pool(answer('bad'), () => ({ json: chatReply('late'), delayMs: hold ? 4000 : 0 }));
    const [job] = engine.dispatch([task()]);
    await engine.wait([job!.id], 10);
    const first = engine.retry(job!.id, 'wrong')!;
    expect(engine.retry(job!.id, 'wrong')).toBeUndefined();
    engine.cancel(first.id);
    await engine.wait([first.id], 10);
    expect(engine.getJob(first.id)!.status).toBe('cancelled');
    hold = false;
    expect(engine.retry(job!.id, 'wrong')).toBeDefined();
  }, 30_000);
});

describe('a job whose stronger attempt failed', () => {
  it('can be sent again', async () => {
    const { engine, rate } = await pool(refused, answer('no json'), answer('{"a":1}'));
    // the cheap route may start on any of them, so the first attempt is placed
    const [job] = engine.dispatch([task({ escalate: true, outputSchema: { type: 'object' }, avoid: ['a0', 'a2'] })]);
    job!.task.avoid = [];
    await engine.wait([job!.id], 10);
    const stronger = engine.getJob(job!.id)!.escalatedTo!;
    expect(engine.getJob(stronger)).toMatchObject({ status: 'failed', attempts: [{ accountId: 'a0' }] });
    const r = await rate(job!.id);
    expect(r.isError).toBe(false);
    expect(engine.getJob(engine.getJob(job!.id)!.retriedAs!)).toMatchObject({ status: 'done', accountId: 'a2', retryOf: job!.id });
  }, 30_000);
});

describe('two servers on one folder', () => {
  /** A job whose retry failed here, while another server has sent the task again as `other`. */
  async function sentAgainElsewhere(status: 'done' | 'failed') {
    const { engine } = await pool(answer('bad'), (_c, n) => (n === 1 ? refuse : { json: chatReply('good') }));
    const [job] = engine.dispatch([task()]);
    await engine.wait([job!.id], 10);
    const dead = engine.retry(job!.id, 'wrong')!;
    await engine.wait([dead.id], 10);
    const other = 'jother0001';
    fs.writeFileSync(file(other), JSON.stringify({ ...onDisk(dead.id), id: other, status, owner: '1.gone', pid: 999_999 }));
    fs.writeFileSync(file(job!.id), JSON.stringify({ ...onDisk(job!.id), retriedAs: other }));
    return { engine, id: job!.id, dead: dead.id, other };
  }

  it('take in the second retry of the other, and none writes an older one over it', async () => {
    const { engine, id, other } = await sentAgainElsewhere('done');
    const jobs = engine.listJobs(50).length;
    expect(engine.retry(id, 'wrong')).toBeUndefined();
    expect(engine.listJobs(50)).toHaveLength(jobs);
    engine.verdict(id, true);
    expect(onDisk(id)).toMatchObject({ retriedAs: other, verdict: 'accepted' });
  }, 30_000);

  it('keep a new retry when the file still names one that failed', async () => {
    const { engine, id, other } = await sentAgainElsewhere('failed');
    const again = engine.retry(id, 'wrong')!;
    expect(again).toBeDefined();
    expect(onDisk(id).retriedAs).toBe(again.id);
    // a server that was slow to save puts the failed one back
    fs.writeFileSync(file(id), JSON.stringify({ ...onDisk(id), retriedAs: other }));
    expect(engine.getJob(id)!.retriedAs).toBe(again.id);
    expect(engine.retry(id, 'wrong')).toBeUndefined();
  }, 30_000);
});
