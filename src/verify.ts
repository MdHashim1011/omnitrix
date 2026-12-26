// omnitrix's own check of a code job: which files changed, whether the task named them, and whether
// the task's test command passes. It is plain fact for Claude's review, not a verdict.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv, launch, learnSignIns, resolveCommand, stopTree, stripTerminalCodes, type Resolved } from './drivers/cli.js';
import { allHeld, heldSettings, sharedFolder } from './git-guard.js';
import { CHECKOUT, isRisky, isSetting } from './git-settings.js';
import { networkPath } from './netpath.js';
import { lookForSignIns } from './sign-in-values.js';
import { redact, sayName, sayNames } from './store.js';
import { describeBefore, failingTests, type TestRun } from './test-failures.js';
import { describeLock } from './lockfile.js';
import type { JobVerify, TaskSpec } from './types.js';
import { contained, couldNotStart } from './contain.js';

const MAX_OUTPUT = 4000;

/** Path as git prints it: relative to the repository, with forward slashes. */
function norm(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** The changed files that the task did not name. A named folder ("src/" or "src") covers what is inside it. */
export function outsideFiles(changed: string[], task: TaskSpec, repoRoot: string): string[] | undefined {
  if (!task.files?.length) return undefined;
  const named = task.files.map((f) => norm(path.isAbsolute(f) ? path.relative(repoRoot, f) : f));
  // "." or the repository's own path names the whole repository
  if (named.some((n) => n === '' || n === '.')) return [];
  return changed.filter((c) => !named.some((n) => c === n || c.startsWith(`${n}/`)));
}

/**
 * How to start the test program. The name comes from the task, and resolveCommand hands it to a shell on
 * macOS and Linux, so only a plain program name or an existing absolute path is accepted. A name found
 * through a relative PATH entry such as "." would come from the worker's folder, so it is refused too.
 */
export function findProgram(name: string): Resolved | undefined {
  if (path.isAbsolute(name)) return fs.existsSync(name) ? { file: name, prefix: [], shell: /\.(cmd|bat)$/i.test(name) } : undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return undefined;
  const found = resolveCommand(name);
  return found && path.isAbsolute(found.file) ? found : undefined;
}

/**
 * The test's environment: no secrets by name or inside addresses, and a home folder of its own, so code
 * that looks for logins under the home folder finds none. This is not a sandbox; the code can still open
 * any file by its full path.
 */
function testEnv(home: string, extra: Record<string, string>): Record<string, string> {
  // it names the folder that holds every saved key, which the test code has no reason to know
  const parent = { ...process.env };
  delete parent.OMNITRIX_HOME;
  return childEnv(parent, {
    ...extra,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    // XDG folders the user set would lead the test back to their own logins (OpenCode keeps its keys under
    // XDG_DATA_HOME); these are the places programs would use under this home anyway
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    // Windows looks for programs in the current folder first, which is the worker's folder here
    ...(process.platform === 'win32' ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}),
  });
}

type TestResult = NonNullable<JobVerify['test']>;


/** Run the task's test command in the job's worktree, within `timeoutMs`; `signal` stops it early. */
export function runTest(command: string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<TestRun> {
  const shown = command.join(' ');
  const t0 = Date.now();
  const refuse = (output: string): Promise<TestResult> => Promise.resolve({ command: shown, status: 'error', output, durationMs: 0 });
  const resolved = findProgram(command[0]!);
  if (!resolved) return refuse(`"${command[0]}" is not a program name or path that omnitrix can start`);
  // a .cmd program such as npm.cmd goes through cmd.exe, safely (see launch); on Windows through the helper that
  // stops what the test leaves running (see contain.ts)
  const start = contained(launch(resolved, command.slice(1)));
  if (start.error) return refuse(start.error);
  // this process may have run no task, as in "omnitrix rebase", and a sign-in may be renewed while the test runs
  learnSignIns();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-test-home-'));
  return new Promise((resolve) => {
    let out = '';
    // whether the start of the output is gone
    let cut = false;
    let settled = false;
    const finish = (r: TestResult) => {
      if (settled) return;
      settled = true;
      try {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // a process the test left behind can still hold a file on Windows; a stray temporary folder is
        // better than a result that never arrives
      }
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // keys are hidden before the output is cut, so a cut never splits one out of sight; the first,
      // possibly partial line is dropped
      // terminal colour and cursor codes mean nothing to Claude and only take up its context
      learnSignIns();
      const printed = stripTerminalCodes(r.output ?? '');
      const signIn = lookForSignIns(printed);
      let text = redact(printed, cut);
      // the rest of a key that only its beginning gives away goes with the line it is in, or with its word
      if (cut) text = text.replace(/^(?:[^\n]*\n|\S*\s)(?=[\s\S]*\S)/, '');
      // read before the cut, which leaves too little of a long output
      const failing = r.status === 'failed' ? failingTests(text) : undefined;
      // unless it is the only line: one long assertion message would otherwise leave no output at all
      if (text.length > MAX_OUTPUT) text = text.slice(-MAX_OUTPUT).replace(/^[^\n]*\n(?=[\s\S]*\S)/, '');
      resolve({ ...r, output: text, durationMs: Date.now() - t0, ...(failing ? { failing } : {}), ...(signIn ? { signIn } : {}) });
    };
    let stopped: string | undefined;
    // A program the test started outside its own process tree can keep the output open after the test is
    // stopped, and the output would then never close; the result is given a few seconds later regardless.
    const stop = (why: string) => {
      // the first reason stands: a cancel during a time limit's grace period is not a cancel, nor the reverse
      if (stopped) return;
      stopped = why;
      stopTree(child);
      setTimeout(() => {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        finish({ command: shown, status: why === 'cancelled' ? 'cancelled' : 'error', output: `${out}\n${why}` });
      }, 5000).unref();
    };
    const timer = setTimeout(() => stop(`stopped after ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
    const onAbort = () => stop('cancelled');
    let child: ReturnType<typeof spawn> | undefined;
    try {
      child = spawn(start.file, start.args, { cwd, env: testEnv(home, start.env), windowsVerbatimArguments: start.verbatim, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ command: shown, status: 'error', output: `cannot start ${command[0]}: ${err instanceof Error ? err.message : err}` });
      return;
    }
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const keep = (d: string) => {
      out += d;
      if (out.length <= MAX_OUTPUT * 4) return;
      out = out.slice(-MAX_OUTPUT * 4);
      cut = true;
    };
    // decoded as one stream, so a character split across two chunks stays whole
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', keep);
    child.stderr!.on('data', keep);
    child.on('error', (err) => finish({ command: shown, status: 'error', output: `cannot start ${command[0]}: ${err.message}` }));
    child.on('close', (code) => {
      // a server or watcher the test left running in its process group goes too (on Windows the helper in
      // contain.ts stops it)
      if (process.platform !== 'win32') stopTree(child);
      if (stopped) return finish({ command: shown, status: stopped === 'cancelled' ? 'cancelled' : 'error', output: `${out}\n${stopped}` });
      const notStarted = couldNotStart(code, out, start.mark);
      if (notStarted) return finish({ command: shown, status: 'error', output: `cannot start ${command[0]}: ${notStarted}` });
      finish({ command: shown, status: code === 0 ? 'passed' : 'failed', exitCode: code ?? undefined, output: out });
    });
  });
}

/** Seconds as both the summary and get_results show them: whole seconds, at least 1. */
export function testSeconds(ms: number): number {
  return Math.max(1, Math.round(ms / 1000));
}

/**
 * The warning for settings and hooks of the repository that changed while a job ran, which comes before everything
 * else, or undefined. It is not said to be the worker's doing: the user or any program can have changed them.
 */
export function settingsWarning(shared: string[] | undefined): string | undefined {
  const names = shared?.filter((name) => isSetting(name) && isRisky(name)) ?? [];
  if (!names.length) return undefined;
  return `WARNING: git settings or hooks of the user's repository changed while the job ran: ${sayNames(names, 10)}. They can make git run a program as the user, so open these files in an editor before any git command is used in the repository, and take out what the user did not put there. omnitrix looks at the settings before each of its git commands and starts no program that they name; it can only miss one that is written in the very moment such a command starts. If the user made the change, \`omnitrix git-settings\` in the repository lists the settings, and \`omnitrix git-settings --allow\` after that lets omnitrix use them again${names.some((name) => name.startsWith(CHECKOUT)) ? '. And use no git command in the checkout of the job, where git would follow the settings and hooks of another folder; the branch of the job is in the repository itself' : ''}`;
}

/** One line for the settings that changed and name no program, or undefined. */
export function settingsNote(shared: string[] | undefined): string | undefined {
  const names = shared?.filter((name) => isSetting(name) && !isRisky(name)) ?? [];
  return names.length ? `git settings that name no program changed while the job ran (${sayNames(names)})` : undefined;
}

/** One line as long as omnitrix leaves out settings of a repository, or undefined. */
export function heldNote(repo: string | undefined): string | undefined {
  if (!repo || networkPath(repo)) return undefined;
  let held: ReturnType<typeof heldSettings>;
  try {
    const common = sharedFolder(repo);
    held = common ? heldSettings(common) : undefined;
  } catch {
    // a note is not worth a failed answer
  }
  if (!held) return undefined;
  const n = Object.keys(held.keys).length + held.modules.length;
  return `omnitrix still leaves out ${n} git setting${n === 1 ? '' : 's'} of this repository that changed while a job ran${held.restored ? ' (the list of them was changed without --allow, and omnitrix put it back)' : ''}; \`omnitrix git-settings\` in the repository shows ${n === 1 ? 'it' : 'them'}, and with --allow omnitrix uses ${n === 1 ? 'it' : 'them'} again`;
}

/** One line that names every repository with settings that omnitrix leaves out, or undefined. */
export function heldEverywhere(): string | undefined {
  const repos = allHeld().map(([folder]) => folder.replace(/[\\/]\.git$/, '')).filter((folder) => !networkPath(folder) && fs.existsSync(folder));
  return repos.length ? `omnitrix leaves out git settings that changed while a job ran in ${sayNames(repos)}; \`omnitrix git-settings\` in that folder shows them, and with --allow omnitrix uses them again` : undefined;
}

/** The note for the other things in the shared git folder, or undefined. */
export function sharedNote(shared: string[] | undefined): string | undefined {
  const names = shared?.filter((name) => !isSetting(name)) ?? [];
  // not said to be the worker's doing: the user, another job or any program can have written there meanwhile
  return names.length ? `${sayNames(names)} changed in the git folder of the repository while the job ran; git can now show, ignore or leave out something there, so look at it before you trust a diff or merge (omnitrix itself passes over replacements and grafts; git replace -d <id> removes a replacement)` : undefined;
}

/** One line for Claude and the dashboard, such as "changed 2 files, all named in the task; tests passed (npm test, 4 s)".
 * `lost` says that the list of changed files was damaged in the job's record, `warned` that the reader has the warning
 * about settings already. */
export function verifySummary(v: JobVerify, lost = false, warned = false): string {
  const n = v.files.length;
  const parts = [lost ? 'the changed files are not known' : n ? `changed ${n} file${n === 1 ? '' : 's'}` : 'changed no files'];
  if (v.outside) parts[0] += v.outside.length ? `; ${v.outside.length} not named in the task: ${v.outside.slice(0, 5).map(sayName).join(', ')}${v.outside.length > 5 ? ', ...' : ''}` : n ? ', all named in the task' : '';
  if (v.signIn === 'found') parts.push('the changed files hold a value from a sign-in file: do not merge or push the branch');
  if (v.signIn === 'not_checked') parts.push('omnitrix could not look for sign-in values in all changed files');
  const locks = v.lockfiles ?? [];
  for (const lock of locks.slice(0, 5)) parts.push(describeLock(lock));
  if (locks.length > 5) parts.push(`${locks.length - 5} more lockfiles changed`);
  // the branch's commit could not be read then, and changedSinceCheck has nothing to compare with
  if (n && !v.commit) parts.push('omnitrix has no record of which commit it checked, so commits or edits made since are not reported; compare the branch yourself before merging');
  if (v.inside?.length) parts.push(`the worker changed or committed something inside ${sayNames(v.inside)}, which is not in the job's commit: it is only there, and omnitrix apply does not bring it`);
  const note = sharedNote(v.shared);
  if (note) parts.push(note);
  const quiet = settingsNote(v.shared);
  if (quiet) parts.push(quiet);
  const t = v.test;
  if (t) {
    const took = t.durationMs !== undefined ? `, ${testSeconds(t.durationMs)} s` : '';
    const why = t.exitCode === undefined ? 'stopped by a signal' : `exit code ${t.exitCode}`;
    parts.push(
      t.status === 'running' ? `tests running (${t.command})`
        : t.status === 'passed' ? `tests passed (${t.command}${took})`
        : t.status === 'failed' ? `tests failed (${why}, ${t.command}${took})${t.before ? `; ${describeBefore(t.before)}` : ''}`
        : t.status === 'interrupted' ? `tests interrupted (${t.command})`
        : t.status === 'cancelled' ? `tests cancelled (${t.command})`
        : `tests could not run (${t.command})`,
    );
  }
  const warning = warned ? undefined : settingsWarning(v.shared);
  return (warning ? `${warning}. ` : '') + parts.join('; ');
}
