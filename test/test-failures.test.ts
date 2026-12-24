import { describe, expect, it } from 'vitest';
import { compare, describeBefore, failedBefore, failingTests, interruptedTest, testEscalates, type TestRun } from '../src/test-failures.js';
import type { TestBefore } from '../src/types.js';

const bar = '⎯'.repeat(7);
const vitest = (names: string[], total = names.length) => ['', `${bar} Failed Tests ${total} ${bar}`, '', ...names.flatMap((n) => [` FAIL  ${n}`, 'AssertionError: expected 1 to be 2']), '', '      Tests  1 passed'].join('\n');
const pytest = (names: string[], end: string) => ['=== short test summary info ===', ...names.map((n) => `${n} - assert 1 == 2`), end].join('\n');
const failed = (over: Partial<TestRun> = {}): TestRun => ({ command: 't', status: 'failed', exitCode: 1, ...over });

describe('the names of failing tests', () => {
  it('are read from vitest, with files that could not be loaded', () => {
    expect(failingTests(vitest(['test/a.test.ts > one', 'test/a.test.ts > two']))).toEqual(['test/a.test.ts > one', 'test/a.test.ts > two']);
    const suites = [`${bar} Failed Suites 1 ${bar}`, ' FAIL  test/b.test.ts [ test/b.test.ts ]'].join('\n');
    expect(failingTests(suites + vitest(['test/a.test.ts > one']))).toEqual(['test/b.test.ts [ test/b.test.ts ]', 'test/a.test.ts > one']);
  });

  it('are read from what vitest really prints', () => {
    // the headings and names of a run of vitest 4 with a project name, shortened between them
    const real = [
      '⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯', '', ' FAIL  |alone| test/t.test.ts [ test/t.test.ts ]', "Error: Cannot find module './nope.js'", '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/3]⎯', '', '',
      '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯', '', ' FAIL  |alone| test/s.test.ts > group > one - x', 'AssertionError: expected 1 to be 2 // Object.is equality', '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/3]⎯', '',
      ' FAIL  |alone| test/s.test.ts > n 1', '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[3/3]⎯', '', ' Test Files  2 failed (2)', '      Tests  2 failed | 1 passed (3)',
    ].join('\n');
    expect(failingTests(real)).toEqual(['|alone| test/t.test.ts [ test/t.test.ts ]', '|alone| test/s.test.ts > group > one - x', '|alone| test/s.test.ts > n 1']);
  });

  it('are read from pytest', () => {
    const names = ['FAILED tests/test_a.py::test_one', 'FAILED tests/test_a.py::test_two[a b]', 'ERROR tests/test_b.py'];
    expect(failingTests(pytest(names, '=== 2 failed, 5 passed, 1 error in 0.31s ==='))).toEqual(['tests/test_a.py::test_one', 'tests/test_a.py::test_two[a b]', 'tests/test_b.py']);
    expect(failingTests(pytest(names.slice(0, 1), '1 failed, 5 passed in 0.31s'))).toEqual(['tests/test_a.py::test_one']);
  });

  it('are not taken from output that does not give them for certain', () => {
    // the start was cut off
    expect(failingTests(vitest(['test/a.test.ts > one'], 2))).toBeUndefined();
    // two tests of one name
    expect(failingTests(vitest(['test/a.test.ts > one', 'test/a.test.ts > one']))).toBeUndefined();
    // two runs in one output
    expect(failingTests(vitest(['a > one']) + vitest(['b > one']))).toBeUndefined();
    expect(failingTests(pytest(['FAILED a.py::x'], '1 failed in 0.1s') + '\n' + '2 passed in 0.2s')).toBeUndefined();
    // a fault outside every test fails the run too
    expect(failingTests(`${vitest(['a > one'])}\n${bar} Unhandled Errors ${bar}`)).toBeUndefined();
    expect(failingTests('npm error code ELIFECYCLE')).toBeUndefined();
    expect(failingTests('5 passed in 0.1s')).toBeUndefined();
  });
});

describe('the failure before and after the job', () => {
  it('is the same when no failing test is new, whatever the exit code', () => {
    expect(compare(failed({ exitCode: 2, failing: ['a', 'b'] }), failed({ failing: ['a'] }))).toEqual({ by: 'tests', same: true });
  });

  it('is another one when a failing test is new, and the list is kept short', () => {
    expect(compare(failed({ failing: ['a'] }), failed({ failing: ['a', 'b'] }))).toEqual({ by: 'tests', same: false, newFailures: ['b'], newCount: 1 });
    const many = compare(failed({ failing: ['a'] }), failed({ failing: Array.from({ length: 30 }, (_, n) => `t${n}`) }));
    expect(many.newFailures).toHaveLength(20);
    expect(many.newCount).toBe(30);
  });

  it('is told by the exit code alone when one of the lists is missing', () => {
    expect(compare(failed({ failing: ['a'] }), failed())).toEqual({ by: 'exit_code', same: true });
    expect(compare(failed({ exitCode: 2 }), failed())).toEqual({ by: 'exit_code', same: false });
    // both stopped by a signal
    expect(compare(failed({ exitCode: undefined }), failed({ exitCode: undefined })).same).toBe(false);
  });

  it('excuses the worker only when it is the same', () => {
    const before = (b: TestBefore) => failed({ before: b });
    expect(failedBefore(before({ status: 'failed', same: true }))).toBe(true);
    expect(testEscalates(before({ status: 'failed', same: true }))).toBe(false);
    for (const b of [{ status: 'failed', same: false }, { status: 'passed' }, { status: 'unknown', reason: 'git failed' }] as TestBefore[]) {
      expect(failedBefore(before(b))).toBe(false);
      expect(testEscalates(before(b))).toBe(true);
    }
    expect(testEscalates(failed())).toBe(true);
    expect(testEscalates({ command: 't', status: 'error' })).toBe(false);
    // somebody stopped it, so nothing more is started
    expect(testEscalates(before({ status: 'unknown', reason: 'cancelled' }))).toBe(false);
  });

  it('is said plainly', () => {
    expect(describeBefore({ status: 'passed' })).toBe('the same command passed on the commit the job started from');
    expect(describeBefore({ status: 'failed', by: 'exit_code', same: true })).toMatch(/with the same exit code; whether the same tests fail could not be read/);
    expect(describeBefore({ status: 'failed', by: 'exit_code', same: false, exitCode: 2 })).toBe('it failed before the job too, but with exit code 2 then');
    expect(describeBefore({ status: 'failed', by: 'tests', same: false, newFailures: ['b'], newCount: 1 })).toBe('it failed before the job too, but these tests fail only now: b');
    expect(describeBefore({ status: 'unknown', reason: 'cancelled' })).toBe('whether it failed before the job is not known (cancelled)');
  });

  it('keeps a failure that was already found when the process goes', () => {
    expect(interruptedTest({ command: 't', status: 'running' })).toEqual({ command: 't', status: 'interrupted' });
    expect(interruptedTest({ command: 't', status: 'running', runner: 'x', at: 5, found: failed() })).toEqual({ ...failed(), at: 5, before: { status: 'unknown', reason: 'interrupted' } });
  });
});
