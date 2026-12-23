import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { progressLine } from '../src/progress.js';
import type { Job } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A running job said only "running", so nobody could tell a worker that was busy from one that hung.

const NOW = 1_800_000_000_000;
const min = 60_000;
const running = (startedAgo: number, outputAgo?: number): Job =>
  ({ id: 'j', task: { title: 't', type: 'writing', prompt: 'p' }, status: 'running', attempts: [{ accountId: 'a', model: 'm', startedAt: NOW - startedAgo }], ...(outputAgo === undefined ? {} : { lastOutputAt: NOW - outputAgo }) }) as unknown as Job;

beforeEach(() => {
  tempHome();
});

describe('what a running job says about its progress', () => {
  it('gives the time it has run and the time since its last output', () => {
    expect(progressLine(running(6 * min, 40_000), 15 * min, NOW)).toBe('running for 6 min, last output 40 s ago');
    expect(progressLine(running(30_000), 15 * min, NOW)).toBe('running for 30 s, no output yet (most workers print only at the end); omnitrix stops it after 15 min at the latest');
    expect(progressLine(running(9 * min, 6 * min), 15 * min, NOW)).toBe('running for 9 min, last output 6 min ago, which can be long thinking; omnitrix stops it after 15 min at the latest');
  });

  it('leaves out the limit when the settings cannot be read, and the results still come', () => {
    expect(progressLine(running(30_000), undefined, NOW)).toBe('running for 30 s, no output yet (most workers print only at the end)');
    writeConfig([account({ id: 'a' })]);
    const engine = new Engine();
    engine.config = () => { throw new Error('config.json is damaged'); };
    expect(jobView(running(min), false, engine).progress).toMatch(/^running for/);
    expect(jobView({ ...running(min), status: 'done' } as Job, false, engine).status).toBe('done');
    // a second attempt that still runs has not failed
    const again = running(min);
    again.attempts.unshift({ accountId: 'b', model: 'm', startedAt: 1, endedAt: 2, ok: false, errorKind: 'server' });
    expect(jobView(again, false, engine).attempts).toEqual(['b/m: server', 'a/m: running']);
  });

  it('says nothing for a job that does not run, or whose saved times are damaged', () => {
    expect(progressLine({ ...running(min), status: 'done' } as Job, 15 * min, NOW)).toBeUndefined();
    expect(progressLine({ ...running(min), attempts: [] } as Job, 15 * min, NOW)).toBeUndefined();
    expect(progressLine({ ...running(min), lastOutputAt: 'soon' } as unknown as Job, 15 * min, NOW)).toMatch(/no output yet/);
    // another computer's clock, or one that was set back
    expect(progressLine(running(-min, -min), 15 * min, NOW)).toBe('running for 0 s, last output 0 s ago');
  });

  it('starts anew with every attempt', async () => {
    const provider = await mockProvider((_c, n) => (n === 1 ? { status: 500, json: { error: 'x' } } : { json: chatReply('ok'), delayMs: 3000 }));
    try {
      writeConfig([account({ id: 'a', baseUrl: provider.url, local: true }), account({ id: 'b', baseUrl: provider.url, local: true })]);
      const engine = new Engine();
      const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'p' }]);
      engine.getJob(job!.id)!.lastOutputAt = 5;
      const until = Date.now() + 30_000;
      while (engine.getJob(job!.id)!.attempts.length < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      expect(new Engine().getJob(job!.id)!.lastOutputAt).toBeUndefined();
      await engine.wait([job!.id], 40);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it('is kept while an agent program works, and shown with the job', async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-progress-'));
    const script = path.join(bin, 'fake-codex.js');
    fs.writeFileSync(script, `const fs=require('fs');const args=process.argv.slice(2);
if(args[0]==='features')process.exit(0);
console.log(JSON.stringify({type:'turn.started'}));
setTimeout(()=>console.log(JSON.stringify({type:'item.started'})),1500);
process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>{
  fs.writeFileSync(args[args.indexOf('-o')+1],'fine');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
},4000));`);
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
    else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = bin + path.delimiter + oldPath;
    try {
      writeConfig([account({ id: 'codex', provider: 'codex', driver: 'cli', baseUrl: undefined, models: [makeModel('m')], profileDir: bin })]);
      const engine = new Engine();
      const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'p' }]);
      const until = Date.now() + 30_000;
      while (engine.getJob(job!.id)?.lastOutputAt === undefined && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      // another process reads it from the job's file
      expect(new Engine().getJob(job!.id)?.lastOutputAt).toBeGreaterThan(Date.now() - 30_000);
      expect(jobView(engine.getJob(job!.id)!, false, engine).progress).toMatch(/^running for \d+ s, last output \d+ s ago$/);
      // new output counts at once in this process, though the file is written only now and then
      const first = engine.getJob(job!.id)!.lastOutputAt!;
      while (engine.getJob(job!.id)!.lastOutputAt === first && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      expect(engine.getJob(job!.id)!.lastOutputAt).toBeGreaterThan(first);
      expect(new Engine().getJob(job!.id)!.lastOutputAt).toBe(first);
      await engine.wait([job!.id], 40);
      expect(engine.getJob(job!.id)).toMatchObject({ status: 'done' });
      expect(jobView(engine.getJob(job!.id)!, false, engine).progress).toBeUndefined();
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 90_000);
});
