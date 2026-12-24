import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createScratch, createWorktree, discardWorktree, finishWorktree, rebaseBranch, removeScratch } from '../src/worktree.js';
import { childEnv } from '../src/drivers/cli.js';
import { tempHome } from './helpers.js';

beforeEach(() => {
  tempHome();
});

/** A repository whose post-checkout hook leaves a marker and fails, as a broken or hostile hook would. */
function repoWithHook(): { dir: string; marker: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-hooks-'));
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-hook-marker-')), 'ran');
  const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  g('init', '-q');
  fs.writeFileSync(path.join(dir, 'README.md'), 'v1');
  g('add', '-A');
  g('commit', '-q', '-m', 'init');
  const hook = path.join(dir, '.git', 'hooks', 'post-checkout');
  fs.writeFileSync(hook, `#!/bin/sh\necho ran > "${marker.replace(/\\/g, '/')}"\nexit 1\n`);
  fs.chmodSync(hook, 0o755);
  return { dir, marker };
}

describe("git's location variables, which git sets for its hooks", () => {
  it('do not send omnitrix or its workers to another repository', () => {
    const a = repoWithHook().dir;
    const b = repoWithHook().dir;
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
    process.env.GIT_DIR = path.join(a, '.git');
    process.env.GIT_INDEX_FILE = path.join(a, '.git', 'index');
    try {
      const job = createWorktree(b, 'jgitdir1');
      const branches = (dir: string) => spawnSync('git', ['--git-dir', path.join(dir, '.git'), 'branch', '--list', 'omnitrix/*'], { encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } }).stdout;
      expect(branches(b)).toContain('omnitrix/jgitdir1');
      expect(branches(a)).not.toContain('omnitrix/jgitdir1');
      discardWorktree(job.root, job.path, job.branch);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    const env = childEnv({ PATH: '/bin', GIT_DIR: '/x/.git', git_work_tree: '/x', GIT_CONFIG_PARAMETERS: "'core.hookspath'='/x'", GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_TERMINAL_PROMPT: '0' }, {}, new Set());
    expect(env).toEqual({ PATH: '/bin', GIT_TERMINAL_PROMPT: '0' });
  }, 180_000);
});

describe('the repository hooks', () => {
  it('do not run when omnitrix makes a checkout for a job or a read-only copy', () => {
    const { dir, marker } = repoWithHook();
    // the hook really runs for an ordinary checkout, so the test can see a hook that omnitrix lets through
    spawnSync('git', ['worktree', 'add', '--detach', path.join(os.tmpdir(), `omnitrix-hook-probe-${Date.now()}`), 'HEAD'], { cwd: dir });
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker);
    const job = createWorktree(dir, 'jhooks1');
    expect(fs.readFileSync(path.join(job.path, 'README.md'), 'utf8')).toBe('v1');
    const scratch = createScratch(dir, 'jhooks2');
    expect(fs.existsSync(path.join(scratch.path, 'README.md'))).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    removeScratch(scratch.root, scratch.path);
    // a rebase checks the branch out twice: once to rebase it, once back in the job's own folder
    fs.writeFileSync(path.join(job.path, 'hello.txt'), 'hi');
    expect(finishWorktree(job.path, 'job', job.gitDir).changed).toBe(true);
    fs.writeFileSync(path.join(dir, 'NEW.md'), 'v2');
    spawnSync('git', ['add', 'NEW.md'], { cwd: dir });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'v2'], { cwd: dir });
    expect(rebaseBranch(dir, 'jhooks1', job.branch, job.path).status).toBe('rebased');
    expect(fs.existsSync(marker)).toBe(false);
    discardWorktree(job.root, job.path, job.branch);
  }, 180_000);
});

describe("git's automatic maintenance", () => {
  it('is not started by the commit and the rebase omnitrix makes for a job', () => {
    // each one is another git process, about 0.2 s on Windows, for every code job
    const { dir } = repoWithHook();
    const job = createWorktree(dir, 'jmaint1');
    const trace = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-trace-')), 'trace.txt');
    const saved = process.env.GIT_TRACE;
    process.env.GIT_TRACE = trace;
    try {
      fs.writeFileSync(path.join(job.path, 'hello.txt'), 'hi');
      expect(finishWorktree(job.path, 'job', job.gitDir).changed).toBe(true);
      fs.writeFileSync(path.join(dir, 'NEW.md'), 'v2');
      spawnSync('git', ['add', 'NEW.md'], { cwd: dir });
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'v2'], { cwd: dir });
      expect(rebaseBranch(dir, 'jmaint1', job.branch, job.path).status).toBe('rebased');
    } finally {
      if (saved === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = saved;
    }
    const lines = fs.readFileSync(trace, 'utf8').split('\n');
    // the trace really covers the commits: the test repository's own commit above starts maintenance
    expect(lines.some((l) => /run_command: git maintenance run --auto/.test(l))).toBe(true);
    const ours = lines.filter((l) => /built-in: git .*(commit|rebase)/.test(l));
    expect(ours.length).toBeGreaterThanOrEqual(2);
    expect(lines.filter((l) => /run_command: git (maintenance run|gc) --auto/.test(l))).toHaveLength(1);
    discardWorktree(job.root, job.path, job.branch);
  }, 180_000);
});
