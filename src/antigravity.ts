// What a Google plan has left and which models it offers, asked from Google's own Antigravity program (agy). The
// commands and their output follow Google's documentation and issue tracker; they were not tried on a real account.
import { spawn } from 'node:child_process';
import os from 'node:os';
import { childEnv, CLI_TOOLS, launch, profileEnv, resolveCommand, stopTree } from './drivers/cli.js';
import type { AccountQuota, QuotaWindow } from './quota.js';

const HOUR = 3600_000;
const LENGTHS: Record<string, { name: string; minutes: number }> = { '5h': { name: '5 hours', minutes: 300 }, weekly: { name: '7 days', minutes: 10_080 } };

/** The windows in what `agy usage --json` prints; undefined while the answer is not whole, or when it holds none. */
export function parseAgyUsage(stdout: string, now = Date.now()): AccountQuota | undefined {
  let groups: any;
  try {
    const answer = JSON.parse(stdout.slice(stdout.indexOf('{')));
    if (answer.status !== 'SUCCESS') return undefined;
    groups = answer.command?.data?.groups;
  } catch {
    return undefined;
  }
  const windows: QuotaWindow[] = [];
  const unreported: string[] = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const length = Object.hasOwn(LENGTHS, bucket?.window) ? LENGTHS[bucket.window] : undefined;
      const left = bucket?.remaining_fraction;
      const family = /^gemini-/.test(bucket?.id) ? 'gemini' : /^3p-/.test(bucket?.id) ? '3p' : undefined;
      if (!length || bucket.disabled || !family) continue;
      const name = `${family === 'gemini' ? 'Gemini' : 'Claude and GPT'}, ${length.name}`;
      if (typeof left !== 'number' || !(left >= 0 && left <= 1)) {
        // no figure can mean that agy does not know it, or that nothing is left
        unreported.push(name);
        continue;
      }
      const resetsAt = Date.parse(bucket.reset_time);
      windows.push({
        name,
        minutes: length.minutes,
        family,
        usedPercent: Math.round((1 - left) * 10_000) / 100,
        // a later time than the window is long would keep an old reading in use, as with Codex
        ...(resetsAt > now && resetsAt <= now + length.minutes * 60_000 + HOUR ? { resetsAt } : {}),
      });
    }
  }
  return windows.length ? { at: now, windows, ...(unreported.length ? { unreported } : {}) } : undefined;
}

/**
 * The models in the table that `agy models` prints, a name and a label on each line. Most come once for every level
 * of thinking; only the "high" one is taken, and those the account has already, or one plan would list twenty.
 */
export function parseAgyModels(stdout: string, own: string[] = []): string[] {
  const ids = stdout.split(/\r?\n/).map((l) => /^\s*([a-z][a-z0-9.-]*-[a-z0-9.-]*)(\s|$)/.exec(l)?.[1]).filter((id): id is string => !!id);
  return [...new Set(ids)].filter((id) => own.includes(id) || !/-(low|medium|xhigh|max)$/.test(id));
}

/** What agy prints for a command that starts no work, as soon as `whole` accepts it; undefined when it never does. */
function askAgy<T>(profileDir: string, args: string[], whole: (stdout: string, ended: boolean) => T | undefined, timeoutMs: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const program = resolveCommand('agy');
    if (!program) return resolve(undefined);
    const start = launch(program, args);
    const env = childEnv(process.env, { ...profileEnv(CLI_TOOLS.agy!, profileDir), ...start.env });
    // from the temp folder, so that a project's own settings do not count; no terminal, so agy never asks anything
    const child = spawn(start.file, start.args, { cwd: os.tmpdir(), env: env as NodeJS.ProcessEnv, windowsHide: true, windowsVerbatimArguments: start.verbatim, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    // these are handlers of events, where a throw over an answer that nobody expected would end the whole server
    const read = (ended: boolean): T | undefined => {
      try {
        return whole(out, ended);
      } catch {
        return undefined;
      }
    };
    const timer = setTimeout(() => {
      stopTree(child);
      resolve(undefined);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      if (out.length < 256 * 1024) out += d;
      const found = read(false);
      // agy may take some seconds to exit after its answer; it is stopped only when the time is up
      if (found !== undefined) resolve(found);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? read(true) : undefined);
    });
  });
}

/** Asks Google for the plan's windows. It starts no work and uses nothing up, but Google asks tools not to poll it. */
export function readAgyQuota(profileDir: string, timeoutMs = 30_000): Promise<AccountQuota | undefined> {
  return askAgy(profileDir, ['usage', '--json'], (out) => parseAgyUsage(out), timeoutMs);
}

export async function agyModels(profileDir: string, own: string[], timeoutMs = 30_000): Promise<string[]> {
  return (await askAgy(profileDir, ['models'], (out, ended) => (ended ? parseAgyModels(out, own) : undefined), timeoutMs)) ?? [];
}
