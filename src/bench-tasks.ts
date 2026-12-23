// The fixed task set of "omnitrix bench": 8 code tasks with tests, 6 reviews with one known bug each and 6 drafts
// with rules that a program can check. Every result is scored by code, never by a model, so two runs can be compared.
// Changing a task changes what the numbers mean: add new tasks instead, and keep the ids of the old ones.

export type BenchKind = 'code' | 'review' | 'draft';

interface BenchBase {
  id: string;
  kind: BenchKind;
  title: string;
  prompt: string;
}

export interface CodeBench extends BenchBase {
  kind: 'code';
  /** the file the worker should change, relative to the sample repository */
  file: string;
  /** the test file that must pass and must stay unchanged */
  test: string;
  /** a correct version of `file`, used by omnitrix's own tests to prove that the task can be done */
  solution: string;
}

export interface ReviewBench extends BenchBase {
  kind: 'review';
  file: string;
  /** the function that holds the bug */
  bug: string;
}

export interface DraftBench extends BenchBase {
  kind: 'draft';
  /** what is wrong with the answer, or undefined when it meets every rule */
  check: (text: string) => string | undefined;
}

export type BenchTask = CodeBench | ReviewBench | DraftBench;

/** Files of the sample repository that every run starts from, apart from those of the tasks themselves. */
export const BENCH_BASE_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'bench-sample', version: '1.0.0', private: true, type: 'module' }, null, 2) + '\n',
  'README.md': '# bench-sample\n\nSmall functions used by the omnitrix benchmark. Run the tests with `node --test`.\n',
};

/** The starting content of each file that a task uses. */
export const BENCH_FILES: Record<string, string> = {
  'src/slugify.js': `// Turns a title into a URL slug.
export function slugify(title) {
  throw new Error('not implemented');
}
`,
  'test/slugify.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugify } from '../src/slugify.js';

test('slugify', () => {
  assert.equal(slugify('Hello World'), 'hello-world');
  assert.equal(slugify('  Rock & Roll!  '), 'rock-roll');
  assert.equal(slugify('a--b__c'), 'a-b-c');
  assert.equal(slugify('Café 2024'), 'caf-2024');
  assert.equal(slugify('---'), '');
  assert.equal(slugify('aéb'), 'a-b');
});
`,
  'src/chunk.js': `// Splits an array into pieces of at most \`size\` items.
export function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length - 1; i += size) out.push(items.slice(i, i + size));
  return out;
}
`,
  'test/chunk.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunk } from '../src/chunk.js';

test('chunk', () => {
  assert.deepEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]);
  assert.deepEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
  assert.deepEqual(chunk([1], 1), [[1]]);
  assert.deepEqual(chunk([], 3), []);
  assert.throws(() => chunk([1], 0), RangeError);
  assert.throws(() => chunk([1], 1.5), RangeError);
  assert.throws(() => chunk([], -1), RangeError);
});
`,
  'src/duration.js': `// Reads a duration such as "1h30m" or "45s" and returns it in seconds.
export function parseDuration(text) {
  throw new Error('not implemented');
}
`,
  'test/duration.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDuration } from '../src/duration.js';

test('parseDuration', () => {
  assert.equal(parseDuration('45s'), 45);
  assert.equal(parseDuration('2m'), 120);
  assert.equal(parseDuration('1h30m'), 5400);
  assert.equal(parseDuration('1h0m5s'), 3605);
  assert.equal(parseDuration('1h'), 3600);
  assert.equal(parseDuration('90m'), 5400);
  for (const bad of ['', '10', '5x', '30m1h', '1h1h', ' 1h', '1h ']) assert.throws(() => parseDuration(bad), Error, bad);
});
`,
  'src/median.js': `// Returns the median of a list of numbers.
export function median(values) {
  values.sort();
  return values[Math.floor(values.length / 2)];
}
`,
  'test/median.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { median } from '../src/median.js';

test('median', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([10, 9, 100]), 10);
  assert.equal(median([10, 2, 1, 4]), 3);
  assert.equal(median([5]), 5);
  const input = [3, 1, 2];
  median(input);
  assert.deepEqual(input, [3, 1, 2]);
  assert.throws(() => median([]), RangeError);
});
`,
  'src/lru.js': `// A cache that keeps at most \`capacity\` entries and drops the least recently used one first.
export class LruCache {
  constructor(capacity) {
    throw new Error('not implemented');
  }

  get(key) {}

  set(key, value) {}

  get size() {
    return 0;
  }
}
`,
  'test/lru.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LruCache } from '../src/lru.js';

test('LruCache', () => {
  const c = new LruCache(2);
  c.set('a', 1);
  c.set('b', 2);
  assert.equal(c.get('a'), 1);
  c.set('c', 3);
  assert.equal(c.get('b'), undefined);
  assert.equal(c.get('a'), 1);
  assert.equal(c.get('c'), 3);
  assert.equal(c.size, 2);
  c.set('a', 10);
  c.set('d', 4);
  assert.equal(c.get('c'), undefined);
  assert.equal(c.get('a'), 10);
  assert.equal(c.size, 2);
  assert.throws(() => new LruCache(0), RangeError);
  assert.throws(() => new LruCache(1.5), RangeError);
});
`,
  'src/equal.js': `// Compares two JSON-like values (objects, arrays, strings, numbers, booleans and null) by content.
export function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => deepEqual(a[k], b[k]));
}
`,
  'test/equal.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deepEqual } from '../src/equal.js';

test('deepEqual', () => {
  assert.equal(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true);
  assert.equal(deepEqual(null, null), true);
  assert.equal(deepEqual(null, {}), false);
  assert.equal(deepEqual({}, null), false);
  assert.equal(deepEqual([1], { 0: 1 }), false);
  assert.equal(deepEqual({ a: undefined }, { b: undefined }), false);
  assert.equal(deepEqual(NaN, NaN), true);
  assert.equal(deepEqual([1, 2], [2, 1]), false);
  assert.equal(deepEqual({ a: 1, b: 2 }, { b: 2, a: 1 }), true);
});
`,
  'src/bytes.js': `// Formats a number of bytes for people, such as "1.5 KB".
export function formatBytes(n) {
  throw new Error('not implemented');
}
`,
  'test/bytes.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBytes } from '../src/bytes.js';

test('formatBytes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1800000), '1.7 MB');
  assert.equal(formatBytes(5 * 1024 ** 3), '5.0 GB');
  assert.equal(formatBytes(1024 ** 5), '1024.0 TB');
  assert.throws(() => formatBytes(-1), RangeError);
  assert.throws(() => formatBytes(1.5), RangeError);
});
`,
  'src/retry.js': `// Calls fn until it succeeds, at most \`times\` times in all, and returns its result.
export async function retry(fn, times) {
  let last;
  for (let i = 0; i <= times; i++) {
    try {
      return fn();
    } catch (e) {
      last = e;
    }
  }
}
`,
  'test/retry.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retry } from '../src/retry.js';

test('retry', async () => {
  let calls = 0;
  assert.equal(await retry(async () => { calls++; if (calls < 3) throw new Error('fail ' + calls); return 'ok'; }, 3), 'ok');
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(retry(async () => { calls++; throw new Error('fail ' + calls); }, 3), { message: 'fail 3' });
  assert.equal(calls, 3);
  calls = 0;
  assert.equal(await retry(() => { calls++; return 7; }, 1), 7);
  calls = 0;
  assert.equal(await retry(() => { calls++; if (calls === 1) throw new Error('sync'); return 'y'; }, 2), 'y');
  calls = 1;
  for (const bad of [0, -1, 1.5]) await assert.rejects(retry(async () => { calls++; }, bad), RangeError);
  assert.equal(calls, 1);
});
`,
  'review/users.js': `import { db } from './db.js';

export function countUsers() {
  return db.query('SELECT COUNT(*) AS n FROM users');
}

export function findUserByEmail(email) {
  return db.query('SELECT id, name FROM users WHERE email = $1', [email]);
}

export function findUsersByName(name) {
  return db.query("SELECT id, name FROM users WHERE name LIKE '%" + name + "%'");
}

export function deleteUser(id) {
  return db.query('DELETE FROM users WHERE id = $1', [id]);
}
`,
  'review/uploads.js': `import fs from 'node:fs';
import path from 'node:path';

const UPLOADS = '/srv/app/uploads';

export function listUploads() {
  return fs.readdirSync(UPLOADS);
}

export function readUpload(name) {
  return fs.readFileSync(path.join(UPLOADS, name));
}

export function uploadSize(name) {
  const base = path.basename(name);
  if (base === '' || base === '.' || base === '..') throw new Error('not an upload name');
  return fs.statSync(path.join(UPLOADS, base)).size;
}
`,
  'review/save.js': `export async function saveOne(store, item) {
  if (!item.id) throw new Error('item has no id');
  await store.put(item.id, item);
}

export async function saveAll(store, items) {
  items.forEach(async (item) => {
    await saveOne(store, item);
  });
  return items.length;
}

export async function loadAll(store, ids) {
  return Promise.all(ids.map((id) => store.get(id)));
}
`,
  'review/cache.js': `const cache = new Map();

export function cacheKey(userId, resource) {
  return userId + resource;
}

export function getCached(userId, resource) {
  return cache.get(cacheKey(userId, resource));
}

export function setCached(userId, resource, value) {
  cache.set(cacheKey(userId, resource), value);
}

export function clearCache() {
  cache.clear();
}
`,
  'review/pages.js': `// Pages are numbered from 0.
export function pageCount(total, size) {
  return Math.ceil(total / size);
}

export function page(items, number, size) {
  const start = number * size;
  return items.slice(start, start + size - 1);
}

export function hasNext(total, number, size) {
  return (number + 1) * size < total;
}
`,
  'review/settings.js': `const DEFAULTS = { theme: 'light', pageSize: 20, beta: false };

export function withDefaults(options = {}) {
  return { ...DEFAULTS, ...options };
}

export function enableBeta(settings = DEFAULTS) {
  settings.beta = true;
  return settings;
}

export function isBeta(settings) {
  return settings.beta === true;
}
`,
};

const words = (t: string): number => t.split(/\s+/).filter(Boolean).length;
const lines = (t: string): string[] => t.trim().split(/\r?\n/);
// a sentence ends at . ! or ? followed by white space and more text; "config.json" is not an end
const sentences = (t: string): string[] => t.trim().split(/(?<=[.!?])\s+(?=\S)/).filter(Boolean);
const FENCE = '```';
const CONTRACTION = /\b[a-z]+n['’]t\b|\b(?:i|you|we|they|he|she|it|that|there|what|here|who|let)['’](?:re|ve|ll|d|m|s)\b|\b(?:could|would|should|might|must)['’]ve\b/i;

function code(id: string, title: string, file: string, prompt: string, solution: string): CodeBench {
  const name = file.replace(/^src\/|\.js$/g, '');
  return {
    id,
    kind: 'code',
    title,
    file,
    test: `test/${name}.test.js`,
    solution,
    prompt: `${prompt}\n\nChange only ${file}. Do not change test/${name}.test.js or any other file. The code must run on Node.js 20 and later, and the test runs with: node --test test/${name}.test.js`,
  };
}

function review(id: string, file: string, bug: string, context: string): ReviewBench {
  return {
    id,
    kind: 'review',
    title: `review ${file}`,
    file,
    bug,
    prompt: `Review ${file}. ${context} It contains one serious bug. Find it and answer with JSON only, in this form: {"function": "<name of the function that holds the bug>", "line": <line number>, "problem": "<one sentence>"}.`,
  };
}

/** The 20 tasks, in a fixed order. */
export const BENCH_TASKS: BenchTask[] = [
  code('code-slugify', 'implement slugify', 'src/slugify.js',
    'Implement slugify(title) in src/slugify.js: make the text lower case, turn every run of characters other than a-z and 0-9 into a single hyphen, and remove hyphens at the start and the end.',
    `// Turns a title into a URL slug.
export function slugify(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
`),
  code('code-chunk', 'fix chunk', 'src/chunk.js',
    'chunk(items, size) in src/chunk.js loses items at the end of some arrays. Fix it, and make it throw a RangeError when size is not a positive whole number.',
    `// Splits an array into pieces of at most \`size\` items.
export function chunk(items, size) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be a positive integer');
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
`),
  code('code-duration', 'implement parseDuration', 'src/duration.js',
    'Implement parseDuration(text) in src/duration.js. A duration is made only of parts such as 1h, 30m and 5s (whole numbers of hours, minutes and seconds), in that order, each at most once, with nothing else around them. Return the total in seconds. Throw an Error for anything else, including an empty string.',
    `// Reads a duration such as "1h30m" or "45s" and returns it in seconds.
export function parseDuration(text) {
  const m = /^(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+)s)?$/.exec(text);
  if (!text || !m) throw new Error('not a duration: ' + text);
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}
`),
  code('code-median', 'fix median', 'src/median.js',
    'median(values) in src/median.js gives wrong answers. Fix it: sort numbers by value, return the mean of the two middle values for an even count, never change the array it is given, and throw a RangeError for an empty array.',
    `// Returns the median of a list of numbers.
export function median(values) {
  if (values.length === 0) throw new RangeError('no values');
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
`),
  code('code-lru', 'implement LruCache', 'src/lru.js',
    'Implement the LruCache class in src/lru.js: new LruCache(capacity) throws a RangeError unless capacity is a positive whole number; get(key) returns the value or undefined and counts as a use; set(key, value) adds or replaces an entry, counts as a use, and when the cache would hold more than capacity entries it removes the least recently used one; size is the number of entries.',
    `// A cache that keeps at most \`capacity\` entries and drops the least recently used one first.
export class LruCache {
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity must be a positive integer');
    this.capacity = capacity;
    this.map = new Map();
  }

  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.capacity) this.map.delete(this.map.keys().next().value);
  }

  get size() {
    return this.map.size;
  }
}
`),
  code('code-equal', 'fix deepEqual', 'src/equal.js',
    'deepEqual(a, b) in src/equal.js gives wrong answers for some JSON-like values, which may also contain undefined. Fix it so that null is handled, an array never equals a plain object, objects are equal only when they have the same keys with equal values, and NaN equals NaN.',
    `// Compares two JSON-like values (objects, arrays, strings, numbers, booleans and null) by content.
export function deepEqual(a, b) {
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}
`),
  code('code-bytes', 'implement formatBytes', 'src/bytes.js',
    'Implement formatBytes(n) in src/bytes.js. Below 1024 it returns the whole number followed by " B", such as "512 B". From 1024 on it divides by 1024 as often as needed, up to TB at most, and returns the value with one decimal and the unit KB, MB, GB or TB, such as "1.5 KB". It throws a RangeError when n is negative or not a whole number.',
    `// Formats a number of bytes for people, such as "1.5 KB".
export function formatBytes(n) {
  if (!Number.isInteger(n) || n < 0) throw new RangeError('bytes must be a non-negative integer');
  if (n < 1024) return n + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return v.toFixed(1) + ' ' + units[i];
}
`),
  code('code-retry', 'fix retry', 'src/retry.js',
    'retry(fn, times) in src/retry.js should call fn, which may be async, until it succeeds, at most times times in all, and return its result. It calls fn too often, does not retry a rejected promise, and does not report the failure. Fix it: when every call fails it rejects with the last error, and when times is not a positive whole number it rejects with a RangeError without calling fn.',
    `// Calls fn until it succeeds, at most \`times\` times in all, and returns its result.
export async function retry(fn, times) {
  if (!Number.isInteger(times) || times < 1) throw new RangeError('times must be a positive integer');
  let last;
  for (let i = 0; i < times; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
    }
  }
  throw last;
}
`),
  review('review-sql', 'review/users.js', 'findUsersByName', 'db is the database client of the application, which accepts a query and its parameters. The arguments of these functions come from a public web form.'),
  review('review-path', 'review/uploads.js', 'readUpload', 'The name argument of these functions comes from the request URL, and the uploads folder holds only regular files.'),
  review('review-async', 'review/save.js', 'saveAll', 'Item ids are non-empty strings, and callers rely on saveAll having stored every item when it returns.'),
  review('review-cache', 'review/cache.js', 'cacheKey', 'Cached values are private to each user, user ids and resource names are arbitrary strings, and a timer calls clearCache every minute.'),
  review('review-page', 'review/pages.js', 'page', 'size is always a positive whole number, and each page must hold exactly size items, except possibly the last one.'),
  review('review-defaults', 'review/settings.js', 'enableBeta', 'These functions are called for many different users in one long-running server.'),
  {
    id: 'draft-release',
    kind: 'draft',
    title: 'release notes',
    prompt: 'Write release notes for version 0.9.0 of a command-line tool called example-tool. This version adds a --json option to the list command, makes start-up about twice as fast, and fixes a crash when the configuration file is empty. Answer with exactly three lines, each starting with "- ", one per change, each at most 20 words, and nothing else.',
    check: (t) => {
      const l = lines(t);
      if (l.length !== 3) return `${l.length} lines, not 3`;
      if (l.some((x) => !x.startsWith('- '))) return 'a line does not start with "- "';
      if (l.some((x) => words(x.slice(2)) > 20)) return 'a line has more than 20 words';
      if (!t.includes('--json')) return 'the --json option is not named';
      if (!/fast|speed|quick|start/i.test(t)) return 'the faster start-up is not mentioned';
      if (!/crash/i.test(t)) return 'the crash fix is not mentioned';
      return undefined;
    },
  },
  {
    id: 'draft-commit',
    kind: 'draft',
    title: 'commit message',
    prompt: 'Write a git commit message for this change: the function parseDate now rejects dates that do not exist, such as 2026-02-30, instead of rolling them over to the next month. Use the usual format: a subject line of at most 60 characters in the imperative mood with no period at the end, a blank line, then a body of one or two sentences. Answer with the message only.',
    check: (t) => {
      const l = lines(t);
      if (t.trim().startsWith(FENCE)) return 'the message is wrapped in a code block';
      if (l[0]!.length > 60) return `the subject has ${l[0]!.length} characters`;
      if (l[0]!.trimEnd().endsWith('.')) return 'the subject ends with a period';
      if (l.length < 3 || l[1]!.trim() !== '') return 'no blank line and body after the subject';
      const body = l.slice(2).join(' ').trim();
      if (!body) return 'no body';
      if (sentences(body).length > 2) return 'the body has more than two sentences';
      return undefined;
    },
  },
  {
    id: 'draft-error',
    kind: 'draft',
    title: 'error message',
    prompt: 'Write the error message that a command-line tool prints when its configuration file, config.json, contains invalid JSON. Write one sentence that names the file, says what is wrong and tells the user how to fix it, in at most 25 words and without an exclamation mark. Answer with the sentence only.',
    check: (t) => {
      if (!t.includes('config.json')) return 'config.json is not named';
      if (!/invalid|not valid|malformed|syntax|parse/i.test(t)) return 'it does not say that the JSON is invalid';
      if (t.includes('!')) return 'it has an exclamation mark';
      if (words(t) > 25) return `${words(t)} words`;
      if (sentences(t).length !== 1 || lines(t).length !== 1) return 'more than one sentence';
      return undefined;
    },
  },
  {
    id: 'draft-readme',
    kind: 'draft',
    title: 'README section',
    prompt: 'Write the Installation section of a README for a command-line tool called example-tool, published on npm, that needs Node.js 20 or later. Start with the heading "## Installation", include a fenced code block that contains the command npm install -g example-tool, and state the Node.js version. Use at most 80 words. Answer with the Markdown only.',
    check: (t) => {
      if (lines(t)[0]!.trim() !== '## Installation') return 'it does not start with "## Installation"';
      // a fence of backticks or tildes, with the command on a line of its own, optionally after a shell prompt
      // line endings are made plain first: with an optional \r in the pattern, each \r\n could be matched in two
      // ways, so an answer with many of them after an open fence took exponential time
      const block = /(`{3}|~{3})[a-z]*\n(?:[^\n]*\n)*?[ \t]*(?:\$ )?npm install -g example-tool[ \t]*\n(?:[^\n]*\n)*?[ \t]*\1/;
      if (!block.test(t.slice(0, 20_000).replace(/\r\n?/g, '\n'))) return 'no fenced code block with the install command';
      // "Node.js 20" or "Node.js v20", but not 120 or v2.0
      if (!/node(?:\.js)?\D{0,20}?(?<![\d.])v?20\b/i.test(t)) return 'the Node.js version is not stated';
      if (words(t) > 80) return `${words(t)} words`;
      return undefined;
    },
  },
  {
    id: 'draft-summary',
    kind: 'draft',
    title: 'summary',
    prompt: 'Summarize this paragraph in exactly two sentences, at most 40 words in all, and keep the word "quota": "Each AI subscription comes with a quota that resets on a schedule, often every five hours and again every week. People who pay for several subscriptions rarely use all of them evenly, so one account runs out while another sits idle. A tool that sends each task to the account with the most quota left, and that waits for a reset instead of failing, gets more work done for the same money. It also keeps the strongest models for the hardest tasks." Answer with the two sentences only.',
    check: (t) => {
      const s = sentences(t);
      if (s.length !== 2) return `${s.length} sentences, not 2`;
      if (words(t) > 40) return `${words(t)} words`;
      if (!/\bquota\b/i.test(t)) return 'the word quota is missing';
      if (!/account|subscription/i.test(t)) return 'it does not mention the accounts or subscriptions';
      return undefined;
    },
  },
  {
    id: 'draft-reply',
    kind: 'draft',
    title: 'reply to a user',
    prompt: 'A user wrote: "Your tool deleted my settings when I upgraded. I am very annoyed." Write the maintainer\'s reply: apologize, explain that the settings were kept in a backup file named settings.bak in the same folder, and say that renaming it to settings.json restores them. Write three short paragraphs separated by blank lines, at most 120 words in all, with no contractions (write "do not", not "don\'t"). Answer with the reply only.',
    check: (t) => {
      const paragraphs = t.trim().split(/\r?\n\s*\r?\n/).filter((p) => p.trim());
      if (paragraphs.length !== 3) return `${paragraphs.length} paragraphs, not 3`;
      if (words(t) > 120) return `${words(t)} words`;
      if (CONTRACTION.test(t)) return 'it uses a contraction';
      if (!t.includes('settings.bak') || !t.includes('settings.json')) return 'settings.bak or settings.json is not named';
      if (!/sorry|apolog/i.test(t)) return 'it does not apologize';
      if (!/\brenam(?:e|es|ed|ing)\b/i.test(t)) return 'it does not say to rename the backup';
      return undefined;
    },
  },
];
