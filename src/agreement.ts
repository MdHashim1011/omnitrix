// When a review goes to several models (copies), a finding that more than one of them reports is more
// likely real, and one that a single model reports is more likely a false alarm. This module lines up the
// findings of the copies' structured answers by place, so Claude sees the overlap without reading every answer.
import { extractJson } from './schema.js';
import type { Job } from './types.js';

export interface Finding {
  file?: string;
  function?: string;
  line?: number;
  text?: string;
}

export interface SharedFinding extends Finding {
  /** how many copies reported a finding at this place */
  found_by: number;
  /** the jobs of those copies */
  jobs: string[];
}

export interface Agreement {
  /** copies whose answer listed findings, an empty list included */
  copies: number;
  /** places that more than one copy reported */
  shared: number;
  findings: SharedFinding[];
  /** findings left out of the list */
  more?: number;
}

/** Lines this close are taken as the same place: models often point at the line before or after. */
export const NEAR_LINES = 3;
const MAX_FINDINGS = 30;
/** findings read from one answer; more would only cost time, since the list shows 30 */
export const MAX_PER_ANSWER = 200;
const MAX_TEXT = 200;
/** names that a list of findings usually has; such a list wins over other lists in the answer */
const LIST_NAMES = ['findings', 'issues', 'bugs', 'problems', 'defects', 'errors'];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const listOfObjects = (v: unknown): v is Record<string, unknown>[] => Array.isArray(v) && v.every(isObject);

function pick(o: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function lineOf(o: Record<string, unknown>): number | undefined {
  for (const k of ['line', 'line_number', 'lineNumber']) {
    const v = o[k];
    const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
    if (typeof n === 'number' && Number.isInteger(n) && n >= 0) return n;
  }
  return undefined;
}

const cleanPath = (p: string) => p.replace(/\\/g, '/').replace(/^(\.\/)+/, '');

/** The list in an answer that holds its findings: the answer itself, a list with a usual name, or the first non-empty list. */
function findingList(value: unknown): Record<string, unknown>[] | undefined {
  if (listOfObjects(value)) return value;
  if (!isObject(value)) return undefined;
  for (const name of LIST_NAMES) {
    const list = value[name];
    if (listOfObjects(list)) return list;
  }
  const lists = Object.values(value).filter(listOfObjects);
  return lists.find((l) => l.length > 0) ?? lists[0];
}

/**
 * The findings of one answer. Entries that name no file, function or line are not findings, and a list
 * with entries but no such names is some other data, so it gives no findings at all.
 */
export function findingsOf(value: unknown): Finding[] | undefined {
  const list = findingList(value);
  if (!list) return undefined;
  const found = list.slice(0, MAX_PER_ANSWER).flatMap((o) => {
    const f: Finding = {};
    const file = pick(o, ['file', 'path', 'filename']);
    if (file) f.file = cleanPath(file);
    const fn = pick(o, ['function', 'func', 'method', 'symbol']);
    if (fn) f.function = fn;
    const line = lineOf(o);
    if (line !== undefined) f.line = line;
    if (!f.file && !f.function && f.line === undefined) return [];
    const text = pick(o, ['problem', 'issue', 'message', 'description', 'summary', 'title']);
    if (text) f.text = text.slice(0, MAX_TEXT);
    return [f];
  });
  return list.length > 0 && found.length === 0 ? undefined : found;
}

/**
 * How far apart two findings are, or undefined when they are not at the same place. They must not name
 * different files or functions, and must share a function (then they match at any line) or lines at most
 * NEAR_LINES apart. The same file alone is not enough, since one file can hold several different problems.
 */
function distance(a: Finding, b: Finding): number | undefined {
  if (a.file && b.file && a.file !== b.file) return undefined;
  if (a.function && b.function && a.function !== b.function) return undefined;
  const bothLine = a.line !== undefined && b.line !== undefined;
  const gap = bothLine ? Math.abs(a.line! - b.line!) : 0;
  if (a.function && b.function) return gap;
  return bothLine && gap <= NEAR_LINES ? gap : undefined;
}

/** A finding joins a group only when it is at the same place as every finding already in it. */
function fits(members: Finding[], f: Finding): number | undefined {
  let worst = 0;
  for (const m of members) {
    const d = distance(m, f);
    if (d === undefined) return undefined;
    worst = Math.max(worst, d);
  }
  return worst;
}

const placeKey = (f: Finding) => JSON.stringify([f.file ?? '', f.function ?? '', f.line ?? -1]);

/** Lines up the findings of the copies' answers; undefined when fewer than two answers list findings. */
export function agreement(answers: { jobId: string; value: unknown }[]): Agreement | undefined {
  const listed = answers.flatMap((a) => {
    const findings = findingsOf(a.value);
    if (!findings) return [];
    // a copy that names the same place twice reports it once
    const seen = new Set<string>();
    const unique = findings.filter((f) => {
      const key = placeKey(f);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return [{ jobId: a.jobId, findings: unique }];
  });
  if (listed.length < 2) return undefined;
  const groups: { first: Finding; members: Finding[]; jobs: string[] }[] = [];
  for (const { jobId, findings } of listed) {
    // the closest pairs are matched first, so one finding cannot take the only match of a later one
    const pairs: { f: number; g: number; d: number }[] = [];
    findings.forEach((f, fi) =>
      groups.forEach((g, gi) => {
        const d = fits(g.members, f);
        if (d !== undefined) pairs.push({ f: fi, g: gi, d });
      }),
    );
    pairs.sort((x, y) => x.d - y.d || x.f - y.f || x.g - y.g);
    const placed = new Set<number>();
    const taken = new Set<number>();
    for (const p of pairs) {
      if (placed.has(p.f) || taken.has(p.g)) continue;
      placed.add(p.f);
      taken.add(p.g);
      groups[p.g]!.members.push(findings[p.f]!);
      groups[p.g]!.jobs.push(jobId);
    }
    findings.forEach((f, fi) => {
      if (!placed.has(fi)) groups.push({ first: f, members: [f], jobs: [jobId] });
    });
  }
  // most copies first; the sort is stable, so equal counts keep the order the copies gave
  const all = groups.map((g) => ({ found_by: g.jobs.length, jobs: g.jobs, ...g.first })).sort((x, y) => y.found_by - x.found_by);
  const out: Agreement = { copies: listed.length, shared: all.filter((f) => f.found_by > 1).length, findings: all.slice(0, MAX_FINDINGS) };
  if (all.length > MAX_FINDINGS) out.more = all.length - MAX_FINDINGS;
  return out;
}

/**
 * The agreement of each set of copies among these jobs, once none of that set is still queued or running.
 * Only answers that matched their output schema and were not cut off count, and each model once, because two answers from one
 * model are not independent; that also counts a job asked for twice once.
 */
export function copyAgreements(jobs: Job[], read: (id: string) => string | undefined): (Agreement & { title: string })[] {
  const sets = new Map<string, Job[]>();
  for (const j of jobs) {
    const set = j.task.copyGroup;
    if (set) sets.set(set, [...(sets.get(set) ?? []), j]);
  }
  const out: (Agreement & { title: string })[] = [];
  for (const set of sets.values()) {
    if (set.some((j) => j.status === 'queued' || j.status === 'running')) continue;
    const models = new Set<string>();
    const answers = set.flatMap((j) => {
      // a rejected copy was judged wrong, and a retried one was replaced by its retry, which keeps the group
      if (j.status !== 'done' || j.structured?.status !== 'valid' || j.cut || j.verdict === 'rejected' || j.retriedAs) return [];
      if (!j.model || models.has(j.model)) return [];
      const found = extractJson(read(j.id) ?? '');
      if (!found) return [];
      models.add(j.model);
      return [{ jobId: j.id, value: found.value }];
    });
    const result = agreement(answers);
    if (result) out.push({ title: set[0]!.task.title.replace(/ \[\d+\/\d+\]$/, ''), ...result });
  }
  return out;
}
