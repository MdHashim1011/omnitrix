import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A fake opencode that keeps a "session" in its data folder, as OpenCode does, and notes the folders it got. */
function fakeOpenCode(): string {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-opencode-home-'));
  const seen = path.join(bin, 'seen.jsonl');
  const script = path.join(bin, 'fake.js');
  fs.writeFileSync(script, `const fs=require('fs'),path=require('path');let stdin='';
process.stdin.on('data',d=>stdin+=d);process.stdin.on('end',()=>{
  const data=process.env.XDG_DATA_HOME;
  const store=path.join(data,'opencode','storage');
  const earlier=fs.existsSync(store)?fs.readdirSync(store):[];
  fs.mkdirSync(store,{recursive:true});
  fs.writeFileSync(path.join(store,'session-'+Date.now()+'.json'),JSON.stringify({prompt:stdin}));
  fs.mkdirSync(process.env.XDG_CACHE_HOME,{recursive:true});
  fs.appendFileSync(${JSON.stringify(seen)},JSON.stringify({home:process.env.HOME,data,cache:process.env.XDG_CACHE_HOME,earlier})+'\\n');
  fs.writeFileSync(path.join(process.cwd(),'hello.txt'),'hi');
  const ev=(o)=>console.log(JSON.stringify(o));
  ev({type:'text',part:{type:'text',text:'Wrote hello.txt.'}});
  ev({type:'step_finish',part:{type:'step-finish',tokens:{total:2,input:1,output:1,reasoning:0,cache:{write:0,read:0}},cost:0}});
});`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'opencode.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'opencode'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  cleanups.push(() => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });
  return seen;
}

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-agenthome-'));
  const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  g('init', '-q');
  fs.writeFileSync(path.join(dir, 'README.md'), 'v1');
  g('add', '-A');
  g('commit', '-q', '-m', 'init');
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('OpenCode for code tasks on API accounts', () => {
  it('gets a home of its own for each job, removed when the job ends, so no job reads an earlier prompt', async () => {
    const seen = fakeOpenCode();
    process.env.AH_TEST_KEY = 'sk-test-agent-home-123456';
    cleanups.push(() => delete process.env.AH_TEST_KEY);
    // the single home that every job used to share, with an earlier job's prompt in it
    const legacy = path.join(files.profiles(), '.api-agent');
    fs.mkdirSync(path.join(legacy, '.local', 'share', 'opencode', 'storage'), { recursive: true });
    fs.writeFileSync(path.join(legacy, '.local', 'share', 'opencode', 'storage', 'old.json'), '{"prompt":"private"}');
    writeConfig([account({ id: 'ds', provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'env:AH_TEST_KEY', models: [makeModel('deepseek-chat')], concurrency: 1 })]);
    const engine = new Engine();
    for (const title of ['first', 'second']) {
      const [job] = engine.dispatch([{ title, type: 'code', prompt: `secret plan ${title}`, repo: makeRepo() }]);
      const [done] = await engine.wait([job!.id], 30);
      expect(done!.status, done!.error).toBe('done');
    }
    const runs = fs.readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(runs).toHaveLength(2);
    expect(runs[0].home).not.toBe(runs[1].home);
    expect(runs[1].earlier).toEqual([]);
    for (const r of runs) expect(fs.existsSync(r.home)).toBe(false);
    // downloaded provider packages are kept between jobs; they hold no prompts
    expect(runs[0].cache).toBe(runs[1].cache);
    expect(path.resolve(runs[0].cache).startsWith(path.resolve(runs[0].home))).toBe(false);
    expect(fs.existsSync(legacy)).toBe(false);
  }, 60_000);

  it('removes homes that a crash left behind, and leaves those of jobs that may still run', async () => {
    fakeOpenCode();
    process.env.AH_TEST_KEY = 'sk-test-agent-home-123456';
    cleanups.push(() => delete process.env.AH_TEST_KEY);
    const jobs = path.join(files.profiles(), '.api-agent-jobs');
    const stale = path.join(jobs, 'job-crashed');
    const recent = path.join(jobs, 'job-running');
    fs.mkdirSync(stale, { recursive: true });
    fs.mkdirSync(recent, { recursive: true });
    const old = (Date.now() - 2 * 86_400_000) / 1000;
    fs.utimesSync(stale, old, old);
    writeConfig([account({ id: 'ds', provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'env:AH_TEST_KEY', models: [makeModel('deepseek-chat')] })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'code', prompt: 'p', repo: makeRepo() }]);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.status, done!.error).toBe('done');
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
  }, 60_000);
});
