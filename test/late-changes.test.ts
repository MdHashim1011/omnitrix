import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { files, loadConfig, saveConfig, writeJson } from '../src/store.js';
import { fingerprint } from '../src/team.js';
import type { Job } from '../src/types.js';
import { branchTip, createWorktree, finishWorktree } from '../src/worktree.js';
import { tempHome, writeConfig } from './helpers.js';

// Things that change between a look and what is done because of it: a file put in a checkout while its rebase
// runs, a rating saved while a test result is written, a shared folder read while other processes wait.

// set by a test: runs once, right before the rebase itself, after omnitrix looked at the job's checkout
let duringRebase: (() => void) | undefined;
vi.mock('../src/programs.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/programs.js')>();
  return {
    ...real,
    gitSync: (args: string[], options?: object) => {
      if (args.includes('rebase')) {
        const hook = duringRebase;
        duringRebase = undefined;
        hook?.();
      }
      return (real.gitSync as (a: string[], o?: object) => unknown)(args, options);
    },
  };
});

// how often a job's record is read, in and out of its lock
let locks = 0;
const reads = { locked: 0, free: 0 };
vi.mock('../src/store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/store.js')>();
  return {
    ...real,
    withLock: (file: string, fn: () => unknown) => (real.withLock as (f: string, g: () => unknown) => unknown)(file, () => {
      locks++;
      try {
        return fn();
      } finally {
        locks--;
      }
    }),
  };
});

vi.mock('../src/job-file.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/job-file.js')>();
  const counted = <T>(read: (id: string) => T) => (id: string) => {
    reads[locks ? 'locked' : 'free']++;
    return read(id);
  };
  return { ...real, loadJob: counted(real.loadJob), loadUsableJob: counted(real.loadUsableJob) };
});

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
  duringRebase = undefined;
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
});

const git = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const temp = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
};
const newEngine = () => {
  const engine = new Engine();
  cleanups.push(() => engine.close());
  return engine;
};
const save = (id: string, over: Partial<Job>) => {
  const now = Date.now();
  writeJson(path.join(files.jobs(), `${id}.json`), { id, status: 'done', createdAt: now, updatedAt: now, attempts: [], task: { title: 't', type: 'code', prompt: 'p' }, ...over });
};

/** A finished code job that added new.txt, whose repository moved on since. */
function finishedJob(id: string) {
  writeConfig([]);
  const repo = temp('omnitrix-late-');
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'v1');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'one');
  const wt = createWorktree(repo, id);
  fs.writeFileSync(path.join(wt.path, 'new.txt'), 'x');
  finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
  save(id, {
    task: { title: 't', type: 'code', prompt: 'p', repo },
    worktree: { path: wt.path, branch: wt.branch, gitDir: wt.gitDir, diffStat: '' },
    verify: { files: ['new.txt'], commit: branchTip(repo, wt.branch) },
  } as Partial<Job>);
  return { repo, wt, tip: branchTip(repo, wt.branch)! };
}

describe('a file put in the checkout while its rebase runs', () => {
  for (const [what, name, reason] of [['a new file', 'notes.txt', /files git does not track.*notes\.txt/], ['an edit', 'new.txt', /not committed.*new\.txt/]] as const) {
    it(`keeps the checkout and the branch as they are for ${what}`, async () => {
      const { repo, wt, tip } = finishedJob('jlate1');
      duringRebase = () => fs.writeFileSync(path.join(wt.path, name), 'my own text');
      expect(await newEngine().rebase('jlate1')).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(reason) });
      expect(fs.readFileSync(path.join(wt.path, name), 'utf8')).toBe('my own text');
      expect(branchTip(repo, wt.branch)).toBe(tip);
      // the checkout made for the rebase is gone again
      expect(fs.readdirSync(files.worktrees())).toEqual(['jlate1']);
    }, 180_000);
  }

  it('is not in the way of a rebase when nothing was put there', async () => {
    const { repo, wt, tip } = finishedJob('jlate2');
    expect(await newEngine().rebase('jlate2')).toMatchObject({ status: 'rebased' });
    expect(branchTip(repo, wt.branch)).not.toBe(tip);
  }, 180_000);
});

describe('saving what a rebase and its test found', () => {
  it("reads the job's record only under the job's lock, so a rating saved in between is not lost", () => {
    save('jsave1', { verify: { files: ['a'] }, worktree: { path: 'p', branch: 'b', diffStat: '' } });
    const engine = newEngine() as unknown as { getJob(id: string): Job; saveTest(j: Job, t: object): unknown; saveRebase(j: Job, o: object, v: object): void };
    const job = engine.getJob('jsave1');
    for (const run of [() => engine.saveTest(job, { command: 'x', status: 'passed' }), () => engine.saveRebase(job, { path: 'q', onto: 'c', diffStat: '', gitDir: 'g' }, { files: ['b'] })]) {
      reads.locked = reads.free = 0;
      run();
      expect(reads.free).toBe(0);
      expect(reads.locked).toBeGreaterThan(0);
    }
    const disk = JSON.parse(fs.readFileSync(path.join(files.jobs(), 'jsave1.json'), 'utf8')) as Job;
    expect(disk).toMatchObject({ verify: { files: ['b'] }, worktree: { path: 'q' }, rebased: { onto: 'c' } });
  });
});

it('keeps a test result when the lock of the job cannot be removed after the save', () => {
  save('jsave2', { verify: { files: ['a'] } });
  const engine = newEngine() as unknown as { getJob(id: string): Job; saveTest(j: Job, t: object): unknown };
  const job = engine.getJob('jsave2');
  const real = fs.rmSync;
  let blocked = 0;
  vi.spyOn(fs, 'rmSync').mockImplementation(((p: fs.PathLike, o?: fs.RmOptions) => {
    if (String(p).endsWith('jsave2.json.lock')) {
      blocked++;
      throw Object.assign(new Error('EPERM: held'), { code: 'EPERM' });
    }
    return real(p, o);
  }) as typeof fs.rmSync);
  expect(engine.saveTest(job, { command: 'x', status: 'passed' })).toMatchObject({ test: { status: 'passed' } });
  expect(blocked).toBeGreaterThan(0);
  expect(JSON.parse(fs.readFileSync(path.join(files.jobs(), 'jsave2.json'), 'utf8'))).toMatchObject({ verify: { test: { status: 'passed' } } });
});

describe('the shared folder of a team', () => {
  function joined() {
    const dir = temp('omnitrix-late-team-');
    const audit = path.join(dir, 'audit');
    fs.mkdirSync(audit);
    const file = path.join(dir, 'omnitrix.team.json');
    const text = JSON.stringify({ version: 1, name: 'Acme', auditDir: audit, accounts: [{ id: 'acme-api', provider: 'custom-openai', keyEnv: 'ACME_TEST_KEY', baseUrl: 'https://placeholder.invalid/v1', models: ['team-model'] }], budgets: { usdPerDay: 1 } });
    fs.writeFileSync(file, text);
    const cfg = loadConfig();
    cfg.settings.team = { file, user: 'dev@acme.com', sha256: fingerprint(text) };
    saveConfig(cfg);
    process.env.ACME_TEST_KEY = 'test-key';
    const engine = newEngine() as unknown as { config(): ReturnType<typeof loadConfig>; sharedCache?: { at: number }; seatFor(a: object, c: object, j: object, m: string): string | undefined };
    const config = engine.config();
    const acc = config.accounts.find((a) => a.id === 'acme-api')!;
    const take = (id: string) => engine.seatFor(acc, config, { id, task: { title: 't', type: 'writing', prompt: 'p' } }, 'team-model');
    return { engine, take, audit, file };
  }

  it('is not read while other processes wait for the seats of the team', () => {
    const { engine, take, audit } = joined();
    const real = fs.readdirSync;
    const looks: boolean[] = [];
    vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === path.resolve(audit)) looks.push(fs.existsSync(path.join(files.seats(), '.team', '.lock')));
      return (real as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readdirSync);
    expect(take('jteam1')).toBeTruthy();
    expect(looks.length).toBeGreaterThan(0);
    // about to be a minute old: read again before the lock rather than under it
    const before = looks.length;
    engine.sharedCache!.at = Date.now() - 59_000;
    take('jteam2');
    expect(looks.length).toBeGreaterThan(before);
    expect(looks).not.toContain(true);
    // and a fresh answer is used as it is
    const after = looks.length;
    take('jteam3');
    expect(looks.length).toBe(after);
  });

  it('gives no seat when the team file goes out of reach while the folder is read, since no budget can be checked', () => {
    const { take, audit, file } = joined();
    const real = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === path.resolve(audit) && fs.existsSync(file)) {
        // a slow read, in which the drive drops
        const now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now + 6000);
        fs.rmSync(file);
      }
      return (real as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readdirSync);
    expect(take('jteam4')).toBeUndefined();
  });
});

describe('cancelling the check of a finished job', () => {
  it('does not call the check cancelled when the process running it could not be told', () => {
    writeConfig([]);
    const pid = process.pid;
    const owner = `${pid}.other`;
    save('jchecked', { check: { status: 'pending', jobId: 'jchecker' } });
    save('jchecker', { status: 'running', checkOf: 'jchecked', owner, pid });
    fs.mkdirSync(files.owners(), { recursive: true });
    fs.writeFileSync(path.join(files.owners(), owner), '');
    // a folder where the note would go: it cannot be written
    fs.mkdirSync(path.join(files.jobs(), 'jchecker.cancel'));
    const engine = newEngine();
    expect(engine.cancel('jchecked')).toBe(false);
    expect(engine.getJob('jchecked')!.check!.status).toBe('pending');
    fs.rmdirSync(path.join(files.jobs(), 'jchecker.cancel'));
    expect(engine.cancel('jchecked')).toBe(true);
    // a check whose job is gone has nothing to tell
    save('jchecked2', { check: { status: 'pending', jobId: 'jnowhere' } });
    expect(engine.cancel('jchecked2')).toBe(true);
    expect(engine.getJob('jchecked2')!.check).toMatchObject({ status: 'unavailable', note: 'cancelled' });
  });
});
