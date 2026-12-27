// How long a tool call may wait for jobs, and which results come back whole. Every request Claude makes reads its
// whole conversation again, so asking twice for one job, or once more for the rest of a short result, costs far
// more than the result itself.
import { extractJson, unfenced } from './schema.js';
import type { Job } from './types.js';

/** For clients that end a tool call after a minute or two, which is most of them. */
export const SHORT_WAIT_S = 110;
export const DEFAULT_WAIT_S = 45;
/**
 * For Claude Code: it moves a call that runs past two minutes to the background, lets Claude work on and hands it
 * the result when the call ends. It ends a local server's call that stays silent for 30 minutes, so this is shorter.
 */
export const LONG_WAIT_S = 1500;

/**
 * Whether the client is Claude Code. Its variables are inherited by every program started from its shell, another
 * agent included, so they count only when the client gave no name.
 */
export function isClaudeCode(client: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (client) return /^claude-code\b/i.test(client);
  return env.CLAUDECODE === '1' || !!env.CLAUDE_CODE_ENTRYPOINT;
}

/** The longest wait, in seconds, that this client lets a tool call have. */
export function longestWait(client: string | undefined, env: NodeJS.ProcessEnv = process.env): number {
  if (!isClaudeCode(client, env)) return SHORT_WAIT_S;
  // with the background turned off, Claude could do nothing else until the call ends
  const foreground = env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS?.trim() === '0' || /^(1|true)$/i.test(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS ?? '');
  // a limit the user set for tool calls ends the call with an error, so the answer must come before it
  const limits = [env.MCP_TOOL_TIMEOUT, env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT].map(Number).filter((ms) => ms > 0);
  return Math.max(1, Math.min(foreground ? SHORT_WAIT_S : LONG_WAIT_S, ...limits.map((ms) => Math.floor(ms / 1000) - 10)));
}

/** How long to wait: what was asked for within the limit, and by default until the end where that is possible. */
export function waitSeconds(asked: number | undefined, client: string | undefined, env: NodeJS.ProcessEnv = process.env): number {
  const most = longestWait(client, env);
  return Math.min(asked ?? (isClaudeCode(client, env) ? most : DEFAULT_WAIT_S), most);
}

/**
 * Room for whole results in one answer, in characters: about 7,500 tokens of English. Claude Code writes an answer
 * of more than 25,000 tokens, or of more than 50,000 characters, to a file, which Claude must then open. The other
 * fields and the escaped line breaks need room too, and other scripts take more tokens for each character.
 */
export const INLINE_CHARS = 30_000;

/** What an answer may hold in all when the change of a code job goes with it, below the 50,000 characters named above. */
export const ANSWER_CHARS = 45_000;

/** How long finished results wait for jobs that only rest, because every account that can take them is paused. */
export const REST_GRACE_MS = 120_000;

/** How many jobs one answer can hold. */
export const MAX_JOBS = 50;

/**
 * Whether an answer holds nothing but one JSON value, in a code fence or not, so that the parsed value says all of
 * it. False when anything would be lost: words around the JSON, a number too long for JavaScript, a repeated key.
 */
export function onlyJson(text: string): boolean {
  const bare = (s: string) => s.replace(/\s/g, '');
  // the same reading of the answer that gives the parsed value, so the two cannot disagree
  const found = extractJson(text);
  try {
    return !!found && bare(unfenced(text)) === bare(JSON.stringify(found.value));
  } catch {
    // nested too deeply to write again
    return false;
  }
}

/**
 * The finished jobs whose whole output fits in one answer, the shortest first. `twice` tells which of them go along
 * both as text and as the parsed value.
 */
export function wholeResults(jobs: Job[], twice: (j: Job) => boolean = () => false, room = INLINE_CHARS): Set<string> {
  const whole = new Set<string>();
  // a job file can be edited by hand: a length that is not known keeps the job's preview
  const size = (j: Job) => (Number.isSafeInteger(j.outputChars) && j.outputChars! >= 0 ? j.outputChars! : Infinity) * (twice(j) ? 2 : 1);
  const done = jobs.filter((j) => j.status === 'done').map((j) => ({ id: j.id, chars: size(j) })).sort((a, b) => a.chars - b.chars);
  for (const j of done) {
    room -= j.chars;
    if (room < 0) break;
    whole.add(j.id);
  }
  return whole;
}
