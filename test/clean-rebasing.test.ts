import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { beat, OWNER } from '../src/owner.js';
import { files, readJson, writeJson } from '../src/store.js';
import { tempHome } from './helpers.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
let home = '';
beforeEach(() => {
  home = tempHome();
});

const old = Date.now() - 30 * 24 * 3600_000;

/** A finished job last changed a month ago, with its checkout in omnitrix's own folder. */
function oldJob(id: string): { record: string; tree: string } {
  const tree = path.join(files.worktrees(), id);
  fs.mkdirSync(tree, { recursive: true });
  fs.writeFileSync(path.join(tree, 'work.txt'), 'w');
  const record = path.join(files.jobs(), `${id}.json`);
  // the files are made now, so the work has to end now too for clean to take them for the job's own
  writeJson(record, { id, task: { title: 't', type: 'code', prompt: 'p' }, status: 'done', createdAt: old, updatedAt: old, attempts: [{ accountId: 'a', model: 'm', startedAt: old, endedAt: Date.now() + 60_000, ok: true }], worktree: { path: tree, branch: `omnitrix/${id}` } });
  return { record, tree };
}

const clean = (...args: string[]) => spawnSync(process.execPath, [cli, 'clean', ...args], { env: { ...process.env, OMNITRIX_HOME: home }, encoding: 'utf8' });

describe('omnitrix clean and a rebase', () => {
  // A rebase can run for up to an hour on a job last changed long ago, and saves the record again at its end.
  it('leaves a job alone while a live process rebases it', () => {
    const { record, tree } = oldJob('jrebasing1');
    const claim = path.join(files.jobs(), 'jrebasing1.rebasing');
    fs.writeFileSync(claim, JSON.stringify({ pid: process.pid }));
    fs.utimesSync(claim, old / 1000, old / 1000);
    expect(clean().status).toBe(0);
    expect(fs.existsSync(record)).toBe(true);
    expect(fs.existsSync(path.join(tree, 'work.txt'))).toBe(true);
    expect(fs.existsSync(claim)).toBe(true);
  });

  // `omnitrix rebase` runs the test in its own process, which is named as the test's runner.
  it('cleans a job whose rebase test runner is gone, though the job owner lives', () => {
    const { record, tree } = oldJob('jrunner1');
    const job = readJson<Record<string, unknown>>(record, {});
    // without a note of when the test ended, what came after the last save of the record would be kept
    writeJson(record, { ...job, updatedAt: Date.now() + 1, pid: process.pid, verify: { files: [], outside: [], test: { command: 't', status: 'running', runner: '2000000000.deadbeef' } } });
    expect(clean('--days', '0').status).toBe(0);
    expect(fs.existsSync(record)).toBe(false);
    expect(fs.existsSync(tree)).toBe(false);
  });

  it('leaves a job alone while its rebase test runner lives, though the job owner is gone', () => {
    const { record, tree } = oldJob('jrunner2');
    beat();
    const job = readJson<Record<string, unknown>>(record, {});
    writeJson(record, { ...job, owner: '2000000000.deadbeef', pid: 2_000_000_000, verify: { files: [], outside: [], test: { command: 't', status: 'running', runner: OWNER } } });
    expect(clean().status).toBe(0);
    expect(fs.existsSync(record)).toBe(true);
    expect(fs.existsSync(path.join(tree, 'work.txt'))).toBe(true);
  });

  it('cleans a job whose rebase claim was left by a process that is gone, and the claim with it', () => {
    const { record, tree } = oldJob('jrebasing2');
    const claim = path.join(files.jobs(), 'jrebasing2.rebasing');
    fs.writeFileSync(claim, JSON.stringify({ owner: '2000000000.deadbeef', pid: 2_000_000_000 }));
    fs.utimesSync(claim, old / 1000, old / 1000);
    expect(clean().status).toBe(0);
    expect(fs.existsSync(record)).toBe(false);
    expect(fs.existsSync(tree)).toBe(false);
    expect(fs.existsSync(claim)).toBe(false);
  });
});
