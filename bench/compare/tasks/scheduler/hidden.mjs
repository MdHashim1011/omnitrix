// The tests that score schedule.mjs. Claude does not see them.
import assert from 'node:assert/strict';

const d = (s) => new Date(`${s}Z`);
const iso = (list) => list.map((x) => x.toISOString().slice(0, 16));

export default ({ parse, matches, next }) => [
  ['strictly after, at second 0', () => assert.deepEqual(iso(next('* * * * *', d('2026-03-01T10:00:00'), 2)), ['2026-03-01T10:01', '2026-03-01T10:02'])],
  ['seconds are cut', () => assert.equal(next('* * * * *', d('2026-03-01T10:00:30.500'))[0].getTime(), d('2026-03-01T10:01:00').getTime())],
  ['from stays as it was', () => { const f = d('2026-03-01T10:00:30'); next('0 0 1 1 *', f, 3); assert.equal(f.getTime(), d('2026-03-01T10:00:30').getTime()); }],
  ['lists and ranges', () => assert.deepEqual(iso(next('5,50 8-9 * * *', d('2026-03-01T00:00:00'), 5)), ['2026-03-01T08:05', '2026-03-01T08:50', '2026-03-01T09:05', '2026-03-01T09:50', '2026-03-02T08:05'])],
  ['a step within a range', () => assert.deepEqual(iso(next('10-40/15 0 * * *', d('2026-03-01T00:00:00'), 3)), ['2026-03-01T00:10', '2026-03-01T00:25', '2026-03-01T00:40'])],
  ['a step from one value', () => assert.deepEqual(iso(next('0 20/2 * * *', d('2026-03-01T00:00:00'), 3)), ['2026-03-01T20:00', '2026-03-01T22:00', '2026-03-02T20:00'])],
  ['a step on the weekday ends on Saturday', () => assert.deepEqual(iso(next('0 0 * * 3/3', d('2026-03-01T00:00:00'), 3)), ['2026-03-04T00:00', '2026-03-07T00:00', '2026-03-11T00:00'])],
  ['names in small letters', () => assert.deepEqual(iso(next('0 0 1 feb,Dec *', d('2026-01-01T00:00:00'), 2)), ['2026-02-01T00:00', '2026-12-01T00:00'])],
  ['a range of weekday names', () => assert.deepEqual(iso(next('0 9 * * MON-WED', d('2026-03-01T00:00:00'), 4)), ['2026-03-02T09:00', '2026-03-03T09:00', '2026-03-04T09:00', '2026-03-09T09:00'])],
  ['7 is Sunday', () => assert.equal(iso(next('0 0 * * 7', d('2026-03-01T00:00:00')))[0], '2026-03-08T00:00')],
  ['a range up to 7', () => assert.deepEqual(iso(next('0 0 * * 6-7', d('2026-03-02T00:00:00'), 2)), ['2026-03-07T00:00', '2026-03-08T00:00'])],
  ['either day fits when both are given', () => assert.deepEqual(iso(next('0 0 13 * 5', d('2026-03-01T00:00:00'), 4)), ['2026-03-06T00:00', '2026-03-13T00:00', '2026-03-20T00:00', '2026-03-27T00:00'])],
  ['either day fits, other month', () => assert.equal(matches('0 0 1 * MON', d('2026-04-01T00:00:00')), true)],
  ['both have to fit when one begins with a star', () => assert.deepEqual(iso(next('0 0 */10 * 1', d('2026-03-01T00:00:00'), 2)), ['2026-05-11T00:00', '2026-06-01T00:00'])],
  ['last day of the month', () => assert.deepEqual(iso(next('0 12 L * *', d('2028-01-31T12:00:00'), 3)), ['2028-02-29T12:00', '2028-03-31T12:00', '2028-04-30T12:00'])],
  ['last day in a list', () => assert.deepEqual(iso(next('0 0 15,L * *', d('2026-02-01T00:00:00'), 3)), ['2026-02-15T00:00', '2026-02-28T00:00', '2026-03-15T00:00'])],
  ['29 February', () => { const t = Date.now(); assert.equal(iso(next('0 0 29 2 *', d('2096-03-01T00:00:00')))[0], '2104-02-29T00:00'); assert.ok(Date.now() - t < 1000); }],
  ['never', () => assert.throws(() => next('0 0 30 2 *', d('2026-01-01T00:00:00')), /never/)],
  ['short names', () => assert.deepEqual(['@hourly', '@DAILY', '@weekly', '@monthly', '@yearly'].map((e) => iso(next(e, d('2026-03-04T05:06:00')))[0]), ['2026-03-04T06:00', '2026-03-05T00:00', '2026-03-08T00:00', '2026-04-01T00:00', '2027-01-01T00:00'])],
  ['space and tabs', () => assert.equal(matches('  0\t0   * *  * ', d('2026-03-04T00:00:00')), true)],
  ['an object from parse', () => { const p = parse('0 0 * * *'); assert.equal(matches(p, d('2026-03-04T00:00:20')), true); assert.equal(iso(next(p, d('2026-03-04T00:00:00')))[0], '2026-03-05T00:00'); }],
  ['the number of fields', () => { assert.throws(() => parse('* * * *')); assert.throws(() => parse('* * * * * *')); assert.throws(() => parse('')); }],
  ['the field at fault is named', () => { assert.throws(() => parse('60 * * * *'), /minute/); assert.throws(() => parse('* * 0 * *'), /day of month/); assert.throws(() => parse('* * * 13 *'), /month/); assert.throws(() => parse('* * * * 8'), /day of week/); }],
  ['a range the wrong way round', () => { assert.throws(() => parse('5-1 * * * *'), /minute/); assert.throws(() => parse('* * * * FRI-MON'), /day of week/); }],
  ['steps and parts that are not valid', () => { for (const e of ['*/0', '1,,2', '1,', '-1', '+1', '1.5', '1-', '*/', '1-2-3', '1/2/3', 'x', '5-1/2', '']) assert.throws(() => parse(`${e || ','} * * * *`), /minute/, e); }],
  ['names only in their own field', () => { assert.throws(() => parse('* JAN * * *'), /hour/); assert.throws(() => parse('* * * MON *'), /month/); assert.throws(() => parse('* * * L *'), /month/); assert.throws(() => parse('@often')); }],
];
