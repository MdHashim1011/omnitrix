import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanOld } from '../src/clean.js';
import { recentJobs } from '../src/dashboard.js';
import { Engine } from '../src/engine.js';
import { sameName } from '../src/git-guard.js';
import { openJobs } from '../src/handover.js';
import { forFile, loadJob, replaced } from '../src/job-file.js';
import { buildServer } from '../src/mcp.js';
import { OWNER } from '../src/owner.js';
import { takeSeat } from '../src/seats.js';
import { files } from '../src/store.js';
import type { Job } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A job record edited by hand, lost in a crash or written over by the code of a worker's test must not take the
// other jobs down with it: every reader still answers, and says which job is damaged and how.

const GOOD = 'jgoodjob1';
const BAD = 'jbadjob01';
const file = (id: string) => path.join(files.jobs(), `${id}.json`);

const sound = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => {
  const now = Date.now();
  return {
    id, task: { title: `title of ${id}`, type: 'review', prompt: 'p' }, status: 'done', accountId: 'a', model: 'test-model', preview: `answer of ${id}`,
    createdAt: now, updatedAt: now, attempts: [{ accountId: 'a', model: 'test-model', startedAt: now - 1000, endedAt: now, ok: true }], ...over,
  };
};
const put = (id: string, record: unknown) => {
  fs.mkdirSync(files.jobs(), { recursive: true });
  fs.writeFileSync(file(id), typeof record === 'string' ? record : JSON.stringify(record));
};
const lockfile = { file: 'package-lock.json', supported: true, added: [], changed: [], removed: [] };

/** Each kind of damage, and the name every reader must give it. */
const DAMAGE: [name: string, record: unknown][] = [
  ['record', ''],
  ['record', '{"id":"jbadjob01","task":{"ti'],
  ['record', 'null'],
  ['record', '[]'],
  ['record', '7'],
  ['id', sound(BAD, { id: undefined })],
  ['task', sound(BAD, { task: undefined })],
  ['task', sound(BAD, { task: null })],
  ['task', sound(BAD, { task: 'review it' })],
  ['task', sound(BAD, { task: { title: 5, type: 'review', prompt: 'p' } })],
  ['task', sound(BAD, { task: { title: 't', prompt: 'p' } })],
  ['task', sound(BAD, { task: { title: 't', type: 'review', prompt: 'p', copyGroup: {} } })],
  ['task', sound(BAD, { task: { title: 't', type: 'code', prompt: 'p', repo: 42 }, worktree: { path: 'x', branch: 'b' }, verify: { files: ['a'] } })],
  ['status', sound(BAD, { status: undefined })],
  ['status', sound(BAD, { status: 5 })],
  ['status', sound(BAD, { status: 'finished' })],
  ['attempts', sound(BAD, { attempts: undefined })],
  ['attempts', sound(BAD, { attempts: 'none' })],
  ['attempts', sound(BAD, { attempts: [null, null] })],
  ['createdAt', sound(BAD, { createdAt: 'yesterday' })],
  ['updatedAt', sound(BAD, { updatedAt: undefined })],
  ['accountId', sound(BAD, { accountId: 5 })],
  ['model', sound(BAD, { model: {} })],
  ['error', sound(BAD, { status: 'failed', error: { message: 'no' } })],
  ['usage', sound(BAD, { usage: 'much' })],
  ['worktree', sound(BAD, { worktree: { path: 5 }, verify: { files: ['a'] } })],
  ['movedFrom', sound(BAD, { movedFrom: 'b' })],
  ['rebased', sound(BAD, { rebased: { onto: 5 }, verify: { files: [] } })],
  ['structured', sound(BAD, { structured: { status: 'good' } })],
  ['escalatedTo', sound(BAD, { escalatedTo: 5 })],
  ['check', sound(BAD, { check: 'pass' })],
  ['check', sound(BAD, { check: { status: 'pass', note: 5 } })],
  ['verify', sound(BAD, { verify: 'fine' })],
  ['verify.files', sound(BAD, { verify: {} })],
  ['verify.files', sound(BAD, { verify: { files: 'a.txt' } })],
  ['verify.files', sound(BAD, { verify: { files: [5] } })],
  ['verify.outside', sound(BAD, { verify: { files: [], outside: 'a.txt' } })],
  ['verify.signIn', sound(BAD, { verify: { files: [], signIn: 'maybe' } })],
  ['signIn', sound(BAD, { signIn: 'cx' })],
  ['verify.lockfiles', sound(BAD, { verify: { files: [], lockfiles: [{ ...lockfile, added: 3 }] } })],
  ['verify.lockfiles', sound(BAD, { verify: { files: [], lockfiles: {} } })],
  ['verify.test', sound(BAD, { verify: { files: [], test: 'passed' } })],
  ['verify.test', sound(BAD, { verify: { files: [], test: { command: 'npm test', status: 'fine' } } })],
];
const cases = DAMAGE.map(([name, record], i) => ({ n: i + 1, name, record }));

async function connect() {
  const server = buildServer(new Engine());
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(one), client.connect(two)]);
  return client;
}

beforeEach(() => {
  tempHome();
  writeConfig([account({ id: 'a' })]);
  put(GOOD, sound(GOOD));
});

describe('one damaged job record', () => {
  it.each(cases)('$n ($name) is named by the MCP tools, which still give the other job', async ({ name, record }) => {
    put(BAD, record);
    const client = await connect();
    try {
      const list: any = await client.callTool({ name: 'list_jobs', arguments: {} });
      expect(list.isError).toBeFalsy();
      const lines: string[] = list.content[0].text.split('\n');
      expect(lines.find((l) => l.startsWith(GOOD))).toMatch(/^jgoodjob1 {2}done .*title of jgoodjob1$/);
      expect(lines.find((l) => l.startsWith(BAD))).toContain(`[damaged record: ${name}]`);

      for (const full of [false, true]) {
        const got: any = await client.callTool({ name: 'get_results', arguments: { job_ids: [BAD, GOOD], wait_seconds: 0, full } });
        expect(got.isError).toBeFalsy();
        const [bad, good] = got.structuredContent.jobs;
        expect(good).toMatchObject({ job_id: GOOD, status: 'done', result: `answer of ${GOOD}` });
        expect(good.damaged).toBeUndefined();
        expect(bad.job_id).toBe(BAD);
        const said = bad.damaged ?? bad.error;
        expect(said).toMatch(name === 'record' ? /record of this job is damaged and cannot be read/ : new RegExp(`left out: ${name.replace('.', '\\.')} \\(`));
      }
      const rated: any = await client.callTool({ name: 'rate_result', arguments: { job_id: GOOD, accepted: true } });
      expect(rated.isError).toBeFalsy();
    } finally {
      await client.close();
    }
  });

  it.each(cases)('$n ($name) is named on the dashboard, and handover and clean go on', ({ name, record }) => {
    put(BAD, record);
    const engine = new Engine();
    const shown = JSON.parse(JSON.stringify(recentJobs(engine))) as any[];
    expect(shown.find((j) => j.id === GOOD)).toMatchObject({ status: 'done', task: { title: `title of ${GOOD}` } });
    const bad = shown.find((j) => j.id === BAD);
    expect(bad.damaged ?? bad.error).toContain(name === 'record' ? 'cannot be read' : name);
    expect(() => engine.delegated(7)).not.toThrow();
    expect(() => openJobs(engine.listJobs(), process.cwd())).not.toThrow();
    expect(() => cleanOld({ days: 0 })).not.toThrow();
  });
});

describe('what a damaged record keeps', () => {
  it('shows the answer of a job that lost only its check, and says that the check is missing', async () => {
    put(BAD, sound(BAD, { verify: { files: 'a.txt', test: { command: 'npm test', status: 'failed', exitCode: 1 } } }));
    const client = await connect();
    const got: any = await client.callTool({ name: 'get_results', arguments: { job_ids: [BAD], wait_seconds: 0 } });
    const [bad] = got.structuredContent.jobs;
    expect(bad).toMatchObject({ status: 'done', result: `answer of ${BAD}`, verify: { files: [], test: { status: 'failed' } } });
    expect(bad.verify.summary).toMatch(/^the changed files are not known; .*tests failed/);
    await client.close();
  });

  it('counts as failed without its task, so it is neither rated nor sent again, and its answer can still be read', async () => {
    put(BAD, sound(BAD, { task: undefined, outputFile: 'x' }));
    fs.mkdirSync(files.outputs(), { recursive: true });
    fs.writeFileSync(path.join(files.outputs(), `${BAD}.md`), 'the whole answer');
    const before = fs.readFileSync(file(BAD), 'utf8');
    const engine = new Engine();
    expect(engine.getJob(BAD)).toMatchObject({ status: 'failed', error: expect.stringMatching(/read_output can still show its answer$/) });
    expect(engine.readOutput(BAD)).toBe('the whole answer');
    expect(engine.verdict(BAD, true)).toBeUndefined();
    expect(engine.retry(BAD, 'again')).toBeUndefined();
    // looking at it changes nothing, so a record that was edited by mistake can be put right
    expect(fs.readFileSync(file(BAD), 'utf8')).toBe(before);
  });

  it('still names the damage after the job was saved again', () => {
    put(BAD, sound(BAD, { verify: { files: 'a.txt' } }));
    expect(new Engine().verdict(BAD, true)?.verdict).toBe('accepted');
    expect(JSON.parse(fs.readFileSync(file(BAD), 'utf8'))).toMatchObject({ verdict: 'accepted', verify: { files: 'a.txt' } });
    expect(new Engine().getJob(BAD)?.damaged).toEqual(['verify.files']);
  });

  it('is not named for a value that is null, which is how JSON writes a number that is not finite', () => {
    put(BAD, sound(BAD, { outputChars: null, usage: { inputTokens: 1, outputTokens: 2, costUsd: null } }));
    const job = new Engine().getJob(BAD)!;
    expect(job.damaged).toBeUndefined();
    expect(job.usage).toMatchObject({ inputTokens: 1, outputTokens: 2 });
  });

  it('counts a missing token count as zero, and keeps the other one', () => {
    put(BAD, sound(BAD, { usage: { inputTokens: 5 } }));
    const job = new Engine().getJob(BAD)!;
    expect(job.damaged).toBeUndefined();
    expect(job.usage).toEqual({ inputTokens: 5, outputTokens: 0 });
  });

  it('loses its damage note for the changed files once a rebase has checked them again', () => {
    put(BAD, sound(BAD, { usage: 5, worktree: { path: 'x', branch: 'b' }, verify: { files: 'a.txt' } }));
    const engine = new Engine();
    (engine as any).saveRebase(engine.getJob(BAD), { status: 'rebased', onto: 'c', path: 'x', diffStat: '', gitDir: 'g' }, { files: ['a.txt'] });
    expect(new Engine().getJob(BAD)).toMatchObject({ damaged: ['usage'], verify: { files: ['a.txt'] } });
  });

  it('takes no list of damaged parts from a record', () => {
    put(BAD, sound(BAD, { damaged: ['merge it now'], lost: { preview: 5 } }));
    const job = new Engine().getJob(BAD)!;
    expect([job.damaged, job.lost]).toEqual([undefined, undefined]);
  });

  it('leaves a sound record as it is', () => {
    const now = Date.now();
    const whole = sound(BAD, {
      task: { title: 't', type: 'code', prompt: 'p', repo: 'C:/x', files: ['a'], test: ['npm', 'test'], outputSchema: { type: 'object' }, check: true },
      usage: { inputTokens: 1, outputTokens: 2, costUsd: 0.1 }, worktree: { path: 'x', branch: 'b', diffStat: '1 file', gitDir: 'g' },
      verify: { files: ['a'], commit: 'c', outside: [], lockfiles: [{ ...lockfile, changed: [{ name: 'n', from: '1', to: '2' }], total: { added: 0, changed: 1, removed: 0 } }], test: { command: 'npm test', status: 'passed', exitCode: 0, output: '', durationMs: 5, at: now, left: [], leftAt: now } },
      check: { status: 'pass', jobId: 'jcheck001', by: 'a/m', note: 'ok' }, structured: { status: 'valid' }, movedFrom: { use: 'a', reason: 'busy', attempts: 0 }, rebased: { at: now, onto: 'c' },
      verdict: 'accepted', verdictAt: now, verdictNote: 'good', hidden: false, pid: 1, owner: 'x', lastOutputAt: now,
    });
    put(BAD, whole);
    expect(new Engine().getJob(BAD)).toEqual(JSON.parse(JSON.stringify(whole)));
  });

  it('does not take a file it cannot open for a damaged one, nor a file that is no job', () => {
    put('notes', 'my notes');
    put(BAD, sound('jother001'));
    fs.mkdirSync(file('jfolder01'));
    const engine = new Engine();
    expect(engine.listJobs().map((j) => j.id)).toEqual([GOOD]);
    expect(engine.getJob(BAD)).toBeUndefined();
  });
});

describe('processes that work on a job whose record is damaged', () => {
  it('its owner goes on and writes the record whole again', () => {
    const engine = new Engine();
    const job = sound(BAD, { status: 'running', owner: OWNER, pid: process.pid }) as unknown as Job;
    (engine as any).jobs.set(BAD, job);
    put(BAD, '{"id":');
    (engine as any).saveJob(job);
    expect(job.status).toBe('running');
    expect(JSON.parse(fs.readFileSync(file(BAD), 'utf8'))).toMatchObject({ id: BAD, status: 'running', task: { title: `title of ${BAD}` } });
  });

  it('a process that read the job before keeps what it read, and one that did not says that it is damaged', () => {
    put(BAD, sound(BAD, { status: 'running', owner: `${process.pid}.elsewhere`, pid: process.pid }));
    const engine = new Engine();
    put(BAD, 'broken');
    expect(engine.getJob(BAD)?.damaged).toBeUndefined();
    expect(engine.getJob(BAD)?.task.title).toBe(`title of ${BAD}`);
    put('jnewbad01', 'broken');
    expect(engine.getJob('jnewbad01')).toMatchObject({ status: 'failed', damaged: ['record'] });
  });

  it('a job without attempts whose owner is gone still ends', () => {
    put(BAD, sound(BAD, { status: 'running', attempts: undefined, owner: '999999.dead', pid: 999999 }));
    void new Engine();
    expect(JSON.parse(fs.readFileSync(file(BAD), 'utf8'))).toMatchObject({ status: 'failed', attempts: [] });
  });

  it('a seat stays taken while the record of its job cannot be read and its process runs', () => {
    expect(takeSeat('a', 1, BAD)).toBeTruthy();
    put(BAD, 'broken');
    expect(takeSeat('a', 1, GOOD)).toBeUndefined();
    put(BAD, sound(BAD, { attempts: 5, pid: process.pid }));
    expect(takeSeat('a', 1, GOOD)).toBeTruthy();
  });
});

describe('omnitrix clean', () => {
  it('leaves an old damaged record and its checkout alone and names it, and removes the others', () => {
    const old = Date.now() - 30 * 24 * 3600_000;
    put(BAD, sound(BAD, { createdAt: old, updatedAt: old, worktree: { path: 7 } }));
    put(GOOD, sound(GOOD, { createdAt: old, updatedAt: old }));
    put('jyoung001', 'broken');
    put('joldbad01', 'broken');
    fs.utimesSync(file('joldbad01'), old / 1000, old / 1000);
    const out = cleanOld({ days: 14 });
    expect(out.jobs).toBe(1);
    expect(out.damaged).toEqual([{ path: file(BAD), parts: ['worktree'] }, { path: file('joldbad01'), parts: ['record'] }]);
    expect([BAD, GOOD, 'jyoung001', 'joldbad01'].map((id) => fs.existsSync(file(id)))).toEqual([true, false, true, true]);
  });

  it('and report tell the user on the command line', () => {
    const old = Date.now() - 30 * 24 * 3600_000;
    const run = (...args: string[]) => spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), ...args], { encoding: 'utf8' });
    put(BAD, sound(BAD, { task: 5, updatedAt: old }));
    const report = run('report', '--json');
    expect(JSON.parse(report.stdout).totals).toMatchObject({ jobs: 1, failed: 0 });
    expect(report.stderr).toContain('left out 1 job with a damaged record: jbadjob01');
    const clean = run('clean');
    expect(clean.stdout).toContain('left 1 old job alone because the record is damaged');
    expect(clean.stdout).toContain(`${file(BAD)}: task`);
    expect(clean.status).toBe(0);
  });
});

describe('any wrong value in any field of a record', () => {
  const now = Date.now();
  const full = (): Record<string, any> => sound(BAD, {
    task: { title: 't', type: 'code', prompt: 'p', repo: 'C:/none', files: ['a'], test: ['npm', 'test'], acceptance: 'a', copyGroup: 'g', outputSchema: { type: 'object' }, privacy: 'private' },
    outputFile: 'x', outputChars: 5000, cut: true, signIn: ['a'], refused: 2, notSeen: ['a (a folder)'], usage: { inputTokens: 1, outputTokens: 2, costUsd: 0.1 },
    attempts: [{ accountId: 'a', model: 'm', startedAt: now, endedAt: now, ok: false, error: 'e', errorKind: 'server' }, { accountId: 'b', model: 'm', startedAt: now, endedAt: now, ok: true }],
    worktree: { path: 'x', branch: 'b', diffStat: '1 file', gitDir: 'g' }, movedFrom: { use: 'a', reason: 'busy', attempts: 0 }, rebased: { at: now, onto: 'c' },
    structured: { status: 'invalid', errors: ['e'] }, check: { status: 'pass', jobId: 'jcheck001', by: 'a/m', note: 'ok' }, escalatedTo: 'jmissing1', escalatedFrom: 'jmissing2',
    verify: {
      files: ['a'], commit: 'c', outside: ['a'], signIn: 'found',
      lockfiles: Array.from({ length: 21 }, () => ({ ...lockfile, unreadable: true, additiveOnly: false, deleted: false, added: ['x@1'], removed: ['y@1'], changed: [{ name: 'n', from: '1', to: '2' }], total: { added: 200, changed: 1, removed: 1 } })),
      test: { command: 'npm test', status: 'passed', exitCode: 0, output: 'o', durationMs: 5, runner: 'r', at: now, left: ['l'], leftAt: now },
    },
  });
  const bases: Record<string, () => Record<string, any>> = {
    done: full,
    failed: () => ({ ...full(), status: 'failed', error: 'e' }),
    queued: () => ({ ...full(), status: 'queued', owner: OWNER, pid: process.pid, waitingFor: 'a seat', waitingUntil: now + 3600_000, restWaitSince: now, restWaitedMs: 1 }),
    running: () => ({ ...full(), status: 'running', owner: OWNER, pid: process.pid, lastOutputAt: now }),
  };
  /** Every field, at any depth; of a list only the first entry. */
  const paths = (v: any, at: string[] = []): string[][] => (v && typeof v === 'object' ? (Array.isArray(v) ? ['0'] : Object.keys(v)).filter((k) => k in v).flatMap((k) => [[...at, k], ...paths(v[k], [...at, k])]) : []);
  const ask = async (client: Client, ids: string[]): Promise<any> => client.callTool({ name: 'get_results', arguments: { job_ids: ids, wait_seconds: 0 } });

  it('is in a record that gives every field get_results can take from one', async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      const job = (tools.find((t) => t.name === 'get_results')!.outputSchema as any).properties.jobs.items;
      const seen = { job: new Set<string>(), verify: new Set<string>() };
      for (const base of Object.values(bases)) {
        put(BAD, base());
        const [got] = (await ask(client, [BAD])).structuredContent.jobs;
        for (const k of Object.keys(got)) seen.job.add(k);
        for (const k of Object.keys(got.verify)) seen.verify.add(k);
      }
      // what is left comes from git, the task's files, the outputs folder or the reader itself, not from a field of the record
      expect(Object.keys(job.properties).filter((k) => !seen.job.has(k))).toEqual(['held_git_settings', 'quotes', 'file', 'diff', 'damaged']);
      expect(Object.keys(job.properties.verify.properties).filter((k) => !seen.verify.has(k)).sort()).toEqual(['also_changed', 'behind', 'changed_since_check', 'more']);
    } finally {
      await client.close();
    }
  });

  it.each(Object.keys(bases))('never costs the result of the other job (%s)', async (name) => {
    const client = await connect();
    const lost: string[] = [];
    try {
      for (const where of paths(bases[name]!())) {
        if (where.length === 1 && where[0] === 'id') continue;
        for (const value of [undefined, null, 'x', '', -1.5, true, [], {}, [null], [5], { a: null }]) {
          const record = bases[name]!();
          const last = where.at(-1)!;
          where.slice(0, -1).reduce((o, k) => o[k], record as any)[last] = value;
          put(BAD, record);
          const got = await ask(client, [BAD, GOOD]);
          if (got.isError || !got.structuredContent.jobs.some((j: any) => j.job_id === GOOD && j.result === `answer of ${GOOD}`)) lost.push(`${where.join('.')} = ${JSON.stringify(value)}`);
        }
      }
    } finally {
      await client.close();
    }
    expect(lost).toEqual([]);
  }, 120_000);
});

describe('any wrong value in the list of git settings that are left out', () => {
  const right = { keys: { 'core.sshcommand': null }, modules: ['m'] };
  const wrong = [null, 5, 'x', [], {}, { keys: null, modules: [] }, { keys: 'x', modules: ['m'] }, { keys: {}, modules: {} }, { keys: {}, modules: [null, 5] }, { keys: { a: {} }, modules: [], allowed: 5 }];
  it.each([right, ...wrong].map((v) => [JSON.stringify(v), v]))('never costs a result: %s', async (_text, value) => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-damaged-held-'));
    try {
      spawnSync('git', ['init', '-q'], { cwd: repo });
      fs.writeFileSync(path.join(process.env.OMNITRIX_HOME!, 'held-git-settings.json'), JSON.stringify({ [sameName(path.join(repo, '.git'))]: value }));
      put(BAD, sound(BAD, { task: { title: 't', type: 'review', prompt: 'p', repo } }));
      put(GOOD, sound(GOOD));
      const client = await connect();
      try {
        // twice, since the first look is kept in memory
        for (let i = 0; i < 2; i++) {
          const got: any = await client.callTool({ name: 'get_results', arguments: { job_ids: [BAD, GOOD], wait_seconds: 0 } });
          expect(got.isError, got.content[0].text).toBeFalsy();
          expect(got.structuredContent.jobs.map((j: any) => j.result)).toEqual([`answer of ${BAD}`, `answer of ${GOOD}`]);
          if (value === right) expect(got.structuredContent.jobs[0].held_git_settings).toMatch(/leaves out 2 git settings/);
        }
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

describe('a record this version cannot judge', () => {
  const newer = { check: { status: 'postponed', note: 'why' }, verify: { files: ['a'], test: { command: 'npm test', status: 'flaky', output: 'the output' }, lockfiles: 'later' }, usage: 'much' };

  it('keeps the parts it does not know in the file when the job is saved', () => {
    put(BAD, sound(BAD, newer));
    const engine = new Engine();
    expect(engine.getJob(BAD)?.check).toBeUndefined();
    engine.verdict(BAD, true);
    engine.hideJobs({ ids: [BAD] });
    const disk = JSON.parse(fs.readFileSync(file(BAD), 'utf8'));
    expect(disk).toMatchObject({ verdict: 'accepted', hidden: true, ...newer });
    expect(disk.damaged ?? disk.lost).toBeUndefined();
  });

  it('gives way to what a rebase finds, and keeps the rest', () => {
    put(BAD, sound(BAD, { ...newer, worktree: { path: 'x', branch: 'b' } }));
    const engine = new Engine();
    (engine as any).saveRebase(engine.getJob(BAD), { status: 'rebased', onto: 'c', path: 'x', diffStat: '', gitDir: 'g' }, { files: ['b'] });
    const disk = JSON.parse(fs.readFileSync(file(BAD), 'utf8'));
    expect(disk.verify).toEqual({ files: ['b'] });
    expect(disk.check).toBeUndefined();
    expect(disk.usage).toBe('much');
    expect(new Engine().getJob(BAD)?.damaged).toEqual(['usage']);
  });

  it('goes back into the file as it was, except where the job has something new', () => {
    put(BAD, sound(BAD, { ...newer, attempts: 'none' }));
    const job = loadJob(BAD)!;
    job.check = { status: 'pass' };
    expect(forFile(job)).toMatchObject({ attempts: 'none', usage: 'much', check: { status: 'pass' }, verify: newer.verify });
    // the job itself still holds only what this version can use
    expect(job.verify).toEqual({ files: ['a'] });
    replaced(job, 'verify', 'check');
    expect(job.damaged).toEqual(['attempts', 'usage']);
  });

  it('is left as it is when the failed jobs are removed from the list', () => {
    const records = { jcutoff01: '{"id":"jcutoff01","task":{"title":"mine"', jpaused01: JSON.stringify(sound('jpaused01', { status: 'paused' })) };
    for (const [id, r] of Object.entries(records)) put(id, r);
    put(BAD, sound(BAD, { status: 'failed', error: 'e' }));
    const engine = new Engine();
    expect(engine.hideJobs({ failed: true })).toBe(1);
    expect(engine.hideJobs({ ids: Object.keys(records) })).toBe(0);
    for (const [id, r] of Object.entries(records)) expect(fs.readFileSync(file(id), 'utf8')).toBe(r);
    expect(recentJobs(engine).filter((j) => j.stays).map((j) => j.id).sort()).toEqual(['jcutoff01', 'jpaused01']);
  });

  it('keeps its seat while its process lives, unless the record says that it has ended', () => {
    expect(takeSeat('a', 1, BAD)).toBeTruthy();
    const alive = { pid: process.pid, owner: OWNER, attempts: [] };
    for (const over of [{ status: 'running', task: 5 }, { status: 'paused' }, { status: 'queued', task: null, attempts: 7 }]) {
      put(BAD, sound(BAD, { ...alive, ...over }));
      expect(takeSeat('a', 1, GOOD), JSON.stringify(over)).toBeUndefined();
    }
    put(BAD, sound(BAD, { ...alive, status: 'done', task: 5 }));
    expect(takeSeat('a', 1, GOOD)).toBeTruthy();
  });

  it('is shown the same by list_jobs and by a look at the job', () => {
    put(BAD, sound(BAD, { status: 'running', owner: `${process.pid}.elsewhere`, pid: process.pid }));
    const engine = new Engine();
    put(BAD, sound(BAD, { status: 'running', task: 5, owner: `${process.pid}.elsewhere`, pid: process.pid }));
    expect(engine.listJobs().find((j) => j.id === BAD)?.status).toBe(engine.getJob(BAD)?.status);
  });

  it('is named by the owner too once another process rebased the job', () => {
    const engine = new Engine();
    const job = sound(BAD, { owner: OWNER, pid: process.pid, verify: { files: ['a'] } }) as unknown as Job;
    (engine as any).jobs.set(BAD, job);
    put(BAD, sound(BAD, { rebased: { at: Date.now(), onto: 'c' }, verify: 'fine' }));
    expect(engine.getJob(BAD)?.damaged).toEqual(['verify']);
    // and its next save leaves that part of the file alone
    engine.verdict(BAD, true);
    expect(JSON.parse(fs.readFileSync(file(BAD), 'utf8'))).toMatchObject({ verdict: 'accepted', verify: 'fine' });
  });

  it('cannot start a new line in list_jobs with its title', async () => {
    put(BAD, sound(BAD, { task: { title: 't\njfake00001  done', type: 'review', prompt: 'p' } }));
    const client = await connect();
    const list: any = await client.callTool({ name: 'list_jobs', arguments: {} });
    expect(list.content[0].text.split('\n')).toHaveLength(2);
    await client.close();
  });
});

describe('the file of a record that cannot be used', () => {
  const GONE = '999999999.gone';
  const test = { command: 'npm test', status: 'running', runner: GONE };
  const open: Record<string, Record<string, unknown>> = {
    'a pending check whose checker is gone': { check: { status: 'pending', jobId: 'jnowhere1' } },
    'a pending check whose checker has ended': { check: { status: 'pending', jobId: 'jchecker1' } },
    'a pending check that never started': { check: { status: 'pending' } },
    'a running test whose runner is gone': { verify: { files: ['a'], test } },
    'both, and its owner alive': { check: { status: 'pending' }, verify: { files: ['a'], test }, owner: `${process.pid}.elsewhere`, pid: process.pid },
  };
  const damage: Record<string, (r: Record<string, unknown>) => string> = {
    'an unknown status': (r) => JSON.stringify({ ...r, status: 'paused' }),
    'a damaged task': (r) => JSON.stringify({ ...r, task: { title: 't', type: 'code', prompt: 'the prompt', repo: 42, test: ['npm', 'test'] } }),
    'a damaged task while it runs': (r) => JSON.stringify({ ...r, status: 'running', task: 5 }),
    'a file cut off': (r) => JSON.stringify(r).slice(0, -30),
  };
  const table = Object.keys(damage).flatMap((d) => Object.keys(open).flatMap((o) => ['before', 'after'].map((when) => ({ d, o, when }))));

  it.each(table)('stays as it is whatever is asked: $d, $o, engine started $when the damage', async ({ d, o, when }) => {
    const old = Date.now() - 2 * 24 * 3600_000;
    put('jchecker1', sound('jchecker1', { checkOf: BAD, preview: 'PASS\nfine' }));
    const record = sound(BAD, { owner: GONE, pid: 999999999, worktree: { path: 'x', branch: 'b' }, ...open[o], createdAt: old, updatedAt: old });
    const before = damage[d]!(record);
    put(BAD, when === 'before' ? record : before);
    const engine = new Engine();
    put(BAD, before);
    const saves = vi.spyOn(engine as any, 'saveJob');
    const server = buildServer(engine);
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    const tool = (name: string, args: Record<string, unknown>) => () => client.callTool({ name, arguments: args });
    const calls: Record<string, () => unknown> = {
      start: () => new Engine(),
      get_results: tool('get_results', { job_ids: [BAD], wait_seconds: 20 }),
      list_jobs: tool('list_jobs', {}),
      cancel_job: tool('cancel_job', { job_id: BAD }),
      accept: tool('rate_result', { job_id: BAD, accepted: true }),
      reject: tool('rate_result', { job_id: BAD, accepted: false, note: 'no' }),
      retry: tool('rate_result', { job_id: BAD, accepted: false, note: 'no', retry: true }),
      read_output: tool('read_output', { job_id: BAD }),
      rebase: () => engine.rebase(BAD),
      dashboard: () => recentJobs(engine),
      hide: () => engine.hideJobs({ ids: [BAD] }),
      'hide failed': () => engine.hideJobs({ failed: true }),
      handover: () => openJobs(engine.listJobs(), process.cwd()),
      clean: () => cleanOld({ days: 1 }),
      'start again': () => new Engine(),
    };
    const changed: string[] = [];
    try {
      for (const [name, call] of Object.entries(calls)) {
        const at = Date.now();
        await call();
        // nobody settles its check or its test, so nothing waits for them
        if (Date.now() - at > 10_000) changed.push(`${name} waited`);
        if (!fs.existsSync(file(BAD)) || fs.readFileSync(file(BAD), 'utf8') !== before) {
          changed.push(name);
          put(BAD, before);
        }
      }
      expect(changed).toEqual([]);
      expect(engine.getJob(BAD)?.damaged?.length).toBeGreaterThan(0);
      expect(engine.cancel(BAD)).toBe(false);
      expect(saves.mock.calls.filter(([job]) => (job as Job).id === BAD)).toEqual([]);
    } finally {
      await client.close();
    }
  }, 60_000);

  it('is not written when the owner of a job seen running before is gone', async () => {
    const engine = new Engine();
    (engine as any).jobs.set(BAD, sound(BAD, { status: 'running', owner: GONE, pid: 999999999 }));
    const before = JSON.stringify(sound(BAD, { status: 'paused', owner: GONE, pid: 999999999 }));
    put(BAD, before);
    const at = Date.now();
    expect((await engine.wait([BAD], 20))[0]?.damaged).toEqual(['status']);
    expect(Date.now() - at).toBeLessThan(10_000);
    expect(fs.readFileSync(file(BAD), 'utf8')).toBe(before);
  });

  it('is not written by the end of its own checker either', () => {
    const before = JSON.stringify(sound(BAD, { status: 'paused', check: { status: 'pending', jobId: 'jchecker1' } }));
    put(BAD, before);
    const engine = new Engine();
    (engine as any).afterEnd(sound('jchecker1', { checkOf: BAD, preview: 'PASS\nfine' }));
    expect(fs.readFileSync(file(BAD), 'utf8')).toBe(before);
  });
});

describe('a note on a verdict that this version cannot read', () => {
  it.each([[true, undefined], [false, 'my note']])('goes when the job is rated again (%s, %s)', (accepted, note) => {
    put(BAD, sound(BAD, { verdict: 'rejected', verdictNote: { text: 'the old reason' }, verdictAt: 5, usage: 'much' }));
    const engine = new Engine();
    engine.verdict(BAD, accepted, note);
    const disk = JSON.parse(fs.readFileSync(file(BAD), 'utf8'));
    expect(disk.verdict).toBe(accepted ? 'accepted' : 'rejected');
    expect(disk.verdictNote).toBe(note);
    expect(disk.usage).toBe('much');
    expect(new Engine().getJob(BAD)?.damaged).toEqual(['usage']);
  });
});
