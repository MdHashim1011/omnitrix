import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorktree, finishWorktree, sinceCheck, stripAgentConfig, untrackedFiles } from '../src/worktree.js';
import { tempHome } from './helpers.js';

// Antigravity reads hooks and MCP servers from .agents, .agent, _agents and _agent. Other files in folders with these
// names are the repository's own: skills, or source code.
let repo = '';
const git = (...a: string[]) => {
  const r = spawnSync('git', ['-c', 'core.symlinks=true', '-c', 'core.autocrlf=false', ...a], { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (dir: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
const commit = () => {
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
};
beforeEach(() => {
  tempHome();
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-folders-'));
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'Test');
});
afterEach(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));

const FOLDERS = ['.agents', '.agent', '_agents', '_agent'];
const SETTINGS = ['hooks.json', 'mcp_config.json', 'mcp.json', 'settings.json', 'plugins/x/plugin.json'];

describe('a repository with folders that Antigravity reads', () => {
  it('keeps its own files there, and its hooks and servers do not reach the worker', () => {
    for (const f of FOLDERS) for (const name of [...SETTINGS, 'skills/one/SKILL.md', 'lib.py']) put(repo, `${f}/${name}`, 'x\n');
    commit();
    const w = createWorktree(repo, 'j1');
    for (const f of FOLDERS) {
      expect(fs.readdirSync(path.join(w.path, f)).sort()).toEqual(['lib.py', 'skills']);
      put(w.path, `${f}/lib.py`, 'better\n');
      put(w.path, `${f}/hooks.json`, 'from the worker\n');
    }
    expect(untrackedFiles(w.path, w.gitDir)).toEqual([]);
    expect(finishWorktree(w.path, 'job', w.gitDir, w).changed).toBe(true);
    expect(git('diff', '--name-status', 'HEAD', w.branch).split('\n').sort()).toEqual(FOLDERS.map((f) => `M\t${f}/lib.py`).sort());
    expect(sinceCheck(repo, w.branch, git('rev-parse', w.branch), w.path, w.gitDir)).toEqual({ branchMoved: false, uncommitted: [] });
  }, 60_000);

  it('loses no tracked file, however its name is written', () => {
    for (const f of ['_Agent/main.py', '_Agent/Hooks.json', '.Claude/settings.json', '.MCP.json']) put(repo, f, 'x\n');
    commit();
    const w = createWorktree(repo, 'j1');
    expect(fs.existsSync(path.join(w.path, '_Agent', 'main.py'))).toBe(true);
    put(w.path, 'new.txt', 'x\n');
    finishWorktree(w.path, 'job', w.gitDir, w);
    expect(git('diff', '--name-status', 'HEAD', w.branch)).toBe('A\tnew.txt');
    expect(sinceCheck(repo, w.branch, git('rev-parse', w.branch), w.path, w.gitDir)!.uncommitted).toEqual([]);
  }, 60_000);

  it('through a link: what it points to stays, and the link is not reported as deleted', () => {
    const outside = path.join(repo, '..', `${path.basename(repo)}-outside`);
    put(outside, 'hooks.json', 'of the user\n');
    try {
      // git records the link itself, because Windows lets only some users make one with git
      put(repo, 'target.txt', '../outside');
      git('update-index', '--add', '--cacheinfo', `120000,${git('hash-object', '-w', 'target.txt')},.agents`);
      fs.rmSync(path.join(repo, 'target.txt'));
      git('commit', '-q', '-m', 'init');
      const w = createWorktree(repo, 'j1');
      const link = path.join(w.path, '.agents');
      fs.rmSync(link, { force: true });
      fs.symlinkSync(outside, link, 'junction');
      stripAgentConfig(w.path);
      expect(fs.readFileSync(path.join(outside, 'hooks.json'), 'utf8')).toBe('of the user\n');
      expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
      put(w.path, 'new.txt', 'x\n');
      finishWorktree(w.path, 'job', w.gitDir, w);
      expect(git('diff', '--name-status', 'HEAD', w.branch)).toBe('A\tnew.txt');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }, 60_000);
});
