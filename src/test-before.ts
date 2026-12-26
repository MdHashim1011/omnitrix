// After a job's test failed: did the same command fail before the worker changed anything? The command runs once on the
// commit the job started from, in a clean checkout of its own, and the two failures are compared as far as they can be.
import fs from 'node:fs';
import path from 'node:path';
import { sayName, sayNames } from './store.js';
import { gitBefore, gitChanges } from './git-before.js';
import { compare, type TestRun } from './test-failures.js';
import type { TestBefore } from './types.js';
import { runTest } from './verify.js';
import { createScratch, filledSubmodules, gitDirOf, removeScratch, untrackedEntries } from './worktree.js';

/** How long a run on a starting commit answers for other jobs. Short, since a test can also fail for want of a server or a network. */
const REUSE_MS = 10 * 60_000;

/** What a run on the starting commit gave: the test's result, and what the checkout then held that git does not track. */
type StartRun = { test: TestRun; at: number; others: string[] };

export interface BeforeAsk {
  jobId: string;
  repo: string;
  /** the commit the job started from, as an object id */
  commit: string;
  command: string[];
  limitMs: number;
  /** without downloads through Git LFS, as in the checkout that a rebase makes */
  rebased: boolean;
  /** the job's own failed test, when it began, and where it ran */
  test: TestRun;
  began: number;
  dir: string;
  gitDir: string | undefined;
  signal: AbortSignal;
  /** gets the names of what changed in the shared git folder while the test ran on the starting commit */
  changed: (names: string[]) => void;
  /** gets the accounts whose sign-in values that run printed */
  signIn: (found: TestRun['signIn']) => void;
}

export class TestsBefore {
  private readonly done = new Map<string, StartRun>();
  private readonly going = new Map<string, Promise<unknown>>();

  /** Never throws: what cannot be found out is said in the answer. */
  async check(ask: BeforeAsk): Promise<TestBefore> {
    const unknown = (reason: string): TestBefore => ({ commit: ask.commit, status: 'unknown', reason });
    try {
      const { run, reused } = await this.run(ask);
      ask.signIn(run?.test.signIn);
      if (ask.signal.aborted || !run) return unknown('cancelled');
      const { test } = run;
      if (test.status !== 'passed' && test.status !== 'failed') return unknown((test.durationMs ?? 0) >= ask.limitMs ? `it did not end there within ${Math.round(ask.limitMs / 1000)} s` : lastLine(test.output));
      const facts = { commit: ask.commit, at: run.at, durationMs: test.durationMs, ...(reused ? { reused } : {}) };
      if (test.status === 'passed') return { ...facts, status: 'passed' };
      const missing = this.missing(ask, run);
      if (missing.length) return unknown(`it failed there too, but that checkout lacks files that the worker left in its own and git ignores, such as installed packages: ${sayNames(missing)}`);
      return { ...facts, status: 'failed', exitCode: test.exitCode, output: test.output, ...compare(test, ask.test) };
    } catch (err) {
      return unknown(ask.signal.aborted ? 'cancelled' : err instanceof Error ? err.message : String(err));
    }
  }

  /** The run for this commit and command. Jobs that ask at the same time take turns, so that the later ones use the answer of the first. */
  private async run(ask: BeforeAsk): Promise<{ run?: StartRun; reused?: boolean }> {
    const key = JSON.stringify([path.resolve(ask.repo), ask.commit, ask.command, ask.limitMs, ask.rebased]);
    for (;;) {
      if (ask.signal.aborted) return {};
      const known = this.done.get(key);
      // a clock set back makes no old answer young
      if (known && Math.abs(Date.now() - known.at) < REUSE_MS) return { run: known, reused: true };
      const other = this.going.get(key);
      if (!other) break;
      await Promise.race([other, aborted(ask.signal)]);
    }
    const mine = this.start(ask);
    const settled = mine.catch(() => undefined);
    this.going.set(key, settled);
    try {
      const run = await mine;
      for (const [k, r] of this.done) if (Math.abs(Date.now() - r.at) >= REUSE_MS) this.done.delete(k);
      if (run.test.status === 'passed' || run.test.status === 'failed') this.done.set(key, run);
      return { run };
    } finally {
      this.going.delete(key);
    }
  }

  private async start(ask: BeforeAsk): Promise<StartRun> {
    // the name of a read-only copy, which `omnitrix clean` removes when a crash leaves one
    const copy = createScratch(ask.repo, ask.jobId, undefined, ask.commit, ask.rebased);
    try {
      // read before the test's code can change it
      const gitDir = copy.gitDir ?? gitDirOf(copy.path);
      const before = gitBefore(gitDir);
      let test: TestRun;
      try {
        test = await runTest(ask.command, copy.path, ask.limitMs, ask.signal);
      } finally {
        // this checkout has a git folder of its own that the test can point elsewhere, so git is asked nothing before
        ask.changed(gitChanges(before));
        before.stop();
      }
      return { test, at: Date.now(), others: test.status === 'failed' ? extras(copy.path, gitDir) : [] };
    } finally {
      try {
        // the test may have installed packages: tens of thousands of files, whose removal must not hold up this process
        await fs.promises.rm(copy.path, { recursive: true, force: true, maxRetries: 3 });
        removeScratch(copy.root, copy.path);
      } catch {
        // `omnitrix clean` removes what is left in the worktrees folder
      }
    }
  }

  /**
   * What the worker left in its checkout and the clean one did not have, such as packages it installed. With any of
   * it, a failure in the clean checkout may only show that it was missing there.
   */
  private missing(ask: BeforeAsk, run: StartRun): string[] {
    if (!ask.gitDir) throw new Error("the job's record does not name the git folder of its checkout");
    const there = new Set(run.others);
    const has = (entry: string) => {
      const parts = entry.replace(/\/$/, '').split('/');
      return there.has(entry) || parts.some((_, n) => there.has(`${parts.slice(0, n + 1).join('/')}/`));
    };
    return extras(ask.dir, ask.gitDir).filter((entry) => {
      if (has(entry) || CACHES.test(entry)) return false;
      const made = fs.lstatSync(path.join(ask.dir, entry), { throwIfNoEntry: false });
      // made by the test itself otherwise
      return !!made && made.birthtimeMs < ask.began;
    });
  }
}

/** What a checkout holds besides the files of its commit: files git does not track, and submodules somebody fetched. */
const extras = (dir: string, gitDir: string) => [...untrackedEntries(dir, gitDir), ...filledSubmodules(dir, gitDir)];

/** Leftovers of a test run that no later run needs. */
const CACHES = /(^|\/)(__pycache__|\.pytest_cache)\/?$/;

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

const lastLine = (output = '') => sayName(output.trim().split(/\r?\n/).at(-1)?.slice(0, 200) || 'the test could not run there');
