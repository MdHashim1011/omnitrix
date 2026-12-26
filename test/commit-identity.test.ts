import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createWorktree, finishWorktree } from '../src/worktree.js';
import { tempHome } from './helpers.js';

// Whose name the commit of a job carries. git is not asked for it first; the commit itself refuses to guess a name.

const started = vi.hoisted(() => [] as string[][]);
vi.mock('../src/programs.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/programs.js')>();
  return { ...real, gitSync: (args: string[], options: never) => (started.push(args), real.gitSync(args, options)) };
});

let dir = '';
const saved = { ...process.env };
const git = (...a: string[]) => {
  const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

beforeEach(() => {
  tempHome();
  for (const k of Object.keys(process.env)) if (/^(GIT_(AUTHOR|COMMITTER)_|EMAIL$)/.test(k)) delete process.env[k];
  // a computer whose git knows no user
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-identity-'));
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'no-global-settings');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  git('add', 'a.txt');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'one');
});
afterEach(() => {
  for (const k of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'EMAIL', ...Object.keys(saved).filter((n) => /^GIT_(AUTHOR|COMMITTER)_/.test(n))]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

let n = 0;
function commitOfJob(): string {
  const wt = createWorktree(dir, `jidentity${n++}`);
  fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b');
  started.length = 0;
  finishWorktree(wt.path, 'the job', wt.gitDir, { base: wt.base, branch: wt.branch, root: wt.root });
  return git('log', '-1', '--format=%an <%ae>, %cn <%ce>', wt.branch);
}
const count = (word: string) => started.filter((a) => a.includes(word)).length;

it('is that of the user, without asking git for it first', () => {
  git('config', 'user.name', 'Owner');
  git('config', 'user.email', 'owner@example.com');
  expect(commitOfJob()).toBe('Owner <owner@example.com>, Owner <owner@example.com>');
  expect([count('config'), count('commit')]).toEqual([0, 1]);
  // many computers let git guess an address, so it is told not to
  expect(started.find((a) => a.includes('commit'))).toContain('user.useConfigOnly=true');
}, 60_000);

it('is that of omnitrix when git knows no user, never one that git guessed', () => {
  expect(commitOfJob()).toBe('omnitrix <omnitrix@localhost>, omnitrix <omnitrix@localhost>');
  git('config', 'user.name', 'Owner');
  expect(commitOfJob()).toBe('omnitrix <omnitrix@localhost>, omnitrix <omnitrix@localhost>');
}, 60_000);

it('keeps the address of a user who set no name', () => {
  git('config', 'user.email', 'owner@example.com');
  // git takes the name from the account on this computer, as it does for the user's own commits; some have none
  process.env.GIT_AUTHOR_NAME = 'From the environment';
  process.env.GIT_COMMITTER_NAME = 'From the environment';
  try {
    expect(commitOfJob()).toBe('From the environment <owner@example.com>, From the environment <owner@example.com>');
  } finally {
    delete process.env.GIT_AUTHOR_NAME;
    delete process.env.GIT_COMMITTER_NAME;
  }
}, 60_000);

it('keeps that address also when git has to take the name from the account on this computer', () => {
  git('config', 'user.email', 'owner@example.com');
  try {
    expect(commitOfJob()).toMatch(/<owner@example.com>, .*<owner@example.com>$/);
  } catch (err) {
    // an account without a name, for which git refuses the user's own commits as well
    expect(String(err)).toMatch(/commit/);
  }
  expect(count('commit')).toBe(2);
  expect(started.flat().join(' ')).not.toContain('omnitrix@localhost');
}, 60_000);

it('is not tried again when the commit failed for another reason, such as a key that cannot sign', () => {
  git('config', 'user.name', 'Owner');
  git('config', 'user.email', 'owner@example.com');
  git('config', 'commit.gpgsign', 'true');
  git('config', 'gpg.program', path.join(dir, 'no-such-program'));
  expect(() => commitOfJob()).toThrow(/commit/);
  expect(count('commit')).toBe(1);
}, 60_000);
