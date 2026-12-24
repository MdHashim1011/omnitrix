#!/usr/bin/env node
// @ts-check
// A Claude Code hook that runs after each of Claude's tool calls and, when delegating would have saved Claude's
// limit, adds one short line to Claude's context saying so. Every step Claude takes reads the whole conversation
// again, so a run of reading steps (open a file, search, open the next one) costs far more than the files
// themselves: ten steps in a 150k-token session read 1.5M tokens. omnitrix can do such reading in one dispatch.
// The MCP instructions and the skill tell Claude this at the start of a session; this hook says it at the moment
// it applies, also after a subagent, which spends Claude's own limit. It never blocks a tool, says at most one line in
// each 10-minute window of a session, gives up in a session that passed over its last lines, and stays silent inside
// subagents and when omnitrix has no enabled account or OMNITRIX_NUDGE=off.
// Plain JavaScript without dependencies, because the plugin runs it straight from its folder, where there is no
// build, and it runs after every tool call, so it must start fast and never hold Claude up.
import crypto from 'node:crypto';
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
/** Reminders in a row that a session may pass over before the hook gives up on it: every line stays in Claude's context. */
export const IGNORED = 2;
/** Subagents whose work no worker can do: they need this conversation, Claude Code itself or web pages. */
const CLAUDE_ONLY = ['fork', 'claude-code-guide', 'statusline-setup', 'web-fetch'];

/** Claude Code's tools that only look at the project. */
export const READING = ['Read', 'Grep', 'Glob'];
/** omnitrix's own tools, registered directly or by the plugin */
const OWN_TOOL = /^mcp__(?:.+_)?omnitrix__[a-z_]+$/;

/** Shell programs that only look at files or the repository, when used without the options checked below. */
const LOOKERS = new Set(['cat', 'head', 'tail', 'grep', 'egrep', 'rg', 'ls', 'find', 'wc', 'sort', 'uniq', 'cut', 'tr', 'nl', 'od', 'file', 'stat', 'diff', 'jq', 'tree', 'du', 'pwd', 'echo', 'printf', 'true', 'basename', 'dirname', 'realpath', 'which', 'get-content', 'gc', 'select-string', 'sls', 'get-childitem', 'gci', 'dir', 'type', 'select-object', 'measure-object', 'format-list', 'format-table', 'out-string']);
const GIT_LOOKS = new Set(['log', 'show', 'diff', 'status', 'blame', 'grep', 'ls-files', 'rev-parse', 'describe', 'shortlog', 'branch', 'remote']);
/** Options that make a reading program write, delete or run something. */
const FIND_ACTS = /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;
const BRANCH_CHANGES = /^(-[dDmMcCfu]|--(delete|move|copy|force|set-upstream-to|unset-upstream|edit-description)\b)/;

/**
 * Whether a shell command only reads: every part of it (split on ;, &&, || and |) starts with a program from
 * LOOKERS or a read-only git subcommand, a cd or a variable assignment, without an option that writes, and
 * nothing is redirected to a file, run in the background or substituted. Anything unclear counts as work, so a
 * test run or a build never looks like reading. It only decides whether a reminder is due; nothing is run.
 * @param {unknown} command
 */
export function readsOnly(command) {
  if (typeof command !== 'string' || !command.trim() || command.length > 4000) return false;
  // redirections that only silence output or feed nothing in; any other > writes a file
  const plain = command.replace(/\d?>\s*(\/dev\/null|&\d)|<\s*\/dev\/null/g, ' ');
  // quotes are read left to right, as the shell does; double quotes still run $(...) and backticks
  let runs = false;
  const bare = plain.replace(/'[^']*'|"[^"]*"/g, (q) => {
    if (q.startsWith('"') && /`|\$\(/.test(q)) runs = true;
    return "''";
  });
  if (runs || /[`>\n()]|\$\(|<<<|(^|[^&])&([^&]|$)/.test(bare)) return false;
  return bare.split(/&&|\|\||[;|]/).every((part) => {
    const words = part.trim().split(/\s+/).filter((w) => w && !/^[A-Za-z_]\w*=/.test(w));
    const first = words[0] ?? '';
    if (!first) return true;
    // a script of the project named like a reading program could do anything
    if (first.startsWith('.')) return false;
    const program = first.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
    const args = words.slice(1);
    if (program === 'cd') return true;
    // sed writes with -i, and with the w and e commands inside its script
    if (program === 'sed') return !args.some((w) => /^-[a-z]*i|^--in-place/i.test(w)) && !/(^|[\s;'"{}/\d,$])[wWe] +\S/.test(command);
    if (program === 'git') return gitReads(args);
    if (program === 'find') return !args.some((w) => FIND_ACTS.test(w));
    // after any of its one-letter options; PowerShell's sort takes -Property
    if (program === 'sort') return !args.some((w) => /^-[bcCdfghiMmnRrsuVz]*o|^--output/.test(w));
    if (program === 'tree') return !args.some((w) => /^-[a-z]*o/i.test(w));
    if (program === 'uniq') return args.filter((w) => !w.startsWith('-')).length < 2;
    return LOOKERS.has(program);
  });
}

/** @param {string[]} args the words after git */
function gitReads(args) {
  let i = 0;
  // global options before the subcommand; -C and -c take the next word
  while (i < args.length && args[i]?.startsWith('-')) i += args[i] === '-C' || args[i] === '-c' ? 2 : 1;
  const sub = args[i] ?? '';
  const rest = args.slice(i + 1);
  if (!GIT_LOOKS.has(sub) || rest.some((w) => w.startsWith('--output'))) return false;
  // listing branches and remotes reads; naming one creates, deletes or changes it
  if (sub === 'branch') return rest.every((w) => w.startsWith('-') && !BRANCH_CHANGES.test(w));
  if (sub === 'remote') return rest.every((w) => w === '-v' || w === '--verbose');
  return true;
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

/** How many files a reminder names, so it stays short. */
export const NAMED = 3;

/**
 * The file or folder one reading step looked at, when the tool says so plainly, else ''. A shell command is not
 * parsed for paths. A path with a control character or of unusual length is left out: it is written to a state
 * file one line per step, and a line break in it could add steps that never happened. Invisible format
 * characters (zero-width and direction marks) are left out too, so a named path reads as what it is.
 * @param {string} tool
 * @param {any} input the tool's input
 */
export function target(tool, input) {
  const p = tool === 'Read' ? input?.file_path : tool === 'Grep' || tool === 'Glob' ? input?.path : undefined;
  return typeof p === 'string' && p.length <= 200 && !/[\u0000-\u001f\u007f]/.test(p) && !/[​-‏‪-‮⁦-⁩﻿]/.test(p) ? p : '';
}

/** Lines of text, where a final newline ends the last line rather than starting another. @param {unknown} s */
const lines = (s) => (typeof s === 'string' && s ? s.split('\n').length - (s.endsWith('\n') ? 1 : 0) : 0);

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
  if (tool === 'Grep' || tool === 'Glob') {
    if (typeof r.numLines === 'number' && r.numLines > 0) return r.numLines;
    return Array.isArray(r.filenames) ? r.filenames.length : lines(r.content);
  }
  return lines(r.stdout) + lines(r.stderr);
}

/** @param {number} n */
const thousands = (n) => `${Math.round(n / 1000)}k`;

/**
 * What to tell Claude after one tool call, or nothing. `steps` is the number of reading steps in a row, this one
 * included; `context` is how many tokens the conversation had at Claude's last step, when known; `files` are the
 * newest files the run looked at; `reading` says whether this step only looked at the project.
 * @param {{ tool: string, lines: number, steps: number, context?: number, files?: string[], reading?: boolean }} c
 * @returns {{ kind: 'file' | 'output' | 'steps' | 'agent', text: string } | undefined}
 */
export function advice(c) {
  if (c.tool === 'Agent' || c.tool === 'Task') {
    return {
      kind: 'agent',
      text: 'omnitrix: that subagent runs on your own Claude limit. The next review, search or summary that needs neither this conversation nor a tool only you have can go to omnitrix instead: dispatch it with wait true, and it runs on the user\'s other accounts.',
    };
  }
  if (c.tool === 'Read' && c.lines > LONG_FILE) {
    return {
      kind: 'file',
      text: `omnitrix: you read ${c.lines} lines of that file yourself, and they now stay in every later step. When you only need to understand or summarize a file you will not edit, dispatch the reading to omnitrix with its path in "files".`,
    };
  }
  // A shell command that only reads, such as cat or sed -n, is reading files, so it gets the file limit and
  // wording. In the first week five of the six output reminders came after such commands, not after logs.
  const shellRead = c.reading === true && (c.tool === 'Bash' || c.tool === 'PowerShell');
  if (shellRead && c.lines > LONG_FILE) {
    return {
      kind: 'file',
      text: `omnitrix: you read ${c.lines} lines of files yourself, and they now stay in every later step. When you only need to understand or summarize files you will not edit, dispatch the reading to omnitrix with their paths in "files".`,
    };
  }
  if (c.tool !== 'Read' && !shellRead && c.lines > LONG_OUTPUT) {
    return {
      kind: 'output',
      text: `omnitrix: that result was ${c.lines} lines, and it now stays in every later step. Long logs, test output and search results can go to omnitrix as a long_context or bulk task, which returns only what matters.`,
    };
  }
  if (c.steps >= STEPS && !(c.context !== undefined && c.context < SMALL_CONTEXT)) {
    const size = c.context ? ` (about ${thousands(c.context)} tokens now)` : '';
    // In the first week of reminders, half of these runs were followed at once by an edit of a file just read,
    // which needs the reading in Claude's own context. Saying so keeps the reminder right in that case, and naming
    // the files makes the other case one step: the dispatch is ready to write.
    const files = c.files?.length ? `with "files": ${JSON.stringify(c.files.slice(-NAMED))}` : 'with the paths in "files"';
    return {
      kind: 'steps',
      text: `omnitrix: you have taken ${c.steps} reading steps in a row, and each step reads the whole conversation again${size}. If you are reading these to edit them, carry on. If not, dispatch the rest as one long_context task ${files} and an acceptance line saying what you need back.`,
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
/** In omnitrix's own folder, so the state is per user and the same whatever TEMP says. */
export const stateDir = () => path.join(homeDir(), 'nudge');
/** Set by hooks/subagents.ts while it offers Claude's subagents to the other accounts. */
const offersSubagents = () => process.env.OMNITRIX_SUBAGENTS === 'on';
const off = () => String(process.env.OMNITRIX_NUDGE ?? '').toLowerCase() === 'off';

/** Whether omnitrix has any account to hand work to; without one, a reminder would only cost Claude tokens. */
function hasAccounts() {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(homeDir(), 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    return Array.isArray(config?.accounts) && config.accounts.some((/** @type {any} */ a) => a && a.enabled !== false);
  } catch {
    return false;
  }
}

/**
 * Handles one hook call and returns the JSON for Claude Code, or nothing. State lives in small files, one set
 * per session, written so that tool calls Claude makes in parallel cannot say two lines, and a tool call that
 * two installed copies of this hook both see counts once.
 * @param {any} input the hook's stdin, parsed
 * @param {{ now?: number, stateDir?: string }} [o]
 */
export function handle(input, o = {}) {
  if (off()) return undefined;
  const tool = typeof input?.tool_name === 'string' ? input.tool_name : '';
  if (!tool || typeof input?.session_id !== 'string' || !input.session_id) return undefined;
  // a subagent has its parent's session id but often no omnitrix tool; its steps are not the conversation's
  if (input.agent_id) return undefined;
  if (offersSubagents() && (tool === 'Agent' || tool === 'Task' || /omnitrix__route_preview$/.test(tool))) return undefined;
  // a hash keeps any session id a plain file name, also on Windows, where case and names such as CON matter
  const session = crypto.createHash('sha256').update(input.session_id).digest('hex').slice(0, 32);
  const dir = o.stateDir ?? stateDir();
  const stepsFile = path.join(dir, `${session}.steps`);
  // one byte for each reminder since Claude last used omnitrix
  const saidFile = path.join(dir, `${session}.said`);
  if (OWN_TOOL.test(tool)) fs.rmSync(saidFile, { force: true });
  const agent = (tool === 'Agent' || tool === 'Task') && !CLAUDE_ONLY.includes(input.tool_input?.subagent_type);
  const reading = isReading(tool, input.tool_input);
  if (!reading) {
    // any other step (an edit, a program run, a web search, a call to omnitrix) ends the run of reading steps
    fs.rmSync(stepsFile, { force: true });
    if (OWN_TOOL.test(tool) || (!agent && !['Bash', 'PowerShell', 'Grep', 'Glob'].includes(tool))) return undefined;
  }
  if (!hasAccounts()) return undefined;
  // given up on this session: nothing to count
  if ((fs.statSync(saidFile, { throwIfNoEntry: false })?.size ?? 0) >= IGNORED) {
    fs.rmSync(stepsFile, { force: true });
    return undefined;
  }
  fs.mkdirSync(dir, { recursive: true });
  let steps = 0;
  /** @type {string[]} */
  let files = [];
  if (reading) {
    // appends of one short line do not interleave, so parallel steps all count without a lock
    const id = typeof input.tool_use_id === 'string' && input.tool_use_id ? input.tool_use_id.replace(/\s/g, '') : crypto.randomUUID();
    fs.appendFileSync(stepsFile, `${id}\t${target(tool, input.tool_input)}\n`);
    const ids = new Set();
    const named = new Map();
    for (const line of fs.readFileSync(stepsFile, 'utf8').split('\n')) {
      const [stepId, file] = line.split('\t');
      if (!stepId) continue;
      ids.add(stepId);
      // a file read again moves to the end, so the newest files are named
      if (file) {
        named.delete(file);
        named.set(file, true);
      }
    }
    steps = ids.size;
    files = [...named.keys()];
  }
  const lineCount = resultLines(tool, input.tool_response);
  const now = o.now ?? Date.now();
  const windowFile = path.join(dir, `${session}.${Math.floor(now / WINDOW_MS)}`);
  if (fs.existsSync(windowFile)) return undefined;
  // reading the session file costs a little, so only when a run is long enough to matter
  const context = steps >= STEPS && lineCount <= LONG_FILE ? contextSize(input.transcript_path) : undefined;
  const say = advice({ tool, lines: lineCount, steps, context, files, reading });
  if (!say) return undefined;
  // one line per session in each fixed 10-minute window: only the call that creates the window's file speaks
  try {
    fs.writeFileSync(windowFile, '', { flag: 'wx' });
  } catch {
    return undefined;
  }
  fs.appendFileSync(saidFile, '.');
  if (say.kind === 'steps') fs.rmSync(stepsFile, { force: true });
  try {
    fs.appendFileSync(path.join(homeDir(), 'nudges.jsonl'), `${JSON.stringify({ at: now, kind: say.kind })}\n`);
  } catch {
    // counting reminders is a nice-to-have; the reminder itself still goes out
  }
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: say.text } };
}

/**
 * Removes state files older than a day, at most `budget` of them per call, so the folder does not grow without
 * end and no single tool call waits long for the tidying.
 * @param {string} dir
 * @param {number} now
 * @param {number} [budget]
 */
export function tidy(dir, now, budget = 200) {
  try {
    for (const name of fs.readdirSync(dir).slice(0, budget)) {
      const file = path.join(dir, name);
      if (now - fs.statSync(file).mtimeMs > 86_400_000) fs.rmSync(file, { force: true });
    }
  } catch {
    // nothing to tidy
  }
}

/** Whether this file is the program being run, also when it was started through a link or junction. */
function isMain() {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  if (off()) process.exit(0);
  // Claude Code closes stdin after the input; if it ever does not, give up quietly rather than hold Claude up
  setTimeout(() => process.exit(0), 3000).unref();
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('error', () => process.exit(0));
  process.stdin.on('data', (d) => {
    text += d;
    if (text.length > 4_000_000) process.exit(0);
  });
  process.stdin.on('end', () => {
    let out;
    try {
      out = handle(JSON.parse(text));
      if (Math.random() < 0.02) tidy(stateDir(), Date.now());
    } catch {
      // a reminder is never worth breaking Claude's tool call over
    }
    // exit only once the line is written, or a full pipe could swallow it
    if (out) process.stdout.write(JSON.stringify(out), () => process.exit(0));
    else process.exit(0);
  });
}
