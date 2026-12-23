// Reads the job records. Every process that shows, continues or removes a job reads them here, because a record
// can be damaged: edited by hand, lost in a crash of the computer, or written over by the code a worker's test ran.
// A damaged part is left out and named, so that the job says so itself and the other jobs are not affected.
import fs from 'node:fs';
import path from 'node:path';
import { files, JOB_ID } from './store.js';
import type { Job } from './types.js';

type Fields = Record<string, unknown>;

const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string';
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const isOneOf = (...names: string[]) => (v: unknown) => isText(v) && names.includes(v);
const optional = (test: (v: unknown) => boolean) => (v: unknown) => v === undefined || test(v);
/**
 * An object whose named fields pass their tests; other fields are not looked at. A named field that is null is
 * deleted first and so counts as left out: JSON has no other way to write a number that is not finite.
 */
const shape = (tests: Record<string, (v: unknown) => boolean>) => (v: unknown) =>
  isObject(v) && Object.entries(tests).every(([k, test]) => {
    if (v[k] === null) delete v[k];
    return test(v[k]);
  });
const listOf = (test: (v: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.every(test);

const text = optional(isText);
const flag = optional((v) => typeof v === 'boolean');
const number = optional(isTime);

const isTask = shape({
  title: isText, type: isText, prompt: isText,
  acceptance: text, use: text, repo: text, route: text, skill: text, copyGroup: text, followUpOf: text, privacy: text, effort: text,
  files: optional(isTexts), test: optional(isTexts), avoid: optional(isTexts), outputSchema: optional(isObject),
});
const isStatus = isOneOf('queued', 'running', 'done', 'failed', 'cancelled');

/** The fields a job may lack, each with what it must look like when it is there. */
const OPTIONAL: Record<string, (v: unknown) => boolean> = {
  owner: isText, accountId: isText, model: isText, modelKey: isText, outputFile: isText, preview: isText, error: isText,
  waitingFor: isText, verdictNote: isText, retryOf: isText, retriedAs: isText, escalatedFrom: isText, escalatedTo: isText, checkOf: isText,
  pid: isTime, lastOutputAt: isTime, outputChars: isTime, waitingUntil: isTime, restWaitSince: isTime, restWaitedMs: isTime, verdictAt: isTime,
  verdict: isOneOf('accepted', 'rejected'),
  usage: shape({ inputTokens: number, outputTokens: number, costUsd: number }),
  worktree: shape({ path: isText, branch: isText, diffStat: text, gitDir: text }),
  movedFrom: shape({ use: isText, reason: isText, attempts: number }),
  rebased: shape({ at: isTime, onto: isText }),
  structured: shape({ status: isOneOf('valid', 'invalid', 'not_json'), errors: optional(isTexts) }),
  check: shape({ status: isOneOf('pending', 'pass', 'fail', 'unclear', 'unavailable'), jobId: text, by: text, note: text }),
  verify: isObject,
};

/** The same for the fields inside verify; files is always there. */
const VERIFY: Record<string, (v: unknown) => boolean> = {
  commit: isText, outside: isTexts,
  lockfiles: listOf(shape({
    file: isText, supported: (v) => typeof v === 'boolean', unreadable: flag, deleted: flag, additiveOnly: flag, added: isTexts, removed: isTexts, changed: listOf(shape({ name: isText, from: isText, to: isText })),
    total: optional(shape({ added: isTime, changed: isTime, removed: isTime })),
  })),
  test: shape({
    command: isText, status: isOneOf('running', 'passed', 'failed', 'error', 'interrupted', 'cancelled'),
    exitCode: number, output: text, durationMs: number, runner: text, at: number, left: optional(isTexts), leftAt: number,
  }),
};

/** Without these nobody can say what the job was or how it ended, so it counts as failed. */
const CORE = ['record', 'task', 'status'];
/** Every name that can be in `damaged`. A record is read back from disk, so any other text there is ignored. */
const NAMES = new Set([...CORE, 'id', 'createdAt', 'updatedAt', 'attempts', 'verify.files', ...Object.keys(OPTIONAL), ...Object.keys(VERIFY).map((k) => `verify.${k}`)]);

/** Whether so much of a job's record is damaged that the job cannot be used. */
export const unusable = (job: Job): boolean => !!job.damaged?.some((name) => CORE.includes(name));

/** What to say about a job with a damaged record, or undefined for a sound one. */
export function damageNote(job: Job): string | undefined {
  if (!job.damaged?.length) return undefined;
  if (job.damaged.includes('record')) return `the record of this job is damaged and cannot be read (jobs/${job.id}.json in the omnitrix folder)`;
  return `part of this job's record is damaged and was left out: ${job.damaged.join(', ')} (jobs/${job.id}.json in the omnitrix folder)`;
}

/** Deletes the fields that fail their test and adds their names to `damaged`. */
function dropBad(from: Fields, tests: Record<string, (v: unknown) => boolean>, damaged: Set<string>, prefix = ''): void {
  for (const [name, test] of Object.entries(tests)) {
    const v = from[name];
    if (v === undefined || test(v)) continue;
    delete from[name];
    if (v !== null) damaged.add(prefix + name);
  }
}

/** Turns what a job file holds into a job that every reader can use, with the names of its damaged parts. */
function repaired(id: string, raw: unknown, changedAt: () => number): Job {
  const job: Fields = isObject(raw) ? raw : {};
  const damaged = new Set(isTexts(job.damaged) ? job.damaged.filter((n) => NAMES.has(n)) : []);
  delete job.damaged;
  if (!isObject(raw)) damaged.add('record');
  else {
    if (job.id !== id) damaged.add('id');
    if (!isTask(job.task)) damaged.add('task');
    if (!isStatus(job.status)) damaged.add('status');
    if (!listOf(shape({ accountId: isText, model: isText, startedAt: number, endedAt: number, error: text }))(job.attempts)) damaged.add('attempts');
    for (const at of ['createdAt', 'updatedAt']) if (!isTime(job[at])) damaged.add(at);
    dropBad(job, OPTIONAL, damaged);
    // a count that is missing reads as zero, as in the ledger
    if (isObject(job.usage)) for (const n of ['inputTokens', 'outputTokens']) job.usage[n] ??= 0;
    if (isObject(job.verify)) {
      if (!isTexts(job.verify.files)) {
        job.verify.files = [];
        damaged.add('verify.files');
      }
      dropBad(job.verify, VERIFY, damaged, 'verify.');
    }
  }
  job.id = id;
  if (!isTask(job.task)) job.task = { title: isObject(job.task) && isText(job.task.title) ? job.task.title : '(damaged job record)', type: 'unknown', prompt: '' };
  if (!Array.isArray(job.attempts) || damaged.has('attempts')) job.attempts = [];
  // the time of the file, so that an old record still counts as old
  for (const at of ['createdAt', 'updatedAt']) if (!isTime(job[at])) job[at] = changedAt();
  const out = job as unknown as Job;
  if (damaged.size) out.damaged = [...damaged];
  if (unusable(out)) {
    out.status = 'failed';
    out.error = damageNote(out)! + (out.outputFile ? '; read_output can still show its answer' : '');
  }
  return out;
}

/**
 * The job a file in the jobs folder holds, or undefined when there is none. A damaged record gives a job that says
 * what is damaged, as failed when its task or status is. A record that names another job is not this one's.
 */
export function loadJob(id: string): Job | undefined {
  const file = path.join(files.jobs(), `${id}.json`);
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined; // gone, or held by another program for a moment
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    // records are replaced whole, so this is no save in progress
  }
  // without its own id inside, a file is a damaged job only when its name is one omnitrix gives
  if (isObject(raw) && isText(raw.id) ? raw.id !== id : !JOB_ID.test(id)) return undefined;
  return repaired(id, raw, () => {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return Date.now();
    }
  });
}

/** The same, but undefined also for a record too damaged to use: a process that holds the job itself keeps its own copy then. */
export function loadUsableJob(id: string): Job | undefined {
  const job = loadJob(id);
  return job && !unusable(job) ? job : undefined;
}
