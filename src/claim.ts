// Claim files: one process at a time works on a job's checkout. A rebase holds the job's claim while it replaces
// the checkout and saves the job again, and `omnitrix clean` holds it while it removes the job.
import fs from 'node:fs';
import { beat, OWNER, ownerAlive } from './owner.js';
import { processAlive, readJson, withLock } from './store.js';

// A rebase, the longest holder, stops its test after an hour; twice that leaves room for its git work.
const CLAIM_MAX_MS = 2 * 3600_000;

function changedAt(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Takes a claim file for this process. A claim left by a process that is gone is taken over. */
export function claimFile(file: string): boolean {
  // Other processes judge the claim by this process's heartbeat. An Engine beats every second; `omnitrix clean`
  // has no Engine, and without a beat its claim would look abandoned and be taken over at once.
  beat();
  // Under the claim's lock, so two processes that both find a stale claim never both take it over, and
  // one never removes the claim the other has just written.
  try {
    return withLock(file, () => {
      for (let i = 0; i < 2; i++) {
        try {
          fs.writeFileSync(file, JSON.stringify({ owner: OWNER, pid: process.pid }), { flag: 'wx' });
          return true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return false;
          if (claimHeld(file)) return false;
          // A holder whose process still runs may only have an old heartbeat: a long git call, or a computer that
          // has just woken. Its claim is taken over only once it is older than any rebase runs, so that a pid
          // reused by another program does not block the job for good.
          if (claimMaybeHeld(file) && Date.now() - changedAt(file) < CLAIM_MAX_MS) return false;
          fs.rmSync(file, { force: true });
        }
      }
      return false;
    });
  } catch {
    return false;
  }
}

/** Removes a claim file only while it is still this process's, never one another process took over. */
export function releaseClaim(file: string): void {
  const held = readJson<{ owner?: string } | null>(file, null);
  if (held?.owner === OWNER) fs.rmSync(file, { force: true });
}

/** A claim's holder, 'writing' while its process writes it, or undefined when there is none. */
function holder(file: string): { owner?: string; pid?: number } | 'writing' | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return undefined;
  }
  const held = readJson<{ owner?: string; pid?: number } | null>(file, null);
  // empty while its process writes it; empty for a minute when that process died in between
  return held ?? (Date.now() - stat.mtimeMs <= 60_000 ? 'writing' : undefined);
}

/**
 * Whether a process that is still running may hold this claim, judged by its pid alone. A heartbeat goes stale
 * while a long git call blocks its process or while the computer sleeps, so whoever is about to delete what a
 * claim protects asks this instead: a pid reused by another program only delays that until it exits.
 */
export function claimMaybeHeld(file: string): boolean {
  const held = holder(file);
  if (!held || held === 'writing') return held === 'writing';
  return held.owner === OWNER || processAlive(held.owner ? Number(held.owner.split('.')[0]) : held.pid);
}

/** Whether a live process holds this claim. */
export function claimHeld(file: string): boolean {
  const held = holder(file);
  if (!held || held === 'writing') return held === 'writing';
  return ownerAlive(held.owner, held.pid);
}
