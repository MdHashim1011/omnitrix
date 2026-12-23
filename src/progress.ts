// What a running job can say about its progress, so that one at work can be told from one that hangs.
import type { Job } from './types.js';

/** How often a running job's file is written for new output alone. */
export const OUTPUT_SAVE_MS = 30_000;
/** Silence after which the line also says when omnitrix ends the job. */
const QUIET_MS = 5 * 60_000;

const span = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);

/** One line for a job that runs, or undefined. `limitMs` is how long an attempt may take, if known. */
export function progressLine(job: Pick<Job, 'status' | 'attempts' | 'lastOutputAt'>, limitMs: number | undefined, now = Date.now()): string | undefined {
  const started = job.attempts.at(-1)?.startedAt;
  if (job.status !== 'running' || !Number.isFinite(started)) return undefined;
  const ran = `running for ${span(now - started!)}`;
  const stops = limitMs === undefined ? '' : `; omnitrix stops it after ${span(limitMs)} at the latest`;
  if (!Number.isFinite(job.lastOutputAt)) return `${ran}, no output yet (most workers print only at the end)${stops}`;
  const quiet = now - job.lastOutputAt!;
  return `${ran}, last output ${span(quiet)} ago${quiet >= QUIET_MS ? `, which can be long thinking${stops}` : ''}`;
}
