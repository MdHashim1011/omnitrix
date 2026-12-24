import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createWorktree, discardWorktree, finishWorktree } from '../src/worktree.js';
import { files, homeDir } from '../src/store.js';
import { tempHome } from './helpers.js';

beforeEach(() => {
  tempHome();
});

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-planted-'));
  const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  g('init', '-q');
  fs.writeFileSync(path.join(dir, 'README.md'), 'v1');
  g('add', '-A');
  g('commit', '-q', '-m', 'init');
  return dir;
}

/** A hook that leaves a marker, written where a worker could put it. */
function plant(folder: string, marker: string): void {
  fs.mkdirSync(folder, { recursive: true });
  for (const name of ['post-commit', 'reference-transaction', 'post-checkout']) {
    const hook = path.join(folder, name);
    fs.writeFileSync(hook, `#!/bin/sh\necho ${name} >> "${marker.replace(/\\/g, '/')}"\n`);
    fs.chmodSync(hook, 0o755);
  }
}

describe('hooks a worker plants', () => {
  // A worker's checkout is worktrees/<job id>, so a folder of hooks beside it is "../<name>" to the worker.
  it('do not run when omnitrix commits the job, from beside the checkout or from omnitrix\'s own folder', () => {
    const r = repo();
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-planted-marker-')), 'ran');
    const job = createWorktree(r, 'jplant1');
    fs.writeFileSync(path.join(job.path, 'work.txt'), 'w');
    // every folder git could have been pointed at for "no hooks", now or before
    plant(path.join(files.worktrees(), '.no-hooks'), marker);
    for (const name of fs.readdirSync(homeDir())) {
      const at = path.join(homeDir(), name);
      if (/hook/i.test(name) && fs.statSync(at).isDirectory()) plant(at, marker);
    }
    const fin = finishWorktree(job.path, 'work', job.gitDir, { base: job.base, branch: job.branch });
    expect(fin.changed).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    discardWorktree(job.root, job.path, job.branch);
  }, 180_000);
});
