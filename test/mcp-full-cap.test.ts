import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { account, tempHome, writeConfig } from './helpers.js';
import { files, writeJson } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { buildServer, FULL_BUDGET, FULL_CAP } from '../src/mcp.js';

async function connect() {
  const engine = new Engine();
  const server = buildServer(engine);
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(one), client.connect(two)]);
  return { engine, client };
}

/** A finished job with this output saved in full. */
function seed(id: string, output: string, over: Record<string, unknown> = {}) {
  fs.mkdirSync(files.jobs(), { recursive: true });
  fs.mkdirSync(files.outputs(), { recursive: true });
  fs.writeFileSync(path.join(files.outputs(), `${id}.md`), output);
  writeJson(path.join(files.jobs(), `${id}.json`), {
    id, status: 'done', createdAt: Date.now(), updatedAt: Date.now(), attempts: [], accountId: 'a', model: 'm',
    preview: output.slice(0, 1500), outputChars: output.length, outputFile: `${id}.md`,
    task: { title: 'draft', type: 'writing', prompt: 'p' },
    ...over,
  });
}

describe('get_results with full true', () => {
  it('returns a short output whole', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jfullshort1', 'x'.repeat(5000));
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfullshort1'], wait_seconds: 0, full: true } });
    expect(res.structuredContent.jobs[0].result).toHaveLength(5000);
    expect(res.structuredContent.jobs[0].truncated).toBeUndefined();
    await client.close();
  });

  it('cuts a long output at the page size of read_output and says where to go on', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jfulllong01', 'y'.repeat(100_000));
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfulllong01'], wait_seconds: 0, full: true } });
    const job = res.structuredContent.jobs[0];
    expect(job.result).toHaveLength(FULL_CAP);
    expect(job.truncated).toMatch(new RegExp(`100000 characters in total.*read_output with offset ${FULL_CAP}`));
    await client.close();
  });

  it('does not cut a character in two', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const emoji = String.fromCodePoint(0x1f600);
    seed('jfullemoji1', 'z'.repeat(FULL_CAP - 1) + emoji + 'z'.repeat(100));
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfullemoji1'], wait_seconds: 0, full: true } });
    const job = res.structuredContent.jobs[0];
    expect(job.result).toHaveLength(FULL_CAP - 1);
    expect(job.truncated).toMatch(new RegExp(`offset ${FULL_CAP - 1} `));
    await client.close();
  });

  it('keeps the whole call within its budget, keeping a share for each later job', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    expect(FULL_BUDGET).toBe(2.5 * FULL_CAP);
    const ids = Array.from({ length: 5 }, (_, i) => `jfullmany0${i}`);
    for (const id of ids) seed(id, 'w'.repeat(50_000));
    seed('jfullsmall1', 's'.repeat(800));
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: [...ids, 'jfullsmall1'], wait_seconds: 0, full: true } });
    const jobs = res.structuredContent.jobs;
    expect(jobs.map((j: any) => j.result.length)).toEqual([FULL_CAP, FULL_CAP, 14_000, 2000, 2000, 800]);
    expect(jobs[2].truncated).toBe('50000 characters in total; this is the first 14000 characters; call read_output with offset 14000 and length 36000 for the rest');
    expect(jobs[3].truncated).toBe('50000 characters in total; this is the first 2000 characters; call read_output with offset 2000 and length 40000 for the rest');
    // an output within its share needs no note, even when others used the rest of the room
    expect(jobs[5].truncated).toBeUndefined();
    expect(res.content[0].text).toContain(jobs[2].truncated);
    expect(res.content[0].text.length).toBeLessThan(2 * FULL_BUDGET + 10_000);
    await client.close();
  });

  it('does not send a structured value larger than one page', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const value = { items: Array.from({ length: 2300 }, (_, i) => `item number ${i}`) };
    const answer = JSON.stringify(value);
    expect(answer.length).toBeGreaterThan(FULL_CAP);
    // the room left after the job's own output would still hold it, so only the page limit refuses it
    expect(answer.length).toBeLessThan(FULL_BUDGET - FULL_CAP);
    seed('jfullschem1', answer, { task: { title: 'list', type: 'writing', prompt: 'p', outputSchema: { type: 'object' } }, structured: { status: 'valid' } });
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfullschem1'], wait_seconds: 0, full: true } });
    const s = res.structuredContent.jobs[0].structured;
    expect(s.value).toBeUndefined();
    expect(s.note).toMatch(/read_output/);
    await client.close();
  });

  it('refuses a structured value that would pass what is left of the room', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jfullroom01', 'r'.repeat(50_000));
    seed('jfullroom02', 'r'.repeat(50_000));
    const value = { items: Array.from({ length: 1500 }, (_, i) => `item number ${i}`) };
    const answer = JSON.stringify(value);
    expect(answer.length).toBeLessThan(FULL_CAP);
    expect(answer.length).toBeGreaterThan(FULL_BUDGET - 2 * FULL_CAP);
    seed('jfullroom03', answer, { task: { title: 'list', type: 'writing', prompt: 'p', outputSchema: { type: 'object' } }, structured: { status: 'valid' } });
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfullroom01', 'jfullroom02', 'jfullroom03'], wait_seconds: 0, full: true } });
    const s = res.structuredContent.jobs[2].structured;
    expect(s.value).toBeUndefined();
    expect(s.note).toMatch(/more than this answer can hold; call read_output/);
    await client.close();
  });

  it('counts the structured values it sends against the room', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const answer = JSON.stringify({ items: Array.from({ length: 1500 }, (_, i) => `item number ${i}`) });
    // a page of text, the first value and the text of the second leave no room for the second value
    expect(FULL_CAP + answer.length * 2).toBeLessThan(FULL_BUDGET);
    expect(FULL_CAP + answer.length * 3).toBeGreaterThan(FULL_BUDGET);
    const over = { task: { title: 'list', type: 'writing', prompt: 'p', outputSchema: { type: 'object' } }, structured: { status: 'valid' } };
    seed('jfullvalue0', 'r'.repeat(FULL_CAP));
    seed('jfullvalue1', answer, over);
    seed('jfullvalue2', answer, over);
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfullvalue0', 'jfullvalue1', 'jfullvalue2'], wait_seconds: 0, full: true } });
    const [, first, second] = res.structuredContent.jobs;
    expect(first.structured.value).toEqual(JSON.parse(answer));
    // the text is the same JSON, so it is left out and its room goes to the next job
    expect(first.result).toBeUndefined();
    expect(second.result).toBe(answer);
    expect(second.structured.value).toBeUndefined();
    await client.close();
  });

  it('gives the stronger attempt of an escalation the room before the cheap one', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jfullesc001', 'e'.repeat(50_000));
    seed('jfullesc002', 'e'.repeat(50_000));
    seed('jfullcheap1', 'c'.repeat(50_000), { escalatedTo: 'jfullstrong' });
    seed('jfullstrong', 'g'.repeat(50_000), { escalatedFrom: 'jfullcheap1' });
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfullesc001', 'jfullesc002', 'jfullcheap1'], wait_seconds: 0, full: true } });
    const named: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfullesc001', 'jfullesc002', 'jfullcheap1', 'jfullstrong'], wait_seconds: 0, full: true } });
    expect(named.structuredContent.jobs).toEqual(res.structuredContent.jobs);
    const jobs = res.structuredContent.jobs;
    expect(jobs.map((j: any) => j.job_id)).toEqual(['jfullesc001', 'jfullesc002', 'jfullcheap1', 'jfullstrong']);
    expect(jobs[3].result).toHaveLength(FULL_CAP);
    expect(jobs[2].result.length).toBeLessThan(FULL_CAP);
    await client.close();
  });

  it('sends a page of a long output when the previews are set longer than a page', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jfullwide01', 'v'.repeat(90_000), { preview: 'v'.repeat(60_000) });
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfullwide01'], wait_seconds: 0, full: true } });
    expect(res.structuredContent.jobs[0].result).toHaveLength(FULL_CAP);
    expect(res.structuredContent.jobs[0].truncated).toMatch(/this is the first 40000 characters/);
    await client.close();
  });

  it('stays within its limit for fifty jobs, whatever length the previews are set to', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const ids = Array.from({ length: 50 }, (_, i) => `jfullfifty${String(i).padStart(2, '0')}`);
    for (const id of ids) seed(id, 'u'.repeat(60_000), { preview: 'u'.repeat(50_000) });
    // half of the outputs are gone, so only their previews can be sent
    for (const id of ids.slice(25)) fs.rmSync(path.join(files.outputs(), `${id}.md`));
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ids, wait_seconds: 0, full: true } });
    const lengths = res.structuredContent.jobs.map((j: any) => j.result.length);
    expect(lengths.reduce((n: number, l: number) => n + l, 0)).toBeLessThanOrEqual(FULL_BUDGET);
    expect(Math.min(...lengths)).toBe(2000);
    expect(res.structuredContent.jobs[0].truncated).toMatch(/call read_output with offset 2000 and length \d+ for the rest/);
    expect(res.structuredContent.jobs[49].truncated).toMatch(/no longer saved; this is the start of the preview/);
    await client.close();
  });

  it('leaves room for every job when fifty escalated jobs bring their stronger attempts along', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const n = (i: number) => String(i).padStart(2, '0');
    const ids = Array.from({ length: 50 }, (_, i) => `jfullweak${n(i)}`);
    ids.forEach((id, i) => {
      seed(id, 't'.repeat(5000), { escalatedTo: `jfullbest${n(i)}` });
      seed(`jfullbest${n(i)}`, 't'.repeat(5000), { escalatedFrom: id });
    });
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ids, wait_seconds: 0, full: true } });
    const lengths = res.structuredContent.jobs.map((j: any) => j.result.length);
    expect(lengths).toEqual(Array(100).fill(FULL_BUDGET / 100));
    await client.close();
  });

  it('sends a nested value in no more text than was counted for it', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    let value: unknown = Array(15_000).fill(1);
    for (let i = 0; i < 100; i++) value = [value];
    seed('jfullnested', JSON.stringify(value), { task: { title: 'list', type: 'writing', prompt: 'p', outputSchema: { type: 'array' } }, structured: { status: 'valid' } });
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfullnested'], wait_seconds: 0, full: true } });
    expect(res.structuredContent.jobs[0].structured.value).toEqual(value);
    expect(res.content[0].text.length).toBeLessThan(FULL_BUDGET);
    await client.close();
  });

  it('still answers when the preview or the output length in one job record is damaged', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jfullharm01', 'h'.repeat(100), { preview: 5 });
    seed('jfullharm02', 'h'.repeat(100), { preview: null });
    seed('jfullharm03', 'h'.repeat(100), { preview: 'h'.repeat(50_000), outputChars: 'many' });
    seed('jfullharm04', 'h'.repeat(100));
    for (const n of [1, 2, 3]) fs.rmSync(path.join(files.outputs(), `jfullharm0${n}.md`));
    const { client } = await connect();
    const ids = [1, 2, 3, 4].map((n) => `jfullharm0${n}`);
    for (const full of [true, false]) {
      const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ids, wait_seconds: 0, full } });
      expect(res.isError).toBeFalsy();
      const jobs = res.structuredContent.jobs;
      expect(jobs[0].result).toBeUndefined();
      expect(jobs[1].result).toBeUndefined();
      expect(jobs[2].result).toHaveLength(full ? FULL_CAP : 50_000);
      if (full) expect(jobs[2].truncated).toMatch(/^50000 chars in total.*this is the start of the preview/);
      expect(jobs[3].result).toBe('h'.repeat(100));
    }
    await client.close();
  });

  it('sends the preview of a job whose output is no longer saved', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jfullgone01', 'q'.repeat(50_000));
    fs.rmSync(path.join(files.outputs(), 'jfullgone01.md'));
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfullgone01'], wait_seconds: 0, full: true } });
    expect(res.structuredContent.jobs[0].result).toHaveLength(1500);
    expect(res.structuredContent.jobs[0].truncated).toMatch(/no longer saved; this is the preview/);
    await client.close();
  });

  it('still sends a structured value that fits', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const value = { items: Array.from({ length: 200 }, (_, i) => `item number ${i}`) };
    seed('jfullschem2', JSON.stringify(value), { task: { title: 'list', type: 'writing', prompt: 'p', outputSchema: { type: 'object' } }, structured: { status: 'valid' } });
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jfullschem2'], wait_seconds: 0, full: true } });
    expect(res.structuredContent.jobs[0].structured.value).toEqual(value);
    await client.close();
  });
});
