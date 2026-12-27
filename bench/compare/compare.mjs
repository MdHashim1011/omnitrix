#!/usr/bin/env node
// Compares three ways of doing the same seven tasks: Claude alone, Claude with subagents, Claude with omnitrix.
// See README.md in this folder. Without a budget it starts nothing.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { coldWeighted, expected, filesFallShort, fitsBudget, outcomeOf, partsTable, place, PRO_WINDOW, readUsage, remaining, REPEATED, schedule, spentSoFar, table, weighted } from './lib.mjs';
import { deciding, HERE, REPO, TASKS, wayUsed, WAYS } from './tasks.mjs';

const HELP = `Usage: node bench/compare/compare.mjs <plan|run|report> [options]

  plan     show the order of the runs and what they will probably use; starts nothing
  run      start the runs, or go on where they stopped; needs --budget
  report   write the table from the results so far

  --tasks <list>      ${Object.keys(TASKS).join(',')} (default: all)
  --ways <list>       ${Object.keys(WAYS).join(',')} (default: all)
  --runs <n>          runs for each task and way (default 5); can be raised later
  --seed <n>          decides the random order (default 1)
  --budget <n>        weighted Claude tokens to use at most, earlier runs in the same folder included
  --worker-budget <n> tokens that the other accounts may use at most (default: no limit)
  --model <name>      model for Claude Code (default opus)
  --timeout <min>     longest time for one run (default 30)
  --claude <path>     the claude program (default: claude on the PATH)
  --omnitrix <path>   dist/cli.js of the omnitrix to test (default: the one of this repository)
  --out <folder>      where the results go (default bench/compare/results)`;

const BASH = ['git', 'node --test', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'sed -n'].map((c) => `Bash(${c}:*)`);
/** The same for every way. Without the web, so that nothing can look up the published key. */
const ALLOWED = ['Read', 'Glob', 'Grep', 'Edit', 'Write', ...BASH];
const BANNED = ['WebFetch', 'WebSearch'];

class Stop extends Error {}

function options() {
  const text = (d) => ({ type: 'string', ...(d === undefined ? {} : { default: d }) });
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        tasks: text(Object.keys(TASKS).join(',')), ways: text(Object.keys(WAYS).join(',')), runs: text('5'), seed: text('1'), budget: text(), 'worker-budget': text(),
        model: text('opus'), timeout: text('30'), claude: text('claude'), omnitrix: text(path.join(REPO, 'dist', 'cli.js')), out: text(path.join(HERE, 'results')), help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    throw new Stop(`${err.message}\n\n${HELP}`);
  }
  const { values: v, positionals } = parsed;
  if (v.help || positionals.length !== 1 || !['plan', 'run', 'report'].includes(positionals[0])) throw new Stop(HELP);
  const list = (name, known) => {
    const given = [...new Set(v[name].split(',').map((s) => s.trim()).filter(Boolean))];
    const wrong = given.filter((x) => !Object.hasOwn(known, x));
    if (wrong.length || !given.length) throw new Stop(`--${name}: ${wrong.join(', ') || 'nothing named'}; choose from ${Object.keys(known).join(', ')}`);
    // always in the order of the definition, so that the same choice gives the same random order
    return Object.keys(known).filter((x) => given.includes(x));
  };
  const number = (name, min = 1) => {
    if (v[name] === undefined) return undefined;
    const n = Number(v[name]);
    if (!Number.isInteger(n) || n < min) throw new Stop(`--${name} has to be a whole number of at least ${min}`);
    return n;
  };
  return {
    command: positionals[0], tasks: list('tasks', TASKS), ways: list('ways', WAYS), runs: number('runs'), seed: number('seed', 0), budget: number('budget'), workerBudget: number('worker-budget', 0),
    model: v.model, timeout: number('timeout'),
    // a bare name is looked up on the PATH; a path has to hold in the folder of the run too
    claude: /[\\/]/.test(v.claude) ? path.resolve(v.claude) : v.claude, omnitrix: path.resolve(v.omnitrix), out: path.resolve(v.out),
  };
}

// ---- the results file: one JSON line for the plan, one when a run starts and one when it ends ----

function readResults(out) {
  let text = '';
  try {
    text = fs.readFileSync(path.join(out, 'results.jsonl'), 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const lines = text.split('\n').filter((l) => l.trim()).map((l, i) => {
    try {
      return JSON.parse(l);
    } catch {
      throw new Stop(`line ${i + 1} of ${path.join(out, 'results.jsonl')} cannot be read. Repair or move the file; nothing was started.`);
    }
  });
  const ended = new Set(lines.filter((l) => l.type === 'end').map((l) => l.id));
  return { plan: lines.find((l) => l.type === 'plan'), results: lines.filter((l) => l.type === 'end'), open: lines.filter((l) => l.type === 'start' && !ended.has(l.id)) };
}

function append(out, line) {
  fs.mkdirSync(out, { recursive: true });
  const fd = fs.openSync(path.join(out, 'results.jsonl'), 'a');
  try {
    fs.writeSync(fd, `${JSON.stringify(line)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// ---- what a run used ----

const claudeDir = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
const omnitrixDir = () => process.env.OMNITRIX_HOME || path.join(os.homedir(), '.omnitrix');

/** The texts of a session's files: its own and those of its subagents. */
function sessionTexts(id) {
  const texts = [];
  let projects = [];
  try {
    projects = fs.readdirSync(claudeDir());
  } catch {
    // no such folder: nothing found, and the run is shown as one without figures
  }
  for (const project of projects) {
    const main = path.join(claudeDir(), project, `${id}.jsonl`);
    if (fs.existsSync(main)) texts.push({ main: true, text: fs.readFileSync(main, 'utf8') });
    const folder = path.join(claudeDir(), project, id);
    if (!fs.existsSync(folder)) continue;
    for (const name of fs.readdirSync(folder, { recursive: true })) if (String(name).endsWith('.jsonl')) texts.push({ main: false, text: fs.readFileSync(path.join(folder, String(name)), 'utf8') });
  }
  return texts;
}

/** Tokens of the other accounts: the requests of every job that names this run's folder, and of the checks and retries of such jobs. */
function workerUse(mark, from, to) {
  const dir = path.join(omnitrixDir(), 'jobs');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^j[0-9a-z]+\.json$/.test(n));
  } catch {
    return { workerTokens: 0, workerJobs: 0, failedJobs: 0, unsureJobs: 0 };
  }
  const jobs = names.flatMap((n) => {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      return j.createdAt >= from && j.createdAt <= to ? [j] : [];
    } catch {
      return [];
    }
  });
  const ours = new Set(jobs.filter((j) => JSON.stringify(j.task ?? '').includes(mark)).map((j) => j.id));
  for (let before = -1; before !== ours.size; ) {
    before = ours.size;
    for (const j of jobs) if ([j.checkOf, j.retryOf, j.escalatedFrom, j.task?.followUpOf].some((id) => ours.has(id))) ours.add(j.id);
  }
  let tokens = 0;
  let ledger = '';
  try {
    ledger = fs.readFileSync(path.join(omnitrixDir(), 'usage.jsonl'), 'utf8');
  } catch {
    // no request was recorded
  }
  for (const line of ledger.split('\n')) {
    try {
      const r = JSON.parse(line);
      if (ours.has(r.jobId)) tokens += (r.inputTokens || 0) + (r.outputTokens || 0);
    } catch {
      // an empty line, or one that another process is writing
    }
  }
  return { workerTokens: tokens, workerJobs: ours.size, failedJobs: jobs.filter((j) => ours.has(j.id) && j.status === 'failed').length, unsureJobs: jobs.length - ours.size };
}

function measure(start, to, modelUsage) {
  const texts = sessionTexts(start.id);
  const m = readUsage(texts);
  const known = texts.some((t) => t.main) && (m.requests > 0 || modelUsage !== undefined && !Object.keys(modelUsage).length);
  return {
    ...(known ? { spent: Math.round(weighted(m.usage)), cold: Math.round(coldWeighted(m.usage, m.firstCacheRead)), gap: filesFallShort(m.usage, modelUsage) } : {}),
    usage: m.usage, requests: m.requests, models: m.models, tools: m.tools, unreadableLines: m.unreadable, wayUsed: wayUsed(start.way, m.tools),
    ...(start.way === 'omnitrix' ? workerUse(path.basename(start.folder), start.at, to) : {}),
  };
}

// ---- one run ----

function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
  else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/** A .mjs file is a stand-in for tests and runs with this Node. */
const program = (file) => (/\.m?js$/.test(file) ? [process.execPath, [file]] : [file, []]);

function claudeEnv() {
  const env = { ...process.env, OMNITRIX_NO_BROWSER: '1' };
  // a key would be billed instead of the plan that is measured, and marks of an outer session would confuse the inner one
  for (const name of Object.keys(env)) if (/^(ANTHROPIC_(API_KEY|AUTH_TOKEN)|CLAUDECODE|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|CHILD_SESSION|SSE_PORT))$/i.test(name)) delete env[name];
  return env;
}

function prepare(slot, o) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-compare-'));
  const work = path.join(folder, 'work');
  for (const [name, text] of Object.entries(TASKS[slot.task].files())) {
    fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
    fs.writeFileSync(path.join(work, name), text);
  }
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: work, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr || r.error?.message}`);
  };
  git('init', '-q');
  for (const [k, v] of [['user.name', 'compare'], ['user.email', 'compare@localhost'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false']]) git('config', k, v);
  git('add', '-A');
  git('commit', '-q', '-m', 'Start');
  if (slot.way === 'omnitrix') {
    const env = process.env.OMNITRIX_HOME ? { OMNITRIX_HOME: process.env.OMNITRIX_HOME } : {};
    fs.writeFileSync(path.join(folder, 'mcp.json'), JSON.stringify({ mcpServers: { omnitrix: { command: process.execPath, args: [o.omnitrix, 'mcp'], env: { ...env, OMNITRIX_NO_BROWSER: '1' } } } }));
  }
  return folder;
}

function claudeArgs(slot, id, folder, o) {
  return [
    '-p', '--output-format', 'json', '--session-id', id, '--model', o.model,
    // none of the user's own instructions, skills, hooks and servers, so that everyone measures the same
    '--setting-sources', 'project', '--strict-mcp-config', '--permission-mode', 'acceptEdits',
    ...(slot.way === 'omnitrix' ? ['--mcp-config', path.join(folder, 'mcp.json'), '--plugin-dir', path.resolve(path.dirname(o.omnitrix), '..')] : []),
    '--allowedTools', ...ALLOWED, ...(slot.way === 'omnitrix' ? ['mcp__omnitrix'] : []),
    '--disallowedTools', ...BANNED, ...WAYS[slot.way].banned,
  ];
}

let running;

function startClaude(slot, id, folder, o) {
  return new Promise((resolve) => {
    const [file, first] = program(o.claude);
    const child = spawn(file, [...first, ...claudeArgs(slot, id, folder, o)], { cwd: path.join(folder, 'work'), env: claudeEnv(), windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    running = child;
    let out = '';
    let err = '';
    let late = false;
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err = (err + d).slice(-4000)));
    const timer = setTimeout(() => {
      late = true;
      killTree(child);
    }, o.timeout * 60_000);
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running = undefined;
      resolve({ code, out, err, late });
    };
    child.on('error', (e) => {
      err += e.message;
      done(-1);
    });
    child.on('close', done);
    child.stdin.on('error', () => {});
    child.stdin.end(`${TASKS[slot.task].prompt}\n\n${WAYS[slot.way].sentence}`);
  });
}

/** Deletes a folder that prepare() made, and nothing else. */
function clear(folder) {
  if (path.dirname(folder) !== path.resolve(os.tmpdir()) || !path.basename(folder).startsWith('omnitrix-compare-')) return;
  try {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // a program still holds a file open; the system's cleanup of the temp folder removes it later
  }
}

async function oneRun(slot, o) {
  const folder = path.resolve(prepare(slot, o));
  const work = path.join(folder, 'work');
  const start = { type: 'start', id: randomUUID(), ...slot, at: Date.now(), pid: process.pid, folder };
  append(o.out, start);
  const ended = await startClaude(slot, start.id, folder, o);
  const at = Date.now();
  let { outcome, reason, result } = outcomeOf(ended);
  // no answer and no session: claude itself did not start, which says nothing about the way of working
  if (outcome === 'failed' && !result && !sessionTexts(start.id).length) outcome = 'not-started';
  const scratch = path.join(folder, 'score');
  fs.mkdirSync(scratch);
  let scored = { score: 0, detail: 'not scored' };
  if (!REPEATED.includes(outcome)) scored = await TASKS[slot.task].score(work, scratch);
  // work that Claude finished before it failed is noted, but a run without a proper end is not a good result
  if (outcome !== 'done') scored = { score: 0, detail: `${scored.detail} (the run ended as ${outcome})` };
  const line = {
    type: 'end', id: start.id, ...slot, at, outcome, ...(reason ? { reason } : {}), minutes: (at - start.at) / 60_000, ...scored, good: scored.score >= TASKS[slot.task].good,
    ...measure(start, at, result?.modelUsage), ...(outcome === 'not-started' ? { spent: 0 } : {}), version: o.version,
  };
  append(o.out, line);
  fs.cpSync(work, path.join(o.out, 'work', start.id), { recursive: true, filter: (f) => path.basename(f) !== '.git' });
  clear(folder);
  return line;
}

const beatFile = (out) => path.join(out, 'working');

/** While this program works in the folder it touches a file every second. */
function beat(out) {
  const touch = () => {
    try {
      fs.writeFileSync(beatFile(out), String(process.pid));
    } catch {
      // the next second tries again
    }
  };
  touch();
  setInterval(touch, 1000).unref();
}

/**
 * Whether the program that began a run still works. Its process number is not enough, because the system gives the
 * number of an ended program to a new one, so the file that it touches has to change as well.
 */
async function stillWorks(pid, out, waitMs = 15_000) {
  const seen = () => {
    try {
      return fs.statSync(beatFile(out)).mtimeMs;
    } catch {
      return 0;
    }
  };
  const before = seen();
  for (const end = Date.now() + waitMs; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) {
    try {
      if (pid === process.pid) return false;
      process.kill(pid, 0);
    } catch (err) {
      if (err.code !== 'EPERM') return false;
    }
    if (seen() !== before) return true;
  }
  return false;
}

/** Runs that began but never ended, because the computer or this program stopped. Their tokens were used, so they are kept. */
async function closeOpen(open, o) {
  for (const start of open) {
    if (await stillWorks(start.pid, o.out)) throw new Stop(`Another comparison (process ${start.pid}) is still working in this folder.`);
    append(o.out, { type: 'end', id: start.id, task: start.task, way: start.way, round: start.round, at: Date.now(), outcome: 'interrupted', score: 0, good: false, ...measure(start, Date.now(), undefined) });
    clear(start.folder);
  }
}

// ---- the commands ----

const estimateOf = (slot) => TASKS[slot.task].estimate[slot.way];
const million = (n) => `${(n / 1e6).toFixed(2)} million`;
const window = (n) => `about ${Math.round((n / PRO_WINDOW) * 100)}% of a 5-hour window of a Pro plan`;

function checkPrograms(o) {
  if (/\.(cmd|bat)$/i.test(o.claude)) throw new Stop('--claude has to be claude.exe itself, not a .cmd file.');
  const [file, first] = program(o.claude);
  const v = spawnSync(file, [...first, '--version'], { encoding: 'utf8', windowsHide: true, env: claudeEnv(), timeout: 60_000 });
  if (v.status !== 0) throw new Stop(`The claude program could not be started (${v.error?.message ?? v.stderr?.trim() ?? v.status}). Name it with --claude <path>.`);
  o.version = v.stdout.trim();
  if (!o.ways.includes('omnitrix')) return;
  const l = spawnSync(process.execPath, [o.omnitrix, 'list', '--json'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, OMNITRIX_NO_BROWSER: '1' }, timeout: 120_000 });
  let accounts;
  try {
    accounts = JSON.parse(l.stdout);
  } catch {
    throw new Stop(`omnitrix did not start from ${o.omnitrix}. Build it first with "npm run build", or name it with --omnitrix.`);
  }
  if (!Array.isArray(accounts) || !accounts.length) throw new Stop('omnitrix has no accounts here, so there is nothing to compare. Add one first, or leave omnitrix out with --ways.');
}

function writeReport(o, plan, results) {
  const tasks = plan?.tasks ?? o.tasks;
  const ways = plan?.ways ?? o.ways;
  const spent = spentSoFar(results, estimateOf);
  const versions = [...new Set(results.map((r) => r.version).filter(Boolean))];
  const models = [...new Set(results.flatMap((r) => Object.keys(r.models ?? {})))];
  const text = [
    '# Comparison of the three ways', '',
    `Claude Code ${versions.join(', ') || 'not known'}; models that answered: ${models.join(', ') || 'none'}; seed ${plan?.seed ?? o.seed}.`,
    `Used so far: ${million(spent)} weighted tokens, ${window(spent)}.`, '',
    table(results, tasks, ways, deciding(tasks)), '',
    ...(tasks.includes('read-large') && ways.includes('alone') && ways.includes('omnitrix') ? ['Decided by: read-large, added on 27 December 2026 after a first round with read-manual and read-code, which decided nothing.', ''] : []),
    '## Every run', '',
    '| Task | Way | Round | Ended as | Score | Tokens used, weighted | From a cold start | Minutes | Detail |', '|---|---|---|---|---|---|---|---|---|',
    ...results.map((r) => `| ${[r.task, r.way, r.round, r.outcome, r.score.toFixed(2), r.spent ?? 'not known', r.cold ?? 'not known', r.minutes?.toFixed(1) ?? '-', `${r.detail ?? ''}${r.reason ? `. ${r.reason}` : ''}`.replace(/[|\r\n]+/g, ' ')].join(' | ')} |`), '',
    '## What the tokens of every run consist of', '',
    'Weighted, as used. The four parts add up to the tokens used in the list above, apart from rounding.', '',
    partsTable(results), '',
  ].join('\n');
  fs.mkdirSync(o.out, { recursive: true });
  fs.writeFileSync(path.join(o.out, 'report.md'), text);
  return text;
}

async function main() {
  const o = options();
  const say = (s) => process.stdout.write(`${s}\n`);
  let { plan, results, open } = readResults(o.out);
  if (o.command === 'report') {
    if (!plan) throw new Stop(`There are no results in ${o.out}.`);
    say(writeReport(o, plan, results));
    if (open.length) say(`${open.length} run has not ended yet, or was interrupted; "run" will note it.`);
    return;
  }
  const fixed = { tasks: o.tasks, ways: o.ways, seed: o.seed, model: o.model, timeout: o.timeout };
  if (plan) {
    const other = Object.keys(fixed).filter((k) => JSON.stringify(plan[k]) !== JSON.stringify(fixed[k]));
    if (other.length) throw new Stop(`${o.out} holds a comparison with other settings (${other.map((k) => `${k}: ${plan[k]}`).join('; ')}). Use the same ones to go on, or another --out folder.`);
  }
  const slots = schedule(o.tasks, o.ways, o.runs, o.seed);
  if (o.command === 'plan') {
    const left = remaining(slots, results);
    const total = left.reduce((a, s) => a + expected(s, results, estimateOf(s)), 0);
    const workers = left.filter((s) => s.way === 'omnitrix').reduce((a, s) => a + TASKS[s.task].workers, 0);
    left.forEach((s, i) => say(`${String(i + 1).padStart(3)}. ${place(s)}`));
    say(`\n${left.length} runs, probably ${million(total)} weighted Claude tokens, ${window(total)}, and about ${million(workers)} tokens on the other accounts.`);
    say('These are estimates from a few earlier trials and can be wrong by half. Nothing was started.');
    return;
  }
  if (!o.budget) throw new Stop('run needs --budget <weighted tokens>. "plan" with the same options shows what the runs will probably use.');
  checkPrograms(o);
  if (!plan) append(o.out, { type: 'plan', at: Date.now(), ...fixed });
  await closeOpen(open, o);
  beat(o.out);
  ({ plan, results } = readResults(o.out));

  process.on('SIGINT', () => {
    if (running) killTree(running);
    say('\nStopped. The same command goes on from here; the broken run is noted then.');
    process.exit(130);
  });
  let failures = 0;
  let why = 'All runs are done.';
  for (const slot of remaining(slots, results)) {
    const spent = spentSoFar(results, estimateOf);
    const next = expected(slot, results, estimateOf(slot));
    if (!fitsBudget(spent, next, o.budget)) {
      why = `Stopped before the budget is used up: ${million(spent)} of ${million(o.budget)} used, and the next run probably needs ${million(next)}. A larger --budget goes on from here.`;
      break;
    }
    const workers = results.reduce((a, r) => a + (r.workerTokens ?? 0), 0);
    if (slot.way === 'omnitrix' && o.workerBudget !== undefined && workers + TASKS[slot.task].workers > o.workerBudget) {
      why = `Stopped before the budget of the other accounts is used up: ${million(workers)} of ${million(o.workerBudget)} used.`;
      break;
    }
    say(`${place(slot)} ...`);
    const r = await oneRun(slot, o);
    results.push(r);
    say(`  ${r.outcome}, score ${r.score.toFixed(2)}, ${r.spent ?? 'unknown'} weighted tokens, ${r.minutes.toFixed(1)} min${r.reason ? `: ${r.reason}` : ''}`);
    if (r.outcome === 'signed-out') why = 'Claude Code is not signed in. Sign in with "claude" in a terminal, then start the same command again.';
    if (r.outcome === 'not-started') why = 'The claude program ended without starting a session. Look at the reason above, then start the same command again.';
    if (r.outcome === 'limit') why = 'The Claude limit is reached. Start the same command again after the reset.';
    if (REPEATED.includes(r.outcome)) break;
    failures = r.outcome === 'done' ? 0 : failures + 1;
    if (failures === 3) {
      why = 'Stopped after three failed runs in a row, to save your limit. Look at the reasons above before you go on.';
      break;
    }
  }
  say(`\n${writeReport(o, plan, results)}\n${why}`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Stop ? err.message : err.stack}\n`);
  process.exitCode = 1;
});
