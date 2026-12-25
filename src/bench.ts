// "omnitrix bench": runs the fixed task set on each lane (a route or one forced account) and scores every result by code. Code tasks pass when
// omnitrix's own test run passes and the test file is unchanged, reviews when they name the function with the bug,
// drafts when every rule holds. Verdicts are left to the user, so a benchmark never changes how the router learns.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BENCH_BASE_FILES, BENCH_FILES, BENCH_TASKS, type BenchKind, type BenchTask } from './bench-tasks.js';
import type { Engine } from './engine.js';
import { gitSync } from './programs.js';
import { extractJson, readStructured } from './schema.js';
import { findAccount, homeDir, writeJson, shortName } from './store.js';
import { routeDef, type Rejected } from './router.js';
import type { Config, Job, TaskSpec } from './types.js';
import { VERSION } from './version.js';

export interface BenchRow {
  task: string;
  kind: BenchKind;
  /** the route, or "use <account[/model]>" for a forced account */
  lane: string;
  status: 'pass' | 'fail' | 'error' | 'skipped';
  reason?: string;
  jobId?: string;
  /** "accountId/model" that did the work */
  by?: string;
  seconds?: number;
  tokens?: number;
}

export interface BenchRun {
  id: string;
  version: string;
  /** the Node.js version that ran the tests of the code tasks */
  node?: string;
  startedAt: string;
  finishedAt?: string;
  /** the folder that holds one copy of the sample repository for each lane, numbered from 1 */
  repo: string;
  lanes: string[];
  rows: BenchRow[];
}

export interface BenchSummary {
  lane: string;
  /** models that did the work, most used first */
  models: string[];
  passed: number;
  /** tasks that ran, so skipped ones are left out */
  ran: number;
  byKind: Record<BenchKind, { passed: number; ran: number }>;
  medianSeconds?: number;
  tokens: number;
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: { function: { type: 'string' }, line: { type: 'integer' }, problem: { type: 'string' } },
  required: ['function', 'line', 'problem'],
};

export function benchTasks(only?: string[]): BenchTask[] {
  if (!only?.length) return BENCH_TASKS;
  const unknown = only.filter((id) => !BENCH_TASKS.some((t) => t.id === id));
  if (unknown.length) throw new Error(`no benchmark task named ${unknown.join(', ')}`);
  return BENCH_TASKS.filter((t) => only.includes(t.id));
}

/** Writes the sample repository in a new empty folder and commits it, so every run starts from the same files. */
export function makeSampleRepo(dir: string): void {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  for (const [file, text] of Object.entries({ ...BENCH_BASE_FILES, ...BENCH_FILES })) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  // the user's own git settings must not change the sample: no signing, no line-ending changes, and -f adds
  // files that a global ignore rule would leave out
  const settings = ['user.name=omnitrix bench', 'user.email=bench@omnitrix.invalid', 'core.autocrlf=false', 'commit.gpgSign=false'];
  const git = (...args: string[]) => {
    const r = gitSync([...settings.flatMap((s) => ['-c', s]), ...args], { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed in ${dir}: ${(r.stderr || r.error?.message || '').trim()}`);
  };
  git('init', '-q');
  git('add', '-A', '-f');
  git('commit', '-q', '-m', 'Sample repository of the omnitrix benchmark');
}

/** The task that omnitrix runs for one benchmark task in one lane. Benchmark content is public by design. */
export function benchSpec(t: BenchTask, repo: string, lane: string): TaskSpec {
  const forced = /^use (\S+)$/.exec(lane)?.[1];
  // a forced account never moves the task elsewhere, so its row measures that account alone
  const where = forced ? { use: forced, strict: true } : { route: lane };
  const base = { title: `bench ${t.id}`, prompt: t.prompt, ...where, privacy: 'public' as const, size: 'small' as const };
  if (t.kind === 'code')
    // the TAP reporter prints the same pass and fail counts on every Node.js version, and score() requires them
    return { ...base, type: 'code', repo, files: [t.file], test: [process.execPath, '--test', '--test-reporter=tap', t.test], acceptance: `${t.test} passes and is unchanged` };
  if (t.kind === 'review') {
    // the file goes inside the prompt under its name in the sample, so every run sends the same text and no local path
    const prompt = `${t.prompt}\n\n${t.file}:\n${FENCE}js\n${BENCH_FILES[t.file]}${FENCE}`;
    return { ...base, prompt, type: 'review', outputSchema: REVIEW_SCHEMA };
  }
  return { ...base, type: 'writing' };
}

const FENCE = '```';

/** How the router words an account or model that only rests, with or without a known end. */
const RESTING = /\b(?:cooling|exhausted|offline|paused) until |\bno quota left in the current window\b|% is reserved, so omnitrix starts no new job here\b/;

/** Pass or fail for one finished job, decided only by code. */
export function score(t: BenchTask, job: Job, output: string | undefined): Pick<BenchRow, 'status' | 'reason'> {
  // a job that no account could ever start, such as a code task for an account without a code agent once its rest
  // ended, says nothing about a model, so it is left out of the count like a task skipped at the start; an account
  // that was still resting, as the router words it, is an outage and counts as an error
  const error = job.error ?? '';
  if (job.status === 'failed' && !job.attempts.length && /^no account can take this task/.test(error) && !RESTING.test(error))
    return { status: 'skipped', reason: job.error!.slice(0, 200) };
  if (job.status !== 'done') return { status: 'error', reason: (job.error ?? job.status).slice(0, 200) };
  if (t.kind === 'code') {
    const v = job.verify;
    if (v?.files.includes(t.test)) return { status: 'fail', reason: 'changed the test file' };
    // the worker chose these names, so they are quoted: a name could read as the rest of the reason
    if (v?.outside?.length) return { status: 'fail', reason: `changed files the task did not name: ${v.outside.slice(0, 3).map((f) => JSON.stringify(f)).join(', ')}` };
    const test = v?.test;
    // the test could not run, which says nothing about the worker's answer
    if (test?.status === 'error' || test?.status === 'interrupted' || test?.status === 'cancelled') return { status: 'error', reason: `test ${test.status}` };
    if (test?.status !== 'passed') return { status: 'fail', reason: test ? `test ${test.status}` : 'no test ran' };
    // an exit code of 0 counts only with the reporter's own counts, so code that ends the process early does not pass
    const out = test.output ?? '';
    if (!/^# pass [1-9]/m.test(out) || !/^# fail 0\s*$/m.test(out)) return { status: 'fail', reason: 'the test passed without reporting its assertions' };
    // a test file that exits early is reported as one passing test named after the file, with none of its own
    // with either separator, since the reporter on Windows may write the path with backslashes
    const file = t.test.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\//g, '[\\\\/]');
    if (new RegExp(`^ok \\d+ - .*${file}\\s*$`, 'm').test(out)) return { status: 'fail', reason: 'the test file ended before its tests ran' };
    return { status: 'pass' };
  }
  const text = output ?? '';
  if (t.kind === 'review') {
    if (readStructured(text, REVIEW_SCHEMA).status !== 'valid') return { status: 'fail', reason: 'no JSON with a function name, line and problem' };
    const value = extractJson(text)!.value as { function: string; line: number; problem: string };
    const lines = (BENCH_FILES[t.file] ?? '').split('\n').length;
    if (value.line < 1 || value.line > lines || !value.problem.trim()) return { status: 'fail', reason: 'no line of the file, or no description of the problem' };
    // "findUsersByName()", "users.findUsersByName", "`findUsersByName`" or "findUsersByName function" still names it
    const named = value.function.slice(0, 500).replace(/[`'"]/g, '').trim().replace(/\s+function$/i, '').replace(/\(.*\)$/, '').split('.').pop()!.trim();
    return named === t.bug ? { status: 'pass' } : { status: 'fail', reason: `named ${JSON.stringify(named.slice(0, 60))}, not ${t.bug}` };
  }
  const problem = t.check(text);
  return problem ? { status: 'fail', reason: problem } : { status: 'pass' };
}

function seconds(job: Job): number | undefined {
  const first = job.attempts[0]?.startedAt;
  const last = job.attempts.at(-1)?.endedAt;
  return first && last ? Math.round((last - first) / 100) / 10 : undefined;
}

/** A job counts as finished only once omnitrix's own test of a code job has ended too. */
export function finished(job: Job): boolean {
  return job.status !== 'queued' && job.status !== 'running' && job.verify?.test?.status !== 'running';
}

export interface BenchOptions {
  /** route names, or "use <account[/model]>" to run every task on that account only */
  lanes: string[];
  only?: string[];
  /** folder for the sample repository; a new folder in the system temp folder by default */
  dir?: string;
  /** how long to wait for the jobs of one lane */
  waitSec?: number;
  log?: (line: string) => void;
}

/** Runs every task on each lane in turn, saves the run in <data folder>/bench/<id>.json and returns it. */
export async function runBench(engine: Engine, o: BenchOptions): Promise<BenchRun> {
  const tasks = benchTasks(o.only);
  // checked before anything is sent, so a typo in the last lane does not waste the quota of the first ones
  const problem = laneProblem(o.lanes, engine.config());
  if (problem) throw new Error(problem);
  // a random part, so two runs started in the same millisecond never share a file
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 6)}`;
  const root = o.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-bench-'));
  const run: BenchRun = { id, version: VERSION, node: process.version, startedAt: new Date().toISOString(), repo: root, lanes: o.lanes, rows: [] };
  const log = o.log ?? (() => undefined);
  for (const [n, lane] of o.lanes.entries()) {
    // each lane gets its own copy of the sample, so no worker sees the branches of an earlier lane
    const repo = path.join(root, String(n + 1));
    makeSampleRepo(repo);
    const specs = tasks.map((t) => benchSpec(t, repo, lane));
    const ready = specs.map((s) => canRun(engine.preview(s)));
    for (const [i, t] of tasks.entries()) if (!ready[i]) run.rows.push({ task: t.id, kind: t.kind, lane, status: 'skipped', reason: 'no account can take it here' });
    const jobs = engine.dispatch(specs.filter((_, i) => ready[i]));
    log(`${lane}: ${jobs.length} of ${tasks.length} tasks sent`);
    const ids = jobs.map((j) => j.id);
    const deadline = Date.now() + (o.waitSec ?? 7200) * 1000;
    const left = () => Math.max(0, (deadline - Date.now()) / 1000);
    let done = await engine.wait(ids, Math.min(60, left()));
    while (done.some((j) => !finished(j)) && left() > 0) {
      log(`${lane}: ${done.filter(finished).length} of ${jobs.length} finished`);
      done = await engine.wait(ids, Math.min(60, left()));
    }
    // a job still running when time is up is cancelled, and the next lane starts only once it has stopped
    const late = done.filter((j) => !finished(j)).map((j) => j.id);
    for (const id of late) engine.cancel(id);
    if (late.length) await engine.wait(late, 30);
    const spend = engine.jobSpend(done);
    const sent = tasks.filter((_, i) => ready[i]);
    for (const [i, t] of sent.entries()) {
      const job = done.find((j) => j.id === jobs[i]!.id) ?? jobs[i]!;
      const result = late.includes(job.id) ? { status: 'error' as const, reason: 'not finished in time; cancelled' } : score(t, job, engine.readOutput(job.id));
      const tokens = tokensOf(job, spend.get(job.id)?.tokens);
      run.rows.push({ task: t.id, kind: t.kind, lane, ...result, jobId: job.id, by: job.accountId ? `${job.accountId}/${job.model}` : undefined, seconds: seconds(job), tokens });
    }
    log(`${lane}: ${run.rows.filter((r) => r.lane === lane && r.status === 'pass').length} of ${sent.length} passed`);
    // saved after each lane, so a later failure keeps the lanes already run
    save(run);
  }
  run.finishedAt = new Date().toISOString();
  save(run);
  return run;
}

/**
 * Whether a task can run in its lane: some account can take it now, or one only rests for a while, such as after
 * a provider's 503 or once its quota is used up. The engine then queues the job or fails it, which counts as an
 * error. Skipping it would change the lane's count.
 */
export function canRun(p: { candidates: unknown[]; rejected: Rejected[] }, now = Date.now()): boolean {
  return p.candidates.length > 0 || p.rejected.some((r) => (r.until !== undefined && r.until > now) || RESTING.test(r.reason));
}

/** Tokens of every attempt as the usage records count them, failed ones included; a job's own usage holds
 *  only the attempt that answered, so it is used only when no record was kept. */
export function tokensOf(job: Job, recorded: number | undefined): number | undefined {
  if (recorded) return recorded;
  return job.usage ? job.usage.inputTokens + job.usage.outputTokens : undefined;
}

/** Why these lanes cannot run, or undefined: each must be a known route or "use" an existing account, once. */
export function laneProblem(lanes: string[], cfg: Config): string | undefined {
  if (!lanes.length) return 'no route or account to run';
  if (new Set(lanes).size !== lanes.length) return 'a route or account is named twice';
  for (const lane of lanes) {
    const forced = /^use (\S+)$/.exec(lane)?.[1];
    if (forced) {
      if (!findAccount(cfg, forced.split('/')[0]!)) return `no account named ${shortName(forced.split('/')[0]!)}`;
    } else if (!routeDef(lane, cfg.settings)) return `no route named ${lane}; see omnitrix routes`;
  }
  return undefined;
}

function save(run: BenchRun): void {
  fs.mkdirSync(path.join(homeDir(), 'bench'), { recursive: true });
  writeJson(benchFile(run.id), run);
}

export function benchFile(id: string): string {
  return path.join(homeDir(), 'bench', `${id}.json`);
}

export function summarize(run: BenchRun): BenchSummary[] {
  return run.lanes.map((lane) => {
    const rows = run.rows.filter((r) => r.lane === lane && r.status !== 'skipped');
    const kinds = { code: { passed: 0, ran: 0 }, review: { passed: 0, ran: 0 }, draft: { passed: 0, ran: 0 } };
    for (const r of rows) {
      kinds[r.kind].ran++;
      if (r.status === 'pass') kinds[r.kind].passed++;
    }
    const uses = new Map<string, number>();
    for (const r of rows) if (r.by) uses.set(r.by, (uses.get(r.by) ?? 0) + 1);
    const times = rows.map((r) => r.seconds).filter((s): s is number => s !== undefined).sort((a, b) => a - b);
    const mid = Math.floor(times.length / 2);
    return {
      lane,
      models: [...uses.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m),
      passed: rows.filter((r) => r.status === 'pass').length,
      ran: rows.length,
      byKind: kinds,
      medianSeconds: times.length ? (times.length % 2 ? times[mid] : Math.round(((times[mid - 1]! + times[mid]!) / 2) * 10) / 10) : undefined,
      tokens: rows.reduce((n, r) => n + (r.tokens ?? 0), 0),
    };
  });
}

/** A Markdown table of one run, with its date and version. */
export function benchTable(run: BenchRun): string {
  const k = (x: { passed: number; ran: number }) => (x.ran ? `${x.passed}/${x.ran}` : '-');
  const out = [
    `omnitrix ${run.version} benchmark, ${run.startedAt.slice(0, 10)}${run.node ? `, Node.js ${run.node}` : ''}`,
    '',
    '| Route or account | Models used | Passed | Code | Reviews | Drafts | Median time | Tokens |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const s of summarize(run))
    out.push(`| ${s.lane} | ${s.models.join(', ') || '-'} | ${s.ran ? `${s.passed}/${s.ran}` : '-'} | ${k(s.byKind.code)} | ${k(s.byKind.review)} | ${k(s.byKind.draft)} | ${s.medianSeconds !== undefined ? `${s.medianSeconds} s` : '-'} | ${s.tokens.toLocaleString('en-US')} |`);
  const skipped = run.rows.filter((r) => r.status === 'skipped').length;
  if (skipped) out.push('', `${skipped} task runs were skipped because no account could take them in that lane.`);
  return out.join('\n');
}
