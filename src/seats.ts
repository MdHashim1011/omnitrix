// Seats cap how many jobs run on one account at once, across every omnitrix process on this computer.
// Each running job holds an empty file named `<pid>-<job id>` in the account's folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ownerAlive } from './owner.js';
import { loadJob, unusable } from './job-file.js';
import { defaultSettings, files, loadConfig, processAlive, slug } from './store.js';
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
 * A seat still counts while its process is alive and its job has not moved on, or while that process may still be
 * making the job's latest request. Checking the job record as well frees a seat whose pid was reused by an
 * unrelated process. The owner's heartbeat is judged only when `judgeOwners` is true: right after the computer
 * wakes from sleep every heartbeat looks old, so the caller passes false until its own beat has run on time
 * again, and a live pid then keeps its seat.
 */
function seatHeld(name: string, judgeOwners: boolean): boolean {
  // the lock, and a seat still being written, are not seats
  if (name.startsWith('.')) return false;
  const dash = name.indexOf('-');
  const pid = Number(name.slice(0, dash));
  if (!processAlive(pid)) return false;
  const job = loadJob(name.slice(dash + 1));
  if (!job || job.damaged?.includes('record')) return true;
  if (job.pid !== pid) return false;
  // a damaged record counts as failed, so the state its file gave decides; only one that says it ended frees the seat
  const status = unusable(job) ? job.lost?.status : job.status;
  const over = status === 'done' || status === 'failed' || status === 'cancelled';
  if ((!judgeOwners || ownerAlive(job.owner, job.pid)) && !over) return true;
  return requestMayRun(job);
}

/** What a request may take beyond the job's time limit before its process stops it and frees the seat. */
const STOP_MS = 60_000;

/**
 * Whether the job's latest request may still be running in its process. An owner whose heartbeat is old, because
 * a long synchronous step held up its event loop, still makes its request, and another process that takes it for
 * gone ends the job on disk; the owner sees that end only on its next tick and frees the seat once the request
 * has stopped. Until then the request still runs on the account. No request outlives the job's time limit, so a
 * pid that another program took after a crash frees the seat once that time is over.
 */
function requestMayRun(job: Job): boolean {
  const last = job.attempts?.at(-1);
  if (!last || last.endedAt !== undefined || !Number.isFinite(last.startedAt)) return false;
  let limitSec = defaultSettings.jobTimeoutSec;
  try {
    const set = loadConfig().settings.jobTimeoutSec;
    if (Number.isFinite(set) && set > 0) limitSec = set;
  } catch {
    // an unreadable config: the default limit
  }
  return Date.now() - last.startedAt < limitSec * 1000 + STOP_MS;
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
export function takeSeat(accountId: string, limit: number, jobId: string, room?: (held: number) => boolean, judgeOwners = true, price?: number): string | undefined {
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
      // Written under another name and then renamed, so a process that counts the team's running costs never
      // finds the seat without its price. The name is no seat's name, and a copy left by a crash is removed above.
      const draft = path.join(dir, `.${process.pid}-${jobId}.draft`);
      fs.writeFileSync(draft, price !== undefined && price > 0 ? String(price) : '');
      fs.renameSync(draft, seat);
      return seat;
    });
  } catch {
    return undefined;
  }
}

/**
 * Runs fn while no other omnitrix process takes a seat on a team account. A person's team budget counts the
 * requests running on all the team's accounts, so checking it and taking the seat must be one step for all of
 * them, not only for the one account.
 */
export function withTeamSeats<T>(fn: () => T): T | undefined {
  const dir = path.join(files.seats(), '.team');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return undefined;
  }
  // undefined when another process holds it for long: the job waits for the next pass, like a full account
  return withLock(dir, fn);
}

/** How many seats on the account are held now, by any omnitrix process: its requests still running. */
export function seatsTaken(accountId: string, judgeOwners = true): number {
  try {
    return fs.readdirSync(path.join(files.seats(), seatFolder(accountId))).filter((n) => n !== '.lock' && seatHeld(n, judgeOwners)).length;
  } catch {
    return 0;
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
