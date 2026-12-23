// Claude Code passes Claude's own plan usage to the status line command. The status line saves it here, so
// that pool_status can tell Claude how much of its own limit is left and when to hand more work to others.
import fs from 'node:fs';
import path from 'node:path';
import { files, readJson } from './store.js';

export interface LeadWindow {
  name: '5 hours' | '7 days';
  usedPercent: number;
  /** milliseconds since 1970, or null when Claude Code did not say */
  resetsAt: number | null;
}

export interface LeadQuota {
  windows: LeadWindow[];
  /** when the status line last saw these numbers */
  seenAt: number;
  /** true when that was long ago, for example because no Claude Code session is open */
  stale: boolean;
  /** who reported it: the Claude Code status line, or Claude itself from the Claude app's usage figures */
  source: LeadSource;
}

/** The status line runs only in the terminal; in the Claude app, Claude reads its usage there and passes it on. */
export type LeadSource = 'statusline' | 'app';

/** A reading older than this is reported as old: the status line runs only while a session is open. */
const STALE_MS = 15 * 60_000;
/** The status line runs every few seconds; an unchanged reading is saved again at most this often. */
const RESAVE_MS = 60_000;
/** Used from this share of a window, Claude is asked to delegate more. */
const HIGH = 70;
/** from here on, pool_status tells Claude to mention omnitrix handover */
const NEARLY_OUT = 90;

const NAMES = [['five_hour', '5 hours'], ['seven_day', '7 days']] as const;

/** The last moment a JavaScript date can hold; a later one prints as "Invalid Date". */
const MAX_DATE = 8.64e15;

function time(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    const ms = v < 1e12 ? v * 1000 : v;
    return ms <= MAX_DATE ? ms : null;
  }
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) return time(Number(v));
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/** The windows in the JSON that Claude Code gives the status line; empty when it holds none. */
export function readLeadInput(json: unknown): LeadWindow[] {
  const limits = (json as { rate_limits?: Record<string, { used_percentage?: unknown; resets_at?: unknown }> } | undefined)?.rate_limits;
  if (!limits || typeof limits !== 'object') return [];
  const out: LeadWindow[] = [];
  for (const [key, name] of NAMES) {
    const used = limits[key]?.used_percentage;
    if (typeof used !== 'number' || !Number.isFinite(used)) continue;
    out.push({ name, usedPercent: Math.min(100, Math.max(0, used)), resetsAt: time(limits[key]?.resets_at) });
  }
  return out;
}

interface Saved {
  seenAt: number;
  windows: LeadWindow[];
  source?: LeadSource;
}

function load(): Saved | undefined {
  const s = readJson<Partial<Saved> | undefined>(files.lead(), undefined);
  // a hand-written 1e400 is read as Infinity, which reaches the client as null, and no reading predates 1970
  if (!s || typeof s.seenAt !== 'number' || !(s.seenAt > 0 && s.seenAt <= MAX_DATE) || !Array.isArray(s.windows)) return undefined;
  // the file can be edited by hand, so it gets the same checks as the status line input
  const windows: LeadWindow[] = [];
  for (const w of s.windows as Partial<LeadWindow>[]) {
    if (!w || (w.name !== '5 hours' && w.name !== '7 days') || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) continue;
    windows.push({ name: w.name, usedPercent: Math.min(100, Math.max(0, w.usedPercent)), resetsAt: time(w.resetsAt) });
  }
  return windows.length ? { seenAt: s.seenAt, windows, source: s.source === 'app' ? 'app' : 'statusline' } : undefined;
}

/**
 * Saves a reading. Skipped when nothing was read, or when the same reading was saved less than a minute ago.
 * False when the reading could not be saved.
 */
export function saveLeadQuota(windows: LeadWindow[], now = Date.now(), source: LeadSource = 'statusline'): boolean {
  if (!windows.length) return true;
  const old = load();
  if (old && now - old.seenAt < RESAVE_MS && old.source === source && JSON.stringify(old.windows) === JSON.stringify(windows)) return true;
  // One quick try: the status line must stay fast, and the next run saves again if this one is refused.
  const file = files.lead();
  const tmp = `${file}.${process.pid}.${now}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ seenAt: now, windows, source } satisfies Saved) + '\n');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // a leftover temporary file is harmless
    }
    return false;
  }
}

/** The last reading, without windows that have reset since; undefined when there is none. */
export function loadLeadQuota(now = Date.now()): LeadQuota | undefined {
  if (!fs.existsSync(files.lead())) return undefined;
  const s = load();
  if (!s) return undefined;
  const windows = s.windows.filter((w) => w.resetsAt === null || w.resetsAt > now);
  if (!windows.length) return undefined;
  // a time in the future can only come from a changed clock or a hand edit, so it is not trusted as fresh
  return { windows, seenAt: s.seenAt, stale: now - s.seenAt > STALE_MS || s.seenAt > now + RESAVE_MS, source: s.source ?? 'statusline' };
}

function clock(t: number): string {
  return new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

// The status line reports usage only in the terminal, so in the Claude app Claude passes on what the app shows.
const ASK_APP = 'In the terminal the omnitrix status line reports it on a Pro or Max plan. In the Claude app, if you have a tool that reads the plan usage (such as get_usage), call it and then pool_status with claude_usage set to its 5-hour and weekly figures';

/** One line for pool_status. */
export function describeLead(q: LeadQuota | undefined, now = Date.now()): string {
  if (!q) return `Claude (you, the lead): usage not reported yet. ${ASK_APP}`;
  const parts = q.windows.map((w) => `${w.name} ${Math.round(w.usedPercent)}% used${w.resetsAt ? ` (resets ${clock(w.resetsAt)})` : ''}`);
  let line = `Claude (you, the lead): ${parts.join(', ')}`;
  if (q.stale) line += q.seenAt > now ? '; the time of this reading is in the future, so it may be wrong' : `; seen ${Math.round((now - q.seenAt) / 60_000)} min ago. ${ASK_APP}`;
  if (q.windows.some((w) => w.usedPercent >= HIGH)) {
    line += q.stale ? '; your own limit was running low when last seen, so delegate more unless you know it has reset' : '; your own limit is running low, so delegate more, keep your own reading short and start no more Claude subagents: dispatch their work to the pool instead';
  }
  // said while Claude can still say it: once the limit is spent, Claude cannot tell the user anything
  if (!q.stale && q.windows.some((w) => w.usedPercent >= NEARLY_OUT)) {
    line += '. Tell the user now: if your limit runs out mid-task, they can type "omnitrix handover" in a terminal in the project folder, and a connected Codex, Gemini or Qwen account that is not flagged as possibly training on prompts (Gemini is by default) carries on from a brief of this session, without retyping the task';
  }
  return line;
}

/** The structured form for pool_status. */
export function leadOut(q: LeadQuota | undefined) {
  if (!q) return null;
  return { windows: q.windows.map((w) => ({ name: w.name, used_percent: w.usedPercent, resets_at: w.resetsAt })), seen_at: q.seenAt, stale: q.stale, source: q.source };
}
