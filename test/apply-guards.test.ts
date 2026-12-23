import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyJobs, describeApply } from '../src/apply.js';
import { files } from '../src/store.js';
import type { Job } from '../src/types.js';
import { tempHome } from './helpers.js';

// What a job must not be able to do through `omnitrix apply`, and what a write that fails must leave behind.

// set by a test: takes the place of a git command; undefined lets git run
let instead: ((args: string[]) => object | undefined) | undefined;
vi.mock('../src/programs.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/programs.js')>();
  return { ...real, gitSync: (args: string[], options?: object) => instead?.(args) ?? (real.gitSync as (a: string[], o?: object) => unknown)(args, options) };
});

const cleanups: (() => unknown)[] = [];
let dir = '';
let base = '';
const git = (args: string[], o: { input?: string; index?: string } = {}) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...args], { cwd: dir, encoding: 'utf8', input: o.input, env: { ...process.env, ...(o.index ? { GIT_INDEX_FILE: o.index } : {}) } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const at = (file: string) => path.join(dir, file);
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  fs.writeFileSync(at(file), text);
};
const read = (file: string) => fs.readFileSync(at(file), 'utf8');
const commit = () => {
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'more']);
  base = git(['rev-parse', 'HEAD']);
};
beforeEach(() => {
  tempHome();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix guards & co-'));
  const made = dir;
  cleanups.push(() => fs.rmSync(made, { recursive: true, force: true, maxRetries: 5 }));
  git(['init', '-q', '-b', 'main']);
  git(['config', 'core.autocrlf', 'false']);
  for (const f of ['a.txt', 'b.txt', 'folder/c.txt']) write(f, `${f}\n`);
  commit();
});
afterEach(async () => {
  instead = undefined;
  while (cleanups.length) await cleanups.pop()!();
});

/** A finished job with these changes, made inside git alone, because Windows cannot write some of the names. */
function job(id: string, changes: Record<string, string | null>): Job {
  const index = path.join(dir, '.git', `index-${id}`);
  const plain = ['-c', 'core.protectNTFS=false', '-c', 'core.protectHFS=false', '-c', 'core.ignorecase=false'];
  git(['read-tree', base], { index });
  for (const [file, text] of Object.entries(changes)) {
    if (text === null) git([...plain, 'update-index', '--force-remove', '--', file], { index });
    else git([...plain, 'update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '--stdin'], { input: text })},${file}`], { index });
  }
  const tip = git(['commit-tree', git(['write-tree'], { index }), '-p', base, '-m', id]);
  fs.rmSync(index);
  git(['branch', `omnitrix/${id}`, tip]);
  return {
    id, status: 'done', createdAt: 1, updatedAt: 1, attempts: [], task: { title: id, type: 'code', prompt: 'x', repo: dir },
    worktree: { path: path.join(files.worktrees(), id), branch: `omnitrix/${id}` },
    verify: { files: Object.keys(changes), commit: tip, test: { command: 'npm test', status: 'passed' } },
  } as unknown as Job;
}
const fine = () => ({ branchMoved: false, uncommitted: [] as string[] });
/** Every file in the checkout with its text, and what git says about it. */
const state = () => {
  const all: Record<string, string> = {};
  const walk = (folder: string) => {
    for (const e of fs.readdirSync(at(folder), { withFileTypes: true })) {
      const name = folder ? `${folder}/${e.name}` : e.name;
      if (name === '.git') continue;
      if (e.isDirectory()) all[`${name}/`] = '';
      if (e.isDirectory()) walk(name);
      else all[name] = e.isFile() ? read(name) : 'link';
    }
  };
  walk('');
  return { all, status: git(['status', '--porcelain', '--ignored']), head: git(['rev-parse', 'HEAD']) };
};
function refused(jobs: Job[], why: RegExp) {
  const before = state();
  const out = applyJobs(jobs, fine);
  expect(describeApply(out)).toMatch(why);
  expect(out.status).toBe('not_possible');
  expect(state()).toEqual(before);
}
const ACTS = /acts on by itself/;

describe('omnitrix apply refuses names that Windows reads as another name', () => {
  it.each([
    'CLAUDE~1/settings.json', 'sub/GITATT~1', 'MCP~1.JSO', 'CLAU1A~1/x', 'git~1/hooks/x',
    '.claude./settings.json', '.Claude /settings.json', '.mcp.json::$DATA', '.gitattributes. .', '.claude::$INDEX_ALLOCATION/settings.json', '.cl\u200caude/settings.json',
  ])('%s', (name) => refused([job('jaaaa1', { [name]: '{}\n' })], ACTS));

  it('and takes names that only look a little like them', () => {
    expect(applyJobs([job('jaaaa1', { 'notes~old.txt': 'x\n', 'claude/settings.json': 'x\n', 'a.mcp.json': 'x\n' })], fine).status).toBe('applied');
  });
});

describe('omnitrix apply refuses git hooks', () => {
  it('in a folder of the repository that core.hooksPath names', () => {
    git(['config', 'core.hooksPath', 'tools/hooks']);
    refused([job('jaaaa1', { 'tools/hooks/pre-commit': 'x\n' })], ACTS);
    git(['config', 'core.hooksPath', at('tools/hooks')]);
    refused([job('jaaaa2', { 'tools/hooks/pre-commit': 'x\n' })], ACTS);
    expect(applyJobs([job('jaaaa3', { 'tools/other.txt': 'x\n' })], fine).status).toBe('applied');
  });

  it('in .husky, also when git is not set to use it', () => refused([job('jaaaa1', { 'web/.husky/pre-commit': 'x\n' })], ACTS));
});
