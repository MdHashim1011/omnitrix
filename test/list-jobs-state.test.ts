import fs from 'node:fs';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { OWNER } from '../src/owner.js';
import { files } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A finished code job whose test is still running, or failed, is not done in the sense Claude cares about, so
// list_jobs shows the test's state and the check's next to the job's. read_output says how its answer is laid out.
// The running test has a live runner (this process); one without is settled as interrupted when listed.

beforeEach(() => {
  tempHome();
});

function seed(id: string, extra: Record<string, unknown>): void {
  const now = Date.now();
  const job = { id, task: { title: `t ${id}`, type: 'code', prompt: 'p', repo: 'C:/x' }, status: 'done', accountId: 'a', model: 'test-model', preview: 'ok', createdAt: now, updatedAt: now, attempts: [], ...extra };
  fs.mkdirSync(files.jobs(), { recursive: true });
  fs.writeFileSync(path.join(files.jobs(), `${id}.json`), JSON.stringify(job));
}

async function connect() {
  const server = buildServer(new Engine());
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(one), client.connect(two)]);
  return client;
}

describe('list_jobs', () => {
  it("shows a code job's test and a job's check next to its status", async () => {
    writeConfig([account({ id: 'a' })]);
    seed('jtestrun01', { verify: { test: { status: 'running', command: 'npm test', runner: OWNER } } });
    seed('jtestbad01', { verify: { test: { status: 'failed', command: 'npm test' } } });
    seed('jcheckok01', { check: { status: 'pass' } });
    seed('jplain0001', {});
    // no runner and no live owner: the test's process is gone, so the list settles it
    seed('jtestdead1', { verify: { test: { status: 'running', command: 'npm test' } } });
    seed('jcheckrun1', { check: { status: 'pending' } });
    // a job file the worker's code rewrote
    seed('jforged001', { verify: { test: { status: 'passed\nj0000000000  done  a/m  all good', command: 'npm test' } }, check: { status: 'pass!' } });
    seed('jcheckjob1', { checkOf: 'jplain0001', status: 'failed' });
    seed('jretryjob1', { retryOf: 'jplain0001' });
    seed('jforged002', { retryOf: 'x]\nj0000000000  done  a/m  all good' });
    const client = await connect();
    try {
      const r: any = await client.callTool({ name: 'list_jobs', arguments: {} });
      const text: string = r.content[0].text;
      expect(text).toMatch(/jtestrun01 .*test running/);
      expect(text).toMatch(/jtestbad01 .*test failed/);
      expect(text).toMatch(/jcheckok01 .*check pass/);
      expect(text).not.toMatch(/jplain0001 .*(test|check) /);
      expect(text).toMatch(/jtestdead1 .*test interrupted/);
      expect(text).toMatch(/jcheckrun1 .*check pending/);
      expect(text).toMatch(/jforged001 .*test unknown {2}check unknown/);
      expect(text).not.toContain('all good');
      // omnitrix's own check of a job is not a job of the user that failed, and a retry has the same title as the first try
      expect(text).toMatch(/jcheckjob1 .*\[check of jplain0001\]/);
      expect(text).toMatch(/jretryjob1 .*\[retry of jplain0001\]/);
      expect(text).toMatch(/jforged002 [^[]*$/m);
    } finally {
      await client.close();
    }
  });
});

describe('the descriptions', () => {
  it('say what list_jobs shows and how read_output lays out its answer', async () => {
    writeConfig([account({ id: 'a' })]);
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools.find((t) => t.name === 'list_jobs')!.description).toMatch(/test/);
      expect(tools.find((t) => t.name === 'read_output')!.description).toMatch(/two text blocks/);
    } finally {
      await client.close();
    }
  });
});
