// How much of Claude's own work went into running omnitrix, read from the session files that Claude Code keeps
// on this computer. Only numbers come out of here: no prompt, answer or result text is kept or printed.
// The file format is Claude Code's own and is not documented, so anything unexpected is skipped, never guessed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { dayCount } from './report.js';
import { formatTokens } from './usage.js';

export interface Overhead {
  /** whether the session folder exists at all */
  found: boolean;
  /** session files read, and those that could not be */
  files: number;
  unreadable: number;
  /** Claude Code sessions that called omnitrix */
  sessions: number;
  /** omnitrix tool calls, in total and per tool */
  calls: number;
  byTool: Record<string, number>;
  /** output tokens of Claude's replies that called omnitrix, thinking included */
  outputTokens: number;
  /** characters of the omnitrix results Claude read */
  resultChars: number;
  /** requests to Claude whose reply called omnitrix */
  omnitrixRequests: number;
  /** those of them that called nothing else, so omnitrix alone caused them, and the conversation they read */
  omnitrixOnly?: { requests: number; inputTokens: number };
  /** all of Claude's work in the period, with or without omnitrix, to set the figures above against */
  all: ClaudeTotals;
  /** reminders to delegate that the hook gave Claude in the period, when the caller counted them */
  nudges?: number;
  /** the hook's reminders found in the session files, those after which Claude called omnitrix within FOLLOW_STEPS
   * steps, and those after which it edited a file within as many: there the reading was for the edit */
  reminders?: ReminderCounts & { kinds: Partial<Record<ReminderKind, ReminderCounts>> };
}

export interface ReminderCounts {
  seen: number;
  followed: number;
  edited: number;
}

/** The hook's reminders: after a run of reading steps, a long file, a long output, or a subagent of Claude's own. */
export type ReminderKind = 'steps' | 'file' | 'output' | 'agent';

/** Which reminder a line is, from the hook's wording (hooks/nudge.mjs, advice), which tests keep in step. */
export function reminderKind(text: string): ReminderKind {
  if (/ reading steps in a row/.test(text)) return 'steps';
  if (/ lines of (?:that file|files) yourself/.test(text)) return 'file';
  if (/^omnitrix: that subagent /.test(text)) return 'agent';
  return 'output';
}

const KIND_NAMES: Record<ReminderKind, string> = { steps: 'a run of reading steps', file: 'a long file', output: 'a long output', agent: 'a subagent' };

/** How many of Claude's next steps after a reminder still count as following it. */
export const FOLLOW_STEPS = 5;
/** Claude Code's tools that change a file. */
const EDITING = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** Every reminder the hook writes starts with this, so other hooks' context is never counted as one. */
const REMINDER = 'omnitrix: ';

export interface ClaudeTotals {
  /** requests Claude Code sent to Claude; every step of a reply that uses a tool is one */
  requests: number;
  sessions: number;
  outputTokens: number;
  /** conversation sent to Claude in all: new, newly cached, and read again from the cache */
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  /** requests whose reply only looked at the project (see isReading in hooks/nudge.mjs), and the conversation those requests read:
   * the steps that omnitrix could often have taken in one dispatch */
  readingRequests: number;
  readingInputTokens: number;
}

type ReadingTest = (tool: string, input: unknown) => boolean;

/** The reminder hook's own rule for a step that only looks at the project, so the count and the hook agree. The
 * hook is plain JavaScript next to dist (it runs without a build), so it is loaded by path, not compiled in. */
export async function readingRule(): Promise<ReadingTest> {
  const hook = (await import(new URL('../hooks/nudge.mjs', import.meta.url).href)) as { isReading: ReadingTest };
  return hook.isReading;
}

const tokens = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0);

/** omnitrix's tools, registered directly ("mcp__omnitrix__dispatch") or by the plugin ("mcp__plugin_omnitrix_omnitrix__dispatch") */
const TOOL = /^mcp__(?:.+_)?omnitrix__([a-z_]+)$/;
/** Session files sit in a folder per project, and a session's subagents one or two levels further down. */
const DEPTH = 4;

export function claudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
}

function sessionFiles(dir: string, since: number, depth: number, out: string[]): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth < DEPTH) sessionFiles(p, since, depth + 1, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) {
      try {
        // a file last written before the period holds nothing from it
        if (fs.statSync(p).mtimeMs >= since) out.push(p);
      } catch {
        // gone meanwhile
      }
    }
  }
  return out;
}

function textLength(content: unknown): number {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const c of content) if (c && c.type === 'text' && typeof c.text === 'string') n += c.text.length;
  return n;
}

export async function measureOverhead(dir: string, since: number): Promise<Overhead> {
  const all: ClaudeTotals = { requests: 0, sessions: 0, outputTokens: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, readingRequests: 0, readingInputTokens: 0 };
  const out: Overhead = { found: fs.existsSync(dir), files: 0, unreadable: 0, sessions: 0, calls: 0, byTool: {}, outputTokens: 0, resultChars: 0, omnitrixRequests: 0, all };
  // A reply can be split over several lines with the same message id, and a forked or resumed session copies
  // earlier lines into a new file, so every call, reply and result is counted once by its id.
  const calls = new Set<string>();
  const replies = new Map<string, number>();
  const results = new Map<string, number>();
  const sessions = new Set<string>();
  const requests = new Map<string, { output: number; input: number; cacheWrite: number; cacheRead: number }>();
  const allSessions = new Set<string>();
  // replies that used a reading tool, and replies that used any other tool; a reading request is in the first only
  const isReading = await readingRule();
  const read = new Set<string>();
  const other = new Set<string>();
  // replies that used a tool of anyone else
  const elsewhere = new Set<string>();
  // reminders by the id of their line, which a forked session copies unchanged, so each is counted once
  const reminders = new Map<string, ReminderKind>();
  const followed = new Set<string>();
  const edited = new Set<string>();
  for (const file of out.found ? sessionFiles(dir, since, 0, []) : []) {
    out.files++;
    // the reminders of this file still waiting for Claude's next steps, and the replies seen since each
    let open: { id: string; steps: Set<string> }[] = [];
    try {
      const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
      for await (const line of lines) {
        // most lines are neither; skip them before parsing, since session files can be large
        if (!line.includes('omnitrix') && !line.includes('"tool_result"') && !line.includes('"usage"') && !line.includes('"tool_use"')) continue;
        let j: any;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        const t = Date.parse(j?.timestamp);
        const a = j?.attachment;
        if (j?.type === 'attachment' && a?.type === 'hook_additional_context') {
          const ours = Array.isArray(a.content) ? a.content.find((s: unknown): s is string => typeof s === 'string' && s.startsWith(REMINDER)) : undefined;
          if (ours && t >= since && typeof j.uuid === 'string') {
            reminders.set(j.uuid, reminderKind(ours));
            open.push({ id: j.uuid, steps: new Set() });
          }
          continue;
        }
        const content = j?.message?.content;
        if (!(t >= since) || !Array.isArray(content)) continue;
        if (j.type === 'assistant') {
          const u = j.message.usage;
          if (u && typeof j.message.id === 'string') {
            // the lines of one reply repeat its usage, so each figure is taken once, at its largest
            const r = requests.get(j.message.id) ?? { output: 0, input: 0, cacheWrite: 0, cacheRead: 0 };
            r.output = Math.max(r.output, tokens(u.output_tokens));
            r.input = Math.max(r.input, tokens(u.input_tokens));
            r.cacheWrite = Math.max(r.cacheWrite, tokens(u.cache_creation_input_tokens));
            r.cacheRead = Math.max(r.cacheRead, tokens(u.cache_read_input_tokens));
            requests.set(j.message.id, r);
            if (typeof j.sessionId === 'string') allSessions.add(j.sessionId);
          }
          let ours = false;
          let edits = false;
          for (const c of content) {
            if (c?.type === 'tool_use' && typeof j.message.id === 'string') (isReading(c.name, c.input) ? read : other).add(j.message.id);
            if (c?.type === 'tool_use' && EDITING.has(c.name)) edits = true;
            const m = c?.type === 'tool_use' && typeof c.name === 'string' && typeof c.id === 'string' ? TOOL.exec(c.name) : null;
            if (c?.type === 'tool_use' && !m && typeof j.message.id === 'string') elsewhere.add(j.message.id);
            if (!m) continue;
            ours = true;
            if (calls.has(c.id)) continue;
            calls.add(c.id);
            out.byTool[m[1]!] = (out.byTool[m[1]!] ?? 0) + 1;
          }
          const id = j.message.id;
          if (open.length && typeof id === 'string') {
            // a reply split over several lines is one step; a reminder lapses once Claude starts a step beyond the limit
            open = open.filter((w) => {
              if (!w.steps.has(id)) {
                if (w.steps.size >= FOLLOW_STEPS) return false;
                w.steps.add(id);
              }
              if (edits) edited.add(w.id);
              if (!ours) return true;
              followed.add(w.id);
              return false;
            });
          }
          const n = j.message.usage?.output_tokens;
          if (ours && typeof id === 'string' && typeof n === 'number' && Number.isFinite(n) && n >= 0) {
            replies.set(id, Math.max(replies.get(id) ?? 0, n));
            if (typeof j.sessionId === 'string') sessions.add(j.sessionId);
          }
        } else if (j.type === 'user') {
          for (const c of content) {
            if (c?.type === 'tool_result' && typeof c.tool_use_id === 'string' && calls.has(c.tool_use_id)) results.set(c.tool_use_id, textLength(c.content));
          }
        }
      }
    } catch {
      out.unreadable++;
    }
  }
  out.calls = calls.size;
  out.sessions = sessions.size;
  for (const n of replies.values()) out.outputTokens += n;
  out.omnitrixRequests = replies.size;
  const only = [...replies.keys()].filter((id) => !elsewhere.has(id)).map((id) => requests.get(id));
  out.omnitrixOnly = { requests: only.length, inputTokens: only.reduce((n, r) => n + (r ? r.input + r.cacheWrite + r.cacheRead : 0), 0) };
  all.requests = requests.size;
  all.sessions = allSessions.size;
  for (const [id, r] of requests) {
    all.outputTokens += r.output;
    all.cacheWriteTokens += r.cacheWrite;
    all.cacheReadTokens += r.cacheRead;
    all.inputTokens += r.input + r.cacheWrite + r.cacheRead;
    if (read.has(id) && !other.has(id)) {
      all.readingRequests++;
      all.readingInputTokens += r.input + r.cacheWrite + r.cacheRead;
    }
  }
  for (const n of results.values()) out.resultChars += n;
  if (reminders.size) {
    const kinds: Partial<Record<ReminderKind, ReminderCounts>> = {};
    for (const [id, kind] of reminders) {
      const k = (kinds[kind] ??= { seen: 0, followed: 0, edited: 0 });
      k.seen++;
      if (followed.has(id)) k.followed++;
      if (edited.has(id)) k.edited++;
    }
    out.reminders = { seen: reminders.size, followed: followed.size, edited: edited.size, kinds };
  }
  return out;
}

/** How many reminders the hook wrote to its log since the given time; lines it cannot read are skipped. */
export function countNudges(file: string, since: number): number {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return 0;
  }
  let n = 0;
  for (const line of text.split('\n')) {
    try {
      const at = JSON.parse(line)?.at;
      if (typeof at === 'number' && at >= since) n++;
    } catch {
      // a torn or foreign line
    }
  }
  return n;
}

/** About four characters to a token, for English text and code. */
export const resultTokens = (o: Overhead): number => Math.round(o.resultChars / 4);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The measurement as text, next to the workers' tokens when the job records give them. */
export function formatOverhead(o: Overhead, workers: { tokens: number; acceptedTokens: number } | undefined, days: number): string {
  if (!o.found) return 'No Claude Code session files found on this computer.';
  if (!o.calls) return [`Claude made no omnitrix tool calls in the last ${dayCount(days)} (${plural(o.files, 'session file')} read).`, ...allWork(o, days)].join('\n');
  const tools = Object.entries(o.byTool).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${n} ${k}`).join(', ');
  const lines = [
    `Last ${dayCount(days)}, in ${plural(o.sessions, 'Claude Code session')}: Claude made ${plural(o.calls, 'omnitrix tool call')} (${tools}).`,
    `Claude wrote ${formatTokens(o.outputTokens)} output tokens in those replies, thinking included, and read about ${formatTokens(resultTokens(o))} tokens of omnitrix results.`,
  ];
  const sent = o.byTool.dispatch ?? 0;
  if (sent && o.omnitrixOnly) {
    const each = (n: number) => String(Math.round((10 * n) / sent) / 10);
    lines.push(`For each dispatch in this time, omnitrix took ${each(o.omnitrixRequests)} requests to Claude on average, ${each(o.omnitrixOnly.requests)} of them for omnitrix alone; those read ${formatTokens(Math.round(o.omnitrixOnly.inputTokens / sent))} tokens of conversation.`);
  }
  if (workers) lines.push(`In the same period the workers used ${formatTokens(workers.acceptedTokens)} tokens on work Claude accepted, ${formatTokens(workers.tokens)} in all answers.`);
  lines.push(
    '',
    "Claude's tokens come out of your Claude limit and the workers' out of your other accounts, and the two are not the same cost, so they are shown side by side, not converted.",
    'Not counted: planning that Claude did before it called omnitrix, and results it reads again on later turns, which are usually cached.',
  );
  const whole = allWork(o, days);
  if (whole.length) lines.push('', ...whole);
  if (o.unreadable) lines.push(`${plural(o.unreadable, 'session file')} could not be read.`);
  return lines.join('\n');
}

/** A share as a whole percentage, with "under 1%" rather than a misleading 0% for a small but real part. */
const percent = (part: number, whole: number): string => (part && part * 100 < whole ? 'under 1%' : `${whole ? Math.round((100 * part) / whole) : 0}%`);

/** All of Claude's work in the period, so the omnitrix figures can be read as a share of it. */
function allWork(o: Overhead, days: number): string[] {
  const a = o.all;
  if (!a.requests) return [];
  const share = percent(o.omnitrixRequests, a.requests);
  return [
    `All of Claude's work in the last ${dayCount(days)}: Claude Code sent Claude ${a.requests.toLocaleString('en-US')} request${a.requests === 1 ? '' : 's'} in ${plural(a.sessions, 'session')}, and ${plural(o.omnitrixRequests, 'reply', 'replies')} of them (${share}) called omnitrix.`,
    `Claude wrote ${formatTokens(a.outputTokens)} output tokens and read ${formatTokens(a.inputTokens)} tokens of conversation, ${formatTokens(a.cacheReadTokens)} of them again from the cache.`,
    `Each request read about ${formatTokens(Math.round(a.inputTokens / a.requests))} tokens on average: every step of a session reads the whole conversation again, so a long session costs more with each step.`,
    `${a.readingRequests.toLocaleString('en-US')} request${a.readingRequests === 1 ? '' : 's'} (${percent(a.readingRequests, a.requests)}) only read files or searched the project, and they read ${formatTokens(a.readingInputTokens)} tokens of conversation (${percent(a.readingInputTokens, a.inputTokens)} of all). A run of such steps is the kind of work omnitrix can take in one dispatch.`,
    ...(o.nudges ? [`The omnitrix hook reminded Claude ${plural(o.nudges, 'time')} to hand such work over.`] : []),
    ...(o.reminders
      ? [`Claude called omnitrix within ${FOLLOW_STEPS} steps after ${o.reminders.followed} of the ${plural(o.reminders.seen, 'reminder')} found in the session files (${percent(o.reminders.followed, o.reminders.seen)}), and edited a file within ${FOLLOW_STEPS} steps, before any omnitrix call, after ${o.reminders.edited} of them (${percent(o.reminders.edited, o.reminders.seen)}).`]
      : []),
    ...(o.reminders && Object.keys(o.reminders.kinds).length
      ? [
          `By kind of reminder: ${(['steps', 'file', 'output', 'agent'] as const)
            .filter((k) => o.reminders!.kinds[k])
            .map((k) => {
              const c = o.reminders!.kinds[k]!;
              return `${KIND_NAMES[k]}, omnitrix after ${c.followed} of ${c.seen} and an edit after ${c.edited}`;
            })
            .join('; ')}.`,
        ]
      : []),
  ];
}
