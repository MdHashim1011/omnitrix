import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A task that can never run as asked is refused when it is dispatched, before any job exists, any account is
// chosen or any quota is spent.

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gitRepo(): string {
  const dir = tempDir('omnitrix-refuse-repo-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

const jobFiles = () => (fs.existsSync(files.jobs()) ? fs.readdirSync(files.jobs()).filter((f) => f.endsWith('.json')) : []);
const agent = () => account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') });
// an account that is switched off keeps an accepted job queued, so nothing runs during the test
const idle = () => account({ id: 'api', baseUrl: 'http://127.0.0.1:9/v1', enabled: false, models: [makeModel('small-model-1b')] });

describe('a repo that is not a git repository', () => {
  it('is refused at dispatch, and no job is saved', () => {
    writeConfig([{ ...agent(), enabled: false }]);
    const engine = new Engine();
    const plain = tempDir('omnitrix-refuse-plain-');
    expect(() => engine.dispatch([{ title: 'c', type: 'code', prompt: 'p', repo: plain }])).toThrow(/not a git repository/);
    expect(() => engine.dispatch([{ title: 'r', type: 'review', prompt: 'p', repo: path.join(plain, 'missing') }])).toThrow(/not a git repository/);
    expect(jobFiles()).toEqual([]);
  });

  it('is told apart from a computer without Git', () => {
    writeConfig([{ ...agent(), enabled: false }]);
    const engine = new Engine();
    const real = gitRepo();
    const oldPath = process.env.PATH;
    process.env.PATH = tempDir('omnitrix-refuse-nogit-');
    try {
      const ask = () => engine.dispatch([{ title: 'c', type: 'code', prompt: 'p', repo: real }]);
      expect(ask).toThrow(/Git was not found.*https:\/\/git-scm\.com/);
      expect(ask).not.toThrow(/not a git repository/);
    } finally {
      process.env.PATH = oldPath;
    }
    expect(jobFiles()).toEqual([]);
  });

  it('is accepted when it is one', () => {
    writeConfig([{ ...agent(), enabled: false }]);
    const engine = new Engine();
    expect(engine.dispatch([{ title: 'c', type: 'code', prompt: 'p', repo: gitRepo() }])).toHaveLength(1);
  });
});

describe('a test program that cannot be found', () => {
  it('is refused at dispatch', () => {
    writeConfig([{ ...agent(), enabled: false }]);
    const engine = new Engine();
    const repo = gitRepo();
    expect(() => engine.dispatch([{ title: 'c', type: 'code', prompt: 'p', repo, test: ['no-such-program-omnitrix-x', 'test'] }])).toThrow(/no-such-program-omnitrix-x/);
    expect(() => engine.dispatch([{ title: 'c', type: 'code', prompt: 'p', repo, test: [path.join(repo, 'missing.exe')] }])).toThrow(/missing\.exe/);
    expect(jobFiles()).toEqual([]);
  });

  it('is accepted when it is on PATH', () => {
    writeConfig([{ ...agent(), enabled: false }]);
    const engine = new Engine();
    expect(engine.dispatch([{ title: 'c', type: 'code', prompt: 'p', repo: gitRepo(), test: ['node', '--version'] }])).toHaveLength(1);
  });
});

describe('a check in a pool where no account can check', () => {
  it('is refused at dispatch when every account is an agent program', () => {
    writeConfig([agent(), { ...idle(), enabled: false }]);
    const engine = new Engine();
    expect(() => engine.dispatch([{ title: 'w', type: 'writing', prompt: 'p', check: true, acceptance: 'a list' }])).toThrow(/check/);
    expect(() => engine.dispatch([{ title: 'w', type: 'writing', prompt: 'p', escalate: true, check: true, acceptance: 'a list' }])).toThrow(/check/);
    expect(jobFiles()).toEqual([]);
  });

  it('is refused when the only such account is of a banned provider', () => {
    writeConfig([agent(), { ...idle(), enabled: true, provider: 'deepseek' }], { bannedProviders: ['deepseek'] });
    const engine = new Engine();
    expect(() => engine.dispatch([{ title: 'w', type: 'writing', prompt: 'p', check: true, acceptance: 'a list' }])).toThrow(/check/);
  });

  it('is accepted when an account answers without tools', () => {
    writeConfig([{ ...agent(), enabled: false }, { ...idle(), enabled: true, baseUrl: 'http://127.0.0.1:9/v1' }]);
    const engine = new Engine();
    expect(engine.dispatch([{ title: 'w', type: 'writing', prompt: 'p', check: true, acceptance: 'a list', use: 'cx', strict: true }])).toHaveLength(1);
  });
});

describe('a task made again from one already accepted', () => {
  it('is not refused, so a retry or escalation fails where it can be seen', () => {
    writeConfig([{ ...agent(), enabled: false }]);
    const engine = new Engine();
    const plain = tempDir('omnitrix-refuse-plain-');
    const task = { title: 'c', type: 'code' as const, prompt: 'p', repo: plain, test: ['no-such-program-omnitrix-x'], check: true, acceptance: 'a' };
    expect(engine.dispatch([task], { retryOf: 'j-old' })).toHaveLength(1);
    expect(engine.dispatch([task], { escalatedFrom: 'j-old' })).toHaveLength(1);
  });
});
