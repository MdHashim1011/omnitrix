import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OWNER } from '../src/owner.js';
import { files, readJson, writeJson } from '../src/store.js';
import { tempHome } from './helpers.js';

const hooks = vi.hoisted(() => ({ beforeClaim: undefined as undefined | ((file: string) => void), atPrune: undefined as undefined | ((dir: string) => void) }));

vi.mock('../src/claim.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/claim.js')>();
  return {
    ...real,
    claimFile: (file: string) => {
      hooks.beforeClaim?.(file);
      return real.claimFile(file);
    },
  };
});

vi.mock('../src/worktree.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/worktree.js')>();
  return {
    ...real,
    pruneWorktree: (dir: string) => {
      hooks.atPrune?.(dir);
      return real.pruneWorktree(dir);
    },
  };
});

const { cleanOld } = await import('../src/clean.js');
const { Engine } = await import('../src/engine.js');

beforeEach(() => {
  tempHome();
  hooks.beforeClaim = undefined;
  hooks.atPrune = undefined;
});

const old = Date.now() - 30 * 24 * 3600_000;

function oldJob(id: string): { record: string; tree: string; claim: string } {
  const tree = path.join(files.worktrees(), id);
  fs.mkdirSync(tree, { recursive: true });
  fs.writeFileSync(path.join(tree, 'work.txt'), 'w');
  const record = path.join(files.jobs(), `${id}.json`);
  // the files are made now, so the work has to end now too for clean to take them for the job's own
  writeJson(record, { id, task: { title: 't', type: 'code', prompt: 'p' }, status: 'done', createdAt: old, updatedAt: old, attempts: [{ accountId: 'a', model: 'm', startedAt: old, endedAt: Date.now() + 60_000, ok: true }], worktree: { path: tree, branch: `omnitrix/${id}` } });
  return { record, tree, claim: path.join(files.jobs(), `${id}.rebasing`) };
}

describe('omnitrix clean holds the rebase claim', () => {
  // Without the claim, a rebase could start between clean's look at the claim and the removal, and clean would
  // remove the checkout the rebase is testing in.
  it('while it removes a job, so a rebase that starts then is refused', async () => {
    const { record, tree, claim } = oldJob('jcleanhold1');
    const held: (string | undefined)[] = [];
    hooks.atPrune = () => {
      held.push(readJson<{ owner?: string } | null>(claim, null)?.owner);
    };
    expect(cleanOld({ days: 14 }).jobs).toBe(1);
    expect(held).toEqual([OWNER]);
    expect(fs.existsSync(record)).toBe(false);
    expect(fs.existsSync(tree)).toBe(false);
    // released once the job is gone
    expect(fs.existsSync(claim)).toBe(false);
  });

  it('and a rebase asked for while clean holds it does not start', async () => {
    const { claim } = oldJob('jcleanhold2');
    const engine = new Engine();
    const answers: unknown[] = [];
    let pending: Promise<unknown> | undefined;
    hooks.atPrune = () => {
      expect(fs.existsSync(claim)).toBe(true);
      pending = engine.rebase('jcleanhold2').then((a) => answers.push(a));
    };
    cleanOld({ days: 14 });
    await pending;
    expect(answers).toEqual([{ status: 'not_possible', reason: 'another rebase of this job is running, or omnitrix clean is removing it' }]);
  });

  // A rebase that ended just before clean took the claim has saved the job anew, with a new checkout.
  it('and reads the job again once it holds it', () => {
    const { record, tree } = oldJob('jcleanreread1');
    hooks.beforeClaim = (file) => {
      if (!file.endsWith('jcleanreread1.rebasing')) return;
      const job = readJson<Record<string, unknown>>(record, {});
      writeJson(record, { ...job, updatedAt: Date.now() });
    };
    expect(cleanOld({ days: 14 }).jobs).toBe(0);
    expect(fs.existsSync(record)).toBe(true);
    expect(fs.existsSync(path.join(tree, 'work.txt'))).toBe(true);
  });

  it('and leaves a job alone when a live process holds the claim', () => {
    const { record, tree, claim } = oldJob('jcleanlive1');
    fs.writeFileSync(claim, JSON.stringify({ owner: OWNER, pid: process.pid }));
    expect(cleanOld({ days: 14 }).jobs).toBe(0);
    expect(fs.existsSync(record)).toBe(true);
    expect(fs.existsSync(path.join(tree, 'work.txt'))).toBe(true);
    expect(fs.existsSync(claim)).toBe(true);
  });

  // A rebase blocked for minutes in a git call, or on a computer that just woke, has an old heartbeat.
  it('and leaves a job alone while the claim\'s process runs, though its heartbeat is old', () => {
    const { record, tree, claim } = oldJob('jcleanstale1');
    fs.writeFileSync(claim, JSON.stringify({ owner: `${process.pid}.0ldbeat0`, pid: process.pid }));
    expect(cleanOld({ days: 14 }).jobs).toBe(0);
    expect(fs.existsSync(record)).toBe(true);
    expect(fs.existsSync(path.join(tree, 'work.txt'))).toBe(true);
    expect(fs.existsSync(claim)).toBe(true);
  });

  // A verdict given while clean removes the checkout must not be lost with the record.
  it('and keeps a record saved again while it removed the checkout', () => {
    const { record } = oldJob('jcleansaved1');
    hooks.atPrune = () => {
      const job = readJson<Record<string, unknown>>(record, {});
      writeJson(record, { ...job, verdict: 'accepted', updatedAt: Date.now() });
    };
    cleanOld({ days: 14 });
    expect(readJson<{ verdict?: string } | null>(record, null)?.verdict).toBe('accepted');
  });

  it('but a dry run takes no claim', () => {
    const { record, tree } = oldJob('jcleandry1');
    const claims: string[] = [];
    hooks.beforeClaim = (file) => claims.push(file);
    expect(cleanOld({ days: 14, dryRun: true }).jobs).toBe(1);
    expect(claims).toEqual([]);
    expect(fs.readdirSync(files.jobs()).filter((n) => n.includes('.rebasing'))).toEqual([]);
    expect(fs.existsSync(record)).toBe(true);
    expect(fs.existsSync(tree)).toBe(true);
  });

  // An old claim left by a process that is gone is taken over and released, never removed while a rebase may be
  // taking it over at the same moment.
  it('when it removes an old claim left by a process that is gone', () => {
    const claim = path.join(files.jobs(), 'jcleanlitter1.rebasing');
    fs.mkdirSync(files.jobs(), { recursive: true });
    fs.writeFileSync(claim, JSON.stringify({ owner: '2000000000.deadbeef', pid: 2_000_000_000 }));
    fs.utimesSync(claim, old / 1000, old / 1000);
    const claims: string[] = [];
    hooks.beforeClaim = (file) => claims.push(path.basename(file));
    cleanOld({ days: 14 });
    expect(claims).toEqual(['jcleanlitter1.rebasing']);
    expect(fs.existsSync(claim)).toBe(false);
  });

  it('and keeps an old claim that a live process holds', () => {
    const claim = path.join(files.jobs(), 'jcleanlitter2.rebasing');
    fs.mkdirSync(files.jobs(), { recursive: true });
    fs.writeFileSync(claim, JSON.stringify({ owner: OWNER, pid: process.pid }));
    fs.utimesSync(claim, old / 1000, old / 1000);
    cleanOld({ days: 14 });
    expect(fs.existsSync(claim)).toBe(true);
  });
});
