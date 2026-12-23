// How much work other accounts did instead of Claude: the jobs they answered (a check of a job is no job of its own), how many Claude accepted,
// and the tokens they processed. It is counted, not estimated, so no price is put on it: a Claude
// subscription is not billed per token, and a figure in dollars would be a guess presented as a fact.
import type { UsageRecord } from './types.js';
import { amount, formatTokens } from './usage.js';

/** One line on the work other accounts did instead of Claude, such as "last 7 days: the connected accounts answered 29 jobs ...". */
export function describeDelegated(d: { days: number; jobs: number; accepted: number; rejected: number; tokens: number }): string {
  const rated = d.accepted || d.rejected ? ` (${d.accepted} accepted, ${d.rejected} rejected by Claude)` : '';
  return `last ${d.days} days: the connected accounts answered ${d.jobs} job${d.jobs === 1 ? '' : 's'}${rated} and processed ${formatTokens(d.tokens)} tokens, checks by a second model included`;
}

export interface Delegated {
  /** jobs that another account answered in the period */
  jobs: number;
  /** of those, the ones Claude accepted or rejected with rate_result */
  accepted: number;
  rejected: number;
  /** input and output tokens of the answered requests, checks by a second model included */
  tokens: number;
}

/**
 * Counts answered requests that belong to a job, since `since`. A failed request did no work, and a request
 * without a job, such as `omnitrix test`, was not delegated by Claude, so neither counts. A check adds its tokens,
 * not a job; `checks` names the check jobs whose records do not say so, from before they did.
 */
export function delegated(records: UsageRecord[], verdicts: Map<string, 'accepted' | 'rejected'>, since: number, checks: ReadonlySet<string> = new Set()): Delegated {
  const jobs = new Set<string>();
  let tokens = 0;
  for (const r of records) {
    if (!r.ok || !r.jobId || r.ts < since) continue;
    if (!r.check && !checks.has(r.jobId)) jobs.add(r.jobId);
    tokens += amount(r.inputTokens) + amount(r.outputTokens);
  }
  let accepted = 0;
  let rejected = 0;
  for (const id of jobs) {
    const v = verdicts.get(id);
    if (v === 'accepted') accepted++;
    else if (v === 'rejected') rejected++;
  }
  return { jobs: jobs.size, accepted, rejected, tokens };
}

/** The delegated work of one local calendar day, from its midnight. */
export interface DayWork {
  start: number;
  jobs: number;
  tokens: number;
  /** known cost in US dollars: reported by the provider, or estimated from the prices set in omnitrix */
  cost: number;
  /** part of the cost is estimated */
  costEstimated?: boolean;
}

/**
 * The same work day by day, for the dashboard: today and the days before it, oldest first. A job counts once,
 * on the day of its first answer, and a check is no job of its own; its tokens and known cost count on the days they were used. A failed request
 * that was billed, such as an empty answer, adds only its cost. Days start at local midnight,
 * so a day with a clock change is 23 or 25 hours long.
 */
export function daily(records: UsageRecord[], now = Date.now(), days = 7, checks: ReadonlySet<string> = new Set()): DayWork[] {
  const starts: number[] = [];
  for (let back = days - 1; back >= 0; back--) {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - back);
    starts.push(d.getTime());
  }
  const out: DayWork[] = starts.map((start) => ({ start, jobs: 0, tokens: 0, cost: 0 }));
  const dayOf = (ts: number) => {
    if (ts > now) return -1;
    let i = starts.length - 1;
    while (i >= 0 && ts < starts[i]!) i--;
    return i;
  };
  const first = new Map<string, number>();
  for (const r of records) {
    if (!r.jobId) continue;
    const i = dayOf(r.ts);
    if (i < 0) continue;
    // a request that failed did no work, but one that was billed cost money all the same
    const cost = amount(r.costUsd);
    out[i]!.cost += cost;
    if (cost && r.costEstimated) out[i]!.costEstimated = true;
    if (!r.ok) continue;
    out[i]!.tokens += amount(r.inputTokens) + amount(r.outputTokens);
    if (r.check || checks.has(r.jobId)) continue;
    const seen = first.get(r.jobId);
    if (seen === undefined || r.ts < seen) first.set(r.jobId, r.ts);
  }
  for (const ts of first.values()) out[dayOf(ts)]!.jobs++;
  return out;
}
