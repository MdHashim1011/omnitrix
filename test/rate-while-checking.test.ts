import path from 'node:path';
import fs from 'node:fs';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { files, writeJson } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

beforeEach(() => {
  tempHome();
  writeConfig([account({ id: 'a' })]);
});

const owner = `${process.pid}.elsewher`;
/** A finished job whose check or test another live process still runs. */
function seed(id: string, over: Record<string, unknown> = {}) {
  fs.mkdirSync(files.owners(), { recursive: true });
  fs.writeFileSync(path.join(files.owners(), owner), '');
  const now = Date.now();
  writeJson(path.join(files.jobs(), `${id}.json`), {
    id, status: 'done', createdAt: now, updatedAt: now, attempts: [], accountId: 'a', model: 'm', owner, pid: process.pid, preview: 'text',
    task: { title: id, type: 'writing', prompt: 'p', acceptance: 'x', check: true, escalate: true }, ...over,
  });
}
const pendingCheck = { check: { status: 'pending' } };
const runningTest = { verify: { files: [], test: { command: 'npm test', status: 'running', runner: owner } } };

async function call(name: string, args: Record<string, unknown>): Promise<any> {
  const server = buildServer(new Engine());
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(one), client.connect(two)]);
  const r = await client.callTool({ name, arguments: args });
  await client.close();
  return r;
}

describe('a result whose check or test still runs', () => {
  it.each([['check', pendingCheck], ['test', runningTest]])('is not up for rating while the %s runs', async (_what, over) => {
    seed('jwaiting001', over);
    const r = await call('get_results', { job_ids: ['jwaiting001'], wait_seconds: 0 });
    expect(r.structuredContent.pending).toBe(1);
    expect(r.structuredContent.next).not.toMatch(/rate_result/);
    // another job of the same call that is complete is still asked for, and only that one
    seed('jcomplete01', { check: { status: 'pass' } });
    const both = await call('get_results', { job_ids: ['jwaiting001', 'jcomplete01'], wait_seconds: 0 });
    expect(both.structuredContent.next).toMatch(/When you have checked this result, rate it with rate_result/);
  });

  it.each([['check', pendingCheck], ['test', runningTest]])('says that an early verdict stops the stronger attempt, for a %s', async (what, over) => {
    seed('jwaiting002', over);
    const yes = await call('rate_result', { job_id: 'jwaiting002', accepted: true });
    expect(yes.content[0].text).toMatch(new RegExp(`accepted for writing\\. Its ${what} was still running.*no stronger attempt follows even if the ${what} fails$`));
    seed('jwaiting003', over);
    const no = await call('rate_result', { job_id: 'jwaiting003', accepted: false });
    expect(no.content[0].text).toMatch(/no stronger attempt follows.*call rate_result with retry true and a note$/);
  });

  it('does not say that no stronger attempt follows when one was already sent', async () => {
    seed('jwaiting009', { ...pendingCheck, escalatedTo: 'jstronger01' });
    expect((await call('rate_result', { job_id: 'jwaiting009', accepted: true })).content[0].text).toBe('recorded: m accepted for writing');
  });

  it('adds nothing when no stronger attempt was asked for, or when the check has ended', async () => {
    seed('jwaiting004', { ...pendingCheck, task: { title: 't', type: 'writing', prompt: 'p', acceptance: 'x', check: true } });
    seed('jcomplete02', { check: { status: 'pass' } });
    for (const id of ['jwaiting004', 'jcomplete02']) expect((await call('rate_result', { job_id: id, accepted: true })).content[0].text).toBe('recorded: m accepted for writing');
  });
});
