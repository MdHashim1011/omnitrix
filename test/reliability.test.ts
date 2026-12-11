import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { files, readJson, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

const closers: (() => unknown)[] = [];
beforeEach(() => tempHome());
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

function busy(code: string) {
  return Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
}

describe('writeJson', () => {
  it('retries a refused rename instead of writing the file in place', () => {
    const file = path.join(process.env.OMNITRIX_HOME!, 'x.json');
    writeJson(file, { v: 1 });
    const real = fs.renameSync;
    let refused = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (refused++ < 2) throw busy('EPERM');
      real(from, to);
    });
    const direct = vi.spyOn(fs, 'writeFileSync');
    writeJson(file, { v: 2 });
    expect(readJson(file, null)).toEqual({ v: 2 });
    // the only write goes to the temp file; the target is never truncated and rewritten
    expect(direct.mock.calls.every(([target]) => String(target) !== file)).toBe(true);
  });

  it('keeps the old file and leaves no temp file when the rename never succeeds', () => {
    const file = path.join(process.env.OMNITRIX_HOME!, 'y.json');
    writeJson(file, { v: 1 });
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw busy('EBUSY');
    });
    expect(() => writeJson(file, { v: 2 })).toThrow(/EBUSY/);
    vi.restoreAllMocks();
    expect(readJson(file, null)).toEqual({ v: 1 });
    expect(fs.readdirSync(process.env.OMNITRIX_HOME!).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});

describe('jobs owned by another process', () => {
  let other: ChildProcess | undefined;
  afterEach(() => {
    other?.kill();
    other = undefined;
  });

  function liveForeignPid(): number {
    other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    return other.pid!;
  }

  function writeJob(over: Partial<Job>): Job {
    const now = Date.now();
    const job: Job = { id: `jtest${Math.random().toString(36).slice(2, 8)}`, task: { title: 't', type: 'writing', prompt: 'q' }, status: 'running', createdAt: now, updatedAt: now, attempts: [], ...over };
    writeJson(path.join(files.jobs(), `${job.id}.json`), job);
    return job;
  }

  it('asks the live owner to cancel and leaves its job record alone', () => {
    writeConfig([account({ id: 'a' })]);
    const job = writeJob({ pid: liveForeignPid() });
    const engine = new Engine();
    expect(engine.cancel(job.id)).toBe(true);
    expect(fs.existsSync(path.join(files.jobs(), `${job.id}.cancel`))).toBe(true);
    expect(readJson<Job | null>(path.join(files.jobs(), `${job.id}.json`), null)!.status).toBe('running');
  });

  it('cancels directly when the owner is gone', () => {
    writeConfig([account({ id: 'a' })]);
    const engine = new Engine();
    // written after the engine started, so startup recovery has not seen it
    const job = writeJob({ pid: 2_000_000_000 });
    expect(engine.cancel(job.id)).toBe(true);
    expect(readJson<Job | null>(path.join(files.jobs(), `${job.id}.json`), null)!.status).toBe('cancelled');
  });

  it('lists jobs other processes created after this one started, in their current state', () => {
    writeConfig([account({ id: 'a' })]);
    const engine = new Engine();
    const job = writeJob({ pid: liveForeignPid(), status: 'done' });
    const listed = engine.listJobs(10).find((j) => j.id === job.id);
    expect(listed?.status).toBe('done');
  });

  it('masks keys in the reason an account is shown as failing', async () => {
    const p = await mockProvider(() => ({ status: 401, json: { error: { message: 'Incorrect API key provided: sk-abcdefghijklmnop1234' } } }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'k', type: 'bulk', prompt: 'x' }]);
    await engine.wait([job!.id], 5);
    const reason = engine.pool()[0]!.reason ?? '';
    expect(reason).toMatch(/API key/);
    expect(reason).not.toContain('abcdefghijklmnop1234');
  });

  it('lists the newest jobs first when there are more than the limit', () => {
    writeConfig([account({ id: 'a' })]);
    const engine = new Engine();
    // job ids start with the creation time in base 36, like the engine's own ids
    const at = (ms: number) => `j${ms.toString(36)}abcd`;
    const now = Date.now();
    for (const ms of [now - 3000, now - 2000, now - 1000]) writeJob({ id: at(ms), createdAt: ms, status: 'done', pid: 2_000_000_000 });
    expect(engine.listJobs(2).map((j) => j.id)).toEqual([at(now - 1000), at(now - 2000)]);
  });

  it('keeps a verdict when the stats file cannot be saved', async () => {
    const p = await mockProvider(() => ({ json: chatReply('ok') }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'v', type: 'bulk', prompt: 'x' }]);
    await engine.wait([job!.id], 5);
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw busy('EBUSY');
    });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(engine.verdict(job!.id, true)?.verdict).toBe('accepted');
  });

  it('reads the latest state of a job another process owns', () => {
    writeConfig([account({ id: 'a' })]);
    const job = writeJob({ pid: liveForeignPid() });
    const engine = new Engine();
    writeJson(path.join(files.jobs(), `${job.id}.json`), { ...job, status: 'done', updatedAt: Date.now() });
    expect(engine.getJob(job.id)!.status).toBe('done');
  });

  it('owner stops its own job when it finds a cancel request', async () => {
    const p = await mockProvider(() => ({ json: chatReply('ok'), delayMs: 5000 }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true, concurrency: 1 })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'slow', type: 'bulk', prompt: 'x' }]);
    fs.writeFileSync(path.join(files.jobs(), `${job!.id}.cancel`), '');
    const [after] = await engine.wait([job!.id], 4);
    expect(after!.status).toBe('cancelled');
    expect(fs.existsSync(path.join(files.jobs(), `${job!.id}.cancel`))).toBe(false);
  });

  it('marks a job interrupted even when its dead owner stopped days ago, keeping its age', () => {
    writeConfig([account({ id: 'a' })]);
    const old = Date.now() - 5 * 24 * 3600_000;
    const job = writeJob({ pid: 2_000_000_000, updatedAt: old });
    new Engine();
    const saved = readJson<Job | null>(path.join(files.jobs(), `${job.id}.json`), null)!;
    expect(saved.status).toBe('failed');
    expect(saved.error).toMatch(/interrupted/);
    expect(saved.updatedAt).toBe(old);
  });

  it('keeps a cancel that another process saved after the job was read as interrupted', () => {
    writeConfig([account({ id: 'a' })]);
    const job = writeJob({ pid: 2_000_000_000, status: 'queued' });
    const file = path.join(files.jobs(), `${job.id}.json`);
    const real = fs.readFileSync;
    let first = true;
    // another process cancels the job right after this one read it, as a crash leaves it
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) => {
      const out = (real as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(p, o);
      if (first && String(p) === file) {
        first = false;
        writeJson(file, { ...job, status: 'cancelled', error: 'cancelled' });
      }
      return out;
    }) as typeof fs.readFileSync);
    new Engine();
    vi.restoreAllMocks();
    const saved = readJson<Job | null>(file, null)!;
    expect(saved.status).toBe('cancelled');
  });

  it('returns the jobs it saved even when the config cannot be read any more by the end of dispatch', async () => {
    writeConfig([account({ id: 'a', baseUrl: 'http://127.0.0.1:9', local: true })]);
    const engine = new Engine();
    const real = fs.renameSync;
    // another program leaves config.json damaged just as the first job is saved
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      real(from, to);
      if (String(to).startsWith(files.jobs())) fs.writeFileSync(files.config(), '{ not json');
    });
    let jobs: Job[] = [];
    expect(() => { jobs = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]); }).not.toThrow();
    vi.restoreAllMocks();
    expect(jobs).toHaveLength(1);
    expect(readJson<Job | null>(path.join(files.jobs(), `${jobs[0]!.id}.json`), null)!.status).toBe('queued');
    await engine.close();
  });

  it('does not route a job again that a job failing at its start already started', async () => {
    const p = await mockProvider(() => ({ json: chatReply('ok'), delayMs: 800 }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    // the first job fails before its first await, and the start of the second happens inside that failure. A new
    // task with a missing repo is refused at dispatch; a retry of one whose repo was removed since still starts.
    const [broken, good] = engine.dispatch([
      { title: 'no repo', type: 'review', prompt: 'p', repo: path.join(process.env.OMNITRIX_HOME!, 'not-a-repo') },
      { title: 'fine', type: 'writing', prompt: 'q' },
    ], { retryOf: 'j-gone' });
    const [b, g] = await engine.wait([broken!.id, good!.id], 10);
    expect(b!.status).toBe('failed');
    expect(g!.status).toBe('done');
    expect(g!.attempts).toHaveLength(1);
  });

  it('does not mark a job that finished meanwhile as interrupted or cancelled', () => {
    writeConfig([account({ id: 'a' })]);
    const job = writeJob({ pid: 2_000_000_000, status: 'running' });
    const file = path.join(files.jobs(), `${job.id}.json`);
    const real = fs.readFileSync;
    let reads = 0;
    // the owner saves its finished job and exits right after another process read the record
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) => {
      const out = (real as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(p, o);
      if (String(p) === file && reads++ === 0) writeJson(file, { ...job, status: 'done', preview: 'the answer' });
      return out;
    }) as typeof fs.readFileSync);
    const engine = new Engine();
    expect(readJson<Job | null>(file, null)!.status).toBe('done');
    // and the same when this process cancels it
    writeJson(file, { ...job, status: 'running' });
    reads = 0;
    expect(engine.cancel(job.id)).toBe(false);
    vi.restoreAllMocks();
    expect(readJson<Job | null>(file, null)!).toMatchObject({ status: 'done', preview: 'the answer' });
  });

  it('never saves a copy kept under another file name over the job it names', () => {
    writeConfig([account({ id: 'a' })]);
    const job = writeJob({ pid: 2_000_000_000, status: 'done', preview: 'the answer' });
    writeJson(path.join(files.jobs(), 'backup.json'), { ...job, status: 'running' });
    new Engine();
    expect(readJson<Job | null>(path.join(files.jobs(), `${job.id}.json`), null)!).toMatchObject({ status: 'done', preview: 'the answer' });
  });

  it('keeps a settled check that another process saved after this one read the job', () => {
    writeConfig([account({ id: 'a' })]);
    const job = writeJob({ pid: liveForeignPid(), status: 'done', accountId: 'a', model: 'm', check: { status: 'pending' } });
    const file = path.join(files.jobs(), `${job.id}.json`);
    const engine = new Engine();
    const real = fs.readFileSync;
    let first = true;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) => {
      const out = (real as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(p, o);
      if (first && String(p) === file) {
        first = false;
        writeJson(file, { ...job, check: { status: 'pass', jobId: 'jcheck00001', by: 'b/m' } });
      }
      return out;
    }) as typeof fs.readFileSync);
    engine.verdict(job.id, true);
    vi.restoreAllMocks();
    expect(readJson<Job | null>(file, null)!.check).toEqual({ status: 'pass', jobId: 'jcheck00001', by: 'b/m' });
  });

  it('settles the check of an interrupted checker without holding the checker lock', () => {
    writeConfig([account({ id: 'a' })]);
    // retry takes a job's lock and then its checker's, so the checker's lock is never held while the job's is taken
    const job = writeJob({ pid: liveForeignPid(), status: 'done', accountId: 'a', model: 'm', check: { status: 'pending', jobId: 'jcheckorphan' } });
    const check = writeJob({ id: 'jcheckorphan', pid: 2_000_000_000, status: 'running', checkOf: job.id });
    const checkLock = path.join(files.jobs(), `${check.id}.json.lock`);
    const real = fs.openSync;
    const held: boolean[] = [];
    vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === path.join(files.jobs(), `${job.id}.json.lock`)) held.push(fs.existsSync(checkLock));
      return (real as (p: fs.PathLike, ...r: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync);
    new Engine();
    vi.restoreAllMocks();
    expect(readJson<Job | null>(path.join(files.jobs(), `${job.id}.json`), null)!.check).toMatchObject({ status: 'unavailable', jobId: check.id });
    expect(held.length).toBeGreaterThan(0);
    expect(held).not.toContain(true);
  });

  it('keeps an answer when the usage log cannot be written', async () => {
    const p = await mockProvider(() => ({ json: chatReply('the answer') }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    // a full disk makes every append to the log fail
    failLedgerAppends();
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
    const [done] = await engine.wait([job!.id], 10);
    vi.restoreAllMocks();
    expect(done!.status).toBe('done');
    expect(engine.readOutput(job!.id)).toBe('the answer');
  });

  it('ends a failed attempt when the usage log cannot be written', async () => {
    const p = await mockProvider(() => ({ status: 500, json: { error: { message: 'server broke' } } }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    failLedgerAppends();
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
    const [done] = await engine.wait([job!.id], 5);
    vi.restoreAllMocks();
    expect(done!.status).toBe('failed');
  });

  function failLedgerAppends(): void {
    const real = fs.appendFileSync;
    vi.spyOn(fs, 'appendFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(p) === files.ledger()) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      return (real as (p: fs.PathOrFileDescriptor, ...r: unknown[]) => void)(p, ...rest);
    }) as typeof fs.appendFileSync);
  }

  it('takes a finished test from disk over a copy that still says it is running', () => {
    writeConfig([account({ id: 'a' })]);
    const job = writeJob({ pid: liveForeignPid(), status: 'done', accountId: 'a', model: 'm', verify: { files: [], outside: [], test: { command: 'npm test', status: 'running' } } });
    const file = path.join(files.jobs(), `${job.id}.json`);
    const engine = new Engine();
    const real = fs.readFileSync;
    let first = true;
    // the owner saves the test result right after this process read the job
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) => {
      const out = (real as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(p, o);
      if (first && String(p) === file) {
        first = false;
        writeJson(file, { ...job, verify: { files: [], outside: [], test: { command: 'npm test', status: 'passed', exitCode: 0 } } });
      }
      return out;
    }) as typeof fs.readFileSync);
    engine.verdict(job.id, true);
    vi.restoreAllMocks();
    const saved = readJson<Job | null>(file, null)!;
    expect(saved.verdict).toBe('accepted');
    expect(saved.verify!.test!.status).toBe('passed');
  });

  it('keeps a long rest when a request that was already running gets a shorter one', async () => {
    let chats = 0;
    const p = await mockProvider((call) => {
      if (!call.path.includes('chat')) return { json: { data: [] } };
      chats++;
      // the first refusal asks for two minutes; the second, from a request already under way, for two seconds
      return chats === 1
        ? { status: 429, headers: { 'retry-after': '120' }, json: { error: { message: 'rate limit reached' } } }
        : { status: 429, headers: { 'retry-after': '2' }, json: { error: { message: 'rate limit reached' } }, delayMs: 300 };
    });
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true, concurrency: 2 })]);
    const engine = new Engine();
    closers.push(() => engine.close());
    engine.dispatch([{ title: 't1', type: 'bulk', prompt: 'q1' }, { title: 't2', type: 'bulk', prompt: 'q2' }]);
    const t = Date.now();
    while (chats < 2 && Date.now() - t < 5000) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 600));
    const until = engine.pool().find((a) => a.id === 'a')!.until!;
    expect(until - Date.now()).toBeGreaterThan(60_000);
  });

  it('keeps a hold for a payment method when requests that were already running trip the breaker', async () => {
    let chats = 0;
    const p = await mockProvider((call) => {
      if (!call.path.includes('chat')) return { json: { data: [] } };
      chats++;
      return chats === 1
        ? { status: 402, json: { error: { message: 'Insufficient credits. Add a payment method.' } } }
        : { status: 500, json: { error: { message: 'internal error' } }, delayMs: 300 };
    });
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true, concurrency: 4, models: [makeModel('m1'), makeModel('m2')] })]);
    const engine = new Engine();
    closers.push(() => engine.close());
    engine.dispatch(['m1', 'm1', 'm2', 'm2'].map((m, i) => ({ title: `t${i}`, type: 'bulk' as const, prompt: `q${i}`, use: `a/${m}`, strict: true })));
    const t = Date.now();
    while (chats < 4 && Date.now() - t < 5000) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 700));
    const view = engine.pool().find((a) => a.id === 'a')!;
    expect(view.until! - Date.now()).toBeGreaterThan(3600_000);
  });

  it('gives every job of one dispatch its own id, even when the random part repeats', async () => {
    writeConfig([account({ id: 'a', baseUrl: 'http://127.0.0.1:9', local: true })]);
    const engine = new Engine();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    // all in one millisecond, as a fast machine does
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const jobs = engine.dispatch([{ title: 't1', type: 'writing', prompt: 'q' }, { title: 't2', type: 'writing', prompt: 'q' }, { title: 't3', type: 'writing', prompt: 'q' }]);
    vi.restoreAllMocks();
    expect(new Set(jobs.map((j) => j.id)).size).toBe(3);
    expect(jobs.map((j) => readJson<Job | null>(path.join(files.jobs(), `${j.id}.json`), null)!.task.title).sort()).toEqual(['t1', 't2', 't3']);
    await engine.close();
  });

  it('removes a cancel note that arrives after its job finished', async () => {
    const p = await mockProvider(() => ({ json: chatReply('ok') }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'fast', type: 'bulk', prompt: 'x' }]);
    await engine.wait([job!.id], 5);
    const note = path.join(files.jobs(), `${job!.id}.cancel`);
    fs.writeFileSync(note, '');
    await new Promise((r) => setTimeout(r, 1500));
    expect(fs.existsSync(note)).toBe(false);
    expect(engine.getJob(job!.id)!.status).toBe('done');
  });

  it('saves a finished job once the file is no longer locked', async () => {
    const p = await mockProvider(() => ({ json: chatReply('ok'), delayMs: 300 }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'locked', type: 'bulk', prompt: 'x' }]);
    const file = path.join(files.jobs(), `${job!.id}.json`);
    const lock = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw busy('EBUSY');
    });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await engine.wait([job!.id], 5);
    expect(readJson<Job | null>(file, null)!.status).not.toBe('done');
    lock.mockRestore();
    await new Promise((r) => setTimeout(r, 1500));
    expect(readJson<Job | null>(file, null)!.status).toBe('done');
  });
});
