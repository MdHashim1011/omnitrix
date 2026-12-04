import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createScratch, createWorktree, discardWorktree, finishWorktree, rebaseBranch, removeScratch } from '../src/worktree.js';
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
  }, 60_000);
});
