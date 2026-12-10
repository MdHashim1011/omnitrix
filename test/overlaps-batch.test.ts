import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { files, writeJson } from '../src/store.js';
import { objectIds } from '../src/worktree.js';
import { tempHome } from './helpers.js';

// Every git start counts: on Windows one takes a large part of a second, and get_results compares each code job
// with up to 50 others, file by file.
let gitCalls = 0;
vi.mock('../src/programs.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/programs.js')>();
  return { ...real, gitSync: (...args: Parameters<typeof real.gitSync>) => (gitCalls++, real.gitSync(...args)) };
});

const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

function repoWithJobs(n: number, shared: string[]): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-overlap-batch-'));
  git(repo, 'init', '-q', '-b', 'main');
  for (const f of shared) fs.writeFileSync(path.join(repo, f), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  for (let i = 0; i < n; i++) {
    const id = `jbatch${i}`;
    git(repo, 'checkout', '-q', '-b', `omnitrix/${id}`, 'main');
    for (const f of shared) fs.writeFileSync(path.join(repo, f), `job ${i}\n`);
    git(repo, 'commit', '-q', '-am', id);
    git(repo, 'checkout', '-q', 'main');
    const now = Date.now() - (n - i) * 1000;
    writeJson(path.join(files.jobs(), `${id}.json`), {
      id, status: 'done', createdAt: now, updatedAt: now, attempts: [], task: { title: id, type: 'code', prompt: 'p', repo },
      worktree: { path: path.join(files.worktrees(), id), branch: `omnitrix/${id}` }, verify: { files: shared },
    });
  }
  return repo;
}

beforeEach(() => {
  tempHome();
  gitCalls = 0;
});

describe('comparing a code job with the other jobs that changed its files', () => {
  it('asks git once, however many jobs and files there are', () => {
    repoWithJobs(4, ['a.txt', 'b.txt', 'c.txt']);
    const engine = new Engine();
    gitCalls = 0;
    const found = engine.overlaps(engine.getJob('jbatch0')!);
    expect(found.map((o) => o.jobId).sort()).toEqual(['jbatch1', 'jbatch2', 'jbatch3']);
    expect(found[0]!.files).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(gitCalls).toBe(1);
  }, 60_000);

  it('asks git once for all the jobs of one get_results call, which share most of their questions', () => {
    repoWithJobs(5, ['a.txt', 'b.txt']);
    const engine = new Engine();
    const known = new Map<string, string>();
    gitCalls = 0;
    const found = ['jbatch0', 'jbatch1', 'jbatch2', 'jbatch3', 'jbatch4'].map((id) => engine.overlaps(engine.getJob(id)!, known));
    expect(found.map((f) => f.length)).toEqual([4, 4, 4, 4, 4]);
    expect(gitCalls).toBe(1);
    // the answers are the same as without the shared table
    expect(engine.overlaps(engine.getJob('jbatch3')!)).toEqual(found[3]);
  }, 60_000);

  it('leaves out a job whose branch is gone', () => {
    const repo = repoWithJobs(3, ['a.txt']);
    git(repo, 'branch', '-q', '-D', 'omnitrix/jbatch2');
    const engine = new Engine();
    expect(engine.overlaps(engine.getJob('jbatch0')!).map((o) => o.jobId)).toEqual(['jbatch1']);
  }, 60_000);

  it('gives each name its own answer, even when a name holds a line break', () => {
    const repo = repoWithJobs(0, ['f.js', 'g.js']);
    // two files with the same text are one git object, so g.js gets its own
    fs.writeFileSync(path.join(repo, 'g.js'), 'g\n');
    git(repo, 'commit', '-q', '-am', 'g');
    const want = (name: string) => git(repo, 'rev-parse', '--verify', '--quiet', name).stdout.trim();
    const ids = objectIds(repo, ['HEAD:f.js', 'HEAD:x\nHEAD:f.js', 'HEAD:g.js', 'HEAD:missing.js', 'refs/heads/main', 'HEAD:f.js']);
    expect(ids.get('HEAD:f.js')).toBe(want('HEAD:f.js'));
    expect(ids.get('HEAD:g.js')).toBe(want('HEAD:g.js'));
    expect(ids.get('HEAD:g.js')).not.toBe(ids.get('HEAD:f.js'));
    expect(ids.get('refs/heads/main')).toBe(want('refs/heads/main'));
    expect(ids.get('HEAD:missing.js')).toBe('');
    expect(ids.get('HEAD:x\nHEAD:f.js')).toBe('');
  }, 60_000);
});
