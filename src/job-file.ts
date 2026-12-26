// Reads the job records. Every process that shows, continues or removes a job reads them here, because a record
// can be damaged: edited by hand, lost in a crash of the computer, or written over by the code a worker's test ran.
// A damaged part is left out and named, so that the job says so itself and the other jobs are not affected.
import fs from 'node:fs';
import path from 'node:path';
import { cleanRefusal, files, JOB_ID } from './store.js';
import { effectivePrivacy } from './router.js';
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

const isTaskShape = shape({
  title: isText, type: isText, prompt: isText,
  acceptance: text, use: text, repo: text, route: text, skill: text, copyGroup: text, followUpOf: text, privacy: optional(isOneOf('public', 'private', 'secret')), effort: text,
  files: optional(isTexts), test: optional(isTexts), avoid: optional(isTexts), outputSchema: optional(isObject),
});
/** A task never says null for its privacy or its route, so there a null is damage and does not count as left out. */
const isTask = (v: unknown) => isObject(v) && v.privacy !== null && v.route !== null && isTaskShape(v);

/**
 * Who may read a task, as one text. It is saved beside the task, because a task that lost its privacy or its route
 * looks like one that never named any, and its prompt could then go to an account it was kept from. A record without
 * this text is from a version before it: there a task without a privacy is private, as it always was.
 */
const readersOf = (task: Job['task']) => `${effectivePrivacy(task)} ${task.route ?? ''}`.trim();

const isStatus = isOneOf('queued', 'running', 'done', 'failed', 'cancelled');

/** The fields a job may lack, each with what it must look like when it is there. */
const OPTIONAL: Record<string, (v: unknown) => boolean> = {
  owner: isText, accountId: isText, model: isText, modelKey: isText, outputFile: isText, preview: isText, error: isText,
  waitingFor: isText, verdictNote: isText, retryOf: isText, retriedAs: isText, escalatedFrom: isText, escalatedTo: isText, checkOf: isText,
  pid: isTime, lastOutputAt: isTime, outputChars: isTime, refused: isTime, waitingUntil: isTime, restWaitSince: isTime, restWaitedMs: isTime, verdictAt: isTime, reviewFit: isTime,
  verdict: isOneOf('accepted', 'rejected'), notSeen: isTexts,
  usage: shape({ inputTokens: number, outputTokens: number, costUsd: number }),
  worktree: shape({ path: isText, branch: isText, diffStat: text, gitDir: text }),
  movedFrom: shape({ use: isText, reason: isText, attempts: number }),
  rebased: shape({ at: isTime, onto: isText }),
  structured: shape({ status: isOneOf('valid', 'invalid', 'not_json'), errors: optional(isTexts) }),
  check: shape({ status: isOneOf('pending', 'pass', 'fail', 'unclear', 'unavailable'), jobId: text, by: text, note: text }),
  verify: isObject,
  seen: listOf((v) => v === null || isText(v)),
  shared: isTexts, signIn: (v) => isTexts(v) || v === 'not_checked',
};

const TEST: Record<string, (v: unknown) => boolean> = {
  command: isText, status: isOneOf('running', 'passed', 'failed', 'error', 'interrupted', 'cancelled'),
  exitCode: number, output: text, durationMs: number, runner: text, at: number, left: optional(isTexts), leftAt: number,
  before: optional(shape({
    commit: text, status: isOneOf('passed', 'failed', 'unknown'), reason: text, same: flag, by: optional(isOneOf('tests', 'exit_code')),
    newFailures: optional(isTexts), newCount: number, exitCode: number, output: text, at: number, durationMs: number, reused: flag,
  })),
};

/** The same for the fields inside verify; files is always there. */
const VERIFY: Record<string, (v: unknown) => boolean> = {
  commit: isText, outside: isTexts, shared: isTexts, inside: isTexts, signIn: isOneOf('found', 'not_checked'),
  lockfiles: listOf(shape({
    file: isText, supported: (v) => typeof v === 'boolean', unreadable: flag, deleted: flag, additiveOnly: flag, added: isTexts, removed: isTexts, changed: listOf(shape({ name: isText, from: isText, to: isText })),
    total: optional(shape({ added: isTime, changed: isTime, removed: isTime })),
  })),
  test: shape({ ...TEST, found: optional(shape(TEST)) }),
};

/** Without these nobody can say what the job was or how it ended, so it counts as failed. */
const CORE = ['record', 'task', 'status'];

/** Whether so much of a job's record is damaged that the job cannot be used. */
export const unusable = (job: Job): boolean => !!job.damaged?.some((name) => CORE.includes(name));

/** What to say about a job with a damaged record, or undefined for a sound one. */
export function damageNote(job: Job): string | undefined {
  if (!job.damaged?.length) return undefined;
  if (job.damaged.includes('record')) return `the record of this job is damaged and cannot be read (jobs/${job.id}.json in the omnitrix folder)`;
  return `part of this job's record is damaged and was left out: ${job.damaged.join(', ')} (jobs/${job.id}.json in the omnitrix folder)`;
}

/** Moves the fields that fail their test to `lost`, under the names that damaged gets. */
function dropBad(from: Fields, tests: Record<string, (v: unknown) => boolean>, lost: Fields, prefix = ''): void {
  for (const [name, test] of Object.entries(tests)) {
    const v = from[name];
    if (v === undefined || test(v)) continue;
    delete from[name];
    if (v !== null) lost[prefix + name] = v;
  }
}

/** Turns what a job file holds into a job that every reader can use, with the names of its damaged parts. */
function repaired(id: string, raw: unknown, changedAt: () => number): Job {
  const job: Fields = isObject(raw) ? raw : {};
  const damaged = new Set<string>();
  const lost: Fields = {};
  // set here only, never taken from a file
  delete job.damaged;
  delete job.lost;
  const { readers } = job;
  delete job.readers;
  if (!isObject(raw)) damaged.add('record');
  else {
    if (job.id !== id) damaged.add('id');
    if (!isTask(job.task) || (readers !== undefined && readers !== readersOf(job.task as unknown as Job['task']))) damaged.add('task');
    if (!isStatus(job.status)) damaged.add('status');
    if (damaged.has('task') || damaged.has('status')) lost.status = job.status;
    if (!listOf(shape({ accountId: isText, model: isText, startedAt: number, endedAt: number, error: text }))(job.attempts)) {
      damaged.add('attempts');
      if (job.attempts !== undefined) lost.attempts = job.attempts;
    }
    for (const at of ['createdAt', 'updatedAt']) if (!isTime(job[at])) damaged.add(at);
    dropBad(job, OPTIONAL, lost);
    // a count that is missing reads as zero, as in the ledger
    if (isObject(job.usage)) for (const n of ['inputTokens', 'outputTokens']) job.usage[n] ??= 0;
    if (isObject(job.verify)) {
      if (!isTexts(job.verify.files)) {
        if (job.verify.files !== undefined) lost['verify.files'] = job.verify.files;
        job.verify.files = [];
        damaged.add('verify.files');
      }
      dropBad(job.verify, VERIFY, lost, 'verify.');
    }
    for (const name of Object.keys(lost)) if (name !== 'status') damaged.add(name);
  }
  job.id = id;
  if (damaged.has('task') || !isTask(job.task)) job.task = { title: isObject(job.task) && isText(job.task.title) ? job.task.title : '(damaged job record)', type: 'unknown', prompt: '' };
  if (!Array.isArray(job.attempts) || damaged.has('attempts')) job.attempts = [];
  // the time of the file, so that an old record still counts as old
  for (const at of ['createdAt', 'updatedAt']) if (!isTime(job[at])) job[at] = changedAt();
  const out = job as unknown as Job;
  if (damaged.size) out.damaged = [...damaged];
  if (Object.keys(lost).length) out.lost = lost;
  for (const part of [out, ...out.attempts]) if (part.error) part.error = cleanRefusal(part.error);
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

/** Says that these parts of a job were made anew, so their damaged versions are not wanted any more. */
export function replaced(job: Job, ...parts: string[]): void {
  const old = (name: string) => parts.some((p) => name === p || name.startsWith(`${p}.`));
  if (job.damaged) job.damaged = job.damaged.filter((name) => !old(name));
  if (job.lost) job.lost = Object.fromEntries(Object.entries(job.lost).filter(([name]) => !old(name)));
}

/**
 * The job as it goes into its file: the damaged parts are put back as they were found, unless the job has a new one
 * in their place. A part that a newer version wrote and this one does not know is kept that way.
 */
export function forFile(job: Job): object {
  const { damaged: _named, lost, ...rest } = job;
  const out: Fields = { ...rest, readers: readersOf(job.task) };
  if (rest.verify) out.verify = { ...rest.verify };
  for (const [name, value] of Object.entries(lost ?? {})) {
    const [part, key] = name.startsWith('verify.') ? [out.verify, name.slice('verify.'.length)] : [out, name];
    if (!isObject(part)) continue;
    const now = part[key];
    // attempts and files are never missing from a job, so there an empty list stands for the damaged one
    if (now === undefined || (Array.isArray(now) && !now.length)) part[key] = value;
  }
  return out;
}
