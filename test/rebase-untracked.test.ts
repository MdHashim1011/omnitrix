import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A rebase replaces the job's checkout with a new one. Files git does not track there go with the old one,
// which is right for what the job's test built, and wrong for a file the user put there.

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A fake codex that writes hello.txt. */
function fakeCodex(): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-untracked-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `const fs=require('fs'),path=require('path');const args=process.argv.slice(2);let stdin='';
process.stdin.on('data',d=>stdin+=d);process.stdin.on('end',()=>{
  const cwd=args[args.indexOf('-C')+1];
  fs.writeFileSync(path.join(cwd,'hello.txt'),'hi');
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
}

const gitIn = (dir: string, ...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8' });

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-untracked-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  gitIn(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'README.md'), 'v1');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored/\n.env\n');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-q', '-m', 'init');
  const commit = (file: string, text: string) => {
    fs.writeFileSync(path.join(dir, file), text);
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-q', '-m', `change ${file}`);
  };
  return { dir, commit };
}

/**
 * Writes a file as the user would, a while after the job: a second later. Linux stamps files with a coarse clock
 * that can lag Date.now() by a few milliseconds, so a file written at once can look older than the end of the job.
 */
function writeLater(file: string, text: string): void {
  fs.writeFileSync(file, text);
  const later = new Date(Date.now() + 1000);
  fs.utimesSync(file, later, later);
}

/** Changes a job's stored record and returns an engine that reads it, as another process would. */
function rewrite(id: string, change: (record: any) => void): Engine {
  const stored = path.join(files.jobs(), `${id}.json`);
  const record = JSON.parse(fs.readFileSync(stored, 'utf8'));
  change(record);
  fs.writeFileSync(stored, JSON.stringify(record));
  return new Engine();
}

async function codeJob(repo: string, test?: string[]) {
  fakeCodex();
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
  const engine = new Engine();
  const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo, files: ['hello.txt'], ...(test ? { test } : {}) }]);
  const [done] = await engine.wait([job!.id], 30);
  expect(done!.status).toBe('done');
  return { engine, job: done! };
}

// builds two files in a new folder, as a compiler would, and one in a folder the repository ignores
const builds = [process.execPath, '-e', "const fs=require('fs');fs.mkdirSync('build/sub',{recursive:true});fs.writeFileSync('build/out.txt','x');fs.writeFileSync('build/sub/more.txt','y');fs.mkdirSync('ignored',{recursive:true});fs.writeFileSync('ignored/cache.txt','z')"];

describe('a rebase and the files git does not track in the checkout', () => {
  it('remembers which untracked files the test left', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir, builds);
    expect(job.verify!.test!.status).toBe('passed');
    expect(job.verify!.test!.left).toEqual(['build/out.txt', 'build/sub/more.txt']);
  }, 40_000);

  it('goes ahead over what the test left, and remembers what the test left in the new checkout', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir, builds);
    r.commit('README.md', 'v2');
    expect((await engine.rebase(job.id)).status).toBe('rebased');
    const saved = engine.getJob(job.id)!;
    expect(saved.verify!.test!.left).toEqual(['build/out.txt', 'build/sub/more.txt']);
    // and so a second rebase goes ahead too
    r.commit('README.md', 'v3');
    expect((await engine.rebase(job.id)).status).toBe('rebased');
  }, 60_000);

  it('refuses when the user put a file there, and leaves it in place', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir, builds);
    const mine = path.join(job.worktree!.path, 'notes.txt');
    fs.writeFileSync(mine, 'my own notes');
    r.commit('README.md', 'v2');
    const out = await engine.rebase(job.id);
    expect(out.status).toBe('not_possible');
    expect(out.status === 'not_possible' && out.reason).toMatch(/notes\.txt/);
    expect(fs.readFileSync(mine, 'utf8')).toBe('my own notes');
    expect(engine.getJob(job.id)!.worktree!.path).toBe(job.worktree!.path);
  }, 40_000);

  it('refuses for a file the user put inside a folder the test built', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir, builds);
    fs.writeFileSync(path.join(job.worktree!.path, 'build', 'mine.txt'), 'mine');
    r.commit('README.md', 'v2');
    const out = await engine.rebase(job.id);
    expect(out.status === 'not_possible' && out.reason).toMatch(/build\/mine\.txt/);
  }, 40_000);

  it('refuses when the job had no test and the checkout holds a new file', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    fs.writeFileSync(path.join(job.worktree!.path, 'notes.txt'), 'mine');
    r.commit('README.md', 'v2');
    const out = await engine.rebase(job.id);
    expect(out.status === 'not_possible' && out.reason).toMatch(/notes\.txt/);
    expect(fs.existsSync(path.join(job.worktree!.path, 'notes.txt'))).toBe(true);
  }, 40_000);

  it('does not count agent settings, which omnitrix keeps out of the commit, or ignored files the worker made', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir);
    fs.writeFileSync(path.join(job.worktree!.path, '.mcp.json'), '{}');
    fs.mkdirSync(path.join(job.worktree!.path, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(job.worktree!.path, '.claude', 'settings.json'), '{}');
    fs.mkdirSync(path.join(job.worktree!.path, 'ignored'), { recursive: true });
    fs.writeFileSync(path.join(job.worktree!.path, 'ignored', 'x.txt'), 'x');
    // made while the worker ran: its attempt ends after them
    const again = rewrite(job.id, (record) => { record.attempts.at(-1).endedAt = Date.now() + 50; });
    r.commit('README.md', 'v2');
    expect((await again.rebase(job.id)).status).toBe('rebased');
  }, 40_000);

  it('refuses for an ignored file put there after the test, such as a .env', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir, builds);
    const env = path.join(job.worktree!.path, '.env');
    writeLater(env, 'KEY=mine');
    r.commit('README.md', 'v2');
    const out = await engine.rebase(job.id);
    expect(out.status === 'not_possible' && out.reason).toMatch(/\.env/);
    expect(fs.readFileSync(env, 'utf8')).toBe('KEY=mine');
  }, 40_000);

  it('refuses for a file put after the test in an ignored folder the test made', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir, builds);
    writeLater(path.join(job.worktree!.path, 'ignored', 'mine.txt'), 'mine');
    r.commit('README.md', 'v2');
    const out = await engine.rebase(job.id);
    expect(out.status === 'not_possible' && out.reason).toMatch(/ignored\//);
  }, 40_000);

  it('refuses for an ignored file put there after a job without a test', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    writeLater(path.join(job.worktree!.path, '.env'), 'KEY=mine');
    r.commit('README.md', 'v2');
    const out = await engine.rebase(job.id);
    expect(out.status === 'not_possible' && out.reason).toMatch(/\.env/);
  }, 40_000);

  it('refuses a job from before the list was kept once its checkout holds untracked files', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir, builds);
    const again = rewrite(job.id, (record) => { delete record.verify.test.left; });
    r.commit('README.md', 'v2');
    const out = await again.rebase(job.id);
    expect(out.status === 'not_possible' && out.reason).toMatch(/build\/out\.txt/);
    void engine;
  }, 40_000);
});
