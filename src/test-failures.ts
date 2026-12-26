// Reads and compares failed tests: which tests failed, whether the same ones failed before the job, and how to say it.
import { sayNames } from './store.js';
import type { JobVerify, TestBefore } from './types.js';

type Test = NonNullable<JobVerify['test']>;
/** A test's result with the names of the failing tests, when the output gives them for certain. They are not saved with the job. */
export type TestRun = Test & { failing?: string[]; signIn?: string[] | 'not_checked' };

const MAX_NEW = 20;

/** Whether the failure after the job is the one from before: by the names of the failing tests, or by the exit code alone. */
export function compare(before: TestRun, after: TestRun): Pick<TestBefore, 'same' | 'by' | 'newFailures' | 'newCount'> {
  if (before.failing && after.failing) {
    const old = new Set(before.failing);
    const fresh = after.failing.filter((name) => !old.has(name));
    return { by: 'tests', same: !fresh.length, ...(fresh.length ? { newFailures: fresh.slice(0, MAX_NEW), newCount: fresh.length } : {}) };
  }
  // stopped by a signal, a test says nothing about why
  return { by: 'exit_code', same: before.exitCode !== undefined && before.exitCode === after.exitCode };
}

/** Whether a test failed only as it did before the job, which is no fault of the worker. */
export function failedBefore(test: Test | undefined): boolean {
  return test?.status === 'failed' && test.before?.status === 'failed' && !!test.before.same;
}

/** Whether a failed test sends its task to a stronger model: not when it failed before too, nor when the user stopped the look at that. */
export function testEscalates(test: Test | undefined): boolean {
  return test?.status === 'failed' && !failedBefore(test) && !stoppedLooking(test);
}

/** Whether the run on the starting commit was stopped before it gave an answer. */
export function stoppedLooking(test: Test | undefined): boolean {
  return test?.before?.status === 'unknown' && (test.before.reason === 'cancelled' || test.before.reason === 'interrupted');
}

/** A test whose process is gone or was stopped. One that had already failed keeps that result. */
export function interruptedTest(test: Test, commit?: string): Test {
  if (!test.found) return { ...test, status: 'interrupted' };
  return { ...test.found, ...(test.at !== undefined ? { at: test.at } : {}), before: { ...(commit ? { commit } : {}), status: 'unknown', reason: 'interrupted' } };
}

/** What the run on the starting commit showed, as the end of a sentence about the failed test. */
export function describeBefore(before: TestBefore): string {
  if (before.status === 'passed') return 'the same command passed on the commit the job started from';
  if (before.status === 'unknown') return `whether it failed before the job is not known (${before.reason ?? 'no reason given'})`;
  if (before.newFailures?.length) return `it failed before the job too, but these tests fail only now: ${sayNames(before.newFailures)}${(before.newCount ?? 0) > before.newFailures.length ? ' (the list is cut)' : ''}`;
  if (before.by === 'tests') return 'it failed before the job too, and no other test fails now';
  if (before.same) return 'it failed before the job too, with the same exit code; whether the same tests fail could not be read from the output';
  return `it failed before the job too, but ${before.exitCode === undefined ? 'was stopped by a signal then' : `with exit code ${before.exitCode} then`}`;
}

/**
 * The names of the tests that failed, or undefined when the output does not give them for certain. A list counts only
 * when the program's own total agrees with it, so output that was cut or that holds two runs gives none.
 */
export function failingTests(output: string): string[] | undefined {
  const lines = output.split(/\r?\n/);
  const found = vitestFailures(lines) ?? pytestFailures(lines);
  if (!found) return undefined;
  const names = [...new Set(found.names)];
  return names.length > 0 && names.length === found.total ? names : undefined;
}

function vitestFailures(lines: string[]): { names: string[]; total: number } | undefined {
  // one heading for files that could not be loaded and one for tests, each with its number
  const heads = lines.flatMap((l) => /^⎯+ Failed (Suites|Tests) (\d+) ⎯+$/.exec(l.trim())?.slice(1) ?? []);
  if (!heads.length) return undefined;
  const kinds = heads.filter((_, n) => n % 2 === 0);
  // two runs, or a fault outside the tests, which makes the run fail as well and has no name
  if (new Set(kinds).size !== kinds.length || lines.some((l) => /^⎯+ Unhandled (Errors?|Rejections?)\b/.test(l.trim()))) return undefined;
  return {
    names: lines.flatMap((l) => /^ ?FAIL  (\S.*)$/.exec(l)?.[1]?.trim() ?? []),
    total: heads.filter((_, n) => n % 2 === 1).reduce((sum, n) => sum + Number(n), 0),
  };
}

function pytestFailures(lines: string[]): { names: string[]; total: number } | undefined {
  // "=== 2 failed, 5 passed, 1 error in 0.31s ===", without the signs under -q
  const ends = lines.filter((l) => /^(=+ )?\d+ (failed|passed|errors?|skipped|deselected|xfailed|xpassed|warnings?)\b.* in [\d.]+s\b/.test(l));
  if (ends.length !== 1) return undefined;
  const count = (what: RegExp) => Number(what.exec(ends[0]!)?.[1] ?? 0);
  return {
    // "FAILED tests/test_a.py::test_b - assert 1 == 2"
    names: lines.flatMap((l) => /^(?:FAILED|ERROR) (\S+\.py(?:::.*?)?)(?: - .*)?$/.exec(l)?.[1] ?? []),
    total: count(/(\d+) failed\b/) + count(/(\d+) errors?\b/),
  };
}
