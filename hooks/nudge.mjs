#!/usr/bin/env node
// @ts-check
// A Claude Code hook that runs after Claude's own tool calls and, when delegating would have saved Claude's limit,
// adds one short line to Claude's context saying so. Every step Claude takes reads the whole conversation again,
// so a run of reading steps (open a file, search, open the next one) costs far more than the files themselves:
// ten steps in a 150k-token session read 1.5M tokens. omnitrix can do such reading in one dispatch. The MCP
// instructions and the skill tell Claude this at the start of a session; this hook says it at the moment it
// applies. It never blocks a tool, says at most one line in each 10-minute window of a session, and stays silent
// when omnitrix has no accounts or OMNITRIX_NUDGE=off.
// Plain JavaScript without dependencies, because the plugin runs it straight from its folder, where there is no
// build, and it runs after many tool calls, so it must start fast.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Reading steps in a row before the reminder, and the lengths of the MCP instructions: files over about 500
 * lines and logs over about 200 are worth handing over even on their own. */
export const STEPS = 6;
export const LONG_FILE = 500;
export const LONG_OUTPUT = 200;
/** Below this much conversation a step is cheap, so a run of reading steps is not worth a reminder. */
export const SMALL_CONTEXT = 30_000;
export const WINDOW_MS = 10 * 60_000;

/** Steps that only look at the project. A step that changes it, or a call to omnitrix, ends the run. */
export const READING = ['Read', 'Grep', 'Glob'];
export const WORKING = ['Edit', 'Write', 'NotebookEdit'];
/** omnitrix's own tools, registered directly or by the plugin */
const OWN_TOOL = /^mcp__(?:.+_)?omnitrix__[a-z_]+$/;

/** Shell programs that only look at files or the repository. */
const LOOKERS = new Set(['cat', 'head', 'tail', 'grep', 'egrep', 'rg', 'ls', 'find', 'wc', 'sort', 'uniq', 'cut', 'tr', 'nl', 'od', 'file', 'stat', 'diff', 'jq', 'tree', 'du', 'pwd', 'echo', 'printf', 'true', 'basename', 'dirname', 'realpath', 'which', 'get-content', 'gc', 'select-string', 'sls', 'get-childitem', 'gci', 'dir', 'type', 'select-object', 'measure-object', 'format-list', 'format-table', 'out-string']);
const GIT_LOOKS = new Set(['log', 'show', 'diff', 'status', 'blame', 'grep', 'ls-files', 'rev-parse', 'branch', 'remote', 'describe', 'shortlog']);

/**
 * Whether a shell command only reads: every part of it (split on ;, &&, || and |) starts with a program from
 * LOOKERS, a read-only git subcommand, sed without -i, a cd or a variable assignment, and nothing is written to
 * a file. Anything unclear counts as work, so a test run or a build never looks like reading.
 * @param {unknown} command
 */
export function readsOnly(command) {
  if (typeof command !== 'string' || !command.trim() || command.length > 4000) return false;
  // redirections that only silence output or feed nothing in; any other > writes a file
  const plain = command.replace(/\d?>\s*(\/dev\/null|\$null|&\d)|<\s*\/dev\/null/g, ' ');
  // single quotes hide everything; double quotes still run $(...) and backticks
  const noSingle = plain.replace(/'[^']*'/g, "''");
  if (/`|\$\(/.test(noSingle)) return false;
  const bare = noSingle.replace(/"[^"]*"/g, '""');
  if (/[>\n]/.test(bare)) return false;
  const parts = bare.split(/&&|\|\||[;|]/);
  return parts.every((part) => {
    const words = part.trim().split(/\s+/).filter((w) => !/^[A-Za-z_]\w*=/.test(w));
    const program = (words[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
    if (!program) return true;
    if (program === 'cd') return true;
    if (program === 'sed') return !words.some((w) => /^-[a-z]*i|^--in-place/.test(w));
    if (program === 'git') return GIT_LOOKS.has(words.find((w, i) => i > 0 && !w.startsWith('-')) ?? '');
    return LOOKERS.has(program);
  });
}

/**
 * Whether one tool call only looked at the project.
 * @param {string} tool
 * @param {any} input the tool's input
 */
export function isReading(tool, input) {
  if (READING.includes(tool)) return true;
  return (tool === 'Bash' || tool === 'PowerShell') && readsOnly(input?.command);
}

/** @param {unknown} s */
const lines =(s) => (typeof s === 'string' && s ? s.split('\n').length : 0);

/**
 * How long the result of a tool call was, in lines, from the result Claude Code passes to the hook.
 * @param {string} tool
 * @param {any} r
 */
export function resultLines(tool, r) {
  if (!r || typeof r !== 'object') return typeof r === 'string' ? lines(r) : 0;
  if (tool === 'Read') {
    const n = r.file?.numLines;
    return typeof n === 'number' && Number.isFinite(n) ? n : lines(r.file?.content);
  }
  if (tool === 'Grep') return typeof r.numLines === 'number' ? r.numLines : lines(r.content);
  return lines(r.stdout) + lines(r.stderr);
}

/** @param {number} n */
const thousands = (n) => `${Math.round(n / 1000)}k`;

/**
 * What to tell Claude after one tool call, or nothing. `steps` is the number of reading steps in a row, this one
 * included; `context` is how many tokens the conversation had at Claude's last step, when known.
 * @param {{ tool: string, lines: number, steps: number, context?: number }} c
 * @returns {{ kind: 'file' | 'output' | 'steps', text: string } | undefined}
 */
export function advice(c) {
  if (c.tool === 'Read' && c.lines > LONG_FILE) {
    return {
      kind: 'file',
      text: `omnitrix: you read ${c.lines} lines of that file yourself, and they now stay in every later step. When you only need to understand or summarize a file you will not edit, dispatch the reading to omnitrix with its path in "files".`,
    };
  }
  if (c.tool !== 'Read' && c.lines > LONG_OUTPUT) {
    return {
      kind: 'output',
      text: `omnitrix: that result was ${c.lines} lines, and it now stays in every later step. Long logs, test output and search results can go to omnitrix as a long_context or bulk task, which returns only what matters.`,
    };
  }
  if (c.steps >= STEPS &&!(c.context !== undefined && c.context < SMALL_CONTEXT)) {
    const size = c.context ? ` (about ${thousands(c.context)} tokens now)` : '';
    return {
      kind: 'steps',
      text: `omnitrix: you have taken ${c.steps} reading steps in a row, and each step reads the whole conversation again${size}. When the reading is to understand or summarize rather than to edit, send the rest to omnitrix as one task with the paths in "files".`,
    };
  }
  return undefined;
}

/**
 * The size of the conversation at Claude's last step, from the usage of the newest reply in the session file,
 * or undefined when it cannot be read. Only the end of the file is read, since session files grow large.
 * @param {unknown} file
 */
export function contextSize(file) {
  if (typeof file !== 'string' || !file.endsWith('.jsonl')) return undefined;
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, 512 * 1024);
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, size - length);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const all = text.split('\n');
  for (let i = all.length - 1; i >= 0; i--) {
    if (!all[i]?.includes('"usage"')) continue;
    try {
      const u = JSON.parse(/** @type {string} */ (all[i]))?.message?.usage;
      const n = (/** @type {unknown} */ v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
      const total = n(u?.input_tokens) + n(u?.cache_creation_input_tokens) + n(u?.cache_read_input_tokens);
      if (total > 0) return total;
    } catch {
      // the first line of the slice is usually cut
    }
  }
  return undefined;
}

const homeDir = () => process.env.OMNITRIX_HOME || path.join(os.homedir(), '.omnitrix');

/** Whether omnitrix has any account to hand work to; without one, a reminder would only cost Claude tokens. */
function hasAccounts() {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(homeDir(), 'config.json'), 'utf8'));
    return Array.isArray(config?.accounts) && config.accounts.some((/** @type {any} */ a) => a && a.enabled !== false);
  } catch {
    return false;
  }
}

/**
 * Handles one hook call and returns the JSON for Claude Code, or nothing. State lives in small files, one set
 * per session, written so that tool calls Claude makes in parallel cannot lose a count or say two lines.
 * @param {any} input the hook's stdin, parsed
 * @param {{ now?: number, stateDir?: string }} [o]
 */
export function handle(input, o = {}) {
  if (String(process.env.OMNITRIX_NUDGE ?? '').toLowerCase() === 'off') return undefined;
  const tool = typeof input?.tool_name === 'string' ? input.tool_name : '';
  const session = typeof input?.session_id === 'string' ? input.session_id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) : '';
  if (!tool || !session) return undefined;
  const dir = o.stateDir ?? path.join(os.tmpdir(), 'omnitrix-nudge');
  const stepsFile = path.join(dir, `${session}.steps`);
  const reading = isReading(tool, input.tool_input);
  // a step that changes something, runs a program or calls omnitrix ends the run of reading steps
  if (OWN_TOOL.test(tool) || WORKING.includes(tool) || ((tool === 'Bash' || tool === 'PowerShell') && !reading)) {
    fs.rmSync(stepsFile, { force: true });
    if (OWN_TOOL.test(tool) || WORKING.includes(tool)) return undefined;
  }
  if (![...READING, 'Bash', 'PowerShell'].includes(tool)) return undefined;
  let steps = 0;
  if (reading) {
    fs.mkdirSync(dir, { recursive: true });
    // appends of one short line do not interleave, so parallel steps all count without a lock
    fs.appendFileSync(stepsFile, '.');
    steps = fs.readFileSync(stepsFile, 'utf8').length;
  }
  const lineCount = resultLines(tool, input.tool_response);
  // reading the session file costs a little, so only when a run is long enough to matter
  const context = steps >= STEPS && lineCount <= LONG_FILE ? contextSize(input.transcript_path) : undefined;
  const say = advice({ tool, lines: lineCount, steps, context });
  if (!say || !hasAccounts()) return undefined;
  const now = o.now ?? Date.now();
  // one line per session in each fixed 10-minute window: only the call that creates the window's file speaks,
  // even when two copies of this hook run at once (the plugin's and one from setup-claude)
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${session}.${Math.floor(now / WINDOW_MS)}`), '', { flag: 'wx' });
  } catch {
    return undefined;
  }
  if (say.kind === 'steps') fs.rmSync(stepsFile, { force: true });
  try {
    fs.appendFileSync(path.join(homeDir(), 'nudges.jsonl'), `${JSON.stringify({ at: now, kind: say.kind })}\n`);
  } catch {
    // counting reminders is a nice-to-have; the reminder itself still goes out
  }
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: say.text } };
}

/**
 * Removes state files older than a day, so the folder does not grow without end.
 * @param {string} dir
 * @param {number} now
 */
export function tidy(dir, now) {
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (now - fs.statSync(file).mtimeMs > 86_400_000) fs.rmSync(file, { force: true });
    }
  } catch {
    // nothing to tidy
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (text += d));
  process.stdin.on('end', () => {
    try {
      const out = handle(JSON.parse(text));
      if (out) process.stdout.write(JSON.stringify(out));
      if (Math.random() < 0.02) tidy(path.join(os.tmpdir(), 'omnitrix-nudge'), Date.now());
    } catch {
      // a reminder is never worth breaking Claude's tool call over
    }
    process.exit(0);
  });
}
