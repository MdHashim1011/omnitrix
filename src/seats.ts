// Seats cap how many jobs run on one account at once, across every omnitrix process on this computer.
// Each running job holds an empty file named `<pid>-<job id>` in the account's folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ownerAlive } from './owner.js';
import { files, processAlive, readJson, slug } from './store.js';
import type { Job } from './types.js';

const pause = new Int32Array(new SharedArrayBuffer(4));
// Windows reports a file that is being deleted as EPERM, EBUSY or EACCES rather than EEXIST.
const BUSY = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']);

function remove(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // still held open on Windows; the next pass cleans it up
  }
}

/**
 * Counting the seats and taking one must happen as one step, or two processes could both see a free
 * seat. A lock file made with an exclusive create gives that; it is held only for a few file operations.
 * After 10 tries (about 100 ms) this gives up and the caller tries again on its next pass.
 */
function withLock<T>(dir: string, fn: () => T): T | undefined {
  const lock = path.join(dir, '.lock');
  const mark = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.writeFileSync(lock, mark, { flag: 'wx' });
    } catch (err) {
      if (!BUSY.has((err as NodeJS.ErrnoException).code ?? '')) return undefined;
      breakIfStale(lock);
      Atomics.wait(pause, 0, 0, 10);
      continue;
    }
    try {
      return fn();
    } finally {
      // only remove our own lock; if ours was broken as stale, the file now belongs to someone else
      try {
        if (fs.readFileSync(lock, 'utf8') === mark) remove(lock);
      } catch {
        // already gone
      }
    }
  }
  return undefined;
}

/**
 * A lock this old means its holder crashed or hung. A younger one may still be mid-write, with no pid
 * in it yet, so it is never broken. The age is checked again right before removing, so a fresh lock
 * that replaced the stale one in between is left alone.
 */
function breakIfStale(lock: string): void {
  try {
    const age = Date.now() - fs.statSync(lock).mtimeMs;
    const holder = Number(fs.readFileSync(lock, 'utf8').split('-')[0]);
    if (age <= 2000 || (processAlive(holder) && age <= 10_000)) return;
    if (Date.now() - fs.statSync(lock).mtimeMs > 2000) remove(lock);
  } catch {
    // released meanwhile
  }
}

/**
 * A seat still counts while its process is alive and its job has not moved on. Checking the job record
 * as well frees a seat whose pid was reused by an unrelated process. The owner's heartbeat is judged only when
 * `judgeOwners` is true: right after the computer wakes from sleep every heartbeat looks old, so the caller
 * passes false until its own beat has run on time again, and a live pid then keeps its seat.
 */
function seatHeld(name: string, judgeOwners: boolean): boolean {
  const dash = name.indexOf('-');
  const pid = Number(name.slice(0, dash));
  if (!processAlive(pid)) return false;
  const job = readJson<Job | null>(path.join(files.jobs(), `${name.slice(dash + 1)}.json`), null);
  if (!job) return true;
  return job.pid === pid && (!judgeOwners || ownerAlive(job.owner, job.pid)) && (job.status === 'queued' || job.status === 'running');
}

/**
 * The account's seat folder. An ordinary id is its own name; any other id, or one too long for a folder name,
 * gets a hash, because slug() cuts ids at 40 characters and folds other characters, so two accounts would share.
 */
function seatFolder(accountId: string): string {
  if (/^[a-z0-9][a-z0-9-]{0,79}$/.test(accountId)) return accountId;
  return `${slug(accountId)}-${crypto.createHash('sha256').update(accountId).digest('hex').slice(0, 12)}`;
}

/**
 * Returns the seat to pass to freeSeat, or undefined when the account is full (or the lock is busy).
 * `room`, when given, is asked under the lock whether the account can take one more request with `held` seats
 * taken now: a request limit counts running requests, and the count that routing saw may be out of date.
 */
export function takeSeat(accountId: string, limit: number, jobId: string, room?: (held: number) => boolean, judgeOwners = true): string | undefined {
  const dir = path.join(files.seats(), seatFolder(accountId));
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return undefined;
  }
  try {
    return withLock(dir, () => {
      let taken = 0;
      for (const name of fs.readdirSync(dir)) {
        if (name === '.lock') continue;
        if (seatHeld(name, judgeOwners)) taken++;
        else remove(path.join(dir, name));
      }
      if (taken >= limit) return undefined;
      if (room && !room(taken)) return undefined;
      const seat = path.join(dir, `${process.pid}-${jobId}`);
      fs.writeFileSync(seat, '');
      return seat;
    });
  } catch {
    return undefined;
  }
}

/** How many seats on the account are held now, by any omnitrix process: its requests still running. */
export function seatsTaken(accountId: string, judgeOwners = true): number {
  try {
    return fs.readdirSync(path.join(files.seats(), seatFolder(accountId))).filter((n) => n !== '.lock' && seatHeld(n, judgeOwners)).length;
  } catch {
    return 0;
  }
}

/**
 * Writes what the request on this seat may cost at most. Team budgets count requests still running, in every
 * omnitrix process, and the seat lasts exactly as long as the request, until its usage record exists.
 */
export function priceSeat(seat: string | undefined, usd: number): void {
  if (!seat) return;
  try {
    fs.writeFileSync(seat, String(usd));
  } catch {
    // the seat went with its process; nothing is running there to count
  }
}

/** The estimated cost of the requests running on the account now, by any omnitrix process. */
export function seatCosts(accountId: string, judgeOwners = true): number {
  const dir = path.join(files.seats(), seatFolder(accountId));
  let total = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === '.lock' || !seatHeld(name, judgeOwners)) continue;
      try {
        const usd = Number(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (Number.isFinite(usd) && usd > 0) total += usd;
      } catch {
        // freed meanwhile
      }
    }
  } catch {
    // no seats on this account
  }
  return total;
}

export function freeSeat(seat: string | undefined): void {
  if (seat) remove(seat);
}
