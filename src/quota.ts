// Read live account quota: Codex from its app server, a Google plan from the Antigravity program.
import { spawn } from 'node:child_process';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { readAgyQuota } from './antigravity.js';
import { childEnv, EXISTING_SIGN_IN_SERVER_ARGS, launch, resolveCommand, stopTree } from './drivers/cli.js';
import { freeSeat, takeSeat } from './seats.js';
import { files, readJson, withLock, writeJson } from './store.js';
import { codexFolder } from './existing-signin.js';
import type { Account } from './types.js';
import { VERSION } from './version.js';

export interface QuotaWindow {
  name: string;
  /** length of the window; readings saved before 0.1.11 lack it and get no forecast */
  minutes?: number;
  usedPercent: number;
  resetsAt?: number;
  /** the models it counts, when a plan has allowances apart (see modelFamily); without it, every model */
  family?: string;
}

export interface AccountQuota {
  /** when this reading was taken; 0 when there has never been one */
  at: number;
  plan?: string;
  windows: QuotaWindow[];
  /** the names of windows that the program listed without a figure */
  unreported?: string[];
  /** when the latest attempt to read it failed, if that came after the reading */
  failedAt?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseCodexRateLimits(result: unknown, now = Date.now()): AccountQuota | undefined {
  try {
    if (!isRecord(result) || !isRecord(result.rateLimits)) return undefined;
    const limits = result.rateLimits;
    const windows: QuotaWindow[] = [];
    for (const value of [limits.primary, limits.secondary]) {
      if (!isRecord(value)) continue;
      const { usedPercent, windowDurationMins: mins, resetsAt } = value;
      if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)
        || typeof mins !== 'number' || !Number.isFinite(mins) || mins <= 0) continue;
      const window: QuotaWindow = {
        name: mins === 300 ? '5 hours' : mins === 10080 ? '7 days' : `${mins} minutes`,
        minutes: mins,
        usedPercent: Math.max(0, Math.min(100, usedPercent)),
      };
      // A window cannot reset later than its own length from now. A later time (or one in milliseconds)
      // would keep a stale reading in use for years, so drop it and let the reading age out instead.
      if (typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt * 1000 <= now + (mins + 60) * 60_000) {
        window.resetsAt = resetsAt * 1000;
      }
      windows.push(window);
    }
    if (!windows.length) return undefined;
    const quota: AccountQuota = { at: now, windows };
    // The plan name reaches Claude in pool_status, so only a short plain word is allowed through.
    if (typeof limits.planType === 'string' && /^[a-z0-9_-]{1,24}$/i.test(limits.planType)) quota.plan = limits.planType;
    return quota;
  } catch {
    return undefined;
  }
}

function validWindow(w: unknown): w is QuotaWindow {
  return isRecord(w) && typeof w.name === 'string' && w.name.length <= 80 && typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent)
    && (w.family === undefined || typeof w.family === 'string')
    && (w.minutes === undefined || (typeof w.minutes === 'number' && Number.isFinite(w.minutes)))
    && (w.resetsAt === undefined || (typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt)));
}

/** Saved readings; an entry that is not a well-formed reading counts as no reading. */
export function loadQuotas(): Record<string, AccountQuota> {
  const raw = readJson<unknown>(files.quota(), {});
  const out: Record<string, AccountQuota> = {};
  if (!isRecord(raw)) return out;
  // A time well ahead was saved while the clock ran fast. Kept, it would count as the newest reading or
  // failure until the real time caught up, and no process would read the quota again before then.
  const ahead = Date.now() + 5 * 60_000;
  for (const [id, q] of Object.entries(raw)) {
    if (!isRecord(q) || typeof q.at !== 'number' || !Array.isArray(q.windows) || !q.windows.every(validWindow)) continue;
    if (q.plan !== undefined && typeof q.plan !== 'string') continue;
    if (q.unreported !== undefined && !(Array.isArray(q.unreported) && q.unreported.every((n) => typeof n === 'string' && n.length <= 80))) continue;
    if (q.failedAt !== undefined && typeof q.failedAt !== 'number') continue;
    if (q.at > ahead) continue;
    const quota = q as unknown as AccountQuota;
    out[id] = quota.failedAt !== undefined && quota.failedAt > ahead ? { at: quota.at, plan: quota.plan, windows: quota.windows } : quota;
  }
  return out;
}

/** Whether omnitrix can ask for this account's quota: Codex and Antigravity report it, for the plan signed in to its folder. */
export function readsQuota(account: Account): boolean {
  return account.enabled && (account.provider === 'codex' || account.provider === 'antigravity') && !!codexFolder(account);
}

const reading = new Map<string, Promise<void>>();
// Failed reads count too, or a logged-out account would start Codex on every dashboard poll.
const lastTried = new Map<string, number>();

/** Forgets what was read for an account, such as when it changes to another plan. */
export function dropQuota(accountId: string): void {
  withLock(files.quota(), () => {
    const { [accountId]: _, ...rest } = loadQuotas();
    writeJson(files.quota(), rest);
  });
}

/**
 * Note a failed read. The last good reading stays, with its own time, so the dashboard can still show it
 * and say how old it is; the failure time throttles the other omnitrix processes too.
 */
export function saveQuotaFailure(accountId: string, now = Date.now()): void {
  withLock(files.quota(), () => {
    const all = loadQuotas();
    all[accountId] = { ...(all[accountId] ?? { at: 0, windows: [] }), failedAt: now };
    writeJson(files.quota(), all);
  });
}

/** Keep a reading, also one that came with an answer (Copilot), unless a newer one is saved. */
export function saveQuota(accountId: string, quota: AccountQuota): void {
  withLock(files.quota(), () => {
    const all = loadQuotas();
    // Another process may have saved a newer reading while this one ran; the lock alone keeps writes whole, not in order.
    if ((all[accountId]?.at ?? 0) <= quota.at) writeJson(files.quota(), { ...all, [accountId]: quota });
  });
}

async function refreshOne(account: Account, profileDir: string, seat?: string): Promise<void> {
  try {
    const quota = await (account.provider === 'antigravity' ? readAgyQuota(profileDir) : readCodexQuota(profileDir, !!account.existingSignIn));
    if (quota) saveQuota(account.id, quota);
    else saveQuotaFailure(account.id);
  } catch {
    // Quota is a nice-to-have; a failed read must never fail the caller.
  } finally {
    freeSeat(seat);
    reading.delete(account.id);
  }
}

// Every reading of a Google plan is a request to Google, which asks other programs not to poll it.
export const AGY_MIN_AGE_MS = 5 * 60_000;

/**
 * `asked` is false for a reading that nobody asked for, such as those of an open dashboard; a Google plan is then
 * left alone. Never rejects, so callers can start it without waiting. After `waitMs` it returns even if a read
 * is still running; that read finishes in the background and saves its result for the next caller.
 */
export async function refreshQuotas(accounts: Account[], maxAgeMs = 60_000, waitMs = Infinity, asked = true): Promise<void> {
  const now = Date.now();
  const saved = loadQuotas();
  const pending: Promise<void>[] = [];
  for (const account of accounts) {
    const google = account.provider === 'antigravity';
    if (!readsQuota(account) || (google && !asked)) continue;
    let read = reading.get(account.id);
    if (!read) {
      if (now - Math.max(saved[account.id]?.at ?? 0, saved[account.id]?.failedAt ?? 0, lastTried.get(account.id) ?? 0) < (google ? Math.max(maxAgeMs, AGY_MIN_AGE_MS) : maxAgeMs)) continue;
      // Reading starts Codex too, and may renew the sign-in like a task does. On the user's own sign-in only one of
      // them runs at a time, so a reading takes the account's seat, and waits for the next call while there is none.
      const seat = account.existingSignIn ? takeSeat(account.id, 1, 'quota', undefined, false) : undefined;
      if (account.existingSignIn && !seat) continue;
      lastTried.set(account.id, now);
      read = refreshOne(account, codexFolder(account)!, seat);
      reading.set(account.id, read);
    }
    pending.push(read);
  }
  if (!pending.length) return;
  let timer: NodeJS.Timeout | undefined;
  const deadline = Number.isFinite(waitMs) ? new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); }) : undefined;
  await Promise.race(deadline ? [Promise.all(pending), deadline] : [Promise.all(pending)]);
  clearTimeout(timer);
}

export async function readCodexQuota(profileDir: string, existing = false, timeoutMs = 20000): Promise<AccountQuota | undefined> {
  try {
    const resolved = resolveCommand('codex');
    if (!resolved) return undefined;
    return await new Promise<AccountQuota | undefined>((resolve) => {
      // An exported API key would make Codex report that key's limits instead of this account's plan.
      const start = launch(resolved, ['app-server', ...(existing ? EXISTING_SIGN_IN_SERVER_ARGS : [])]);
      const env = childEnv(process.env, { CODEX_HOME: profileDir, ...start.env });
      const child = spawn(start.file, start.args, {
        env: env as NodeJS.ProcessEnv,
        // A neutral folder, so a project's own Codex settings can't change what the app server does.
        cwd: os.tmpdir(),
        windowsHide: true,
        windowsVerbatimArguments: start.verbatim,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let finished = false;
      let initialized = false;
      const lines = createInterface({ input: child.stdout });
      const finish = (quota?: AccountQuota) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        lines.close();
        try {
          // Killing a shell wrapper can leave Codex running, but Codex exits by itself when stdin closes.
          child.stdin.end();
          child.kill();
        } catch {
          // The process may already be gone.
        }
        resolve(quota);
      };
      // A Codex that never answers may also ignore stdin closing, so take down its whole process tree.
      const timer = setTimeout(() => {
        stopTree(child);
        finish();
      }, timeoutMs);
      const send = (message: object) => {
        try {
          child.stdin.write(`${JSON.stringify(message)}\n`);
        } catch {
          finish();
        }
      };
      child.on('error', () => finish());
      child.on('exit', () => finish());
      child.stdin.on('error', () => finish());
      child.stdout.on('error', () => finish());
      child.stderr.on('error', () => finish());
      child.stderr.resume();
      lines.on('line', (line) => {
        if (finished) return;
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (!isRecord(msg) || (msg.id !== 1 && msg.id !== 2)) return;
        if (msg.error !== undefined) {
          finish();
        } else if (msg.id === 1 && !initialized) {
          initialized = true;
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (msg.id === 2) {
          finish(parseCodexRateLimits(msg.result));
        }
      });
      send({ id: 1, method: 'initialize', params: {
        clientInfo: { name: 'omnitrix', title: 'omnitrix', version: VERSION },
      } });
    });
  } catch {
    return undefined;
  }
}
