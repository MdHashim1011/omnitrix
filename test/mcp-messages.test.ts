import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { account, tempHome, writeConfig } from './helpers.js';
import { files, writeJson } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';

async function connect() {
  const engine = new Engine();
  const server = buildServer(engine);
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(one), client.connect(two)]);
  return { engine, client };
}

function seed(id: string, over: Record<string, unknown> = {}) {
  fs.mkdirSync(files.jobs(), { recursive: true });
  writeJson(path.join(files.jobs(), `${id}.json`), {
    id, status: 'done', createdAt: Date.now(), updatedAt: Date.now(), attempts: [], accountId: 'a', model: 'm', preview: 'done',
    task: { title: 'draft', type: 'writing', prompt: 'p' },
    ...over,
  });
}

/** Another process that is still running: its pid exists and its heartbeat is fresh. */
function liveOwner(): string {
  const owner = `${process.pid}.elsewher`;
  fs.mkdirSync(files.owners(), { recursive: true });
  fs.writeFileSync(path.join(files.owners(), owner), '');
  return owner;
}

const call = async (client: Client, name: string, args: Record<string, unknown>) => {
  const res: any = await client.callTool({ name, arguments: args });
  return { isError: !!res.isError, text: res.content.map((c: any) => c.text).join('\n') as string };
};

describe('rate_result on a check job', () => {
  it('is refused and names the job that was checked, without counting for the router', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jchecked001');
    seed('jcheckjob01', { checkOf: 'jchecked001', task: { title: 'check', type: 'review', prompt: 'p' } });
    const { client } = await connect();
    const res = await call(client, 'rate_result', { job_id: 'jcheckjob01', accepted: false });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/check of job jchecked001; rate job jchecked001 instead/);
    expect(fs.existsSync(files.stats())).toBe(false);
    const saved = JSON.parse(fs.readFileSync(path.join(files.jobs(), 'jcheckjob01.json'), 'utf8'));
    expect(saved.verdict).toBeUndefined();
    await client.close();
  });

  it('is not among the results get_results asks to rate', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jchecked003');
    seed('jcheckjob03', { checkOf: 'jchecked003' });
    const { client } = await connect();
    const both: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jchecked003', 'jcheckjob03'], wait_seconds: 0 } });
    expect(both.structuredContent.next).toMatch(/checked this result, rate it/);
    const only: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jcheckjob03'], wait_seconds: 0 } });
    expect(only.structuredContent.next).toBeUndefined();
    await client.close();
  });

  it('still rates the checked job itself', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jchecked002');
    const { client } = await connect();
    const res = await call(client, 'rate_result', { job_id: 'jchecked002', accepted: true });
    expect(res.isError).toBe(false);
    expect(fs.existsSync(files.stats())).toBe(true);
    await client.close();
  });
});

describe('error messages name what is wrong', () => {
  it('rate_result: an unknown id, an unfinished job and a failed job', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jrunning001', { status: 'running', owner: liveOwner(), pid: process.pid });
    seed('jfailed0001', { status: 'failed', error: 'boom' });
    const { client } = await connect();
    expect((await call(client, 'rate_result', { job_id: 'jnosuchjob1', accepted: true })).text).toBe('no job with id jnosuchjob1');
    expect((await call(client, 'rate_result', { job_id: 'jrunning001', accepted: true })).text).toMatch(/^job jrunning001 has not finished yet \(it is running\)/);
    expect((await call(client, 'rate_result', { job_id: 'jfailed0001', accepted: false })).text).toMatch(/^job jfailed0001 ended as failed, so it has no result to rate/);
    await client.close();
  });

  it('cancel_job: an unknown id, and a finished job with nothing left to stop', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jdone000001');
    const { client } = await connect();
    const unknown = await call(client, 'cancel_job', { job_id: 'jnosuchjob2' });
    expect(unknown).toEqual({ isError: true, text: 'no job with id jnosuchjob2' });
    const done = await call(client, 'cancel_job', { job_id: 'jdone000001' });
    expect(done.isError).toBe(true);
    expect(done.text).toMatch(/^job jdone000001 has already finished \(done\), and no test or check of it is running/);
    await client.close();
  });

  it('cancel_job: says the request could not be saved when the note cannot be written', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jelsewhere1', { status: 'running', owner: liveOwner(), pid: process.pid });
    seed('jtesting001', { owner: liveOwner(), pid: process.pid, verify: { files: [], test: { command: 'npm test', status: 'running', runner: liveOwner() } } });
    seed('jcheapone01', { escalatedTo: 'jelsewhere1' });
    seed('jchecker001', { status: 'running', owner: liveOwner(), pid: process.pid, checkOf: 'jchecked001' });
    seed('jchecked001', { owner: liveOwner(), pid: process.pid, check: { status: 'pending', jobId: 'jchecker001' } });
    const { client } = await connect();
    const write = fs.writeFileSync;
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(file).endsWith('.cancel')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return (write as (...a: unknown[]) => void)(file, ...rest);
    }) as typeof fs.writeFileSync);
    try {
      const res = await call(client, 'cancel_job', { job_id: 'jelsewhere1' });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/^the cancel request for job jelsewhere1 could not be saved, so it has not been stopped; try again/);
      expect((await call(client, 'cancel_job', { job_id: 'jtesting001' })).text).toMatch(/^the cancel request for job jtesting001 could not be saved/);
      expect((await call(client, 'cancel_job', { job_id: 'jcheapone01' })).text).toMatch(/^the cancel request for job jelsewhere1, the stronger attempt of job jcheapone01, could not be saved/);
      expect((await call(client, 'cancel_job', { job_id: 'jchecked001' })).text).toMatch(/^the cancel request for job jchecked001 could not be saved, so it has not been stopped; try again/);
    } finally {
      spy.mockRestore();
    }
    await client.close();
  });

  it('read_output: an unknown id, an unfinished job, a failed job and an output no longer saved', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jqueued0001', { status: 'queued', owner: liveOwner(), pid: process.pid });
    seed('jfailed0002', { status: 'failed', error: 'boom' });
    seed('jgoneout001', { outputFile: 'jgoneout001.md' });
    const { client } = await connect();
    expect((await call(client, 'read_output', { job_id: 'jnosuchjob3' })).text).toBe('no job with id jnosuchjob3');
    expect((await call(client, 'read_output', { job_id: 'jqueued0001' })).text).toMatch(/^job jqueued0001 has not finished yet \(it is queued\)/);
    expect((await call(client, 'read_output', { job_id: 'jfailed0002' })).text).toMatch(/^job jfailed0002 ended as failed, so it has no output/);
    expect((await call(client, 'read_output', { job_id: 'jgoneout001' })).text).toMatch(/^the output of job jgoneout001 is no longer saved; get_results shows its preview/);
    await client.close();
  });
});
