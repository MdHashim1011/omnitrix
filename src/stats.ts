import { files, readJson, withLock, writeJson } from './store.js';
import type { TaskType } from './types.js';

/**
 * How often each model's work was accepted, per task type.
 * Old results fade out (half-life 30 days) so the router follows recent quality.
 */
interface Cell {
  ok: number;
  bad: number;
  at: number;
}
type Stats = Record<string, Cell>; // key: "model|taskType"

const HALF_LIFE = 30 * 24 * 3600_000;

function key(model: string, type: TaskType): string {
  return `${model}|${type}`;
}

function decay(cell: Cell, now: number): Cell {
  const f = Math.pow(0.5, (now - cell.at) / HALF_LIFE);
  return { ok: cell.ok * f, bad: cell.bad * f, at: now };
}

const count = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/** A hand-edited or damaged cell counts as no data: one NaN would make the router's ranking arbitrary for good. */
export function loadStats(): Stats {
  const raw = readJson<unknown>(files.stats(), {});
  const out: Stats = Object.create(null) as Stats;
  if (typeof raw !== 'object' || raw === null) return out;
  // a time far ahead makes decay() multiply by Infinity, and 0 times Infinity is NaN
  const ahead = Date.now() + 5 * 60_000;
  for (const [k, c] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof c !== 'object' || c === null) continue;
    const { ok, bad, at } = c as Partial<Cell>;
    if (count(ok) && count(bad) && count(at) && at <= ahead) out[k] = { ok, bad, at };
  }
  return out;
}

/** Count a verdict. With `changed`, the job's earlier opposite verdict is taken back first. */
export function recordVerdict(model: string, type: TaskType, accepted: boolean, now = Date.now(), changed = false): void {
  withLock(files.stats(), () => countVerdict(model, type, accepted, now, changed));
}

function countVerdict(model: string, type: TaskType, accepted: boolean, now: number, changed: boolean): void {
  const all = loadStats();
  const k = key(model, type);
  const cell = decay(all[k] ?? { ok: 0, bad: 0, at: now }, now);
  if (changed) {
    if (accepted) cell.bad = Math.max(0, cell.bad - 1);
    else cell.ok = Math.max(0, cell.ok - 1);
  }
  if (accepted) cell.ok += 1;
  else cell.bad += 1;
  all[k] = cell;
  writeJson(files.stats(), all);
}

/**
 * Multiplier between 0.6 and 1.4.
 * With no data it is 1.0. Two prior "virtual" results keep one lucky run from deciding everything.
 *
 * `kept` is the share of the model's work that Claude accepted, counted as if two accepted results came before: 1
 * until something is rejected. Accepted work alone says nothing against a model that had no work to be rated yet.
 */
export function acceptanceFactor(stats: Stats, model: string, type: TaskType, now = Date.now()): { factor: number; samples: number; kept: number } {
  const raw = stats[key(model, type)];
  if (!raw) return { factor: 1, samples: 0, kept: 1 };
  const c = decay(raw, now);
  const rate = (c.ok + 1) / (c.ok + c.bad + 2);
  // rate 0.5 (no signal) -> 1.0; all accepted -> up to 1.4; all rejected -> down to 0.6
  const factor = Math.min(1.4, Math.max(0.6, 0.5 + rate));
  return { factor, samples: Math.round(c.ok + c.bad), kept: (c.ok + 2) / (c.ok + c.bad + 2) };
}
