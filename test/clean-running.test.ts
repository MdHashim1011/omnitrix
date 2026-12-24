import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanOld } from '../src/clean.js';
import { OWNER } from '../src/owner.js';
import { files, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { tempHome } from './helpers.js';

// `omnitrix clean --days 0` treats everything as old, also what a job uses at this moment.

const HOUR = 3600_000;
beforeEach(() => {
  tempHome();
  fs.mkdirSync(files.jobs(), { recursive: true });
  fs.mkdirSync(files.worktrees(), { recursive: true });
});
afterEach(() => vi.restoreAllMocks());

const record = (id: string) => path.join(files.jobs(), `${id}.json`);
const save = (id: string, over: Partial<Job>) =>
  writeJson(record(id), { id, task: { title: 't', type: 'review', prompt: 'p' }, status: 'done', createdAt: Date.now() - HOUR, updatedAt: Date.now() - HOUR, attempts: [], ...over });
/** A process id that no process has. */
const gone = () => spawnSync(process.execPath, ['-e', '']).pid;

describe('the read-only copy of a job', () => {
  const copy = (id: string) => {
    const dir = path.join(files.worktrees(), `${id}-ro-abc`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    fs.utimesSync(dir, (Date.now() - HOUR) / 1000, (Date.now() - HOUR) / 1000);
    return dir;
  };

  it.each<[string, Partial<Job>]>([
    ['runs', { status: 'running' }],
    ['is being checked', { check: { status: 'pending' } } as Partial<Job>],
  ])('stays while the job %s', (_what, over) => {
    save('jrunning1', { owner: OWNER, pid: process.pid, ...over });
    const dir = copy('jrunning1');
    for (const dryRun of [true, false]) expect(cleanOld({ days: 0, dryRun })).toMatchObject({ jobs: 0, trees: 0 });
    expect(fs.existsSync(path.join(dir, 'a.txt'))).toBe(true);
  });

  it.each<[string, Partial<Job>]>([
    ['the job has ended', { owner: OWNER, pid: process.pid }],
    ['the process that ran the job is gone', { status: 'running', owner: `${gone()}.abcd1234` }],
  ])('goes when %s', (_what, over) => {
    save('jcrashed1', over);
    const dir = copy('jcrashed1');
    expect(cleanOld({ days: 0 }).trees).toBe(1);
    expect(fs.existsSync(dir)).toBe(false);
  });
});

describe('a cancel note', () => {
  const note = (id: string) => {
    const file = path.join(files.jobs(), `${id}.cancel`);
    fs.writeFileSync(file, '');
    fs.utimesSync(file, (Date.now() - 5000) / 1000, (Date.now() - 5000) / 1000);
    return file;
  };

  it('stays until the job has read it', () => {
    save('jcancel01', { status: 'running', owner: OWNER, pid: process.pid });
    const file = note('jcancel01');
    cleanOld({ days: 0 });
    expect(fs.existsSync(file)).toBe(true);
  });

  it('goes once its job has ended or is gone', () => {
    save('jcancel02', {});
    const left = [note('jcancel02'), note('jcancel03')];
    cleanOld({ days: 0 });
    expect(left.map((f) => fs.existsSync(f))).toEqual([false, false]);
  });
});

it('says the same about a checkout that is already gone in a dry run and in a real one', () => {
  save('jnotree01', { worktree: { path: path.join(files.worktrees(), 'jnotree01'), branch: 'omnitrix/jnotree01' } });
  expect(cleanOld({ days: 0, dryRun: true })).toMatchObject({ jobs: 1, trees: 0 });
  expect(cleanOld({ days: 0 })).toMatchObject({ jobs: 1, trees: 0 });
});

it('never follows a link that is named like a read-only copy', () => {
  const target = path.join(files.jobs(), '..', 'elsewhere');
  fs.mkdirSync(target);
  fs.utimesSync(target, 1, 1);
  const link = path.join(files.worktrees(), 'jlinked01-ro-abc');
  fs.symlinkSync(target, link, 'junction');
  const seen: string[] = [];
  for (const name of ['statSync', 'existsSync'] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    vi.spyOn(fs, name).mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      seen.push(String(p));
      return real(p, ...rest);
    }) as never);
  }
  for (const dryRun of [true, false]) expect(cleanOld({ days: 14, dryRun }).trees).toBe(0);
  expect(seen).not.toContain(link);
});
