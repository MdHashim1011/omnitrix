// Takes Claude's verdict on a job, for the rate_result tool and for `omnitrix rate`, so that both refuse the same
// jobs and count a verdict in the same way.
import type { Engine } from './engine.js';
import type { Job } from './types.js';

/** The part of omnitrix's own look at a finished job that still runs, if any: its test or its second-model check. */
export const stillChecking = (j: Job) => (j.verify?.test?.status === 'running' ? 'test' : j.check?.status === 'pending' ? 'check' : undefined);

/** Why a job has no answer to rate or read, or undefined when it has finished with one. */
export function noAnswer(job: Job | undefined, id: string, what: string): string | undefined {
  if (!job) return `no job with id ${id}`;
  if (job.status === 'queued' || job.status === 'running') return `job ${id} has not finished yet (it is ${job.status}); call get_results to wait for it`;
  if (job.status !== 'done') return `job ${id} ended as ${job.status}, so it has no ${what}`;
  return undefined;
}

/** Why a job cannot be rated, or undefined when it can. */
export function unratable(job: Job | undefined, id: string): string | undefined {
  const why = noAnswer(job, id, 'result to rate');
  if (why) return why;
  if (!job!.model) return `job ${id} does not say which model answered, so it cannot be rated`;
  // a verdict on a check would count for the checker's model, not for the work Claude meant to rate
  return job!.checkOf ? `job ${id} is a check of job ${job!.checkOf}; rate job ${job!.checkOf} instead` : undefined;
}

/** Records a verdict on a job that can be rated, and says what was recorded, or why nothing was. */
export function rate(engine: Engine, before: Job, accepted: boolean, note?: string): { said: string } | { error: string } {
  const early = before.task.escalate && !before.escalatedTo ? stillChecking(before) : undefined;
  const job = engine.verdict(before.id, accepted, note);
  if (!job) return { error: `job ${before.id} changed while it was being rated, so nothing was recorded; call get_results and try again` };
  return { said: `recorded: ${job.model} ${accepted ? 'accepted' : 'rejected'} for ${job.task.type}${early && !job.escalatedTo ? `. Its ${early} was still running, and your verdict settles the job, so no stronger attempt follows even if the ${early} fails${accepted ? '' : '; to send the task again, call rate_result with retry true and a note'}` : ''}` };
}
