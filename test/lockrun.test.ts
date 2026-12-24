import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { describeLock } from '../src/lockfile.js';
import { compareLocks } from '../src/lockrun.js';
import { makeModel } from '../src/models.js';
import { preparedRepo } from './git-repo.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const npm = (packages: Record<string, unknown>) => JSON.stringify({ lockfileVersion: 3, packages });
/** Many small packages in few bytes: 9 MB take 0.8 GB and 19 seconds. */
const crowded = (n: number) => `{"packages":{${Array.from({ length: n }, (_, i) => `"node_modules/${i}":{}`).join(',')}}}`;

function repoWith(...commits: Record<string, string>[]): string {
  const dir = path.join(home, 'repo');
  fs.mkdirSync(dir);
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, windowsHide: true });
  git('init', '-q', '-b', 'main');
  for (const files of commits) {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'c');
  }
  return dir;
}

describe('lockfiles compared in another process', () => {
  const limits = { memoryMb: 1024, fileMs: 60_000, allMs: 180_000 };

  it('gives the comparison of each file, and this process goes on meanwhile', async () => {
    const many = (version: string) => npm(Object.fromEntries(Array.from({ length: 30_000 }, (_, i) => [`node_modules/pkg-${i}`, { version: i ? '1.0.0' : version, resolved: `https://registry.npmjs.org/pkg-${i}/-/pkg-${i}-1.0.0.tgz`, integrity: 'sha512-'.padEnd(200, `${i}`) }])));
    const dir = repoWith({ 'package-lock.json': many('1.0.0'), 'b.txt': 'b' }, { 'package-lock.json': many('2.0.0'), 'web/go.sum': 'example.com/m v1.0.0 h1:a=\n', 'bun.lock': '{}' });
    expect(fs.statSync(path.join(dir, 'package-lock.json')).size).toBeGreaterThan(9_000_000);
    let turns = 0;
    const timer = setInterval(() => turns++, 10);
    const out = await compareLocks(dir, undefined, ['package-lock.json', 'web/go.sum', 'bun.lock']);
    clearInterval(timer);
    expect(out).toMatchObject([
      { file: 'package-lock.json', changed: [{ name: 'pkg-0', from: '1.0.0', to: '2.0.0' }], additiveOnly: false },
      { file: 'web/go.sum', added: ['example.com/m@v1.0.0'], additiveOnly: true },
      { file: 'bun.lock', supported: false },
    ]);
    expect(turns).toBeGreaterThan(5);
  }, 180_000);

  it('says that a file which takes too much memory was not checked, and checks the ones after it', async () => {
    const dir = repoWith({ 'a.txt': 'a' }, { 'a/package-lock.json': crowded(200_000), 'b/package-lock.json': npm({ 'node_modules/a': { version: '1.0.0' } }) });
    const out = await compareLocks(dir, undefined, ['a/package-lock.json', 'b/package-lock.json'], undefined, { ...limits, memoryMb: 64 });
    expect(out).toMatchObject([{ unreadable: true, supported: true, added: [] }, { added: ['a@1.0.0'], additiveOnly: true }]);
    expect(out[0]!.additiveOnly).toBeUndefined();
    expect(describeLock(out[0]!)).toMatch(/was not checked/);
  }, 180_000);

  it('says the same after too much time, for one file, for all of them, and after a cancel', async () => {
    const dir = repoWith({ 'a.txt': 'a' }, { 'package-lock.json': npm({}), 'go.sum': '' });
    const names = ['package-lock.json', 'go.sum'];
    const none = [{ file: names[0], unreadable: true }, { file: names[1], unreadable: true }];
    expect(await compareLocks(dir, undefined, names, undefined, { ...limits, fileMs: 1 })).toMatchObject(none);
    expect(await compareLocks(dir, undefined, names, undefined, { ...limits, allMs: 0 })).toMatchObject(none);
    const stop = new AbortController();
    const running = compareLocks(dir, undefined, names, stop.signal);
    stop.abort();
    expect(await running).toMatchObject(none);
  }, 180_000);

  it('starts nothing when no lockfile changed', async () => {
    expect(await compareLocks('no-such-folder', undefined, [])).toEqual([]);
  });
});

it('ends a job as cancelled when the cancel comes while its lockfile is compared', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-lockrun-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `const fs=require('fs'),path=require('path');const args=process.argv.slice(2);
process.stdin.resume();process.stdin.on('end',()=>{
  const l=[];for(let i=0;i<300000;i++)l.push('"node_modules/'+i+'":{}');
  fs.writeFileSync(path.join(args[args.indexOf('-C')+1],'package-lock.json'),'{"packages":{'+l.join(',')+'}}');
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
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
  const engine = new Engine();
  const repo = preparedRepo({ 'README.md': 'r' })('omnitrix-lockrun-');
  const [job] = engine.dispatch([{ title: 'add', type: 'code', prompt: 'write', repo, test: [process.execPath, '-e', '0'] }]);
  // the engine records the call and starts the comparison in one go, so this process gets a turn only after both
  while (!fs.existsSync(path.join(home, 'usage.jsonl'))) await new Promise((r) => setTimeout(r, 20));
  expect(engine.getJob(job!.id)!.status).toBe('running');
  engine.cancel(job!.id);
  const [done] = await engine.wait([job!.id], 60);
  expect(done).toMatchObject({ status: 'cancelled', error: 'cancelled' });
  expect(done!.verify).toBeUndefined();
}, 180_000);
