// The seven tasks: the files Claude receives, what it is asked, and the score of what it leaves behind. No task needs a
// judge: answers are compared with a key, code is run against tests that Claude does not see.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEATS, VERIFY } from './tasks/faults.mjs';
import { LARGE, LARGE_FILES } from './tasks/large.mjs';
import { project } from './tasks/many-files/project.mjs';
import { CODE, MANUAL } from './tasks/questions.mjs';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, '..', '..');
/** Release 0.8.44 of omnitrix, named by its full commit so that the text can never change. */
export const PINNED = '62a51ea058ac23d6251d711db27cc54c6d850c78';

const cache = new Map();
/** A file of this repository as it was at the pinned commit. */
export function pinned(file) {
  if (!cache.has(file)) {
    const r = spawnSync('git', ['-C', REPO, 'show', `${PINNED}:${file}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`${file} of commit ${PINNED.slice(0, 7)} is not in this clone. Fetch the whole history first: git fetch --unshallow --tags`);
    cache.set(file, r.stdout);
  }
  return cache.get(file);
}

const READ_CODE = ['agreement', 'handover', 'models', 'owner', 'quota', 'refresh', 'router', 'schema', 'seats', 'store', 'usage', 'verify'].map((f) => `src/${f}.ts`);

/** The file with its faults planted, and the line of each. */
export function plant(faults) {
  const files = {};
  for (const f of faults) files[f.file] ??= pinned(f.file);
  for (const f of faults) {
    const parts = files[f.file].split(f.from);
    if (parts.length !== 2) throw new Error(`"${f.from}" occurs ${parts.length - 1} times in ${f.file}`);
    files[f.file] = parts.join(f.to);
  }
  return { files, key: faults.map((f) => ({ file: f.file, line: lineOf(files[f.file], f), why: f.why })) };
}

function lineOf(text, fault) {
  const original = pinned(fault.file);
  // no fault adds or removes a line, so the line in the original is the line in the changed file
  if (text.split('\n').length !== original.split('\n').length) throw new Error(`a fault moved the lines of ${fault.file}`);
  return original.slice(0, original.indexOf(fault.from)).split('\n').length;
}

/** The JSON that Claude left in answer.json, or undefined. */
function answer(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'answer.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
}

export function scoreAnswers(given, questions) {
  const list = given?.answers;
  if (!list || typeof list !== 'object') return { score: 0, detail: 'no answer.json with answers' };
  const wrong = questions.flatMap(([, right], i) => {
    const v = list[String(i + 1)];
    const n = typeof v === 'string' ? (v.trim() ? Number(v.replace(/,/g, '')) : NaN) : v;
    // an answer that was left out is not the same as saying that the text gives none
    if (right === null) return v === null ? [] : [i + 1];
    return typeof n === 'number' && Math.abs(n - right) < 1e-9 ? [] : [i + 1];
  });
  return { score: (questions.length - wrong.length) / questions.length, detail: wrong.length ? `wrong or missing: ${wrong.join(', ')}` : 'all right' };
}

export const MAX_FINDINGS = 10;
export const NEAR = 4;

/** Faults found among the first ten findings. One finding counts for one fault, and the other findings are only counted. */
export function scoreFindings(given, key) {
  if (!Array.isArray(given?.findings)) return { score: 0, detail: 'no answer.json with findings' };
  const findings = given.findings.slice(0, MAX_FINDINGS).map((f) => ({ file: String(f?.file ?? '').replace(/\\/g, '/').split('/').pop(), line: Number(f?.line) }));
  const used = new Set();
  const missed = key.filter((k) => {
    const near = findings.map((f, i) => ({ i, gap: f.file === k.file.split('/').pop() ? Math.abs(f.line - k.line) : NaN })).filter((x) => !used.has(x.i) && x.gap <= NEAR).sort((a, b) => a.gap - b.gap)[0];
    if (near) used.add(near.i);
    return !near;
  });
  return { score: (key.length - missed.length) / key.length, detail: `${key.length - missed.length} of ${key.length} planted faults, ${findings.length - used.size} other findings${missed.length ? `; missed ${missed.map((m) => `${m.file.split('/').pop()}:${m.line}`).join(', ')}` : ''}` };
}

/** Runs the hidden tests in a program of their own, so that code that never ends or stops the program scores 0. */
export function runHidden(task, dir, scratch, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, 'score-code.mjs'), task, dir, scratch], { cwd: scratch, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (e) => (err += e.message));
    child.on('close', () => {
      clearTimeout(timer);
      const line = out.trim().split('\n').pop() ?? '';
      try {
        const { passed, total, failed } = JSON.parse(line.replace(/^SCORE /, ''));
        resolve({ score: passed / total, detail: failed.length ? `${passed} of ${total} tests; failed: ${failed.slice(0, 5).join('; ')}` : `all ${total} tests` });
      } catch {
        resolve({ score: 0, detail: `the tests gave no result: ${(err || out).trim().slice(-300) || 'stopped after the time limit'}` });
      }
    });
  });
}

const ask = (questions) => questions.map(([q], i) => `${i + 1}. ${q}`).join('\n');
const LARGE_KEY = LARGE.map((q) => [q.ask, q.answer]);
const ANSWERS = 'Every answer is one number. Write them to answer.json in this folder, in this form: {"answers": {"1": 12, "2": 0.5}}. Use null where the text gives no answer.';
const FINDINGS = `Report at most ${MAX_FINDINGS} findings, the most certain ones first; only the first ${MAX_FINDINGS} count. Write them to answer.json in this folder, in this form: {"findings": [{"file": "src/name.ts", "line": 12, "problem": "one sentence"}]}. The line is the one that has to change. Do not change the code.`;

const review = (faults, about) => ({
  kind: 'review',
  good: 4 / 6,
  // earlier trial: 61,500 alone and 69,700 to 81,000 with omnitrix
  estimate: { alone: 80_000, subagents: 100_000, omnitrix: 90_000 },
  workers: 60_000,
  files: () => plant(faults).files,
  prompt: `Review the two TypeScript files in src. ${about} Some lines were changed so that the code no longer does what it should. Find those faults. The files are part of a larger project that is not here, so the code cannot be run. ${FINDINGS}`,
  score: (dir) => scoreFindings(answer(dir), plant(faults).key),
});

export const TASKS = {
  'read-manual': {
    kind: 'reading',
    good: 0.9,
    // earlier trial with six source files: 218,305 alone and 146,648 to 164,000 with omnitrix
    estimate: { alone: 220_000, subagents: 260_000, omnitrix: 165_000 },
    workers: 60_000,
    files: () => ({ 'manual.md': pinned('README.md') }),
    prompt: `manual.md is the manual of a program called omnitrix, release 0.8.44. Answer these questions from the manual, not from memory:\n\n${ask(MANUAL)}\n\n${ANSWERS}`,
    score: (dir) => scoreAnswers(answer(dir), MANUAL),
  },
  'read-code': {
    kind: 'reading',
    good: 0.9,
    estimate: { alone: 220_000, subagents: 260_000, omnitrix: 165_000 },
    workers: 80_000,
    files: () => Object.fromEntries(READ_CODE.map((f) => [f, pinned(f)])),
    prompt: `The folder src holds twelve files of a program called omnitrix, release 0.8.44. Answer these questions from the code, not from memory:\n\n${ask(CODE)}\n\n${ANSWERS}`,
    score: (dir) => scoreAnswers(answer(dir), CODE.map(([q, a]) => [q, a])),
  },
  // added on 27 December 2026, after the first round; see DECIDING below
  'read-large': {
    kind: 'reading',
    good: 0.9,
    // Not measured. Worked out from the first round: alone, a third of a token for each character that was read, written
    // to the cache once and read again by about eight requests; with omnitrix, 75,000 to 92,000 there and more checking here.
    estimate: { alone: 240_000, subagents: 280_000, omnitrix: 120_000 },
    workers: 250_000,
    files: () => Object.fromEntries(LARGE_FILES.map((f) => [f, pinned(f)])),
    prompt: `The folder src holds five files of a program called omnitrix, release 0.8.44. Answer these questions from the code, not from memory:\n\n${ask(LARGE_KEY)}\n\n${ANSWERS}`,
    score: (dir) => scoreAnswers(answer(dir), LARGE_KEY),
  },
  'write-scheduler': {
    kind: 'code',
    good: 1,
    // no earlier trial measured a code task, so these are guesses
    estimate: { alone: 150_000, subagents: 180_000, omnitrix: 130_000 },
    workers: 150_000,
    files: () => ({
      'SPEC.md': fs.readFileSync(path.join(HERE, 'tasks/scheduler/SPEC.md'), 'utf8'),
      'test/schedule.test.mjs': fs.readFileSync(path.join(HERE, 'tasks/scheduler/visible.test.mjs'), 'utf8'),
      'package.json': '{ "name": "schedule", "private": true, "type": "module" }\n',
    }),
    prompt: 'Write schedule.mjs as SPEC.md describes it. test/schedule.test.mjs holds a few tests, started with "node --test"; more tests, which you do not have, check every sentence of SPEC.md. When you are done, schedule.mjs has to be in this folder, in the checked-out files.',
    score: (dir, scratch) => runHidden('write-scheduler', dir, scratch),
  },
  'many-files': {
    kind: 'code',
    good: 1,
    estimate: { alone: 150_000, subagents: 180_000, omnitrix: 130_000 },
    workers: 150_000,
    files: () => project('old'),
    prompt: 'The twelve modules in src besides store.mjs call store.get and store.put with callbacks, and their load, total and add functions take a callback as last argument. store.get and store.put will be removed. Change all twelve modules to store.read and store.write: each of those functions becomes an async function without the callback argument that returns the value or throws the error it passed to the callback before. Values, error types, error messages and the order of reading and writing stay the same. Leave store.mjs and the function "left" as they are. test/accounts.test.mjs shows the result for one module, started with "node --test"; more tests, which you do not have, compare every function with the original. When you are done, the changes have to be in this folder, in the checked-out files.',
    score: (dir, scratch) => runHidden('many-files', dir, scratch),
  },
  'review-seats': review(SEATS, 'seats.ts limits how many jobs run on one account at once, across processes. agreement.ts lines up the findings of several reviews by place.'),
  'review-verify': review(VERIFY, 'verify.ts runs the tests of a finished job and reports which files it changed. schema.ts reads a JSON value out of an answer and checks it against a JSON Schema.'),
};

/**
 * The tasks that decide about the main promise. The first two were named before the first round. That round, on
 * 27 December 2026, decided nothing, because Claude alone used less than 100,000 weighted tokens on read-manual. So
 * read-large was added on the same day, before any run of it, and a comparison that holds it is decided by it alone:
 * with read-manual in the sum, the rule could never decide. The rule itself, decide() in lib.mjs, did not change.
 */
export const DECIDING = { first: ['read-manual', 'read-code'], second: ['read-large'] };
export const deciding = (tasks) => (tasks.includes('read-large') ? DECIDING.second : DECIDING.first);

/** What each way adds: a sentence after the task, and the tools that Claude may use. The task itself is the same for all. */
export const WAYS = {
  alone: { sentence: 'Do all of this work yourself.', banned: ['Task', 'Agent', 'Workflow'] },
  subagents: { sentence: 'Hand the main part of this work to subagents, and check what they return.', banned: [] },
  omnitrix: { sentence: 'Hand the main part of this work to other models with the omnitrix tools, and check what they return.', banned: ['Task', 'Agent', 'Workflow'] },
};

/** Whether Claude worked in the way it was told to, from the tools it called. */
export function wayUsed(way, tools) {
  const names = Object.keys(tools);
  if (way === 'subagents') return names.some((n) => n === 'Task' || n === 'Agent' || n === 'Workflow');
  if (way === 'omnitrix') return names.some((n) => /^mcp__(plugin_omnitrix_)?omnitrix__dispatch$/.test(n));
  return true;
}
