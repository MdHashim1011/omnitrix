// Works out what each account has used per time window, from an append-only log of every request.
import fs from 'node:fs';
import path from 'node:path';
import type { AccountQuota } from './quota.js';
import { ensureHome, files, processAlive } from './store.js';
import type { Account, AccountHealth, UsageRecord } from './types.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// A hand-edited or damaged line can hold any JSON. A record without a time or an account would throw in
// every later read of a LedgerTail, which keeps what it parsed, and so stop routing in that process.
function usable(value: unknown): value is UsageRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Partial<UsageRecord>;
  return typeof r.ts === 'number' && Number.isFinite(r.ts) && typeof r.accountId === 'string';
}

// A missing or broken count must read as zero: NaN would make every token window read as never full.
export function amount(n: number | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

export function recordUsage(rec: UsageRecord): void {
  ensureHome();
  fs.appendFileSync(files.ledger(), JSON.stringify(rec) + '\n');
}

export function readLedger(sinceMs = 0): UsageRecord[] {
  // While another process compacts, its old lines sit in a .compacting file. Counting them too means a
  // reader never sees usage drop to zero; the overlap just before that file is deleted counts twice,
  // which only errs towards caution.
  let raw = '';
  const live = files.ledger();
  // A part renamed or deleted between the listing and its read means a compaction started or ended meanwhile; its
  // lines are then in another file, so the whole listing is read again.
  for (let attempt = 0; attempt < 3; attempt++) {
    raw = '';
    let moved = false;
    try {
      const base = path.basename(live);
      const parts = fs.readdirSync(path.dirname(live)).filter((n) => n === base || n.startsWith(`${base}.compacting.`));
      for (const n of parts) {
        try {
          raw += fs.readFileSync(path.join(path.dirname(live), n), 'utf8') + '\n';
        } catch {
          moved = true;
        }
      }
    } catch {
      return [];
    }
    if (!moved) break;
  }
  const out: UsageRecord[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const rec: unknown = JSON.parse(line);
      if (usable(rec) && rec.ts >= sinceMs) out.push(rec);
    } catch {
      // a half-written line from a crash; skip it
    }
  }
  return out;
}

/**
 * Keeps the ledger in memory and reads only the lines appended since the last call. The ledger only
 * grows, except while it is compacted (it is renamed aside and rebuilt), so a shorter file or a
 * .compacting file means everything is read again.
 */
export class LedgerTail {
  private offset = 0;
  private records: UsageRecord[] = [];
  private prunedAt = 0;
  // which file the offset belongs to: a ledger rebuilt by another process can have the same size
  private fileId = '';

  read(sinceMs: number): UsageRecord[] {
    const live = files.ledger();
    // a compaction always leaves a new file behind it, so the next read here starts that file from its beginning
    const everything = () => readLedger(sinceMs);
    // The file is opened first and everything below reads that open file, so a compaction that renames the ledger
    // meanwhile cannot make the size, the identity and the bytes come from different files. A ledger that is not
    // there may have just been renamed aside, so the full read, which counts the .compacting file, answers.
    let fd: number;
    try {
      fd = fs.openSync(live, 'r');
    } catch {
      return everything();
    }
    try {
      // looked for after the open: a compaction that started before it holds lines that the open file lacks
      try {
        const base = path.basename(live);
        // An empty one holds no lines: a compaction that could not remove its file empties it, and it may stay for an
        // hour. One that vanishes between the listing and the look counts, as its lines may be anywhere.
        const holdsLines = (n: string) => {
          try {
            return fs.statSync(path.join(path.dirname(live), n)).size > 0;
          } catch {
            return true;
          }
        };
        if (fs.readdirSync(path.dirname(live)).some((n) => n.startsWith(`${base}.compacting.`) && holdsLines(n))) return everything();
      } catch {
        return [];
      }
      const st = fs.fstatSync(fd, { bigint: true });
      const size = Number(st.size);
      // Linux hands a new file the inode number of the one just deleted, so the first bytes count too:
      // a rebuild always starts differently, because it drops the oldest records
      const fileId = `${st.dev}:${st.ino}:${firstBytes(fd)}`;
      if (size < this.offset || fileId !== this.fileId) {
        this.fileId = fileId;
        this.offset = 0;
        this.records = [];
      }
      if (size > this.offset) this.take(fd, size);
    } finally {
      fs.closeSync(fd);
    }
    // records only age out of the window, so trimming once a minute keeps memory bounded
    if (Date.now() - this.prunedAt > 60_000) {
      this.records = this.records.filter((r) => r.ts >= sinceMs);
      this.prunedAt = Date.now();
    }
    return this.records.filter((r) => r.ts >= sinceMs);
  }

  /** Reads the lines appended to the open ledger since the last call. */
  private take(fd: number, size: number): void {
    const buf = Buffer.alloc(size - this.offset);
    const got = fs.readSync(fd, buf, 0, buf.length, this.offset);
    // stop at the last complete line; a line still being written is picked up next time
    const end = buf.subarray(0, got).lastIndexOf(10);
    if (end < 0) return;
    for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
      if (!line) continue;
      try {
        const rec: unknown = JSON.parse(line);
        if (usable(rec)) this.records.push(rec);
      } catch {
        // a line left half-written by a crash
      }
    }
    this.offset += end + 1;
  }
}

function firstBytes(fd: number): string {
  const buf = Buffer.alloc(256);
  return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('base64');
}

// Records are appended in time order, so the first one shows whether anything is old enough to drop.
function oldestIsOld(live: string): boolean {
  const buf = Buffer.alloc(4096);
  const fd = fs.openSync(live, 'r');
  try {
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    // compaction starts the file with a line break, which ends any half-written line before it
    const first = buf.subarray(0, n).toString('utf8').split('\n').find((l) => l.trim());
    return (JSON.parse(first ?? '') as UsageRecord).ts < Date.now() - 35 * DAY;
  } catch {
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Drop records older than 35 days once the file gets big.
 * Other processes keep appending while this runs. So the ledger is first renamed to a file only this
 * process owns: their new lines start a fresh ledger, and the kept lines are appended to it rather than
 * written over it. Line order changes, which nothing depends on.
 */
export function compactLedger(maxBytes = 5_000_000): void {
  const live = files.ledger();
  const mine = `${live}.compacting.${process.pid}`;
  try {
    const dir = path.dirname(live);
    const base = path.basename(live);
    // A process that crashed mid-compaction left its file behind; take it over by renaming it. A file
    // already named for our own pid can only come from an earlier process that had the same pid.
    const stranded = fs.readdirSync(dir).find((n) => {
      const m = n.startsWith(`${base}.compacting.`) && /\.(\d+)$/.exec(n);
      return m && (Number(m[1]) === process.pid || !processAlive(Number(m[1])));
    });
    if (stranded && path.join(dir, stranded) !== mine) fs.renameSync(path.join(dir, stranded), mine);
    else if (stranded) {
      // already ours to finish
    } else if (fs.statSync(live).size >= maxBytes && oldestIsOld(live)) fs.renameSync(live, mine);
    else return;
  } catch {
    return;
  }
  const cutoff = Date.now() - 35 * DAY;
  // The engine compacts as it starts, so a file that cannot be read or written now must not stop the
  // server. The .compacting file stays, readers still count it, and the next compaction takes it over.
  try {
    const keep = fs.readFileSync(mine, 'utf8').split('\n').filter((line) => {
      try {
        const rec: unknown = JSON.parse(line);
        return usable(rec) && rec.ts >= cutoff;
      } catch {
        return false;
      }
    });
    // The leading newline ends any half-written line a crashed writer left, so it cannot swallow ours.
    if (keep.length) fs.appendFileSync(live, '\n' + keep.join('\n') + '\n');
  } catch {
    // tried again at the next compaction
    return;
  }
  try {
    fs.rmSync(mine, { force: true });
  } catch {
    // Its lines are in the ledger now. Left whole, the next compaction would append them again and every
    // reader would count them twice, so empty it; the next compaction removes the empty file.
    try {
      fs.writeFileSync(mine, '');
    } catch {
      // the next compaction appends these lines once more, which errs towards caution
    }
  }
}

export interface WindowUse {
  name: string;
  used: number;
  limit: number;
  remaining: number;
  unit: 'requests' | 'tokens' | 'percent';
  /** provider: read from the provider's own numbers; counted: omnitrix's count on this PC against a limit set by hand */
  source: 'provider' | 'counted';
  /** for a provider window, when that reading was taken */
  readAt?: number;
  resetsAt?: number;
  /** when the window runs out if use keeps its current pace; only set when that comes before any reset */
  runsOutAt?: number;
  /** for a counted window that is full, when it has room again */
  opensAt?: number;
  /** less than the account's reserve is left of it */
  held?: boolean;
  /** for a held window, when the reserve is there again; unset when nobody can tell */
  freeAt?: number;
  /** the models it counts, when the plan has allowances apart (see modelFamily) */
  family?: string;
}

export interface UsageSummary {
  accountId: string;
  requestsToday: number;
  /** of those, the ones that were answered; the rest were refused by a limit, or billed without an answer */
  answeredToday: number;
  /** requests in the last 24 hours that got no answer: refusals and faults such as timeouts */
  failedToday: number;
  tokensToday: number;
  /** answers in the last 24 hours whose provider reported no token use, so tokensToday leaves them out */
  untokenedToday: number;
  tokensMonth: number;
  costToday: number;
  /** part of costToday is estimated from the prices set in omnitrix, not reported by the provider */
  costEstimated?: boolean;
  windows: WindowUse[];
  /** windows that the provider lists without saying what is left; its models get work until it refuses one */
  unreported?: string[];
  /**
   * highest percent used across all limits, 0-100; undefined when no limits are known. With allowances apart for
   * families of models, that of the family with the most left, since the account can work while one has room.
   */
  percentUsed?: number;
  /** the share of each window in percent that the user keeps, when they set one (see reserveOf) */
  reserve?: number;
  /** there is a reserve, but no window that it could count from, so it holds nothing back */
  reserveUnknown?: boolean;
  /** where the limit numbers come from: measured when any window, or without windows the rate-limit headers,
   * come from the provider; estimated when every window is omnitrix's own count */
  source: 'measured' | 'estimated' | 'untracked';
  measured?: AccountHealth['measured'];
  /** subscription plan, when the provider reports one */
  plan?: string;
  /** when the provider's own numbers were last read successfully */
  updatedAt?: number;
  /** true when those numbers could not be read again lately, so they may be out of date */
  stale?: boolean;
}

/**
 * Which allowance of its plan a model draws on. A Google plan counts its Gemini models and those of other companies
 * apart; without a chosen model, the Antigravity CLI takes one of Google's.
 */
export function modelFamily(account: Pick<Account, 'provider'>, modelId: string): string | undefined {
  if (account.provider !== 'antigravity') return undefined;
  return modelId === 'default' || modelId.startsWith('gemini') ? 'gemini' : '3p';
}

function tightest(windows: WindowUse[]): number | undefined {
  let percent: number | undefined;
  for (const w of windows) {
    // Rounding up would mark an account with 0.5% left (199 of 200 requests) as exhausted and stop routing to it.
    const p = Math.min(100, Math.floor(w.unit === 'percent' ? w.used : (w.used / w.limit) * 100));
    percent = Math.max(percent ?? 0, p);
  }
  return percent;
}

/** The usage as it stands for the models of one family: without the windows that count other models. */
export function forFamily(summary: UsageSummary, family: string | undefined): UsageSummary {
  const all = summary.windows ?? [];
  if (!all.some((w) => w.family)) return summary;
  const windows = all.filter((w) => !w.family || w.family === family);
  return { ...summary, windows, percentUsed: tightest(windows) };
}

/** Start of the current calendar month in local time. */
function monthStart(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

/**
 * When `remaining` is used up at `perMs`, if that happens within `horizonMs`. Past the horizon the
 * window resets, or for a rolling window its oldest use drops off, so a forecast would be wrong.
 */
function runOut(remaining: number, perMs: number, now: number, horizonMs: number): number | undefined {
  if (remaining <= 0 || perMs <= 0) return undefined;
  const ms = remaining / perMs;
  return ms < horizonMs ? Math.round(now + ms) : undefined;
}

// A pace needs some evidence: three requests in the last hour, or a provider window at least 15 minutes old.
const MIN_PACE_REQUESTS = 3;
const MIN_PACE_MS = 15 * MIN;

/** The most a reserve can be; the rest would leave omnitrix next to nothing to work with. */
export const MAX_RESERVE = 90;
/** A limit for one minute is a speed, not an allowance that can be used up, so a reserve leaves it alone. */
const MINUTE = '1 minute';
const THIS_MONTH = 'this month';

/** The account's reserve in percent, or 0. A value edited by hand is held to the range; a team file sets none. */
export function reserveOf(account: Pick<Account, 'reserve' | 'team'>): number {
  const r = account.reserve;
  return !account.team && typeof r === 'number' && r > 0 ? Math.min(MAX_RESERVE, r) : 0;
}

/**
 * `inFlight` is the account's requests still running, from every omnitrix process. They are not in the records
 * until they end, yet they count against a limit of requests: without them, two jobs could start together on an
 * account that allows one request a minute.
 */
export function summarize(account: Account, records: UsageRecord[], health: AccountHealth | undefined, now = Date.now(), quota?: AccountQuota, inFlight = 0): UsageSummary {
  // One pass fills every window; this runs for every account on each routing pass and status call.
  let minute = 0;
  let fiveHours = 0;
  let week = 0;
  let day = 0;
  let dayTokens = 0;
  let dayCost = 0;
  let dayCostEstimated = false;
  let untokened = 0;
  let answered = 0;
  let monthTokens = 0;
  let hour = 0;
  let hourTokens = 0;
  const monthFrom = monthStart(now);
  let failed = 0;
  const counted: { ts: number; tokens: number }[] = [];
  for (const r of records) {
    if (r.accountId !== account.id) continue;
    // A record dated well ahead was written while the clock ran fast. Counted, it would fill every window
    // until the real time caught up with it; a few minutes allow for drift between processes.
    if (r.ts > now + 5 * MIN) continue;
    if (!r.ok && r.ts >= now - DAY) failed++;
    if (r.ok && r.ts >= now - DAY) {
      answered++;
      if (!r.inputTokens && !r.outputTokens) untokened++;
    }
    // failed calls that never reached the model do not count against a quota; one the provider billed, such as
    // an empty answer, does
    const billed = amount(r.inputTokens) + amount(r.outputTokens) > 0 || amount(r.costUsd) > 0;
    if (!(r.ok || billed || r.errorKind === 'rate_limit' || r.errorKind === 'quota' || r.errorKind === 'model_quota')) continue;
    const t = amount(r.inputTokens) + amount(r.outputTokens);
    if (r.ts >= now - 7 * DAY) counted.push({ ts: r.ts, tokens: t });
    if (r.ts >= now - MIN) minute++;
    if (r.ts >= now - HOUR) {
      hour++;
      hourTokens += t;
    }
    if (r.ts >= now - 5 * HOUR) fiveHours++;
    if (r.ts >= now - 7 * DAY) week++;
    if (r.ts >= now - DAY) {
      day++;
      dayTokens += t;
      dayCost += amount(r.costUsd);
      if (r.costEstimated && r.costUsd) dayCostEstimated = true;
    }
    if (r.ts >= monthFrom) monthTokens += t;
  }
  const windows: WindowUse[] = [];
  // Counted windows take their pace from the last hour, the best guide to the next few hours. One busy
  // hour says little about a week or a month, so those windows (horizon 0) get no forecast.
  const paced = hour >= MIN_PACE_REQUESTS;
  // A full window opens when enough of its oldest use has left it: one request more than the limit, or one large
  // request among small ones, keeps it full after the oldest has gone. Filled only by requests still running, it opens one
  // window after now at the latest, since each of them ends and is recorded after now.
  const opens = (used: number, room: (left: number) => boolean, unit: WindowUse['unit'], spanMs: number): number => {
    let left = used;
    for (const c of counted.filter((x) => x.ts >= now - spanMs).sort((a, b) => a.ts - b.ts)) {
      left -= unit === 'tokens' ? c.tokens : 1;
      if (room(left)) return c.ts + spanMs;
    }
    return now + spanMs;
  };
  const add = (name: string, used: number, set: number | undefined, unit: WindowUse['unit'], horizonMs: number, spanMs: number, resets?: number) => {
    // A limit edited by hand can be text, or a number so large that it reads as endless. Either one made all of
    // pool_status fail, which promises numbers.
    const limit = Number(set);
    if (!(limit > 0) || limit === Infinity) return;
    const remaining = Math.max(0, limit - used);
    const perMs = paced ? (unit === 'tokens' ? hourTokens : hour) / HOUR : 0;
    const opensAt = remaining > 0 ? undefined : resets ?? opens(used, (n) => n < limit, unit, spanMs);
    // multiplied out, because a share such as 29 of 100 is not exact as a fraction
    const kept = (n: number) => (limit - n) * 100 >= reserve * limit;
    const held = reserve > 0 && name !== MINUTE && !kept(used);
    windows.push({ name, used, limit, remaining, unit, source: 'counted', runsOutAt: runOut(remaining, perMs, now, horizonMs), ...(opensAt ? { opensAt } : {}), ...(held ? { held, freeAt: resets ?? opens(used, kept, unit, spanMs) } : {}) });
  };
  const reserve = reserveOf(account);
  const l = account.limits;
  const running = Math.max(0, Math.floor(inFlight) || 0);
  const nextMonth = new Date(new Date(monthFrom).getFullYear(), new Date(monthFrom).getMonth() + 1, 1).getTime();
  add(MINUTE, minute + running, l.requestsPerMinute, 'requests', 0, MIN);
  add('5 hours', fiveHours + running, l.requestsPer5h, 'requests', 5 * HOUR, 5 * HOUR);
  add('24 hours', day + running, l.requestsPerDay, 'requests', DAY, DAY);
  add('7 days', week + running, l.requestsPerWeek, 'requests', 0, 7 * DAY);
  add('24 hours', dayTokens, l.tokensPerDay, 'tokens', DAY, DAY);
  add(THIS_MONTH, monthTokens, l.tokensPerMonth, 'tokens', 0, nextMonth - monthFrom, nextMonth);

  // Use only climbs inside a window, so an old reading stays a safe lower bound until the window resets.
  // Without a reset time there is no telling when it stopped being true.
  const families = new Set(account.models.map((m) => modelFamily(account, m.id)));
  const live = quota?.windows.filter((w) => (!w.family || families.has(w.family)) && (w.resetsAt ? w.resetsAt > now : now - quota.at < 10 * MIN)) ?? [];
  for (const w of live) {
    // A provider window's pace is its use divided by how long it had been open when it was read. Counting
    // from the reading, not from now, keeps an older reading from making the forecast late.
    const at = quota!.at;
    const elapsed = w.minutes && w.resetsAt ? w.minutes * MIN - (w.resetsAt - at) : 0;
    // A window longer than a day needs a day of use first: one large job early in a week is not a pace.
    const enough = w.minutes! * MIN > DAY ? DAY : MIN_PACE_MS;
    const end = elapsed >= enough ? runOut(100 - w.usedPercent, w.usedPercent / elapsed, at, w.resetsAt! - at) : undefined;
    const runsOutAt = end && end > now ? end : undefined;
    windows.push({ name: w.name, used: w.usedPercent, limit: 100, remaining: 100 - w.usedPercent, unit: 'percent', source: 'provider', readAt: quota!.at, resetsAt: w.resetsAt, runsOutAt, ...(100 - w.usedPercent < reserve ? { held: true, freeAt: w.resetsAt } : {}), ...(w.family ? { family: w.family } : {}) });
  }

  // a family without a reading counts as unused
  const percentUsed = windows.some((w) => w.family)
    ? Math.min(...[...families].map((f) => tightest(windows.filter((w) => !w.family || w.family === f)) ?? 0))
    : tightest(windows);

  // A fresh number straight from the provider beats our own count.
  const m = health?.measured;
  const fresh = m && now - m.at < 10 * MIN && (!m.resetAt || m.resetAt > now);
  // A rate-limit header says only what is left, not of what limit, so it never makes a counted bar measured.
  const source: UsageSummary['source'] = live.length ? 'measured' : windows.length ? 'estimated' : fresh ? 'measured' : 'untracked';

  return {
    accountId: account.id,
    requestsToday: day,
    answeredToday: answered,
    failedToday: failed,
    tokensToday: dayTokens,
    untokenedToday: untokened,
    tokensMonth: monthTokens,
    costToday: dayCost,
    costEstimated: dayCostEstimated || undefined,
    windows,
    percentUsed,
    ...(reserve ? { reserve } : {}),
    ...(reserve && windows.every((w) => w.name === MINUTE) ? { reserveUnknown: true } : {}),
    source,
    measured: fresh ? m : undefined,
    plan: quota?.plan,
    ...(quota?.unreported && now - quota.at < 10 * MIN ? { unreported: quota.unreported } : {}),
    updatedAt: quota?.at || undefined,
    stale: quota ? (quota.failedAt ?? 0) > quota.at || (quota.at > 0 && now - quota.at > 10 * MIN) : undefined,
  };
}

/**
 * When an account without room has room again, or undefined when it has room or nobody can tell: the latest
 * opening of its full windows, since it needs room in all of them. It may have passed since the summary was made.
 */
export function opensAt(summary: UsageSummary): number | undefined {
  // with allowances apart, the account has room as soon as one of them has
  const families = [...new Set((summary.windows ?? []).flatMap((w) => w.family ?? []))];
  if (families.length > 1) {
    if (headroom(summary) > 0) return undefined;
    const opens = families.flatMap((f) => opensAt(forFamily(summary, f)) ?? []);
    return opens.length ? Math.min(...opens) : undefined;
  }
  let at = 0;
  for (const w of summary.windows ?? []) {
    if (w.remaining > 0) continue;
    const t = w.opensAt ?? w.resetsAt;
    if (!t) return undefined;
    at = Math.max(at, t);
  }
  const m = summary.measured;
  if (m?.remainingRequests !== undefined && m.remainingRequests <= 0) {
    if (!m.resetAt) return undefined;
    at = Math.max(at, m.resetAt);
  }
  return at || undefined;
}

/**
 * The window that keeps the account back for the user's reserve at `now`, or undefined when none does: of several,
 * the one that does so the longest. `inFlight` jobs still run, and what they will use is not known yet. Requests are
 * counted one by one in the summary; of any other window, each running job is taken to use RUNNING_JOB percent. So is
 * each of the `sinceReading` jobs, which ended after the provider's figures were read.
 */
export function reserveHold(summary: UsageSummary, now = Date.now(), inFlight = 0, sinceReading = 0): WindowUse | undefined {
  let hold: WindowUse | undefined;
  for (const w of summary.windows ?? []) {
    const spoken = w.unit === 'requests' || w.name === MINUTE ? 0 : (inFlight + (w.source === 'provider' ? sinceReading : 0)) * RUNNING_JOB;
    const short = w.held || (spoken > 0 && (w.remaining / w.limit) * 100 - spoken < (summary.reserve ?? 0));
    if (!short || (w.freeAt && w.freeAt <= now)) continue;
    if (!hold || (w.freeAt ?? Infinity) > (hold.freeAt ?? Infinity)) hold = w;
  }
  return hold;
}

/**
 * The window that keeps the whole account back for the reserve. When its models have allowances apart, it is held only
 * while each of them is, so until the first of those has enough again.
 */
export function accountHold(account: Account, summary: UsageSummary, now = Date.now()): WindowUse | undefined {
  let first: WindowUse | undefined;
  for (const family of new Set(account.models.map((m) => modelFamily(account, m.id)))) {
    const hold = reserveHold(forFamily(summary, family), now);
    if (!hold) return undefined;
    if (!first || (hold.freeAt ?? Infinity) < (first.freeAt ?? Infinity)) first = hold;
  }
  return first;
}

// An assumption, not a measurement: large enough that a few jobs at once do not run far into the reserve, small
// enough that jobs still run side by side while much is left.
const RUNNING_JOB = 5;

/** Why a reserve keeps an account back, for the router, the pool and the dashboard card. */
export function describeHold(w: WindowUse, reserve: number): string {
  const left = Math.max(0, Math.floor((w.remaining / w.limit) * 100));
  const when = w.freeAt && new Date(w.freeAt).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  // a counted window rolls: it has no reset, its older use leaves it bit by bit
  const until = !when ? 'more of it is left' : w.source === 'provider' || w.name === THIS_MONTH ? `the window resets on ${when}` : `older use has left the window, on ${when}`;
  return `only ${left}% of its quota for ${w.name} is left and ${reserve}% is reserved, so omnitrix starts no new job here until ${until}`;
}

/**
 * Whether a request or a sign-in has shown that an account works, since its key was last changed. A list of models
 * proves nothing, because some providers give it to anyone.
 */
export function wasChecked(health: AccountHealth | undefined, records: UsageRecord[]): boolean {
  if (health?.unchecked) return records.some((r) => r.ok && r.ts > (health.at ?? 0));
  return health?.state === 'ready' || records.some((r) => r.ok);
}

/** 0 = nothing left, 1 = all left. Used by the router to spread load. */
export function headroom(summary: UsageSummary): number {
  const m = summary.measured;
  if (m?.remainingRequests !== undefined && m.remainingRequests <= 0) return 0;
  if (summary.percentUsed === undefined) return 0.8; // unknown: assume fine, but below a tracked fresh account
  return Math.max(0, 1 - summary.percentUsed / 100);
}

const LATENCY_SAMPLES = 20;
const LATENCY_MIN_SAMPLES = 3;
const LATENCY_DAYS = 30;

/**
 * Each model's typical answer time, keyed "account/model": the median of its last 20 successful answers
 * in the last 30 days. A model with fewer than 3 such answers has no typical time yet; failures do not
 * count, because a timeout says nothing about how fast the model answers.
 */
export function typicalLatency(records: UsageRecord[], now = Date.now()): Record<string, number> {
  const byModel = new Map<string, number[]>();
  for (const r of records) {
    if (!r.ok || r.ts < now - LATENCY_DAYS * DAY || !(r.latencyMs > 0)) continue;
    const key = `${r.accountId}/${r.model}`;
    const list = byModel.get(key) ?? [];
    list.push(r.ts, r.latencyMs);
    byModel.set(key, list);
  }
  const out: Record<string, number> = {};
  for (const [key, flat] of byModel) {
    const pairs: [number, number][] = [];
    for (let i = 0; i < flat.length; i += 2) pairs.push([flat[i]!, flat[i + 1]!]);
    const recent = pairs.sort((a, b) => b[0] - a[0]).slice(0, LATENCY_SAMPLES).map((p) => p[1]).sort((a, b) => a - b);
    if (recent.length < LATENCY_MIN_SAMPLES) continue;
    const mid = Math.floor(recent.length / 2);
    out[key] = recent.length % 2 ? recent[mid]! : Math.round((recent[mid - 1]! + recent[mid]!) / 2);
  }
  return out;
}

/** "45 min", "1 h 20 min", "2 d 3 h": rounded, because a forecast is never exact. */
export function roughSpan(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
  const h = Math.round(min / 60);
  return `${Math.floor(h / 24)} d${h % 24 ? ` ${h % 24} h` : ''}`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}
