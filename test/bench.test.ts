import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BENCH_FILES, BENCH_TASKS, type CodeBench, type DraftBench } from '../src/bench-tasks.js';
import { benchFile, benchSpec, benchTable, benchTasks, canRun, finished, laneProblem, makeSampleRepo, runBench, score, summarize, tokensOf, type BenchRun } from '../src/bench.js';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { readJson, saveHealth } from '../src/store.js';
import type { Job } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const code = BENCH_TASKS.filter((t): t is CodeBench => t.kind === 'code');
const draft = (id: string) => BENCH_TASKS.find((t): t is DraftBench => t.id === id && t.kind === 'draft')!;
const task = (id: string) => BENCH_TASKS.find((t) => t.id === id)!;

describe('the benchmark task set', () => {
  it('has 8 code tasks, 6 reviews and 6 drafts with unique ids', () => {
    expect(BENCH_TASKS.filter((t) => t.kind === 'code')).toHaveLength(8);
    expect(BENCH_TASKS.filter((t) => t.kind === 'review')).toHaveLength(6);
    expect(BENCH_TASKS.filter((t) => t.kind === 'draft')).toHaveLength(6);
    expect(new Set(BENCH_TASKS.map((t) => t.id)).size).toBe(20);
    expect(() => benchTasks(['code-chunk', 'nope'])).toThrow(/no benchmark task named nope/);
    expect(benchTasks(['draft-error']).map((t) => t.id)).toEqual(['draft-error']);
  });

  it('starts every code task with a failing test that its reference solution makes pass', () => {
    const repo = tempDir('omnitrix-bench-fair-');
    makeSampleRepo(repo);
    // the same command and reporter that the benchmark gives omnitrix
    const run = (t: CodeBench) => spawnSync(process.execPath, ['--test', '--test-reporter=tap', t.test], { cwd: repo, encoding: 'utf8' });
    for (const t of code) {
      const before = run(t);
      expect(before.signal, `${t.id} before`).toBeNull();
      expect(before.status, `${t.id} before`).toBe(1);
      expect(before.stdout, `${t.id} before`).toMatch(/^# fail [1-9]/m);
      fs.writeFileSync(path.join(repo, t.file), t.solution);
      const after = run(t);
      expect(after.status, `${t.id} with its solution: ${after.stdout}`).toBe(0);
      expect(after.stdout).toMatch(/^# pass [1-9]/m);
      expect(after.stdout).toMatch(/^# fail 0\s*$/m);
    }
  }, 180_000);

  it('commits the sample repository and refuses a folder that is not empty', () => {
    const repo = tempDir('omnitrix-bench-repo-');
    makeSampleRepo(repo);
    const status = spawnSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    expect(status.stdout).toBe('');
    expect(fs.readFileSync(path.join(repo, 'review/users.js'), 'utf8')).toBe(BENCH_FILES['review/users.js']);
    expect(() => makeSampleRepo(repo)).toThrow(/is not empty/);
  });

  it('ignores the global git settings that would sign the commit or leave the tests out', () => {
    const dir = tempDir('omnitrix-bench-gitcfg-');
    const ignore = path.join(dir, 'ignore');
    fs.writeFileSync(ignore, 'test/\n');
    const global = path.join(dir, 'gitconfig');
    fs.writeFileSync(global, `[core]\n\texcludesFile = ${ignore.replace(/\\/g, '/')}\n[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = ${path.join(dir, 'no-such-gpg').replace(/\\/g, '/')}\n`);
    const old = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = global;
    cleanups.push(() => (old === undefined ? delete process.env.GIT_CONFIG_GLOBAL : (process.env.GIT_CONFIG_GLOBAL = old)));
    const repo = path.join(dir, 'repo');
    makeSampleRepo(repo);
    const listed = spawnSync('git', ['ls-files'], { cwd: repo, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
    expect(listed).toContain('test/chunk.test.js');
    expect(listed).toHaveLength(Object.keys(BENCH_FILES).length + 2);
  });

  it('stops when git cannot commit the sample repository', () => {
    const old = process.env.GIT_AUTHOR_DATE;
    process.env.GIT_AUTHOR_DATE = 'not a date';
    cleanups.push(() => (old === undefined ? delete process.env.GIT_AUTHOR_DATE : (process.env.GIT_AUTHOR_DATE = old)));
    expect(() => makeSampleRepo(tempDir('omnitrix-bench-nogit-'))).toThrow(/git commit failed/);
  });

  it('plants the bug of each review in a function of that file', () => {
    for (const t of BENCH_TASKS) if (t.kind === 'review') expect(BENCH_FILES[t.file]).toMatch(new RegExp(`export (async )?function ${t.bug}\\(`));
  });

  it('accepts a draft that meets every rule and says what is wrong with one that does not', () => {
    const fence = '```';
    const good: Record<string, string> = {
      'draft-release': '- Add a --json option to the list command.\n- Start up about twice as fast.\n- Fix a crash when the configuration file is empty.',
      'draft-commit': 'Reject dates that do not exist in parseDate\n\nparseDate now rejects dates such as 2026-02-30. It no longer rolls them over to the next month.',
      'draft-error': 'config.json is not valid JSON; correct the syntax error in config.json and run the command again.',
      'draft-readme': `## Installation\n\nexample-tool needs Node.js 20 or later.\n\n${fence}sh\nnpm install -g example-tool\n${fence}\n`,
      'draft-summary': 'Each subscription has a quota that resets on a schedule, and people rarely use several accounts evenly. Sending each task to the account with the most quota left gets more done for the same money.',
      'draft-reply': 'I am sorry that the upgrade removed your settings.\n\nThe previous settings were kept in a backup file named settings.bak in the same folder.\n\nRename settings.bak to settings.json and your settings are restored.',
    };
    for (const [id, text] of Object.entries(good)) expect(draft(id).check(text), id).toBeUndefined();
    const bad: [string, string, RegExp][] = [
      ['draft-release', '- one\n- two', /2 lines/],
      ['draft-release', '- a\nb\n- c --json', /does not start/],
      ['draft-release', `- ${'word '.repeat(21)}--json\n- b\n- c`, /more than 20 words/],
      ['draft-release', '- a list option\n- b\n- c', /--json option is not named/],
      ['draft-commit', `${'Reject '.repeat(10)}dates\n\nBody.`, /the subject has 75 characters/],
      ['draft-readme', `## Installation\n\n${fence}\nnpm install -g example-tool\n${fence}\nIt needs a recent Node.js.`, /version is not stated/],
      ['draft-reply', 'I am sorry.\n\nThe backup is kept in the same folder.\n\nRename it to settings.json.', /settings.bak or settings.json/],
      ['draft-commit', 'Reject dates that do not exist.\n\nBody.', /ends with a period/],
      ['draft-commit', `${fence}\nFix it\n\nBody.\n${fence}`, /code block/],
      ['draft-commit', 'Reject impossible dates in parseDate\nBody without a blank line.', /no blank line/],
      ['draft-commit', 'Fix\n\nOne. Two. Three.', /more than two sentences/],
      ['draft-error', 'The config.json file is not valid JSON! Fix it.', /exclamation/],
      ['draft-error', 'config.json is not valid JSON. Fix it.', /more than one sentence/],
      ['draft-error', 'config.json is fine.', /does not say that the JSON is invalid/],
      ['draft-release', '- Add --json.\n- Add --json.\n- Fix a crash.', /faster start-up/],
      ['draft-release', '- Add --json.\n- Start faster.\n- Fix it.', /crash fix/],
      ['draft-reply', 'Fine.\n\nIt is in settings.bak.\n\nRename it to settings.json.', /does not apologize/],
      ['draft-reply', 'I am sorry.\n\nIt is in settings.bak.\n\nCopy it over settings.json.', /does not say to rename/],
      ['draft-reply', 'I am sorry.\n\nYou should’ve kept settings.bak.\n\nRename it to settings.json.', /contraction/],
      ['draft-summary', 'The quota resets often. Tasks go where there is room.', /accounts or subscriptions/],
      ['draft-readme', '## Installation\n\nNeeds Node.js 20.\n\n~~~\nnpm install -g example-toolkit\n~~~', /no fenced code block/],
      ['draft-error', 'The configuration file is not valid JSON.', /not named/],
      ['draft-readme', 'Installation\n\nnpm install -g example-tool', /does not start/],
      ['draft-readme', '## Installation\n\nRun npm install -g example-tool with Node.js 20.', /no fenced code block/],
      ['draft-summary', 'One sentence about quota.', /1 sentences/],
      ['draft-summary', 'Accounts reset often. Tasks go where there is room.', /quota is missing/],
      ['draft-reply', "Sorry.\n\nIt's in settings.bak.\n\nRename it to settings.json.", /contraction/],
      ['draft-reply', "Sorry.\n\nWe don't delete it: settings.bak.\n\nRename it to settings.json.", /contraction/],
      ['draft-reply', 'Sorry. It is in settings.bak; rename it to settings.json.', /1 paragraphs/],
    ];
    for (const [id, text, why] of bad) expect(draft(id).check(text), `${id}: ${text}`).toMatch(why);
    // a tilde fence and a shell prompt are fine
    expect(draft('draft-readme').check('## Installation\n\nexample-tool needs Node.js 20 or later.\n\n~~~sh\n$ npm install -g example-tool\n~~~\n')).toBeUndefined();
    // a possessive is not a contraction
    expect(draft('draft-reply').check("I am sorry about the upgrade.\n\nThe user's settings were kept in settings.bak.\n\nRename it to settings.json.")).toBeUndefined();
    // any form of the verb counts, as in a real answer that said "by renaming"
    expect(draft('draft-reply').check('I am sorry.\n\nThe settings were kept in settings.bak.\n\nYou can restore them by renaming that file to settings.json.')).toBeUndefined();
    expect(draft('draft-reply').check('I am sorry.\n\nThe settings were kept in settings.bak.\n\nOnce it is renamed to settings.json, they are back.')).toBeUndefined();
  });
});

function job(over: Partial<Job>): Job {
  return { id: 'jbench1', task: { title: 't', type: 'bulk', prompt: 'p' }, status: 'done', createdAt: 1, updatedAt: 2, attempts: [], ...over };
}

describe('scoring a benchmark result', () => {
  const t = task('code-chunk') as CodeBench;
  it('passes a code job only when the test passed and the test file is unchanged', () => {
    const tap = '# tests 1\n# pass 1\n# fail 0\n';
    const passed = { command: 'node', status: 'passed' as const, output: tap };
    expect(score(t, job({ verify: { files: ['src/chunk.js'], outside: [], test: passed } }), '')).toEqual({ status: 'pass' });
    expect(score(t, job({ verify: { files: ['src/chunk.js', t.test], test: passed } }), '')).toEqual({ status: 'fail', reason: 'changed the test file' });
    expect(score(t, job({ verify: { files: ['src/chunk.js', 'README.md'], outside: ['README.md'], test: passed } }), '')).toEqual({ status: 'fail', reason: 'changed files the task did not name: "README.md"' });
    expect(score(t, job({ verify: { files: ['src/chunk.js'], test: { command: 'node', status: 'failed' } } }), '')).toEqual({ status: 'fail', reason: 'test failed' });
    expect(score(t, job({ verify: { files: [] } }), '')).toEqual({ status: 'fail', reason: 'no test ran' });
    // exit code 0 without the reporter's counts: the worker's code may have ended the process before the assertions
    expect(score(t, job({ verify: { files: ['src/chunk.js'], test: { ...passed, output: '' } } }), '')).toEqual({ status: 'fail', reason: 'the test passed without reporting its assertions' });
    expect(score(t, job({ verify: { files: ['src/chunk.js'], test: { ...passed, output: '# pass 1\n# fail 2\n' } } }), '').status).toBe('fail');
    expect(score(t, job({ verify: { files: ['src/chunk.js'], test: { ...passed, output: '# tests 0\n# pass 0\n# fail 0\n' } } }), '').status).toBe('fail');
    // node --test counts a test file whose process exits with 0 before its tests as one passing test, named after the file
    const early = `# Subtest: ${t.test}\nok 1 - ${t.test}\n  ---\n  duration_ms: 40\n  ...\n1..1\n# tests 1\n# pass 1\n# fail 0\n`;
    expect(score(t, job({ verify: { files: ['src/chunk.js'], test: { ...passed, output: early } } }), '')).toEqual({ status: 'fail', reason: 'the test file ended before its tests ran' });
    // on Windows the reporter may write the path with backslashes
    const windows = early.replaceAll(t.test, t.test.replaceAll('/', '\\'));
    expect(score(t, job({ verify: { files: ['src/chunk.js'], test: { ...passed, output: windows } } }), '').status).toBe('fail');
    expect(score(t, job({ verify: { files: ['src/chunk.js'], test: { ...passed, output: `# Subtest: splits\nok 1 - splits\n${tap}` } } }), '')).toEqual({ status: 'pass' });
    // the test could not run: not the worker's fault
    expect(score(t, job({ verify: { files: ['src/chunk.js'], test: { command: 'node', status: 'error' } } }), '')).toEqual({ status: 'error', reason: 'test error' });
    expect(score(t, job({ verify: { files: ['src/chunk.js'], test: { command: 'node', status: 'interrupted' } } }), '')).toEqual({ status: 'error', reason: 'test interrupted' });
    expect(score(t, job({ verify: { files: ['src/chunk.js'], test: { command: 'node', status: 'cancelled' } } }), '')).toEqual({ status: 'error', reason: 'test cancelled' });
    expect(score(t, job({ status: 'failed', error: 'quota' }), '')).toEqual({ status: 'error', reason: 'quota' });
    expect(score(t, job({ status: 'cancelled' }), '')).toEqual({ status: 'error', reason: 'cancelled' });
  });

  it('leaves out a job that no account could start, and runs a task whose account only rests', () => {
    expect(score(t, job({ status: 'failed', error: 'no account can take this task. gem: no code agent' }), '')).toEqual({ status: 'skipped', reason: 'no account can take this task. gem: no code agent' });
    const tried = job({ status: 'failed', error: 'no account can take this task.', attempts: [{ accountId: 'gem', model: 'm', startedAt: 1 }] });
    expect(score(t, tried, '').status).toBe('error');
    // still resting when the engine gave up: an outage, not a skip
    expect(score(t, job({ status: 'failed', error: 'no account can take this task. gemini-main: offline until 6:02:38 pm' }), '').status).toBe('error');
    expect(score(t, job({ status: 'failed', error: 'no account can take this task. gem: cooling until 6:02:38 pm' }), '').status).toBe('error');
    expect(score(t, job({ status: 'failed', error: 'all attempts failed. last error: 503' }), '').status).toBe('error');
    const now = 1000;
    expect(canRun({ candidates: [{}], rejected: [] }, now)).toBe(true);
    expect(canRun({ candidates: [], rejected: [{ accountId: 'gem', reason: 'offline until 5 pm', until: now + 1 }] }, now)).toBe(true);
    expect(canRun({ candidates: [], rejected: [{ accountId: 'gem', reason: 'rested', until: now }] }, now)).toBe(false);
    expect(canRun({ candidates: [], rejected: [{ accountId: 'gem', reason: 'no code agent' }] }, now)).toBe(false);
  });

  it('waits for the test of a finished code job', () => {
    expect(finished(job({ status: 'running' }))).toBe(false);
    expect(finished(job({ verify: { files: [], test: { command: 'node', status: 'running' } } }))).toBe(false);
    expect(finished(job({ verify: { files: [], test: { command: 'node', status: 'passed' } } }))).toBe(true);
    expect(finished(job({ status: 'failed' }))).toBe(true);
  });

  it('passes a review that names the function with the bug', () => {
    const r = task('review-sql');
    expect(score(r, job({}), '{"function": "findUsersByName", "line": 12, "problem": "SQL injection"}').status).toBe('pass');
    expect(score(r, job({}), '```json\n{"function": "users.findUsersByName()", "line": 1, "problem": "x"}\n```').status).toBe('pass');
    expect(score(r, job({}), '{"function": "deleteUser", "line": 16, "problem": "x"}')).toEqual({ status: 'fail', reason: 'named "deleteUser", not findUsersByName' });
    const noJson = { status: 'fail', reason: 'no JSON with a function name, line and problem' };
    expect(score(r, job({}), 'The bug is in findUsersByName.')).toEqual(noJson);
    expect(score(r, job({}), '{"function": 12, "line": 12, "problem": "x"}')).toEqual(noJson);
    expect(score(r, job({}), '{"function": "findUsersByName"}')).toEqual(noJson);
    expect(score(r, job({}), undefined).status).toBe('fail');
  });

  it('counts the tokens of every attempt when they were recorded', () => {
    const answered = job({ usage: { inputTokens: 10, outputTokens: 5 } });
    expect(tokensOf(answered, 120)).toBe(120);
    expect(tokensOf(answered, undefined)).toBe(15);
    expect(tokensOf(answered, 0)).toBe(15);
    expect(tokensOf(job({}), undefined)).toBeUndefined();
  });

  it('summarizes each route and leaves skipped tasks out', () => {
    const run: BenchRun = {
      id: 'x', version: '1.0.0', startedAt: '2026-12-03T10:00:00.000Z', repo: '/r', lanes: ['cheap', 'local'],
      rows: [
        { task: 'code-chunk', kind: 'code', lane: 'cheap', status: 'pass', by: 'a/m1', seconds: 10, tokens: 100 },
        { task: 'review-sql', kind: 'review', lane: 'cheap', status: 'fail', by: 'b/m2', seconds: 4, tokens: 50 },
        { task: 'draft-error', kind: 'draft', lane: 'cheap', status: 'pass', by: 'b/m2', seconds: 2 },
        { task: 'draft-error', kind: 'draft', lane: 'local', status: 'skipped' },
      ],
    };
    const [cheap, local] = summarize(run);
    expect(cheap).toMatchObject({ lane: 'cheap', models: ['b/m2', 'a/m1'], passed: 2, ran: 3, medianSeconds: 4, tokens: 150 });
    expect(cheap!.byKind).toEqual({ code: { passed: 1, ran: 1 }, review: { passed: 0, ran: 1 }, draft: { passed: 1, ran: 1 } });
    expect(local).toMatchObject({ passed: 0, ran: 0, medianSeconds: undefined });
    const table = benchTable(run);
    expect(table).toContain('omnitrix 1.0.0 benchmark, 2026-12-03');
    expect(table).toContain('| cheap | b/m2, a/m1 | 2/3 | 1/1 | 0/1 | 1/1 | 4 s | 150 |');
    expect(table).toContain('| local | - | - | - | - | - | - | 0 |');
    expect(table).toContain('1 task runs were skipped');
    // with an even count the median is the mean of the middle two
    const even: BenchRun = { ...run, rows: run.rows.slice(0, 2) };
    expect(summarize(even)[0]!.medianSeconds).toBe(7);
  });

  it('sends benchmark content as public and code tasks with their test', () => {
    const c = benchSpec(task('code-chunk'), '/repo', 'deep');
    expect(c).toMatchObject({ type: 'code', repo: '/repo', files: ['src/chunk.js'], route: 'deep', privacy: 'public', test: [process.execPath, '--test', '--test-reporter=tap', 'test/chunk.test.js'] });
    // the reviewed file goes inside the prompt under its sample name, never as a local path
    const r = benchSpec(task('review-sql'), 'C:\\Users\\someone\\Temp\\omnitrix-bench-x\\1', 'cheap');
    expect(r).toMatchObject({ type: 'review', privacy: 'public' });
    expect(r.files).toBeUndefined();
    expect(r.prompt).toContain(`review/users.js:\n\u0060\u0060\u0060js\n${BENCH_FILES['review/users.js']}\u0060\u0060\u0060`);
    expect(r.prompt).not.toContain('someone');
    expect(r.outputSchema).toBeDefined();
    expect(benchSpec(task('draft-error'), '/repo', 'cheap')).toMatchObject({ type: 'writing', privacy: 'public' });
    const forced = benchSpec(task('draft-error'), '/repo', 'use gemini-main/models/x');
    expect(forced).toMatchObject({ use: 'gemini-main/models/x', strict: true });
    expect(forced.route).toBeUndefined();
  });

  it('refuses unknown or repeated routes and accounts before anything runs', async () => {
    tempHome();
    writeConfig([account({ id: 'gem' })]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const dir = tempDir('omnitrix-bench-typo-');
    await expect(runBench(engine, { lanes: ['cheap', 'cheep'], dir })).rejects.toThrow(/no route named cheep/);
    // nothing was created or sent
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(engine.listJobs()).toEqual([]);
    const cfg = writeConfig([account({ id: 'gem' })]);
    expect(laneProblem(['cheap', 'use gem', 'use gem/test-model'], cfg)).toBeUndefined();
    expect(laneProblem([], cfg)).toBe('no route or account to run');
    expect(laneProblem(['cheap', 'cheap'], cfg)).toBe('a route or account is named twice');
    expect(laneProblem(['cheap', 'cheep'], cfg)).toBe('no route named cheep; see omnitrix routes');
    expect(laneProblem(['use nobody/x'], cfg)).toBe('no account named nobody');
  });
});

describe('running the benchmark', () => {
  it('runs reviews and drafts through the router, scores them and saves the run', async () => {
    tempHome();
    const answers: [string, string][] = [
      ['review/users.js', '{"function": "findUsersByName", "line": 12, "problem": "SQL built from user input"}'],
      ['review/uploads.js', '{"function": "uploadSize", "line": 14, "problem": "wrong"}'],
      ['release notes', '- Add a --json option to list.\n- Start up twice as fast.\n- Fix a crash on an empty configuration file.'],
    ];
    const p = await mockProvider((call) => {
      const text = JSON.stringify(call.body);
      return { json: chatReply(answers.find(([k]) => text.includes(k))?.[1] ?? 'no idea') };
    });
    cleanups.push(p.close);
    process.env.BENCH_TEST_KEY = 'sk-bench-test';
    cleanups.push(() => delete process.env.BENCH_TEST_KEY);
    writeConfig([account({ id: 'gem', baseUrl: p.url, apiKey: 'env:BENCH_TEST_KEY' })]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const run = await runBench(engine, { lanes: ['cheap', 'local'], only: ['review-sql', 'review-path', 'draft-release'], dir: tempDir('omnitrix-bench-run-'), waitSec: 30 });
    const cheap = run.rows.filter((r) => r.lane === 'cheap');
    expect(cheap.map((r) => [r.task, r.status])).toEqual([['review-sql', 'pass'], ['review-path', 'fail'], ['draft-release', 'pass']]);
    expect(cheap.every((r) => r.by === 'gem/test-model' && r.jobId)).toBe(true);
    // nothing on this computer can take the local route
    expect(run.rows.filter((r) => r.lane === 'local').map((r) => r.status)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(readJson<BenchRun | null>(benchFile(run.id), null)).toEqual(run);
    // the benchmark leaves verdicts to the user
    for (const r of cheap) expect(engine.getJob(r.jobId!)!.verdict).toBeUndefined();
  }, 180_000);

  it('waits for an account that only rests, and skips what it can never take', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: chatReply('- Add a --json option to list.\n- Start up twice as fast.\n- Fix a crash on an empty configuration file.') }));
    cleanups.push(p.close);
    process.env.BENCH_TEST_KEY = 'sk-bench-test';
    cleanups.push(() => delete process.env.BENCH_TEST_KEY);
    writeConfig([account({ id: 'gem', baseUrl: p.url, apiKey: 'env:BENCH_TEST_KEY' })]);
    // as after a provider's 503: the account rests for a moment
    saveHealth({ gem: { state: 'cooling', until: Date.now() + 6000, reason: 'high demand', at: Date.now() } });
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const run = await runBench(engine, { lanes: ['use gem'], only: ['code-chunk', 'draft-release'], dir: tempDir('omnitrix-bench-rest-'), waitSec: 30 });
    expect(run.rows.map((r) => [r.task, r.status])).toEqual([['code-chunk', 'skipped'], ['draft-release', 'pass']]);
    expect(run.rows[0]!.reason).toMatch(/^no account can take/);
    expect(p.calls).toHaveLength(1);
  }, 180_000);

  it('cancels a job that is not finished in time and counts it as an error', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: chatReply('late'), delayMs: 8000 }));
    cleanups.push(p.close);
    process.env.BENCH_TEST_KEY = 'sk-bench-test';
    cleanups.push(() => delete process.env.BENCH_TEST_KEY);
    writeConfig([account({ id: 'gem', baseUrl: p.url, apiKey: 'env:BENCH_TEST_KEY' })]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const run = await runBench(engine, { lanes: ['use gem'], only: ['draft-error'], dir: tempDir('omnitrix-bench-late-'), waitSec: 1 });
    expect(run.rows).toEqual([expect.objectContaining({ lane: 'use gem', status: 'error', reason: 'not finished in time; cancelled' })]);
    // runBench waits for the cancelled job to stop before it returns or starts the next lane
    expect(engine.getJob(run.rows[0]!.jobId!)!.status).toBe('cancelled');
  }, 180_000);

  it('runs a code task in the sample repository and passes it when omnitrix runs its test', async () => {
    const home = tempHome();
    const bin = tempDir('fake-codex-bench-');
    const t = task('code-slugify') as CodeBench;
    const solution = path.join(bin, 'solution.js');
    fs.writeFileSync(solution, t.solution);
    const script = path.join(bin, 'fake-codex.js');
    fs.writeFileSync(script, `const fs=require('fs'),path=require('path');const args=process.argv.slice(2);let stdin='';
process.stdin.on('data',d=>stdin+=d);process.stdin.on('end',()=>{
  const cwd=args[args.indexOf('-C')+1];
  fs.copyFileSync(${JSON.stringify(solution)},path.join(cwd,'src','slugify.js'));
  fs.writeFileSync(args[args.indexOf('-o')+1],'done');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:3,output_tokens:2}}));
});`);
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`);
    else fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = bin + path.delimiter + oldPath;
    cleanups.push(() => (process.env.PATH = oldPath));
    writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const run = await runBench(engine, { lanes: ['deep'], only: ['code-slugify'], dir: tempDir('omnitrix-bench-code-'), waitSec: 60 });
    expect(run.rows).toEqual([expect.objectContaining({ task: 'code-slugify', kind: 'code', lane: 'deep', status: 'pass', by: 'cx/default', tokens: 5 })]);
  }, 180_000);
});
