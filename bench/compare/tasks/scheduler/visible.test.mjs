import assert from 'node:assert/strict';
import test from 'node:test';
import { matches, next, parse } from '../schedule.mjs';

test('a time every day', () => {
  assert.deepEqual(next('30 6 * * *', new Date('2026-01-01T06:30:00Z')), [new Date('2026-01-02T06:30:00Z')]);
});
test('steps', () => {
  assert.equal(matches('*/15 * * * *', new Date('2026-01-01T10:45:59Z')), true);
  assert.equal(matches('*/15 * * * *', new Date('2026-01-01T10:46:00Z')), false);
});
test('a value outside its field', () => {
  assert.throws(() => parse('0 24 * * *'), /hour/);
});
