// Measures a first setup: how long "omnitrix init --apply" took on a computer with no accounts yet, and how
// long after it began Claude accepted the first job. Kept only in the data folder, never sent anywhere.
import { files, readJson, withLock, writeJson } from './store.js';

export interface SetupTimes {
  /** ISO times */
  startedAt: string;
  finishedAt: string;
  /** omnitrix version that did the setup */
  version: string;
  /** accounts connected by that run */
  accounts: number;
  firstAccepted?: { at: string; jobId: string; accountId?: string };
}

const isTime = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

/** The record, rebuilt field by field: a hand-edited or damaged file must neither crash doctor nor block recording. */
export function readSetup(): SetupTimes | undefined {
  const t = readJson<Record<string, any> | null>(files.setup(), null);
  if (!t || !isTime(t.startedAt) || !isTime(t.finishedAt)) return undefined;
  const f = t.firstAccepted;
  const accepted = f && isTime(f.at) && typeof f.jobId === 'string'
    ? { at: f.at as string, jobId: f.jobId as string, ...(typeof f.accountId === 'string' ? { accountId: f.accountId as string } : {}) }
    : undefined;
  return {
    startedAt: t.startedAt,
    finishedAt: t.finishedAt,
    version: typeof t.version === 'string' ? t.version : 'unknown',
    accounts: typeof t.accounts === 'number' ? t.accounts : 0,
    ...(accepted ? { firstAccepted: accepted } : {}),
  };
}

/**
 * Called when "init --apply" ends. Only a first setup is timed: with accounts there before, the time to the
 * next accepted job says nothing about setting up, and an earlier record is never replaced.
 */
export function recordSetup(startedAt: number, accountsBefore: number, accountsAfter: number, version: string, now = Date.now()): void {
  if (accountsBefore > 0 || accountsAfter <= accountsBefore) return;
  withLock(files.setup(), () => {
    if (readSetup()) return;
    const record: SetupTimes = { startedAt: new Date(startedAt).toISOString(), finishedAt: new Date(now).toISOString(), version, accounts: accountsAfter - accountsBefore };
    writeJson(files.setup(), record);
  });
}

/** Called for every accepted job; keeps the first one that was dispatched after setup began. */
export function recordAccepted(job: { id: string; createdAt: number; accountId?: string }, now = Date.now()): void {
  const first = readSetup();
  if (!first || first.firstAccepted || job.createdAt < Date.parse(first.startedAt)) return;
  withLock(files.setup(), () => {
    const t = readSetup();
    if (!t || t.firstAccepted) return;
    t.firstAccepted = { at: new Date(now).toISOString(), jobId: job.id, ...(job.accountId ? { accountId: job.accountId } : {}) };
    writeJson(files.setup(), t);
  });
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/** One line for "omnitrix doctor", or nothing when no first setup was timed. */
export function describeSetup(t: SetupTimes | undefined): string | undefined {
  if (!t) return undefined;
  const start = Date.parse(t.startedAt);
  const when = new Date(start).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const head = `first setup: "omnitrix init --apply" on ${when} (omnitrix ${t.version}), took ${duration(Date.parse(t.finishedAt) - start)}`;
  // jobs dispatched before setup began are not counted, so the line says "recorded", not "accepted"
  if (!t.firstAccepted) return `${head}; no accepted job dispatched since then has been recorded yet`;
  const where = t.firstAccepted.accountId ? ` on ${t.firstAccepted.accountId}` : '';
  return `${head}; the first job Claude accepted (${t.firstAccepted.jobId}${where}) came ${duration(Date.parse(t.firstAccepted.at) - start)} after it began`;
}
