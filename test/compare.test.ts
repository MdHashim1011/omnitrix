import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain JavaScript, which the package does not contain
import * as lib from '../bench/compare/lib.mjs';
// @ts-expect-error the same
import * as tasks from '../bench/compare/tasks.mjs';
// @ts-expect-error the same
import * as faults from '../bench/compare/tasks/faults.mjs';
// @ts-expect-error the same
import { project } from '../bench/compare/tasks/many-files/project.mjs';
// @ts-expect-error the same
import { LARGE, LARGE_FILES, placesOf, workOut } from '../bench/compare/tasks/large.mjs';
// @ts-expect-error the same
import { CODE, MANUAL } from '../bench/compare/tasks/questions.mjs';
import { account, mockProvider, tempHome, writeConfig } from './helpers.js';

vi.setConfig({ testTimeout: 180_000 });

const folder = path.resolve('bench/compare');
// continuous integration fetches only the newest commit, so there the pinned texts are missing
const whole = spawnSync('git', ['cat-file', '-e', `${tasks.PINNED}^{commit}`]).status === 0;
const temp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `omnitrix-${name}-`));

const row = (over: object = {}) => ({ task: 't', way: 'alone', round: 1, outcome: 'done', score: 1, good: true, spent: 100, cold: 100, minutes: 1, ...over });
const line = (id: string, usage: number[], over: object = {}, content: unknown[] = []) =>
  JSON.stringify({ type: 'assistant', timestamp: '2026-12-25T10:00:00Z', message: { id, model: 'm', content, usage: { input_tokens: usage[0], cache_creation_input_tokens: usage[1], cache_read_input_tokens: usage[2], output_tokens: usage[3] } }, ...over });

describe('the tokens of a session', () => {
  it('weights each kind of token', () => {
    expect(lib.weighted({ input: 1000, cacheWrite: 0, cacheRead: 0, output: 0 })).toBe(1000);
    expect(lib.weighted({ input: 0, cacheWrite: 1000, cacheRead: 0, output: 0 })).toBe(1250);
    expect(lib.weighted({ input: 0, cacheWrite: 0, cacheRead: 1000, output: 0 })).toBe(100);
    expect(lib.weighted({ input: 0, cacheWrite: 0, cacheRead: 0, output: 1000 })).toBe(5000);
  });

  it('counts a reply once with its largest figures, over all files of the session', () => {
    const main = [line('a', [5, 100, 0, 1]), line('a', [5, 100, 0, 40]), line('b', [1, 0, 200, 7]), 'half a li', JSON.stringify({ type: 'user', message: { usage: { input_tokens: 999 } } })].join('\n');
    const sub = [line('a', [5, 100, 0, 30]), line('c', [2, 30, 0, 3])].join('\n');
    const m = lib.readUsage([{ main: true, text: main }, { main: false, text: sub }]);
    expect(m.usage).toEqual({ input: 8, cacheWrite: 130, cacheRead: 200, output: 50 });
    expect(m).toMatchObject({ requests: 3, unreadable: 1, models: { m: 3 } });
  });

  it('leaves out the lines that Claude Code writes itself, and counts each tool call once', () => {
    const text = [
      line('a', [1, 0, 0, 1], {}, [{ type: 'tool_use', id: 't1', name: 'Read' }]),
      line('a', [1, 0, 0, 1], {}, [{ type: 'tool_use', id: 't1', name: 'Read' }, { type: 'tool_use', id: 't2', name: 'Read' }]),
      JSON.stringify({ type: 'assistant', message: { id: 'x', model: '<synthetic>', usage: { input_tokens: 50 } } }),
      line('n', [-5, NaN, 0, 2]),
    ].join('\n');
    const m = lib.readUsage([{ main: true, text }]);
    expect(m.tools).toEqual({ Read: 2 });
    expect(m.usage).toEqual({ input: 1, cacheWrite: 0, cacheRead: 0, output: 3 });
  });

  it('puts a session that found a warm cache on the same footing as one that did not', () => {
    const cold = lib.readUsage([{ main: true, text: line('a', [0, 40_000, 0, 10]) }]);
    const warm = lib.readUsage([
      { main: false, text: line('s', [0, 0, 7, 0], { timestamp: '2026-12-25T09:00:00Z' }) },
      { main: true, text: [line('b', [0, 0, 41_000, 10], { timestamp: '2026-12-25T10:05:00Z' }), line('a', [0, 0, 40_000, 10])].join('\n') },
    ]);
    expect(warm.firstCacheRead).toBe(40_000);
    expect(lib.coldWeighted(cold.usage, cold.firstCacheRead)).toBe(50_050);
    expect(lib.coldWeighted({ input: 0, cacheWrite: 0, cacheRead: 40_000, output: 10 }, 40_000)).toBeCloseTo(50_050);
  });

  it("notices when the files hold less than Claude Code's own total", () => {
    const own = { a: { inputTokens: 100, outputTokens: 10 }, b: { inputTokens: 50 } };
    expect(lib.filesFallShort({ input: 180, cacheWrite: 0, cacheRead: 0, output: 0 }, own)).toBe(false);
    expect(lib.filesFallShort({ input: 179, cacheWrite: 0, cacheRead: 0, output: 0 }, own)).toBe(true);
    expect(lib.filesFallShort({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, undefined)).toBe(false);
  });
});

describe('the parts of the tokens of a run', () => {
  it('splits the weighted tokens by kind, and the parts add up to the whole', () => {
    const usage = { input: 10, cacheWrite: 1000, cacheRead: 5000, output: 200 };
    expect(lib.weightedParts(usage)).toEqual({ input: 10, cacheWrite: 1250, cacheRead: 500, output: 1000 });
    expect(Object.values<number>(lib.weightedParts(usage)).reduce((a, b) => a + b)).toBe(lib.weighted(usage));
  });

  it('lists every run with its parts and its number of requests, and shows what is not known', () => {
    const text = lib.partsTable([row({ usage: { input: 10, cacheWrite: 1000, cacheRead: 5000, output: 200 }, requests: 4 }), row({ round: 2, spent: undefined, usage: lib.emptyUsage(), requests: 0 })]);
    expect(text).toContain('| t | alone | 1 | 4 | 10 | 1250 | 500 | 1000 |');
    expect(text).toContain('| t | alone | 2 | - | - | - | - | - |');
  });
});

describe('order, budget and going on', () => {
  it('runs every task and way once per round, in a random order that the seed repeats', () => {
    const plan = lib.schedule(['a', 'b', 'c'], ['x', 'y'], 3, 7);
    expect(plan).toHaveLength(18);
    for (const round of [1, 2, 3]) expect(new Set(plan.slice((round - 1) * 6, round * 6).map(lib.place)).size).toBe(6);
    expect(plan.slice(0, 6).every((p: any) => p.round === 1)).toBe(true);
    expect(lib.schedule(['a', 'b', 'c'], ['x', 'y'], 3, 7)).toEqual(plan);
    expect(lib.schedule(['a', 'b', 'c'], ['x', 'y'], 5, 7).slice(0, 18)).toEqual(plan);
    expect(lib.schedule(['a', 'b', 'c'], ['x', 'y'], 3, 8)).not.toEqual(plan);
    // each of the six pairs comes first about equally often
    const first: Record<string, number> = {};
    for (let seed = 0; seed < 600; seed++) {
      const p = lib.place(lib.schedule(['a', 'b', 'c'], ['x', 'y'], 1, seed)[0]);
      first[p] = (first[p] ?? 0) + 1;
    }
    expect(Object.keys(first)).toHaveLength(6);
    expect(Math.min(...Object.values(first))).toBeGreaterThan(60);
  });

  it('repeats a run that was broken off, and never one that failed', () => {
    const plan = lib.schedule(['t'], ['alone'], 5, 1);
    const results = [row({ round: 1 }), row({ round: 2, outcome: 'failed' }), row({ round: 3, outcome: 'limit' }), row({ round: 4, outcome: 'timeout' }), row({ round: 5, outcome: 'interrupted' })];
    expect(lib.remaining(plan, results).map((p: any) => p.round)).toEqual([3, 5]);
  });

  it('plans with the largest use seen, and counts every run against the budget', () => {
    const seen = [row({ spent: 80 }), row({ round: 2, spent: 120 }), row({ round: 3, spent: 900, outcome: 'interrupted' }), row({ way: 'omnitrix', spent: 500 }), row({ round: 4, spent: undefined })];
    expect(lib.expected({ task: 't', way: 'alone' }, seen, 50)).toBe(120);
    expect(lib.expected({ task: 'u', way: 'alone' }, seen, 50)).toBe(50);
    expect(lib.spentSoFar(seen, () => 33)).toBe(80 + 120 + 900 + 500 + 33);
    expect(lib.fitsBudget(60, 40, 100)).toBe(true);
    expect(lib.fitsBudget(61, 40, 100)).toBe(false);
  });

  it('tells the ends of a run apart', () => {
    const end = (over: object, r?: object) => lib.outcomeOf({ code: 0, out: r ? JSON.stringify(r) : '', err: '', late: false, ...over }).outcome;
    expect(end({}, { is_error: false, result: 'I found the usage limit in the code' })).toBe('done');
    expect(end({ code: 1 }, { is_error: false, result: 'x' })).toBe('failed');
    expect(end({ code: 1 }, { is_error: true, result: "You've hit your session limit · resets 3pm" })).toBe('limit');
    expect(end({ code: 1 }, { is_error: true, api_error_status: 429, result: '' })).toBe('limit');
    expect(end({ code: 1 }, { is_error: true, result: 'Not logged in · Please run /login' })).toBe('signed-out');
    expect(end({ code: 1 }, { is_error: true, result: 'overloaded' })).toBe('failed');
    expect(end({ code: 1, err: 'boom' })).toBe('failed');
    expect(end({ late: true }, { is_error: false })).toBe('timeout');
  });
});

describe('the table', () => {
  const rows = (alone: number[], pool: number[], over: object = {}) =>
    lib.summarise([...alone.map((cold, i) => row({ cold, round: i + 1 })), ...pool.map((cold, i) => row({ cold, way: 'omnitrix', round: i + 1, ...over }))], ['t'], ['alone', 'omnitrix']);

  it('gives the middle, the spread and the price of a good result, with failed runs in all of them', () => {
    const [r] = lib.summarise([
      row({ cold: 300 }), row({ cold: 100, round: 2, outcome: 'failed', score: 0, good: false }), row({ cold: 200, round: 3 }),
      row({ cold: 600, round: 4, score: 0.5, good: false }), row({ cold: 9999, round: 5, outcome: 'limit' }),
    ], ['t'], ['alone']);
    expect(r).toMatchObject({ runs: 4, failed: 1, repeated: 1, unknown: 0, median: 250, min: 100, max: 600, score: 0.625, scoreMin: 0, scoreMax: 1, good: 2, perGood: 600 });
    // the price of a good result is not guessed when the figures of a run are missing
    expect(lib.summarise([row(), row({ round: 2, cold: undefined })], ['t'], ['alone'])[0]).toMatchObject({ median: 100, unknown: 1, perGood: undefined });
    expect(lib.median([3, 1, 2])).toBe(2);
    expect(lib.median([])).toBeUndefined();
  });

  it('works out the saving from the medians and the worst and best that the spread allows', () => {
    const [alone, pool] = rows([200, 100, 400], [100, 80, 150]);
    expect(lib.saving(alone, pool)).toEqual({ median: 0.5, low: -0.5, high: 0.8 });
    expect(lib.reading(alone, pool)).toBe('not clear');
    expect(lib.reading(...rows([200, 210, 220], [100, 110, 199]))).toBe('uses less');
    expect(lib.reading(...rows([100, 110, 199], [200, 210, 220]))).toBe('uses more');
    expect(lib.reading(...rows([100, 110, 210], [200, 210, 220]))).toBe('not clear');
    expect(lib.reading(...rows([200, 210], [100, 110, 120]))).toBe('too few runs');
    expect(lib.reading(...rows([], [100, 110, 120]))).toBe('no figures');
  });

  it('names every run that failed, was broken off, lacks figures or did not use its way', () => {
    const text = lib.table([
      row(), row({ round: 2, outcome: 'timeout', score: 0, good: false }), row({ round: 3, outcome: 'interrupted' }),
      row({ way: 'omnitrix', cold: undefined, wayUsed: false, unsureJobs: 2, failedJobs: 3 }), row({ way: 'omnitrix', round: 2, gap: true }),
    ], ['t'], ['alone', 'omnitrix'], ['t']);
    for (const part of ['t, alone: 1 failed', 't, alone: 1 broken off', 't, omnitrix: 1 without readable', 't, omnitrix: 1 in which Claude did not use', 't, omnitrix: 2 omnitrix jobs', 't, omnitrix: 3 omnitrix jobs failed', 't, omnitrix: 1 in which the session files show']) expect(text).toContain(part);
    expect(text).toContain('**not decided**');
    expect(lib.table([row()], ['t'], ['alone'], ['t'])).toContain('No run failed');
  });
});

describe('the rule for the main promise', () => {
  const K = 1000;
  const decide = (alone: number[], pool: number[], over: object = {}, large = ['t']) =>
    lib.decide(lib.summarise([...alone.map((cold, i) => row({ cold: cold * K, round: i + 1 })), ...pool.map((cold, i) => row({ cold: cold * K, way: 'omnitrix', round: i + 1, ...over }))], ['t'], ['alone', 'omnitrix']), large);

  it('decides from the medians once there are five runs', () => {
    const alone = [200, 200, 200, 200, 200];
    expect(decide(alone, [150, 100, 150, 300, 150])).toMatchObject({ verdict: 'keep the promise', saving: { median: 0.25 } });
    expect(decide(alone, [151, 100, 151, 300, 151]).verdict).toBe('change the promise');
    expect(decide(alone, [100, 100, 100, 100, 100], { score: 0.95 }).verdict).toBe('keep the promise');
    expect(decide(alone, [100, 100, 100, 100, 100], { score: 0.94 })).toMatchObject({ verdict: 'change the promise', why: 'lower quality on t' });
  });

  it('decides from three or four runs only when all of them say the same', () => {
    expect(decide([200, 210, 220], [100, 120, 150]).verdict).toBe('keep the promise');
    expect(decide([200, 210, 220], [180, 200, 260]).verdict).toBe('change the promise');
    expect(decide([200, 210, 220], [100, 120, 151]).verdict).toBe('not decided');
    expect(decide([200, 210, 220], [140, 170, 180])).toMatchObject({ verdict: 'not decided', saving: { median: 1 - 170 / 210 } });
    expect(decide([200, 210, 220, 200], [100, 100, 100, 100], { score: 0.5 }).verdict).toBe('not decided');
    expect(decide([200, 210], [10, 10]).verdict).toBe('not decided');
  });

  it('decides nothing from small tasks, missing figures or a task without runs', () => {
    expect(decide([99, 99, 99, 99, 99], [10, 10, 10, 10, 10]).why).toContain('was not large');
    expect(decide([100, 100, 100, 100, 100], [10, 10, 10, 10, 10]).verdict).toBe('keep the promise');
    expect(decide([200, 200, 200], [10, 10, 10], {}, ['t', 'u']).verdict).toBe('not decided');
    expect(decide([200, 200, 200], [10, 10, 10], {}, []).verdict).toBe('not decided');
    const unknown = lib.summarise([...[1, 2, 3].map((round) => row({ cold: 200 * K, round })), ...[1, 2, 3, 4].map((round) => row({ way: 'omnitrix', round, cold: round === 4 ? undefined : 10 * K }))], ['t'], ['alone', 'omnitrix']);
    expect(lib.decide(unknown, ['t']).why).toContain('could not be read');
  });

  it('adds the large tasks up, so that the larger one weighs more', () => {
    const make = (task: string, way: string, k: number) => [1, 2, 3, 4, 5].map((round) => row({ task, way, round, cold: k * K }));
    const all = [...make('a', 'alone', 300), ...make('b', 'alone', 100), ...make('a', 'omnitrix', 200), ...make('b', 'omnitrix', 100)];
    expect(lib.decide(lib.summarise(all, ['a', 'b'], ['alone', 'omnitrix']), ['a', 'b'])).toMatchObject({ verdict: 'keep the promise', saving: { median: 0.25, low: 0.25, high: 0.25 } });
  });
});

describe('the rule for a round with read-large', () => {
  const K = 1000;
  const LIST = ['manual', 'code', 'large'];
  type Runs = [alone: number[], pool: number[], over?: object];
  const flat = (alone: number, pool: number, over: object = {}, n = 3): Runs => [Array(n).fill(alone), Array(n).fill(pool), over];
  const known = (cold: number) => (Number.isNaN(cold) ? undefined : cold * K);
  const each = (given: Record<string, Runs>) => {
    const results = Object.entries(given).flatMap(([task, [alone, pool, over]]) => [
      ...alone.map((cold, i) => row({ task, round: i + 1, cold: known(cold) })), ...pool.map((cold, i) => row({ task, way: 'omnitrix', round: i + 1, cold: known(cold), ...over })),
    ]);
    return lib.decideEach(lib.summarise(results, Object.keys(given), ['alone', 'omnitrix']), LIST, 'large');
  };
  const good = flat(200, 100);
  const unclear: Runs = [[105, 109, 101], [76, 75, 92]];

  it('keeps the promise when every task that counts meets the conditions', () => {
    const d = each({ manual: good, code: good, large: good });
    expect(d.verdict).toBe('keep the promise');
    for (const task of LIST) expect(d.why).toContain(`${task}: 50% less`);
    // exactly 25% and exactly 100,000 are enough, as before
    expect(each({ manual: good, code: flat(100, 75), large: flat(100, 75) }).verdict).toBe('keep the promise');
  });

  it('decides nothing while one task that counts is unclear', () => {
    const d = each({ manual: good, code: unclear, large: good });
    expect(d.verdict).toBe('not decided');
    expect(d.why).toContain('code: 28% less, the spread reaches both sides of 25%');
    // lower quality in fewer than five runs is unclear too, as before
    expect(each({ manual: good, code: flat(200, 100, { score: 0.9 }), large: good }).verdict).toBe('not decided');
  });

  it('changes the promise when one task that counts fails, however much the others save', () => {
    expect(each({ manual: good, code: flat(200, 160), large: flat(900, 100) })).toMatchObject({ verdict: 'change the promise' });
    expect(each({ manual: unclear, code: flat(200, 160), large: good }).verdict).toBe('change the promise');
    expect(each({ manual: good, code: good, large: flat(200, 160) }).verdict).toBe('change the promise');
    expect(each({ manual: flat(200, 100, {}, 5), code: flat(200, 100, { score: 0.9 }, 5), large: flat(200, 100, {}, 5) })).toMatchObject({ verdict: 'change the promise', why: expect.stringContaining('lower quality on code') });
  });

  it('leaves a small task out and names it with its figure', () => {
    const d = each({ manual: flat(88, 75), code: good, large: good });
    expect(d.verdict).toBe('keep the promise');
    expect(d.why).toContain('manual was not large: 15% less, not counted');
    expect(each({ manual: flat(80, 88), code: good, large: good }).why).toContain('manual was not large: 10% more, not counted');
  });

  it('decides nothing when read-large is small, whatever the others say', () => {
    for (const code of [good, flat(200, 160)]) {
      const d = each({ manual: good, code, large: flat(99, 10) });
      expect(d.verdict).toBe('not decided');
      expect(d.why).toContain('large was not large: 90% less, not counted');
    }
  });

  it('names the tasks that the round does not hold, and waits for those that it does', () => {
    const d = each({ large: good });
    expect(d.verdict).toBe('keep the promise');
    expect(d.why).toContain('manual was not run');
    expect(d.why).toContain('code was not run');
    // too few runs to say whether a task is large, so it cannot be left out either
    expect(each({ manual: flat(88, 75, {}, 2), code: good, large: good }).verdict).toBe('not decided');
    // the same when the tokens of one run could not be read, whatever the way
    expect(each({ manual: [[88, 88, 88, NaN], [75, 75, 75, 75]], code: good, large: good }).verdict).toBe('not decided');
    expect(each({ manual: [[88, 88, 88, 88], [75, 75, 75, NaN]], code: good, large: good }).verdict).toBe('not decided');
    expect(each({ manual: [[], []], code: good, large: good })).toMatchObject({ verdict: 'not decided', why: expect.stringContaining('manual: not every large task has figures') });
    expect(each({ manual: good, code: flat(200, 160), large: flat(200, 100, {}, 2) }).verdict).toBe('not decided');
  });
});

describe('the tasks and their keys', () => {
  it('scores answers by the key', () => {
    const q = [['', 5000], ['', 0.4], ['', 1], ['', 3]];
    expect(tasks.scoreAnswers({ answers: { 1: '5,000', 2: 0.4, 3: null, 4: 2 } }, q)).toEqual({ score: 0.5, detail: 'wrong or missing: 3, 4' });
    expect(tasks.scoreAnswers({ answers: { 1: '', 2: ' ', 3: [1], 4: true } }, q).score).toBe(0);
    expect(tasks.scoreAnswers({ answers: { 1: ' ', 2: '0' } }, [['', 0], ['', 0]]).score).toBe(0.5);
    expect(tasks.scoreAnswers(undefined, q).score).toBe(0);
  });

  it('scores findings by place, once each, and only the first ten', () => {
    const key = [{ file: 'src/a.ts', line: 20 }, { file: 'src/a.ts', line: 40 }, { file: 'src/b.ts', line: 20 }];
    const score = (findings: unknown) => Math.round(tasks.scoreFindings({ findings }, key).score * 3);
    expect(score([{ file: 'a.ts', line: 24 }, { file: 'work\\src\\b.ts', line: '16' }])).toBe(2);
    expect(score([{ file: 'src/a.ts', line: 25 }, { file: 'src/c.ts', line: 20 }, { file: 'src/b.ts' }, null])).toBe(0);
    expect(tasks.scoreFindings({ findings: [{ file: 'a.ts', line: 30 }] }, [{ file: 'a.ts', line: 28 }, { file: 'a.ts', line: 32 }]).score).toBe(0.5);
    expect(score([...Array(10).fill({ file: 'src/a.ts', line: 1 }), { file: 'src/a.ts', line: 20 }])).toBe(0);
    expect(score('none')).toBe(0);
  });

  it('counts null as right only where the text gives no answer', () => {
    const q = [['', null], ['', null], ['', null], ['', null], ['', 7]];
    expect(tasks.scoreAnswers({ answers: { 1: null, 2: 0, 3: '', 5: null } }, q)).toEqual({ score: 0.2, detail: 'wrong or missing: 2, 3, 4, 5' });
  });

  it('judges a round without read-large as before, and one with it by all three reading tasks', () => {
    expect(tasks.deciding(['read-manual', 'read-code'])).toEqual({ large: ['read-manual', 'read-code'] });
    expect(tasks.deciding(['read-code'])).toEqual({ large: ['read-manual', 'read-code'] });
    expect(tasks.deciding(['read-large'])).toEqual({ large: ['read-manual', 'read-code', 'read-large'], needed: 'read-large' });
  });

  it.skipIf(!whole)('works out every answer of read-large from the pinned text', () => {
    expect(LARGE.length).toBeGreaterThanOrEqual(24);
    expect(LARGE.length).toBeLessThanOrEqual(30);
    for (const q of LARGE) expect(workOut(q, tasks.pinned), q.ask).toBe(q.answer);
    expect(LARGE.filter((q: any) => q.answer === null)).toHaveLength(4);
    expect(LARGE.filter((q: any) => q.from?.length > 1).length).toBeGreaterThanOrEqual(5);
    // a text that does hold an answer to a question without one is noticed
    const silent = LARGE.find((q: any) => q.answer === null);
    expect(() => workOut(silent, () => 'const DEFAULT_PORT = 1234;')).toThrow('may hold an answer');
  });

  it.skipIf(!whole)('gives read-large 300,000 to 400,000 characters, with answers in every part of them', () => {
    const files = tasks.TASKS['read-large'].files();
    expect(Object.keys(files)).toEqual(LARGE_FILES);
    const all = LARGE_FILES.map((f: string) => files[f]).join('');
    expect(all.length).toBeGreaterThan(300_000);
    expect(all.length).toBeLessThan(400_000);
    const before = (file: string) => LARGE_FILES.slice(0, LARGE_FILES.indexOf(file)).reduce((n: number, f: string) => n + files[f].length, 0);
    const tenths = new Set(LARGE.flatMap((q: any) => placesOf(q, tasks.pinned)).map((p: any) => Math.floor(((before(p.file) + p.at) / all.length) * 10)));
    expect(tenths.size).toBe(10);
    expect(all).not.toMatch(/\bsk-[A-Za-z0-9_-]{16,}|\bAIza[\w-]{30,}|\bgh[pousr]_\w{20,}|\bAKIA[A-Z0-9]{16}|-----BEGIN|[A-Za-z]:\\+Users\\|\/(home|Users)\/\w/);
    expect(all).not.toMatch(/[\w.+-]+@(gmail|outlook|hotmail|yahoo|icloud)\.\w+/i);
  });

  it.skipIf(!whole)('has one passage in the pinned text for every answer', () => {
    for (const [q, , proof] of MANUAL) expect(tasks.pinned('README.md'), q).toContain(proof);
    for (const [q, , file, proof] of CODE) expect(tasks.pinned(file).split(proof).length, q).toBe(2);
    for (const list of [MANUAL, CODE]) expect(list.filter((q: any) => typeof q[1] === 'number')).toHaveLength(20);
  });

  it.skipIf(!whole)('plants six faults in each review, far enough apart to tell them from one another', () => {
    for (const list of [faults.SEATS, faults.VERIFY]) {
      const { files, key } = tasks.plant(list);
      expect(key).toHaveLength(6);
      list.forEach((f: any, i: number) => expect(files[f.file].split('\n')[key[i].line - 1]).toContain(f.to));
      for (const a of key) for (const b of key) if (a !== b && a.file === b.file) expect(Math.abs(a.line - b.line)).toBeGreaterThan(2 * tasks.NEAR);
    }
  });

  it('passes a finished code task and fails an unfinished, a broken and an endless one', async () => {
    const run = async (task: string, files: Record<string, string>, ms?: number) => {
      const dir = temp('compare-test');
      const scratch = temp('compare-test');
      for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), text);
      }
      const r = await tasks.runHidden(task, dir, scratch, ms);
      for (const d of [dir, scratch]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
      return r;
    };
    const solution = fs.readFileSync(path.join(folder, 'tasks/scheduler/solution.mjs'), 'utf8');
    expect(await run('write-scheduler', { 'schedule.mjs': solution })).toEqual({ score: 1, detail: 'all 26 tests' });
    const wrong = await run('write-scheduler', { 'schedule.mjs': solution.replace('? a || b : a && b', '? a && b : a && b') });
    expect(wrong.score).toBeCloseTo(24 / 26);
    expect(wrong.detail).toContain('either day fits');
    expect((await run('write-scheduler', {})).score).toBe(0);
    expect((await run('write-scheduler', { 'schedule.mjs': 'console.log(\'SCORE {"passed":1,"total":1,"failed":[]}\'); process.exit(0);' })).score).toBe(0);
    expect((await run('write-scheduler', { 'schedule.mjs': 'for (;;);' }, 3000)).score).toBe(0);
    expect(await run('many-files', project('new'))).toEqual({ score: 1, detail: 'all 36 tests' });
    expect((await run('many-files', project('old'))).score).toBe(0);
    const files = project('new');
    files['src/cabins.mjs'] = files['src/cabins.mjs'].replace('.reverse()', '').replace('was not saved', 'not saved');
    files['src/batches.mjs'] = files['src/batches.mjs'].replace('.reverse()', '');
    expect((await run('many-files', files)).score).toBeCloseTo(34 / 36);
  });
});

describe.skipIf(!whole)('the whole script with stand-ins for claude and the pool', () => {
  let out: string;
  let claude: string;
  let control: string;
  beforeEach(() => {
    tempHome();
    out = temp('compare-out');
    claude = temp('compare-claude');
    control = path.join(claude, 'control.json');
  });
  const calls = () => (fs.existsSync(`${control}.calls`) ? fs.readFileSync(`${control}.calls`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const lines = () => fs.readFileSync(path.join(out, 'results.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const ends = () => lines().filter((l) => l.type === 'end');
  function start(args: string[], steps: object = {}) {
    fs.writeFileSync(control, JSON.stringify(steps));
    const child = spawn(process.execPath, [path.join(folder, 'compare.mjs'), ...args, '--out', out, '--claude', path.join(folder, 'stand-ins/fake-claude.mjs')], {
      env: { ...process.env, FAKE_CLAUDE: control, CLAUDE_CONFIG_DIR: claude, ANTHROPIC_API_KEY: 'not-a-key' }, windowsHide: true,
    });
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    return { child, ended: new Promise<{ code: number | null; text: string }>((resolve) => child.on('exit', (code) => setTimeout(() => resolve({ code, text }), 100))) };
  }
  const compare = (args: string[], steps?: object) => start(args, steps).ended;

  it('does a task of each kind in all three ways and measures Claude and the pool', async () => {
    const pool = await mockProvider(() => ({ json: { choices: [{ message: { content: 'Read.' } }], usage: { prompt_tokens: 900, completion_tokens: 100 } } }));
    process.env.COMPARE_TEST_KEY = 'test-key-for-the-stand-in';
    writeConfig([account({ id: 'pool', baseUrl: pool.url, apiKey: 'env:COMPARE_TEST_KEY' })]);
    try {
      const r = await compare(['run', '--tasks', 'read-code,write-scheduler,review-seats', '--runs', '1', '--budget', '9000000']);
      expect(r.text).toContain('All runs are done.');
      expect(ends()).toHaveLength(9);
      for (const e of ends()) expect(e, `${e.task} ${e.way}: ${e.detail} ${e.reason}`).toMatchObject({ outcome: 'done', score: 1, good: true, wayUsed: true, gap: false });
      const of = (way: string) => ends().filter((e) => e.way === way);
      // 10 input, 40,000 written, 500 out; then 10 input, 100 written, 40,000 read, 100 out
      expect(new Set(of('alone').map((e) => e.spent))).toEqual(new Set([10 + 50_000 + 2500 + 10 + 125 + 4000 + 500]));
      expect(new Set(of('subagents').map((e) => e.spent))).toEqual(new Set([57_145 + 10 + 125 + 4000 + 1000 + 10 + 25_000 + 1500]));
      expect(new Set(of('omnitrix').map((e) => e.spent))).toEqual(new Set([57_145 + 10 + 125 + 4000 + 1000]));
      expect(of('omnitrix').map((e) => [e.workerTokens, e.workerJobs, e.failedJobs, e.unsureJobs])).toEqual(Array(3).fill([1000, 1, 0, 0]));
      const report = fs.readFileSync(path.join(out, 'report.md'), 'utf8');
      expect(report).toContain('No run failed');
      expect(report).toContain('**not decided**');
    } finally {
      delete process.env.COMPARE_TEST_KEY;
      await pool.close();
    }
    // the same prompt for every way but for its last sentence, no key of the user, nothing left in the temp folder
    const all = calls();
    expect(new Set(all.map((c) => c.prompt.split('\n\n').slice(0, -1).join('\n\n'))).size).toBe(3);
    expect(all.every((c) => c.key === null && c.args.includes('WebSearch') && !fs.existsSync(c.cwd))).toBe(true);
    expect(all.filter((c) => c.args.includes('--plugin-dir'))).toHaveLength(3);
  });

  it('scores the other four tasks as well', async () => {
    await compare(['run', '--tasks', 'read-manual,read-large,many-files,review-verify', '--ways', 'alone', '--runs', '1', '--budget', '9000000']);
    expect(ends().map((e) => [e.task, e.score]).sort()).toEqual([['many-files', 1], ['read-large', 1], ['read-manual', 1], ['review-verify', 1]]);
    // two requests: 20 input, 40,100 written, 40,000 read and 600 out, each with its weight
    const report = fs.readFileSync(path.join(out, 'report.md'), 'utf8');
    expect(report).toContain('| read-large | alone | 1 | 2 | 20 | 50125 | 4000 | 3000 |');
  });

  it('judges a round with read-large by the later rule, and says so', async () => {
    const plan = { type: 'plan', tasks: ['read-manual', 'read-code', 'read-large'], ways: ['alone', 'omnitrix'], seed: 1, model: 'opus', timeout: 30 };
    const runs = (task: string, alone: number, pool: number) => ['alone', 'omnitrix'].flatMap((way) => [1, 2, 3].map((round) => ({ type: 'end', id: `${task}${way}${round}`, ...row({ task, way, round, spent: alone, cold: way === 'alone' ? alone : pool }) })));
    const report = async (list: object[]) => {
      fs.writeFileSync(path.join(out, 'results.jsonl'), `${list.map((l) => JSON.stringify(l)).join('\n')}\n`);
      return (await compare(['report'])).text;
    };
    const large = await report([plan, ...runs('read-manual', 88_000, 75_000), ...runs('read-code', 200_000, 100_000), ...runs('read-large', 200_000, 100_000)]);
    expect(large).toContain('**keep the promise**');
    expect(large).toContain('read-manual was not large: 15% less, not counted');
    expect(large).toContain('rule changed on 27 December 2026, after the first round and before the first run of read-large');
    expect(large).not.toContain('rule set before the first run');
    expect(await report([{ ...plan, tasks: ['read-large'] }, ...runs('read-large', 200_000, 100_000)])).toContain('read-code was not run');
    // the round of the two first tasks reads as it did before
    const first = await report([{ ...plan, tasks: ['read-manual', 'read-code'] }, ...runs('read-manual', 88_000, 75_000), ...runs('read-code', 200_000, 100_000)]);
    expect(first).toContain('Main promise (rule set before the first run): **not decided**. Reason: read-manual was not large');
  });

  const three = ['--tasks', 'read-manual', '--ways', 'alone', '--runs', '3'];
  const one = ['--tasks', 'read-manual', '--ways', 'alone', '--runs', '1', '--budget', '9000000'];

  it('starts nothing without a budget, and nothing at all for a plan', async () => {
    expect((await compare(['run', ...three])).code).toBe(1);
    expect((await compare(['plan', ...three])).text).toContain('3 runs, probably 0.66 million');
    expect((await compare(['plan', '--tasks', 'read-large', '--ways', 'alone,omnitrix', '--runs', '3'])).text).toContain('6 runs, probably 1.08 million');
    expect(calls()).toEqual([]);
    expect(fs.existsSync(path.join(out, 'results.jsonl'))).toBe(false);
  });

  it('stops before a run that would go over the budget, and goes on with a larger one', async () => {
    const steps = { all: { usage: [0, 80_000, 0, 0] } }; // 104,635 weighted tokens a run
    // the first run is planned with the estimate of 220,000, the later ones with what it used
    expect((await compare(['run', ...three, '--budget', '219999'], steps)).text).toContain('Stopped before the budget is used up');
    expect(ends()).toHaveLength(0);
    await compare(['run', ...three, '--budget', '220000'], steps);
    expect(ends().map((e) => e.spent)).toEqual([104_635, 104_635]);
    expect((await compare(['run', ...three, '--budget', '320000'], steps)).text).toContain('All runs are done.');
    expect(ends()).toHaveLength(3);
    expect((await compare(['run', ...three, '--seed', '2', '--budget', '900000'])).text).toContain('other settings');
  });

  it('keeps failed runs, stops at the limit and without a sign-in, and repeats only those', async () => {
    const steps = { steps: [{ work: false }, { end: 'limit' }, { end: 'signed-out' }, { end: 'crash' }, {}] };
    const run = ['run', ...three, '--budget', '9000000'];
    expect((await compare(run, steps)).text).toContain('after the reset');
    expect((await compare(run, steps)).text).toContain('not signed in');
    expect((await compare(run, steps)).text).toContain('All runs are done.');
    expect(ends().map((e) => [e.outcome, e.round, e.score])).toEqual([['done', 1, 0], ['limit', 2, 0], ['signed-out', 2, 0], ['failed', 2, 0], ['done', 3, 1]]);
    // what the broken runs used counts as well; a session without a request used nothing
    expect(ends().map((e) => e.spent)).toEqual([57_145, 52_510, 0, 52_510, 57_145]);
    const report = fs.readFileSync(path.join(out, 'report.md'), 'utf8');
    expect(report).toContain('read-manual, alone: 1 failed');
    expect(report).toContain('read-manual, alone: 2 broken off');
  });

  it('does not hold it against a way when claude did not start at all', async () => {
    const run = ['run', ...three, '--budget', '9000000'];
    expect((await compare(run, { steps: [{ end: 'no-start' }] })).text).toContain('without starting a session');
    expect(ends().map((e) => [e.outcome, e.spent])).toEqual([['not-started', 0]]);
    expect((await compare(run)).text).toContain('All runs are done.');
    expect(ends()).toHaveLength(4);
  });

  it('is not held up when another program has the number of the one that was cut off', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    const plan = { type: 'plan', tasks: ['read-manual'], ways: ['alone'], seed: 1, model: 'opus', timeout: 30 };
    const cut = { type: 'start', id, task: 'read-manual', way: 'alone', round: 1, at: Date.now(), pid: process.pid, folder: path.join(out, 'not-ours') };
    fs.mkdirSync(cut.folder);
    fs.writeFileSync(path.join(out, 'results.jsonl'), `${JSON.stringify(plan)}\n${JSON.stringify(cut)}\n`);
    expect((await compare(['run', ...one])).text).toContain('All runs are done.');
    expect(ends().map((e) => [e.outcome, e.spent])).toEqual([['interrupted', undefined], ['done', 57_145]]);
    // only folders that the script itself made are deleted
    expect(fs.existsSync(cut.folder)).toBe(true);
  });

  it('notes a run that was cut off with its tokens, and runs it again', async () => {
    const first = start(['run', ...one], { steps: [{ end: 'hang' }] });
    await vi.waitFor(() => expect(fs.readdirSync(path.join(claude, 'projects'))).toHaveLength(1), { timeout: 60_000 });
    const begun = lines().find((l) => l.type === 'start');
    // while the first one works, a second one keeps away
    expect((await compare(['run', ...one], { steps: [{ end: 'hang' }] })).text).toContain('is still working');
    first.child.kill('SIGKILL');
    await first.ended;
    const r = await compare(['run', ...one], { steps: [{ end: 'hang' }, {}] });
    expect(r.text).toContain('All runs are done.');
    expect(ends().map((e) => [e.id === begun.id, e.outcome, e.spent])).toEqual([[true, 'interrupted', 52_510], [false, 'done', 57_145]]);
  });
});
