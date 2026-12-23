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

  it('refuses for a file deeper in an ignored folder, new or changed after the test', async () => {
    const r = makeRepo();
    // git names only the top folder, whose own time does not change with what happens further down
    const deep = [process.execPath, '-e', "const fs=require('fs');fs.mkdirSync('ignored/a/b',{recursive:true});fs.writeFileSync('ignored/a/b/built.txt','z')"];
    const { engine, job } = await codeJob(r.dir, deep);
    r.commit('README.md', 'v2');
    const dir = path.join(job.worktree!.path, 'ignored', 'a', 'b');
    writeLater(path.join(dir, 'built.txt'), 'changed by hand');
    const edited = await engine.rebase(job.id);
    expect(edited.status === 'not_possible' && edited.reason).toMatch(/ignored\/a\/b\/built\.txt/);
    fs.writeFileSync(path.join(dir, 'built.txt'), 'z');
    fs.utimesSync(path.join(dir, 'built.txt'), 0, 0);
    const mine = path.join(dir, 'a-mine.txt');
    writeLater(mine, 'mine');
    const out = await engine.rebase(job.id);
    expect(out.status === 'not_possible' && out.reason).toMatch(/ignored\/a\/b\/a-mine\.txt/);
    expect(fs.readFileSync(mine, 'utf8')).toBe('mine');
  }, 60_000);

  it('refuses when a commit was added to the branch, and goes on once it is one commit', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    const dir = job.worktree!.path;
    const mine = (...a: string[]) => expect(gitIn(dir, ...a).status).toBe(0);
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'hi, changed');
    r.commit('README.md', 'v2');
    const edited = await engine.rebase(job.id);
    expect(edited.status === 'not_possible' && edited.reason).toMatch(/not committed .*--amend/);
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'hi');
    fs.writeFileSync(path.join(dir, 'more.txt'), 'more');
    mine('add', 'more.txt');
    mine('commit', '-q', '-m', 'more');
    const tip = gitIn(r.dir, 'rev-parse', job.worktree!.branch).stdout;
    const two = await engine.rebase(job.id);
    expect(two.status === 'not_possible' && two.reason).toMatch(/one commit/);
    expect(gitIn(r.dir, 'rev-parse', job.worktree!.branch).stdout).toBe(tip);
    mine('reset', '-q', '--soft', 'HEAD~2');
    mine('commit', '-q', '-m', 'both');
    expect((await engine.rebase(job.id)).status).toBe('rebased');
    expect(gitIn(r.dir, 'ls-tree', '--name-only', job.worktree!.branch).stdout.split('\n')).toEqual(expect.arrayContaining(['hello.txt', 'more.txt']));
  }, 90_000);

  it('runs an interrupted test again over the files that its last run left', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir, builds);
    const later = new Date(Date.now() + 1000);
    fs.utimesSync(path.join(job.worktree!.path, 'ignored', 'cache.txt'), later, later);
    const again = rewrite(job.id, (record) => { record.verify.test = { command: 'x', status: 'interrupted' }; });
    const out = await again.rebase(job.id);
    expect(out).toMatchObject({ status: 'up_to_date', verify: { test: { status: 'passed' } } });
  }, 60_000);

  it('knows what an interrupted test left once it ran again in a checkout without other files', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir, builds);
    for (const left of ['build', 'ignored']) fs.rmSync(path.join(job.worktree!.path, left), { recursive: true });
    const again = rewrite(job.id, (record) => { record.verify.test = { command: 'x', status: 'interrupted' }; });
    expect((await again.rebase(job.id)).status).toBe('up_to_date');
    r.commit('README.md', 'v2');
    expect((await again.rebase(job.id)).status).toBe('rebased');
  }, 60_000);

  it('does not take the files of the user for what an interrupted test left when it runs again', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir, builds);
    const dir = job.worktree!.path;
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
    writeLater(path.join(dir, '.env'), 'KEY=mine');
    const again = rewrite(job.id, (record) => { record.verify.test = { command: 'x', status: 'interrupted' }; });
    expect((await again.rebase(job.id)).status).toBe('up_to_date');
    r.commit('README.md', 'v2');
    const out = await again.rebase(job.id);
    expect(out.status === 'not_possible' && out.reason).toMatch(/notes\.txt/);
    expect(fs.readFileSync(path.join(dir, '.env'), 'utf8')).toBe('KEY=mine');
    fs.rmSync(path.join(dir, 'notes.txt'));
    fs.rmSync(path.join(dir, 'build'), { recursive: true });
    const env = await again.rebase(job.id);
    expect(env.status === 'not_possible' && env.reason).toMatch(/\.env/);
  }, 90_000);

  it('refuses while the checkout is at a commit that no branch holds', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    const dir = job.worktree!.path;
    gitIn(dir, 'switch', '-q', '--detach');
    fs.writeFileSync(path.join(dir, 'more.txt'), 'mine');
    gitIn(dir, 'add', 'more.txt');
    gitIn(dir, 'commit', '-q', '-m', 'mine');
    r.commit('README.md', 'v2');
    const out = await engine.rebase(job.id);
    expect(out.status === 'not_possible' && out.reason).toMatch(/no branch holds/);
    expect(fs.existsSync(path.join(dir, 'more.txt'))).toBe(true);
    gitIn(dir, 'branch', 'mine');
    expect((await engine.rebase(job.id)).status).toBe('rebased');
  }, 90_000);

  it('says so when git cannot put the new checkout on the branch, and then keeps a commit made there', async () => {
    const r = makeRepo();
    const { engine, job } = await codeJob(r.dir);
    // git puts a branch into one checkout only, unless told otherwise
    const mine = `${r.dir}-mine`;
    cleanups.push(() => fs.rmSync(mine, { recursive: true, force: true, maxRetries: 3 }));
    expect(gitIn(r.dir, 'worktree', 'add', '-q', '--force', mine, job.worktree!.branch).status).toBe(0);
    r.commit('README.md', 'v2');
    expect(await engine.rebase(job.id)).toMatchObject({ status: 'rebased', detached: true });
    const dir = engine.getJob(job.id)!.worktree!.path;
    gitIn(dir, 'commit', '-q', '--allow-empty', '-m', 'mine');
    r.commit('README.md', 'v3');
    const out = await engine.rebase(job.id);
    expect(out.status === 'not_possible' && out.reason).toMatch(/no branch holds/);
  }, 90_000);

  it('goes ahead for a branch of one commit that the user moved with git', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir);
    const dir = job.worktree!.path;
    r.commit('README.md', 'v2');
    expect(gitIn(dir, 'rebase', '-q', gitIn(r.dir, 'rev-parse', 'HEAD').stdout.trim()).status).toBe(0);
    r.commit('README.md', 'v3');
    expect((await new Engine().rebase(job.id)).status).toBe('rebased');
  }, 90_000);

  it('goes ahead for a branch of one commit whose record names no commit', async () => {
    const r = makeRepo();
    const { job } = await codeJob(r.dir);
    const old = rewrite(job.id, (record) => { delete record.verify.commit; });
    r.commit('README.md', 'v4');
    expect((await old.rebase(job.id)).status).toBe('rebased');
  }, 90_000);

  it('refuses for agent settings the repository tracks when they were changed after the job', async () => {
    const r = makeRepo();
    fs.mkdirSync(path.join(r.dir, '.claude'));
    r.commit('.claude/settings.json', '{}');
    const { engine, job } = await codeJob(r.dir);
    r.commit('README.md', 'v2');
    const file = path.join(job.worktree!.path, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeLater(file, '{"mine":true}');
    const out = await engine.rebase(job.id);
    expect(out.status === 'not_possible' && out.reason).toMatch(/\.claude\/settings\.json/);
    fs.rmSync(path.dirname(file), { recursive: true });
    expect((await engine.rebase(job.id)).status).toBe('rebased');
  }, 90_000);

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
