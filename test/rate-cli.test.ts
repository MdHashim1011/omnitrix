import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { loadJob } from '../src/job-file.js';
import { buildServer } from '../src/mcp.js';
import { loadStats } from '../src/stats.js';
import { files, writeJson } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

// The verdict often follows from a test that Claude runs itself. As a command it goes into that same step, where
// rate_result would need a request of its own, which reads the whole conversation again.

let home = '';
beforeEach(() => {
  home = tempHome();
  writeConfig([account({ id: 'a' })]);
});

function seed(id: string, over: Record<string, unknown> = {}) {
  const now = Date.now();
  writeJson(path.join(files.jobs(), `${id}.json`), { id, status: 'done', createdAt: now, updatedAt: now, attempts: [], accountId: 'a', model: 'm', preview: 'text', task: { title: id, type: 'writing', prompt: 'p' }, ...over });
}

const cli = path.resolve('dist/cli.js');
const omnitrix = (...args: string[]) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    execFile(process.execPath, [cli, 'rate', ...args], { env: { ...process.env, OMNITRIX_HOME: home } }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, out: (stdout + stderr).trim() }));
  });

async function rateResult(args: Record<string, unknown>) {
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([buildServer(new Engine()).connect(one), client.connect(two)]);
  const r: any = await client.callTool({ name: 'rate_result', arguments: args });
  await client.close();
  return r.content[0].text as string;
}
const counts = (): any => {
  const stats = JSON.parse(JSON.stringify(loadStats()));
  return JSON.parse(JSON.stringify(stats, (k, v) => (typeof v === 'number' && v > 1e9 ? 'time' : v)));
};

describe('omnitrix rate', () => {
  it('does what rate_result does: the same words, the same counts, the same record', async () => {
    seed('jtool0001');
    seed('jshell001');
    const said = await rateResult({ job_id: 'jtool0001', accepted: false, note: 'too long' });
    const byTool = counts();
    expect(JSON.stringify(byTool)).toContain('writing');
    fs.rmSync(files.stats(), { force: true });
    expect(await omnitrix('jshell001', 'no', 'too long')).toEqual({ code: 0, out: said });
    expect(counts()).toEqual(byTool);
    expect(loadJob('jshell001')).toMatchObject({ verdict: 'rejected', verdictNote: 'too long' });
  });

  it('says when a job was rated already, and counts it once', async () => {
    seed('jrated001');
    expect((await omnitrix('jrated001', 'yes', 'good')).out).toBe('recorded: m accepted for writing');
    const once = counts();
    expect(await omnitrix('jrated001', 'yes')).toEqual({ code: 0, out: 'job jrated001 was already accepted; nothing changed' });
    expect(loadJob('jrated001')!.verdictNote).toBe('good');
    expect((await omnitrix('jrated001', 'yes', 'very good')).out).toBe('job jrated001 was already accepted; its note was replaced');
    expect(loadJob('jrated001')!.verdictNote).toBe('very good');
    expect(counts()).toEqual(once);
    expect((await omnitrix('jrated001', 'no', 'wrong after all')).out).toBe('recorded: m rejected for writing (it was accepted before)');
    expect(loadJob('jrated001')!.verdict).toBe('rejected');
  });

  it('refuses what cannot be rated, with the reason and a failing exit code', async () => {
    seed('jfailed01', { status: 'failed', error: 'x' });
    seed('jwaits001', { status: 'running', pid: process.pid });
    seed('jcheck001', { checkOf: 'jrated001' });
    seed('jnomodel1', { model: undefined });
    seed('jdone0001');
    const cases: [string[], string][] = [
      [['jfailed01', 'yes'], 'error: job jfailed01 ended as failed, so it has no result to rate'],
      [['jwaits001', 'yes'], 'error: job jwaits001 has not finished yet (it is running); call get_results to wait for it'],
      [['jcheck001', 'yes'], 'error: job jcheck001 is a check of job jrated001; rate job jrated001 instead'],
      [['jnomodel1', 'yes'], 'error: job jnomodel1 does not say which model answered, so it cannot be rated'],
      [['jnowhere1', 'yes'], 'error: no job with id jnowhere1'],
      [['../jdone0001', 'yes'], 'error: "../jdone0001" is not a job id'],
      [['jdone0001', 'maybe'], 'error: say yes or no, not "maybe"'],
      [['jdone0001', 'yes', 'x'.repeat(501)], 'error: a note has at most 500 characters'],
    ];
    for (const [args, out] of cases) expect(await omnitrix(...args), args[0]).toEqual({ code: 1, out });
    expect(loadJob('jdone0001')!.verdict).toBeUndefined();
  });
});
