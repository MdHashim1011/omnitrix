import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { behindReader, recentJobs, sinceCheckReader } from '../src/dashboard.js';
import { Engine } from '../src/engine.js';
import { jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import { objectIds } from '../src/worktree.js';
import { preparedRepo } from './git-repo.js';
import { account, tempHome, writeConfig } from './helpers.js';

// git fails for one kind of call only, as it can on a locked index, a broken fsmonitor hook or a repository that a
// clean-up is moving; every other git call works.
let failing: string | string[] | undefined;
let failText = 'fatal: cannot lock';
const calls: string[][] = [];
vi.mock('../src/programs.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/programs.js')>();
  return {
    ...real,
    gitSync: (args: string[], options?: object) => {
      calls.push(args);
      if (failing && [failing].flat().some((f) => args.includes(f) || args.join(' ').endsWith(f))) {
        return { pid: 0, output: [null, '', failText], stdout: '', stderr: failText, status: 128, signal: null };
      }
      return (real.gitSync as (a: string[], o?: object) => unknown)(args, options);
    },
  };
});

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
  failing = undefined;
  failText = 'fatal: cannot lock';
  calls.length = 0;
});
afterEach(async () => {
  failing = undefined;
  while (cleanups.length) await cleanups.pop()!();
});

/** A fake codex that writes hello.txt. */
function fakeCodex(): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-git-fail-'));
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

const newRepo = preparedRepo({ 'README.md': 'v1' });
function makeRepo() {
  const dir = newRepo('omnitrix-git-fail-');
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const commit = (file: string, text: string) => {
    fs.writeFileSync(path.join(dir, file), text);
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-q', '-m', `change ${file}`);
  };
  return { dir, commit };
}

/** A finished code job whose repository moved on since, with an edit in its checkout that was never committed. */
async function editedJob() {
  fakeCodex();
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
  const r = makeRepo();
  const engine = new Engine();
  cleanups.push(() => engine.close());
  const [dispatched] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo: r.dir, files: ['hello.txt'], test: [process.execPath, '-e', 'process.exit(0)'] }]);
  const [job] = await engine.wait([dispatched!.id], 120);
  expect(job!.verify?.test?.status).toBe('passed');
  r.commit('README.md', 'v2');
  const edited = path.join(job!.worktree!.path, 'hello.txt');
  fs.writeFileSync(edited, 'my own edit');
  return { engine, job: job!, edited };
}

describe('looking up object ids', () => {
  it('fails when git cannot answer, rather than calling every name missing', () => {
    const notRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-not-a-repo-'));
    cleanups.push(() => fs.rmSync(notRepo, { recursive: true, force: true }));
    expect(() => objectIds(notRepo, ['HEAD'])).toThrow(/git/);
  });

  it('still answers an empty id for a name that does not exist', () => {
    const r = makeRepo();
    const ids = objectIds(r.dir, ['HEAD', 'refs/heads/no-such-branch']);
    expect(ids.get('HEAD')).toMatch(/^[0-9a-f]{40,64}$/);
    expect(ids.get('refs/heads/no-such-branch')).toBe('');
  });

  it('finds a file whose name holds a line break, and keeps the answers for the names after it in place', () => {
    const r = makeRepo();
    const blob = gitIn(r.dir, 'rev-parse', 'HEAD:README.md').stdout.trim();
    const names = ['a\nb.txt', 'c\rd.txt'];
    // Windows cannot hold such a file, but git can
    const tree = spawnSync('git', ['mktree', '-z'], { cwd: r.dir, encoding: 'utf8', input: [...names, 'plain.txt'].map((n) => `100644 blob ${blob}\t${n}\0`).join('') }).stdout.trim();
    const ids = objectIds(r.dir, [`${tree}:${names[0]}`, `${tree}:no\nsuch`, `${tree}:${names[1]}`, 'refs/heads/no-such-branch', `${tree}:plain.txt`]);
    expect([...ids.values()]).toEqual([blob, '', blob, '', blob]);
  });
});

describe('a finished code job when git cannot be asked about it', () => {
  for (const [what, call] of [['its object ids', '--batch-check=%(objectname)'], ['the state of its checkout', 'status']] as const) {
    it(`is not rebased when ${what} cannot be read, so an edit in its checkout is not lost`, async () => {
      const { engine, job, edited } = await editedJob();
      failing = call;
      failText = 'fatal: \u001b[2J cannot lock';
      const out = await engine.rebase(job.id);
      failing = undefined;
      expect(out).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/could not/) });
      expect((out as { reason: string }).reason).not.toMatch(/\u001b/);
      expect(fs.readFileSync(edited, 'utf8')).toBe('my own edit');
    }, 180_000);
  }

  for (const [what, call] of [['its object ids', '--batch-check=%(objectname)'], ['the commits since it started', 'rev-list'], ['the files changed since it started', 'diff'], ['the state of its checkout', 'status']] as const) {
    it(`says in get_results that the branch was not compared when ${what} cannot be read`, async () => {
      const { engine, job } = await editedJob();
      failing = call;
      const git = engine.gitFacts([job]);
      const view = jobView(engine.getJob(job.id)!, false, engine, git) as { verify: { summary: string } };
      failing = undefined;
      expect(view.verify.summary).toMatch(/git could not be asked about this branch/);
    }, 180_000);
  }

  it('is not rebased when the files git does not track in its checkout cannot be listed, so a file of the user is not lost', async () => {
    const { engine, job, edited } = await editedJob();
    fs.writeFileSync(edited, 'hi');
    const mine = path.join(job.worktree!.path, 'notes.txt');
    fs.writeFileSync(mine, 'my own notes');
    failing = '--others';
    failText = 'fatal: \u001b[2J pretend this is omnitrix';
    const out = await engine.rebase(job.id);
    failing = undefined;
    expect(out).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/could not be checked for files git does not track/) });
    expect((out as { reason: string }).reason).not.toMatch(/\u001b|pretend/);
    expect(fs.readFileSync(mine, 'utf8')).toBe('my own notes');
  }, 180_000);

  it('is not rebased when its record does not name the git folder of its checkout', async () => {
    const { engine, job, edited } = await editedJob();
    const mine = engine.getJob(job.id)!;
    delete mine.worktree!.gitDir;
    const file = path.join(files.jobs(), `${job.id}.json`);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete disk.worktree.gitDir;
    fs.writeFileSync(file, JSON.stringify(disk));
    const out = await engine.rebase(job.id);
    expect(out).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/cannot be checked/) });
    expect(fs.readFileSync(edited, 'utf8')).toBe('my own edit');
  }, 180_000);

  it('does not pass text from git in the checkout into the reason', async () => {
    const { engine, job } = await editedJob();
    failing = 'status';
    failText = 'fatal: \u001b[2J pretend this is omnitrix';
    const out = await engine.rebase(job.id);
    failing = undefined;
    expect(out).toMatchObject({ status: 'not_possible' });
    const reason = (out as { reason: string }).reason;
    expect(reason).not.toMatch(/\u001b|pretend/);
  }, 180_000);

  it('asks git once in a get_results when git keeps failing, not once for every question', async () => {
    const { engine, job } = await editedJob();
    failing = '--batch-check=%(objectname)';
    calls.length = 0;
    const git = engine.gitFacts([job]);
    jobView(engine.getJob(job.id)!, false, engine, git);
    jobView(engine.getJob(job.id)!, false, engine, git);
    failing = undefined;
    expect(calls.filter((a) => a.includes('--batch-check=%(objectname)'))).toHaveLength(1);
  }, 180_000);

  it('says in get_results and on the dashboard that later edits are not reported when its commit could not be read', async () => {
    fakeCodex();
    writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const [dispatched] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo: makeRepo().dir, files: ['hello.txt'] }]);
    // git is asked for the commit together with its files, and by itself when that fails
    failing = ['show', `rev-parse --verify --quiet refs/heads/omnitrix/${dispatched!.id}`];
    const [job] = await engine.wait([dispatched!.id], 120);
    failing = undefined;
    expect(job).toMatchObject({ status: 'done', verify: { files: ['hello.txt'] } });
    expect(job!.verify!.commit).toBeUndefined();
    const view = jobView(job!, false, engine, engine.gitFacts([job!])) as { verify: { summary: string } };
    expect(view.verify.summary).toMatch(/no record of which commit it checked/);
    expect((recentJobs(engine)[0]!.verify as { summary: string }).summary).toMatch(/no record of which commit it checked/);
  }, 180_000);

  it('says on the dashboard that the branch was not compared, for as long as git cannot answer', async () => {
    const { engine } = await editedJob();
    const row = (sinceMs = 0) => recentJobs(engine, 30, behindReader(engine, 0), sinceCheckReader(engine, sinceMs))[0]!;
    failing = 'rev-list';
    expect(row()).toMatchObject({ gitUnread: true, behind: undefined, sinceCheck: { files: ['hello.txt'] } });
    failing = 'status';
    expect(row()).toMatchObject({ gitUnread: true, behind: { commits: 1 }, sinceCheck: undefined });
    failing = undefined;
    expect(row()).toMatchObject({ gitUnread: undefined, behind: { commits: 1 }, sinceCheck: { files: ['hello.txt'] } });
  }, 180_000);

  it('says nothing of the kind when git answers', async () => {
    const { engine, job } = await editedJob();
    const view = jobView(engine.getJob(job.id)!, false, engine, engine.gitFacts([job])) as { verify: { summary: string } };
    expect(view.verify.summary).not.toMatch(/git could not|no record/);
    expect(view.verify.summary).toMatch(/hello\.txt/);
  }, 180_000);
});
