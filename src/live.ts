// The last steps of a running worker, for the dashboard and `omnitrix jobs`. They are kept in a small file beside
// the job's record, because the dashboard is another process. The record itself stays without them: it is flushed to
// disk under a lock at each save, and Claude's tools read it.
import fs from 'node:fs';
import path from 'node:path';
import { reportsSteps, stripTerminalCodes } from './drivers/cli.js';
import { files, JOB_ID, readJson, redact, writeJson } from './store.js';
import type { Account, Job, WorkerStep } from './types.js';

export type LiveStep = { at: number; text: string };

const KEEP = 5;
const MAX_CHARS = 160;
/** How much of a text is searched for keys. Far more than is kept, so that a key is whole when it is looked for. */
const READ_CHARS = 20_000;
const WRITE_MS = 2000;

const liveFile = (id: string) => path.join(files.jobs(), `${id}.live`);

/** One line of plain text. Invisible characters go, so that they can neither hide a key from redact nor turn text around. */
const oneLine = (text: string) => stripTerminalCodes(text).replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu, '').trim();

const NAME = String.raw`(?:password|passwd|passphrase|pwd|token|secret|api_?key|[-_]key)`;
const VALUE = String.raw`(?!--)(?:\\?"(?:[^"\\]|\\[^"])*(?:\\?"|$)|'[^']*(?:'|$)|\S+)`;
const ARGUMENTS = [
  // --password x, -ApiKey x, setx SOME_KEY x
  new RegExp(`((?:\\s--?[\\w-]{0,40}|\\bsetx "?\\w{0,60})${NAME}"?[ =])${VALUE}`, 'gi'),
  // $env:SOME_TOKEN="x", also when short
  new RegExp(`(${NAME}["']? ?[=:] ?)${VALUE}`, 'gi'),
  // curl -u name:x
  /(\s(?:-u|--(?:proxy-)?user)[ =]?)(?:(["'])[^"':]*:[^"']*\2|[^\s:]+:\S+)/gi,
  new RegExp(`(\\b(?:mysql|mysqldump|mysqladmin|mariadb|sshpass)\\b.{0,200}? -p ?)${VALUE}`, 'gi'),
  /()-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----.*/g,
];
/**
 * Hides what follows the name of a secret in a command. It also hides an ordinary word after such a name, which does
 * no harm in a line that is only looked at; redact() cannot do that, because it also reads answers and code.
 */
const hideArguments = (text: string) => ARGUMENTS.reduce((t, re) => t.replace(re, '$1***'), text);

function clip(text: string): string {
  const chars = [...text.slice(0, 2 * MAX_CHARS + 2)];
  return chars.length > MAX_CHARS ? `${chars.slice(0, MAX_CHARS).join('')}...` : text;
}

/** Whether the task has a privacy level other than public. Its steps are then not kept, as they would be new text on the disk. */
export const stepsWithheld = (job: Job): boolean => job.task.privacy !== undefined && job.task.privacy !== 'public';

/** The same, for a worker whose program does report steps; only then is that the reason why none are shown. */
export function stepsHidden(job: Job, accounts: Account[]): boolean {
  const account = stepsWithheld(job) ? accounts.find((a) => a.id === job.accountId) : undefined;
  return !!account && reportsSteps(account, job.task.type === 'code');
}

export function removeSteps(id: string, name = `${id}.live`): void {
  try {
    fs.rmSync(path.join(files.jobs(), name), { force: true });
  } catch {
    // held open by another program; the next engine that starts removes it
  }
}

/** Collects the steps of one attempt and writes them at most every two seconds, the last one always. */
export function stepWriter(job: Job, startedAt: number): { add(step: WorkerStep): void; end(): void } {
  const steps: (LiveStep & { id?: string })[] = [];
  let wroteAt = 0;
  let timer: NodeJS.Timeout | undefined;
  const write = () => {
    timer = undefined;
    wroteAt = Date.now();
    try {
      // Cleaned here and not in add, where a flood of steps would keep the process from its other work, such as the
      // job's time limit. Keys are hidden before the cut: half a key is not recognised as one.
      const shown = steps.map(({ at, text }) => ({ at, text: clip(hideArguments(redact(oneLine(text).slice(0, READ_CHARS)))) })).filter((s) => s.text);
      writeJson(liveFile(job.id), { startedAt, steps: shown }, 0o600);
    } catch {
      // only a view of the work; the job goes on without it
    }
  };
  return {
    add(step) {
      if (stepsWithheld(job)) return;
      // the end of a command takes the place of its start
      const before = step.id === undefined ? -1 : steps.findIndex((s) => s.id === step.id);
      if (before >= 0) steps.splice(before, 1);
      steps.push({ id: step.id, at: Date.now(), text: step.text });
      if (steps.length > KEEP) steps.shift();
      timer ??= setTimeout(write, Math.max(0, Math.min(WRITE_MS, wroteAt + WRITE_MS - Date.now()))).unref();
    },
    end() {
      clearTimeout(timer);
      removeSteps(job.id);
    },
  };
}

/** The last steps of a running job, oldest first; none for a file left by an earlier attempt or a crash. */
export function readSteps(job: Job): LiveStep[] {
  if (job.status !== 'running' || stepsWithheld(job)) return [];
  const saved = readJson<{ startedAt?: unknown; steps?: unknown } | null>(liveFile(job.id), null);
  if (!saved || saved.startedAt !== job.attempts.at(-1)?.startedAt || !Array.isArray(saved.steps)) return [];
  return saved.steps
    .slice(-KEEP)
    .filter((s): s is LiveStep => Number.isFinite(s?.at) && typeof s.text === 'string')
    .map((s) => ({ at: s.at, text: clip(oneLine(s.text)) }));
}

/** Removes the files of jobs that do not run any more, as a crash leaves them. */
export function sweepSteps(names: string[], load: (id: string) => Job | undefined): void {
  for (const name of names) {
    // also the file that a crash in the middle of a write leaves
    const id = /^(.+)\.live(\.\d+\.\d+\.tmp)?$/.exec(name)?.[1];
    if (id && JOB_ID.test(id) && load(id)?.status !== 'running') removeSteps(id, name);
  }
}
