import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readShared } from '../src/team.js';

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-shared-'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const start = Date.now() - 3600_000;
const line = (n: number, user = 'ann', over: object = {}) => `${JSON.stringify({ ts: start + n, accountId: 'acme-api', model: 'gpt-5.2', inputTokens: n, outputTokens: 1, ok: true, latencyMs: 1, costUsd: 1, user, team: 'Acme', ...over })}\n`;
const file = (user = 'ann') => path.join(dir, `${user}.jsonl`);
const seen = (from = 0) => readShared(dir, from).map((r) => r.inputTokens);
/** How many lines were taken apart while `read` ran. */
function parsed(read: () => unknown): number {
  const parse = vi.spyOn(JSON, 'parse');
  read();
  const n = parse.mock.calls.length;
  parse.mockRestore();
  return n;
}

it('takes only the new lines apart when a file has grown, and none when it has not', () => {
  fs.writeFileSync(file(), line(1) + line(2) + line(3));
  let got: number[] = [];
  expect(parsed(() => (got = seen()))).toBe(3);
  expect(got).toEqual([1, 2, 3]);
  expect(parsed(() => (got = seen()))).toBe(0);
  expect(got).toEqual([1, 2, 3]);
  fs.appendFileSync(file(), `\n${line(4)}`);
  expect(parsed(() => (got = seen()))).toBe(1);
  expect(got).toEqual([1, 2, 3, 4]);
});

it('reads a line that was half written once it is whole', () => {
  const second = line(2);
  fs.writeFileSync(file(), line(1) + second.slice(0, 40));
  expect(seen()).toEqual([1]);
  fs.appendFileSync(file(), second.slice(40));
  let got: number[] = [];
  expect(parsed(() => (got = seen()))).toBe(1);
  expect(got).toEqual([1, 2]);
  // a last line without its end is whole as well
  fs.appendFileSync(file(), line(3).trimEnd());
  expect(seen()).toEqual([1, 2, 3]);
  fs.appendFileSync(file(), `\n${line(4)}`);
  expect(seen()).toEqual([1, 2, 3, 4]);
});

it('reads a file again from the start when it was replaced', () => {
  fs.writeFileSync(file(), line(1) + line(2));
  expect(seen()).toEqual([1, 2]);
  fs.writeFileSync(file(), line(5));
  expect(seen()).toEqual([5]);
  // longer than before, with another beginning
  fs.writeFileSync(file(), line(6) + line(7) + line(8));
  expect(seen()).toEqual([6, 7, 8]);
  // of the same length
  fs.writeFileSync(file(), line(9) + line(7) + line(8));
  fs.utimesSync(file(), new Date(), new Date(Date.now() + 5000));
  expect(seen()).toEqual([9, 7, 8]);
  // while its last line was half written
  fs.appendFileSync(file(), line(1).slice(0, 40));
  expect(seen()).toEqual([9, 7, 8]);
  fs.writeFileSync(file(), line(2) + line(3) + line(4) + line(5));
  expect(seen()).toEqual([2, 3, 4, 5]);
  fs.rmSync(file());
  expect(seen()).toEqual([]);
});

it('sees a file grow when its time has not changed, as on a drive with a coarse clock', () => {
  const at = new Date(Date.now() - 10_000);
  fs.writeFileSync(file(), line(1));
  fs.utimesSync(file(), at, at);
  expect(seen()).toEqual([1]);
  fs.appendFileSync(file(), line(2));
  fs.utimesSync(file(), at, at);
  expect(seen()).toEqual([1, 2]);
});

it('counts a record from a clock that runs ahead as soon as its time is near', () => {
  const now = Date.now();
  vi.useFakeTimers({ now, toFake: ['Date'] });
  fs.writeFileSync(file(), line(1) + line(2, 'ann', { ts: now + 10 * 60_000 }));
  expect(seen()).toEqual([1]);
  vi.setSystemTime(now + 6 * 60_000);
  expect(seen()).toEqual([1, 2]);
});

it('gives an earlier time all of its records after a later one was asked for', () => {
  fs.writeFileSync(file(), line(1) + line(2) + line(3));
  expect(seen(start + 3)).toEqual([3]);
  expect(seen(start + 2)).toEqual([2, 3]);
  expect(seen()).toEqual([1, 2, 3]);
  expect(seen(start + 2)).toEqual([2, 3]);
  fs.appendFileSync(file(), line(4));
  expect(seen(start + 3)).toEqual([3, 4]);
  expect(seen()).toEqual([1, 2, 3, 4]);
});

it('still keeps only the end of a file that is too large, and only records that belong to their file', () => {
  fs.writeFileSync(file(), `${line(1)}${' '.repeat(10 * 1024 * 1024)}\n${line(2)}`);
  fs.writeFileSync(file('bob'), line(3, 'ann') + line(4, 'bob'));
  expect(seen()).toEqual([2, 4]);
  fs.appendFileSync(file(), line(5));
  fs.appendFileSync(file('bob'), line(6, 'ann') + line(7, 'bob'));
  expect(seen()).toEqual([2, 5, 4, 7]);
});
