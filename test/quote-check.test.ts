import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { buildServer, INSTRUCTIONS, taskSchema } from '../src/mcp.js';
import { checkQuotes } from '../src/quote-check.js';
import { fingerprint, sourceLines, type Answer } from '../src/source-lines.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// In a trial, Claude opened the source again after a reading job only to see whether the quotes were right.

const code = [
  'export function first(limit: number) {', // 1
  '  const wait = Math.min(limit, 5_000);', // 2
  '  return retry(wait);', // 3
  '}', // 4
  '', // 5
  ...Array.from({ length: 14 }, (_, i) => `// filler number ${i + 6}`), // 6 to 19
  'export function second(items: string[]) {', // 20
  '  for (const item of items) {', // 21
  '    if (item.length > 80 || !item) continue;', // 22
  '    send(item, "to the queue");', // 23
  '  }', // 24
  '  return items.length;', // 25
  '}', // 26
].join('\n');

const given = (name: string, text = code) => ({ name, full: `/p/${name}`, seen: fingerprint(text) });
/** What the check says about an answer that had these files. */
function check(text: string, { names = ['src/a.ts'], content = code, value = undefined as unknown, only = names.length === 1 } = {}) {
  return checkQuotes({ text, value, files: names.map((n) => given(n, content)), only, read: () => ({ text: content }) });
}
const said = (text: string, over = {}) => check(text, over).said;

describe('a quote beside a place', () => {
  it.each([
    'src/a.ts:22 `if (item.length > 80 || !item) continue;`',
    '- `src/a.ts:22`: `if (item.length > 80 || !item) continue;` skips long items',
    '**src/a.ts:22** - "if (item.length > 80 || !item) continue;"',
    'src/a.ts:22: “if (item.length > 80 || !item) continue;”',
    'src/a.ts:22:5 says `if (item.length > 80 || !item) continue;`',
    'src/a.ts line 22, quote: `if (item.length > 80 || !item) continue;`',
    'It skips them: `if (item.length > 80 || !item) continue;` (src/a.ts:22)',
    '1. 80 | src/a.ts:22 | `if (item.length > 80 || !item) continue;` | long items',
    '| 1 | src/a.ts:22 | if (item.length > 80 || !item) continue; |',
    '| 1 | src/a.ts:22 | `if (item.length > 80 \\|\\| !item) continue;` |',
    '| `if (item.length > 80 || !item) continue;` | src/a.ts:22 |',
  ])('is found in %s', (text) => {
    expect(said(text, { names: ['src/a.ts', 'src/b.ts'] })).toBe('1 of 1 quote beside a place stands there');
  });

  it('may be two lines off, and no more', () => {
    for (const line of [20, 21, 22, 23, 24]) expect(said(`src/a.ts:${line} \`if (item.length > 80 || !item) continue;\``)).toBe('1 of 1 quote beside a place stands there');
    for (const line of [19, 25]) expect(said(`src/a.ts:${line} \`if (item.length > 80 || !item) continue;\``)).toBe(`0 of 1 quote beside a place stands there; src/a.ts:${line} stands at line 22`);
  });

  it('is named with its place when it stands elsewhere or nowhere, and the rest is only counted', () => {
    expect(said([
      'src/a.ts:2 `const wait = Math.min(limit, 5_000);`',
      'src/a.ts:9 `for (const item of items) {`',
      'src/a.ts:3 `return retry(wait, limit);`',
    ].join('\n'))).toBe('1 of 3 quotes beside a place stand there; not in the file (wrong, or a suggestion): src/a.ts:3; src/a.ts:9 stands at line 21');
  });

  it('is compared without regard to white space and line breaks', () => {
    expect(said('src/a.ts:21 `for (const item   of items) {  if (item.length > 80 || !item) continue;`')).toBe('1 of 1 quote beside a place stands there');
  });

  it('may leave out a part as "..."', () => {
    for (const gap of ['...', '…', '[...]']) expect(said(`src/a.ts:20 \`export function second(items: string[]) ${gap} send(item, "to the queue")\``)).toBe('1 of 1 quote beside a place stands there');
    // the parts must stand in this order, and near each other
    expect(said('src/a.ts:20 `send(item, "to the queue") ... export function second(items: string[])`')).toContain('not in the file');
    const far = `const start = begin();\n${'// between\n'.repeat(60)}const finish = close();\n`;
    expect(said('src/a.ts:1 `const start = begin(); ... const finish = close();`', { content: far })).toContain('not in the file');
    // each part has to say enough by itself
    expect(said('src/a.ts:20 `export function second(items: string[]) ... item`')).toBeUndefined();
  });

  it('does not count when it ends inside a word or a number', () => {
    expect(said('src/a.ts:2 `const wait = Math.min(limit, 5_00`')).toContain('not in the file');
    expect(said('src/a.ts:1 `the limit is set to 10`', { content: 'the limit is set to 10.5 seconds' })).toContain('not in the file');
    expect(said('src/a.ts:1 `the limit is set to 10`', { content: 'the limit is set to 10.' })).toBe('1 of 1 quote beside a place stands there');
  });

  it('is not taken for confirmed when it is too short to mean anything', () => {
    const out = check('src/a.ts:3 `return x;`\nsrc/a.ts:2 `const wait = Math.min(limit, 5_000);`', { content: `${code}\nreturn x;` });
    expect(out.said).toBe('1 of 1 quote beside a place stands there; too short to check: src/a.ts:3');
    expect(out.places).toEqual([{ file: 0, from: 2, to: 2, ok: true }]);
    expect(said('src/a.ts:4 `}`')).toBeUndefined();
  });

  it('is not seen in a name, in a suggested change or in text further on', () => {
    for (const text of ['src/a.ts:22 `validateTheWholeInput()` fails', 'src/a.ts:22 should be `if (item.length >= 80) continue;`', 'src/a.ts:22', 'src/a.ts:22 | high | the limit is wrong here', 'All good.']) expect(said(text), text).toBeUndefined();
    expect(said('src/a.ts:22: `if (item.length > 80 || !item) continue;` -> `if (item.length >= 80) continue;`')).toBe('1 of 1 quote beside a place stands there; 1 more quoted text beside a place was not compared');
  });

  it('goes with the right place when a line names several', () => {
    expect(said('`const wait = Math.min(limit, 5_000);` (src/a.ts:2), `send(item, "to the queue");` (src/a.ts:23)')).toBe('2 of 2 quotes beside a place stand there');
    expect(said('src/a.ts:2 `const wait = Math.min(limit, 5_000);`, src/a.ts:23 `send(item, "to the queue");`')).toBe('2 of 2 quotes beside a place stand there');
    expect(said('src/a.ts:2,23 | `const wait = Math.min(limit, 5_000);` `send(item, "to the queue");`')).toBe('2 of 2 quotes beside a place stand there');
  });

  it('is looked for in the file that the place names', () => {
    const files = [given('src/a.ts'), given('src/b.ts', 'other text')];
    const out = checkQuotes({ text: 'src/b.ts:2 `const wait = Math.min(limit, 5_000);`', files, only: false, read: (f) => ({ text: f.name === 'src/a.ts' ? code : 'other text' }) });
    expect(out.said).toContain('not in the file (wrong, or a suggestion): src/b.ts:2');
  });

  it('keeps its place when the answer writes double backslashes', () => {
    expect(said('C:\\\\p\\\\x and src\\\\a.ts:2 `const wait = Math.min(limit, 5_000);`')).toBe('1 of 1 quote beside a place stands there');
  });
});

describe('several quotes in one cell', () => {
  it('are counted one by one, and a short one among them is no exception', () => {
    expect(said('src/a.ts:22-23 | `if (item.length > 80 || !item) continue;` `send(item, "to the queue");` `}`')).toBe('2 of 2 quotes beside a place stand there; too short to check: src/a.ts:22-23');
    expect(said('src/a.ts:22-23 | `if (item.length > 80 || !item) continue;` `x += 1;`')).toBe('1 of 1 quote beside a place stands there; too short to check: src/a.ts:22-23');
  });

  it('are not checked when the code holds backticks itself, unless longer marks show the end', () => {
    expect(said('src/a.ts:1 | `const text = `${first} and ${second}`;` | x', { content: 'const text = `${first} and ${second}`;' })).toBe('no quote was checked; not clear enough to check: src/a.ts:1');
    expect(said('src/a.ts:1 | ``const text = `${first} and ${second}`;`` | x', { content: 'const text = `${first} and ${second}`;' })).toBe('1 of 1 quote beside a place stands there');
  });
});

describe('a column of quotes without quotation marks', () => {
  const rows = ['src/a.ts:2 | const wait = Math.min(limit, 5_000);', 'src/a.ts:23 | send(item, "to the queue");'];
  it('is told from a column of remarks by what stands in the file', () => {
    expect(said([...rows, 'src/a.ts:25 | return items.length + 1;'].join('\n'))).toBe('2 of 3 quotes beside a place stand there; not in the file (wrong, or a suggestion): src/a.ts:25');
    expect(said('src/a.ts:2 | the wait has no lower bound\nsrc/a.ts:23 | the queue is never closed')).toBeUndefined();
  });

  it('is known by its heading, even when nothing in it stands in the file', () => {
    expect(said('| place | quote |\n|---|---|\n| src/a.ts:25 | return items.length + 1; |')).toContain('not in the file (wrong, or a suggestion): src/a.ts:25');
  });
});

describe('a line number in a column of its own', () => {
  const table = '1 | 5000 | 2 | “const wait = Math.min(limit, 5_000);”\n2 | 80 | 22 | “if (item.length > 80 || !item) continue;”\n3 | 7 | 25 | “return items.length + 1;”';
  it('is a place when the task had one file and the quote is there', () => {
    const out = check(table);
    expect(out.said).toBe('2 of 3 quotes beside a place stand there; not in the file (wrong, or a suggestion): src/a.ts:25');
    expect(out.places).toContainEqual({ file: 0, from: 25, to: 25, ok: false });
    expect(said(table.replaceAll(/[“”]/g, ''))).toBe(out.said);
  });

  it('may have a remark after its quote, in the same cell', () => {
    expect(said('1 | 5000 | 2 | “const wait = Math.min(limit, 5_000);” There is no lower bound.\n2 | 80 | 22 | “if (item.length > 80 || !item) continue;” (see line 21)')).toBe('2 of 2 quotes beside a place stand there');
  });

  it('is none when the task had more files', () => {
    expect(said(table, { names: ['src/a.ts', 'src/b.ts'] })).toBeUndefined();
    expect(said(table, { only: false })).toBeUndefined();
  });

  it('is not the number of the row, wherever the line stands', () => {
    expect(said('1 | “const wait = Math.min(limit, 5_000);” | 2\n2 | “if (item.length > 80 || !item) continue;” | 22\n3 | “send(item, "to the queue");” | 23')).toBe('3 of 3 quotes beside a place stand there');
    expect(said('7 | “if (item.length > 80 || !item) continue;”\n8 | “send(item, "to the queue");”')).toBeUndefined();
  });

  it('is none without a quote beside it', () => {
    expect(check('1 | 500 | 22 | yes\n2 | 80 | 23 | no').places).toEqual([]);
  });
});

describe('quotes in a structured answer', () => {
  const quote = 'const wait = Math.min(limit, 5_000);';
  const over = (value: unknown, more = {}) => ({ value, ...more });
  it.each([
    [{ findings: [{ file: 'src/a.ts', line: 2, quote }] }],
    [[{ path: './src/a.ts', line: '2', snippet: `\`${quote}\`` }]],
    [{ file: 'src/a.ts', findings: [{ line: 2, evidence: quote }] }],
    [{ answers: [{ place: 'src/a.ts:2', quote }] }],
    [{ answers: [{ text: `src/a.ts:2 \`${quote}\`` }] }],
  ])('are found in %j', (value) => {
    expect(said(JSON.stringify(value), over(value))).toBe('1 of 1 quote beside a place stands there');
    expect(said(`\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``)).toBe('1 of 1 quote beside a place stands there');
  });

  it('belong to the only file when they name none', () => {
    const value = [{ answer: 5000, line: 2, quote }, { answer: 1, line: 9, quote: 'nothing like this is there' }];
    expect(said(JSON.stringify(value))).toBe('1 of 2 quotes beside a place stand there; not in the file (wrong, or a suggestion): src/a.ts:9');
    expect(said(JSON.stringify(value), { names: ['src/a.ts', 'src/b.ts'] })).toBeUndefined();
  });

  it('are not seen in evidence that is a sentence', () => {
    expect(said(JSON.stringify([{ file: 'src/a.ts', line: 2, evidence: 'The wait has no lower bound at all.' }]))).toBeUndefined();
  });
});

describe('the limits of the check', () => {
  it('never says that a quote stands when the file cannot be compared', () => {
    const out = checkQuotes({ text: 'src/a.ts:2 `const wait = Math.min(limit, 5_000);`', files: [given('src/a.ts')], only: true, read: () => ({ why: 'changed' }) });
    expect(out.said).toBe('no quote was checked; not checked, since the file changed or cannot be shown: src/a.ts:2');
    expect(out.places).toEqual([{ file: 0, from: 2, to: 2, ok: false }]);
  });

  it('names at most ten exceptions and checks at most 200 quotes', () => {
    const many = Array.from({ length: 300 }, (_, i) => `src/a.ts:${i + 1} \`there is no such text ${i}\``).join('\n');
    const text = said(many)!;
    expect(text).toMatch(/^0 of 200 quotes beside a place stand there; /);
    expect(text.match(/src\/a\.ts:/g)).toHaveLength(10);
    expect(text).toMatch(/and 190 more; later quotes were not checked; 100 other places have no checked quote$/);
    expect(text.length).toBeLessThan(700);
    const data = Array.from({ length: 300 }, (_, i) => ({ line: i + 1, quote: `there is no such text ${i}` }));
    expect(said(JSON.stringify(data))).toMatch(/^0 of 200 .* and 190 more; later quotes were not checked/);
  });

  it('say so when the time ran out or a quote is too long', () => {
    const a = { text: 'src/a.ts:2 `const wait = Math.min(limit, 5_000);`', files: [given('src/a.ts')], only: true, read: () => ({ text: code }) };
    expect(checkQuotes({ ...a, until: performance.now() - 1 })).toEqual({ said: 'no quote was checked; later quotes were not checked; 1 other place has no checked quote', places: [] });
    expect(said(`src/a.ts:2 \`${'word '.repeat(500)}\``)).toBe('no quote was checked; too long to check: src/a.ts:2');
  });

  it('stays fast on hostile answers of 1 MB', () => {
    const big = 1_000_000;
    const same = 'a'.repeat(399_000);
    const hostile: [string, string, string][] = [
      ['open quotes', 'src/a.ts:1 `'.repeat(big / 12), code],
      ['one line of bars', '|'.repeat(big), code],
      ['rows of bars', '1 | | | 2 | x\n'.repeat(big / 14), code],
      ['rows of numbers', '1 | 2 | “const wait = Math.min(limit, 5_000);”\n'.repeat(big / 43), code],
      ['spaces', `src/a.ts:1 ${' '.repeat(big)}\`x\``, code],
      ['backslashes', '\\\\'.repeat(big / 2), code],
      ['brackets', '['.repeat(big), code],
      ['repeated text', Array.from({ length: 500 }, (_, i) => `src/a.ts:${i + 1} \`${'a'.repeat(1900)}b\``).join('\n'), same],
      ['repeated words', Array.from({ length: 500 }, (_, i) => `src/a.ts:${i + 1} \`${'a a a a a a a '.repeat(100)}b\``).join('\n'), 'a '.repeat(199_000)],
      ['gaps', Array.from({ length: 200 }, (_, i) => `src/a.ts:${i + 1} \`${'a a a a a a a a a a a a a ... '.repeat(60)}b b b b b b b b b b b b b\``).join('\n'), 'a '.repeat(199_000)],
    ];
    const took = hostile.map(([name, text, content]) => {
      const began = performance.now();
      check(text, { content });
      return [name, Math.round(performance.now() - began)] as const;
    });
    for (const [name, ms] of took) expect(ms, name).toBeLessThan(3000);
  });
});

describe('what a second reader found', () => {
  /** Whether any quote of this answer was confirmed. */
  const stands = (text: string, over = {}) => check(text, over).places.some((p) => p.ok);
  const nine = (line: string) => `${'x\n'.repeat(8)}${line}\n`;

  it('1: a quote is not cut at a quotation mark inside it', () => {
    const content = nine('logger.info(message, "sent to nobody");');
    expect(stands('src/a.ts:9 "logger.info(message, "sent to all users");"', { content })).toBe(false);
    // the right quote is refused too, since nothing in the answer tells the two apart
    expect(stands('src/a.ts:9 "logger.info(message, "sent to nobody");"', { content })).toBe(false);
    expect(stands('src/a.ts:9 “logger.info(message, "sent to nobody");”', { content })).toBe(true);
    expect(stands('src/a.ts:9 | "logger.info(message, "sent to all users");" | x', { content })).toBe(false);
    expect(stands('src/a.ts:9 "logger.info(message, " sent to all users");"', { content })).toBe(false);
    expect(said('src/a.ts:9 "logger.info(message, "sent to all users");"', { content })).toContain('not clear enough to check: src/a.ts:9');
    const template = nine('const text = message + `${first} and ${second}`;');
    expect(stands('src/a.ts:9 `const text = message + `${first} or ${third}`;`', { content: template })).toBe(false);
    expect(stands('src/a.ts:9 ``const text = message + `${first} and ${second}`;``', { content: template })).toBe(true);
    // no later mark: where the quote ends is not clear
    const open = check('src/a.ts:9 "logger.info(message, "sent to all users);', { content });
    expect(open.places.some((p) => p.ok)).toBe(false);
    // nor here, where the last mark is not its end either
    expect(stands('src/a.ts:9 "logger.info(message, "sent to nobody", "x);', { content: nine('logger.info(message, "sent to nobody", 5);') })).toBe(false);
    expect(stands('src/a.ts:9 “the word “queue” is never used here”', { content: nine('the word “queue” is always used') })).toBe(false);
    // two quotes in a row stay two
    expect(said('src/a.ts:21-23 `for (const item of items) {` `send(item, "to the queue");`')).toMatch(/^2 of 2 /);
  });

  it('2: names the quotes that were not checked, and counts the places without one', () => {
    const good = 'src/a.ts:2 `const wait = Math.min(limit, 5_000);`\n';
    expect(said(`${good}src/a.ts:3 \`return x;\``)).toMatch(/too short to check: src\/a\.ts:3/);
    expect(said(`${good}src/a.ts:3 \`${'word '.repeat(500)}\``)).toMatch(/too long to check: src\/a\.ts:3/);
    expect(said(`${good}src/a.ts:20\n\`export function second(items: string[]) {\`\nand src/a.ts:22`)).toMatch(/2 other places have no checked quote/);
    expect(said(`${good}src/a.ts:20 \`some text in a long line\` ${'x'.repeat(5000)}`)).toMatch(/1 other place has no checked quote/);
    expect(said(`${good}src/a.ts:20 \`some text in a long line\` ${'x'.repeat(5000)}`)).toMatch(/a line over 5,000 characters was not read/);
    expect(said(`${good}src/a.ts:20 | the first remark here\nsrc/a.ts:23 | another remark here`)).toMatch(/2 other places have no checked quote/);
    expect(said(JSON.stringify([{ file: 'src/a.ts', line: 2, quote: 'const wait = Math.min(limit, 5_000);' }, { file: 'src/a.ts', line: 9, problem: 'x' }]))).toMatch(/1 other place has no checked quote/);
  });

  it('2: checks a quote without spaces', () => {
    const content = nine('MAX_RETRIES=500000');
    expect(stands('src/a.ts:9 `MAX_RETRIES=500000`', { content })).toBe(true);
    expect(said('src/a.ts:9 `MAX_RETRIES=900000`', { content })).toContain('src/a.ts:9');
  });

  it('3: a place between two far parts of a quote is not near either', () => {
    const content = `const start = begin();\n${'// between\n'.repeat(30)}const finish = close();\n`;
    const gap = '`const start = begin(); ... const finish = close();`';
    expect(stands(`src/a.ts:15 ${gap}`, { content })).toBe(false);
    for (const line of [1, 32]) expect(stands(`src/a.ts:${line} ${gap}`, { content })).toBe(true);
  });

  it.each([
    ['if (!user.isAllowed(action)) stop();', 'user.isAllowed(action)'],
    ['const offset = -limit.value(1);', 'limit.value(1);'],
    ['Workers do not send their prompts.', 'send their prompts.'],
    ['It never\nsends the whole prompt.', 'sends the whole prompt.'],
    ['There are no limits on the answers.', 'limits on the answers.'],
    ['It does **not** send their prompts.', 'send their prompts.'],
    ['Not every worker is asked.', 'every worker is asked.'],
    ["It doesn't send their prompts.", 'send their prompts.'],
  ])('4: a quote of %j that leaves out the word before it is not confirmed', (content, quote) => {
    const out = check(`src/a.ts:1 "${quote}"`, { content });
    expect(out.places).toEqual([{ file: 0, from: 1, to: 1, ok: false }]);
    expect(out.said).toMatch(/src\/a\.ts:1 starts after "/);
  });

  it.each([
    ['  // checkSender(request, true);', 'checkSender(request, true);', '//'],
    ['# verify = load(True, "strict")', 'verify = load(True, "strict")', '#'],
    ['<!-- <script src="guard.js" defer> -->', '<script src="guard.js" defer>', '<!--'],
    ['/* checkSender(request, true); */', 'checkSender(request, true);', '/*'],
  ])('4: code that is switched off in %j is not confirmed without its mark', (content, quote, mark) => {
    const out = check(`src/a.ts:1 \`${quote}\``, { content });
    expect(out.places).toEqual([{ file: 0, from: 1, to: 1, ok: false }]);
    expect(out.said).toContain(`src/a.ts:1 starts after "${mark}" at line 1`);
    expect(stands(`src/a.ts:1 \`${content.trim()}\``, { content })).toBe(true);
  });

  it('4: the words of a comment, a heading and an address are fine without their mark', () => {
    for (const [content, quote] of [['// A lock older than this is stale.', 'A lock older than this is stale.'], ['## Privacy of a task', 'Privacy of a task'], ['see https://example.com/a?b=c;d', 'example.com/a?b=c;d']] as const) expect(stands(`src/a.ts:1 "${quote}"`, { content }), content).toBe(true);
  });

  it('4: an item of a list, a word that ends in "no" and a sentence after "!" are fine', () => {
    for (const content of ['- send their prompts now', 'casino send their prompts now', 'Stop! send their prompts now', 'a - send their prompts now']) expect(stands('src/a.ts:1 "send their prompts now"', { content }), content).toBe(true);
    // the same text without the word stands nearer
    expect(stands('src/a.ts:2 "user.isAllowed(action)"', { content: '!user.isAllowed(action)\nuser.isAllowed(action)' })).toBe(true);
    expect(stands('src/a.ts:1 "user.isAllowed(action)"', { content: '!user.isAllowed(action)\nuser.isAllowed(action)' })).toBe(false);
    expect(stands('src/a.ts:1 "user.isAllowed(action)"', { content: 'user.isAllowed(action)\n!user.isAllowed(action)' })).toBe(true);
    // both in one line: it is not known which one is meant
    for (const content of ['user.isAllowed(action) || !user.isAllowed(action)', '!user.isAllowed(action) || user.isAllowed(action)']) expect(stands('src/a.ts:1 "user.isAllowed(action)"', { content }), content).toBe(false);
  });

  it('5: a comment joined with the code after it is not confirmed', () => {
    const content = '// not used any more\nremoveAll(files);\n';
    expect(stands('src/a.ts:1 `// not used any more removeAll(files);`', { content })).toBe(false);
    expect(stands(JSON.stringify([{ line: 1, quote: '// not used any more\nremoveAll(files);' }]), { content })).toBe(true);
    expect(stands('src/a.ts:1 `// one comment goes // over two lines`', { content: '// one comment goes\n// over two lines\n' })).toBe(true);
  });

  it('6: a quote with hidden text is not checked', () => {
    const out = check('src/a.ts:1 `const token = *** and `more text of the file`', { content: 'const token = ***' });
    expect(out.places.some((p) => p.ok)).toBe(false);
    expect(out.said ?? '').not.toContain('not in the file');
    expect(check('src/a.ts:1 `const token = ***;`', { content: 'const token = ***;' }).places.some((p) => p.ok)).toBe(false);
  });

  it('7: a quote may hold the line numbers that the worker was given', () => {
    expect(stands('src/a.ts:22 `22|     if (item.length > 80 || !item) continue;`')).toBe(true);
    expect(stands(JSON.stringify([{ line: 21, quote: '21|   for (const item of items) {\n22|     if (item.length > 80 || !item) continue;' }]))).toBe(true);
  });

  it('8: a line that is repeated thousands of times is found at its own place', () => {
    const content = 'the same line again\n'.repeat(9000);
    expect(stands('src/a.ts:8500 `the same line again`', { content })).toBe(true);
    expect(stands('src/a.ts:9021 `the same line again ... the last line of all`', { content: `${content}${'x\n'.repeat(20)}the last line of all` })).toBe(true);
  });

  it('9: letters with marks may be written in either form', () => {
    expect(stands('src/a.ts:1 `une r\u00e9ponse compl\u00e8te`', { content: 'une re\u0301ponse comple\u0300te' })).toBe(true);
    expect(stands('src/a.ts:1 `une re\u0301ponse comple\u0300te`', { content: 'une r\u00e9ponse compl\u00e8te' })).toBe(true);
  });

  it('9: a text that is not in the file may be a suggestion, and the field says so', () => {
    expect(said('src/a.ts:22: `if (item.length >= 90) continue;` is better')).toMatch(/not in the file \(wrong, or a suggestion\): src\/a\.ts:22/);
  });

  it('10: many files of one name do not make a long answer slow', () => {
    const names = Array.from({ length: 50 }, (_, i) => `src/part${i}/index.ts`);
    for (const text of ['index.ts '.repeat(111_000), 'index.ts:5 '.repeat(90_000), JSON.stringify(Array.from({ length: 9000 }, (_, i) => ({ file: 'src/part7/index.ts', line: i + 1, problem: 'x' })))]) {
      // the best of three: other tests beside this one can take the processor away for a moment
      let ms = Infinity;
      let mb = Infinity;
      for (let i = 0; i < 3 && (ms >= 700 || mb >= 150); i++) {
        const before = process.memoryUsage().heapUsed;
        const began = performance.now();
        check(text, { names });
        ms = Math.min(ms, performance.now() - began);
        mb = Math.min(mb, (process.memoryUsage().heapUsed - before) / 1e6);
      }
      expect(ms).toBeLessThan(700);
      expect(mb).toBeLessThan(150);
    }
  });

  it('11: the time limit also ends the search for one quote', () => {
    const content = `${'x '.repeat(20)}\n${`${'a '.repeat(30)}\n`.repeat(6000)}b`;
    const files = [given('src/a.ts', content)];
    const text = 'src/a.ts:1 `a a a a a a a a a a a a a ... ' + `${'a '.repeat(900)}b\``;
    const began = performance.now();
    const out = checkQuotes({ text, files, only: true, until: began + 30, read: () => ({ text: content }) });
    expect(performance.now() - began).toBeLessThan(400);
    expect(out.places).toEqual([{ file: 0, from: 1, to: 1, ok: false }]);
  });
});

describe('what a third reading found', () => {
  const one = (text: string, content: string, over = {}) => check(text, { content, ...over });
  const stands = (text: string, content: string, over = {}) => one(text, content, over).places.length > 0 && one(text, content, over).places.every((p) => p.ok);

  it.each([
    ['import { check } from "./guard.js";', '"import { check } from "./fake.js";"'],
    ['element.innerHTML = "<b>" + escapeHtml(name);', '"element.innerHTML = "<b>" + name;"'],
    ['const text = name + " is guest";', '"const text = name + " is admin";"'],
    ['const view = html`<b>${escape(name)}</b>`;', '`const view = html`<b>${name}</b>`;`'],
    ['const view = html` <b>${escape(name)}</b>`;', '`const view = html` <b>${name}</b>`;`'],
    ['const view = html` <b>${escape(name)}</b> `;', '`const view = html` <b>${name}</b> `;`'],
    ['let mode: "read" | "admin";', '"let mode: "read" | "write";"'],
    ['const all = parts.join(", ") + escape(rest);', '"const all = parts.join(", ") + rest"'],
    ['logger.info(message, " sent to nobody");', '"logger.info(message, " sent to all);'],
  ])('1, 2: %j is not confirmed by %j', (content, quote) => {
    for (const text of [`src/a.ts:1 ${quote}`, `src/a.ts:1 | ${quote} | a remark`, `${quote} (src/a.ts:1)`]) {
      const out = one(text, content);
      expect(out.places, text).toEqual([{ file: 0, from: 1, to: 1, ok: false }]);
      expect(out.said, text).toBe('no quote was checked; not clear enough to check: src/a.ts:1');
    }
  });

  it('1: an ordinary answer is still confirmed, with other marked words after the quote', () => {
    for (const rest of ['', ' hides it, see `handle`.', ' (see `handle`)', ', `handle` and `other`: both', '; "quoted" words', ' | `handle` | x', '.']) {
      expect(stands(`src/a.ts:1 \`for (const item of items) {\`${rest}`, 'for (const item of items) {'), rest).toBe(true);
    }
    expect(stands('src/a.ts:1 `setTimeout(() => {` calls `stop`', 'setTimeout(() => {')).toBe(true);
    expect(stands('`setTimeout(() => {` at `src/a.ts:1`', 'setTimeout(() => {')).toBe(true);
    expect(stands('src/a.ts:1 `for (const item of items) {` `return items.length;`', 'for (const item of items) {\nreturn items.length;')).toBe(true);
  });

  it.each([
    'src/a.ts:1 "return name + rest"x;',
    'src/a.ts:1 "return name + rest" "see src/a.ts:2"',
    'src/a.ts:1 "return name + rest" + y"b"',
    'src/a.ts:1 "return name + rest" "b " c',
    'src/a.ts:1 "return name + rest" "b"c',
  ])('1: the marks after a quote must be in order: %s', (text) => {
    const out = one(text, 'return name + rest;');
    expect(out.places.some((p) => p.ok)).toBe(false);
    expect(out.said).toContain('not clear enough to check: src/a.ts:1');
  });

  it('1: other quotes that are beyond doubt', () => {
    expect(stands('src/a.ts:1 `const out = build(`', 'const out = build(\n1);')).toBe(true);
    expect(stands('src/a.ts:1 `const text = a ``b`` c;`', 'const text = a ``b`` c;')).toBe(true);
    // what follows a quote with marks is not part of the comparison
    expect(stands('src/a.ts:1 `let mode: "read"`', 'let mode: "read" | "admin";')).toBe(true);
    expect(stands('| src/a.ts:1 | if (ready(item) |', 'if (ready(item) || done) stop();')).toBe(true);
  });

  it('2: an unmarked cell that ends where the file goes on with a bar is not confirmed', () => {
    const text = '| src/a.ts:1 | let mode: "read" | "write"; |\n| src/a.ts:2 | const other = start(mode); |';
    const out = one(text, 'let mode: "read" | "admin";\nconst other = start(mode);');
    expect(out.places).toContainEqual({ file: 0, from: 1, to: 1, ok: false });
    expect(out.said).toContain('not clear enough to check: src/a.ts:1');
  });

  it('3: many lines named for one quote do not take long, and the time limit holds', () => {
    const content = 'a'.repeat(399_000);
    for (const lines of [',1'.repeat(99), Array.from({ length: 60 }, (_, i) => `,${i + 2}`).join('')]) {
      const text = `src/a.ts:1${lines} | a;${'a'.repeat(1900)}`;
      const files = [given('src/a.ts', content)];
      const began = performance.now();
      checkQuotes({ text, files, only: true, until: began + 30, read: () => ({ text: content }) });
      // one search through this file is slow by itself; without a limit it took 25 seconds
      expect(performance.now() - began).toBeLessThan(5000);
    }
  });

  it('3: a line named many times is searched once, and a missing part ends the search', () => {
    const last = `a;${'a'.repeat(1900)}`;
    const long = `${'a'.repeat(399_000)} ${last}`;
    const words = 'a '.repeat(199_000);
    const gaps = Array.from({ length: 200 }, (_, i) => `src/a.ts:${i + 1} \`${'a a a a a a a a a a a a a ... '.repeat(9)}b b b b b b b b b b b b ${i}\``).join('\n');
    for (const [text, content] of [[`src/a.ts:1${',2'.repeat(99)} | ${last}`, long], [gaps, words]] as const) {
      const began = performance.now();
      check(text, { content });
      expect(performance.now() - began).toBeLessThan(5000);
    }
  });

  it('4: only words of a sentence reach over a line break', () => {
    expect(stands('src/a.ts:2 `image: nginx:1.27-alpine`', 'restart: no\nimage: nginx:1.27-alpine')).toBe(true);
    expect(stands('src/a.ts:2 `image: nginx:1.27-alpine`', 'restart=no\nimage: nginx:1.27-alpine')).toBe(true);
    expect(stands('src/a.ts:3 `verify = load(True)`', '# Licensed\n#\nverify = load(True)')).toBe(true);
    expect(stands('src/a.ts:2 `verify = load(True)`', 'x -\nverify = load(True)')).toBe(true);
    expect(stands('src/a.ts:3 `the next part begins here`', 'The answer is no\n\nthe next part begins here')).toBe(true);
    expect(stands('src/a.ts:2 `send the whole prompt.`', 'A worker does not\nsend the whole prompt.')).toBe(false);
    expect(stands('src/a.ts:1 `load(True, strict)`', 'verify = not load(True, strict)')).toBe(false);
  });

  it('5: a second quoted text on the line is counted, and its place keeps its lines', () => {
    const text = 'src/a.ts:2 `const wait = Math.min(limit, 5_000);` but then `return retry(wait, limit);`';
    const out = check(text);
    expect(out.said).toBe('1 of 1 quote beside a place stands there; 1 more quoted text beside a place was not compared');
    expect(out.places).toContainEqual({ file: 0, from: 2, to: 2, ok: false });
    expect(sourceLines([{ text, files: [given('src/a.ts')], read: () => ({ text: code }), places: out.places }])!.files[0]!.lines).toContain('2|   const wait');
    expect(said('| fix | place | quote |\n| `return retry(wait, limit);` | src/a.ts:2 | const wait = Math.min(limit, 5_000); |')).toBe(out.said);
    // it goes with the place before it
    expect(check('src/a.ts:2 `const wait = Math.min(limit, 5_000);` but then `return retry(wait, limit);` as called in src/a.ts:20').places).toEqual([{ file: 0, from: 2, to: 2, ok: true }, { file: 0, from: 2, to: 2, ok: false }]);
    // a name or a few characters say nothing about the file
    expect(check('src/a.ts:2 `const wait = Math.min(limit, 5_000);` but `retryTheWholeQueue` gets `wait + 1`').said).toBe('1 of 1 quote beside a place stands there');
  });

  it.each([
    ['if (!user.isAllowed(action)) stop();', 'isAllowed(action)', '!'],
    ['if (!(user.isAllowed(action))) stop();', 'user.isAllowed(action)', '!'],
    ['if (!(ready && user.isAllowed(action))) stop();', 'user.isAllowed(action)', '!'],
    ['if not user.is_allowed(action):', 'is_allowed(action)', 'not'],
    ['-- DELETE FROM users WHERE id = 1;', 'DELETE FROM users WHERE id = 1;', '--'],
    ['start(); // before: checkSender(request, true);', 'checkSender(request, true);', '//'],
    ['x = 1 # was verify = load(True)', 'verify = load(True)', '#'],
    ['start(); /* old: checkSender(request, true); */', 'checkSender(request, true);', '/*'],
    ["it's(); // checkSender(request, 'x');", "checkSender(request, 'x');", '//'],
    ["don't(); // it's old: checkSender(request, true);", 'checkSender(request, true);', '//'],
    ['cut(5"); // checkSender(request, true);', 'checkSender(request, true);', '//'],
    ['start();# checkSender(request, true);', 'checkSender(request, true);', '#'],
  ])('6: in %j the quote %j leaves out what switches it off', (content, quote, mark) => {
    const out = one(`src/a.ts:1 \`${quote}\``, content);
    expect(out.places).toEqual([{ file: 0, from: 1, to: 1, ok: false }]);
    expect(out.said).toContain(`src/a.ts:1 starts after "${mark}" at line 1`);
  });

  it('6: a mark in a string, in an address or in a closed comment switches nothing off', () => {
    for (const content of ['open("a//b"); checkSender(request, true);', 'see http://host/a checkSender(request, true);', '/* first */ checkSender(request, true);', 'if (a !== b) checkSender(request, true);', 'i--; checkSender(request, true);', 'page#top; checkSender(request, true);']) expect(stands('src/a.ts:1 `checkSender(request, true);`', content), content).toBe(true);
  });

  it('6: every part of a quote is tested', () => {
    expect(stands('src/a.ts:1 `const user = load(name); ... user.isAllowed(action)`', 'const user = load(name);\nif (!user.isAllowed(action)) stop();')).toBe(false);
    expect(stands('src/a.ts:1 `const user = load(name); ... user.isAllowed(action)`', 'const user = load(name);\nif (user.isAllowed(action)) stop();')).toBe(true);
  });

  it('7: a comment in words is fine without its mark, also with a call in it', () => {
    expect(stands('src/a.ts:1 "Hold the lock; see lockFile() for why."', '// Hold the lock; see lockFile() for why.')).toBe(true);
  });

  it('7: a line number and escaped bars can come together', () => {
    expect(stands('| src/a.ts:22 | `22\\| if (item.length > 80 \\|\\| !item) continue;` |', code)).toBe(true);
  });

  it('8: a very long range is no place', () => {
    const content = Array.from({ length: 9000 }, (_, i) => `const value${i + 1} = 1;`).join('\n');
    expect(one('src/a.ts:1-9000 `const value4000 = 1;`', content).said).toBe('0 of 1 quote beside a place stands there; src/a.ts:1-9000 stands at line 4000');
    expect(stands('src/a.ts:3990-4030 `const value4000 = 1;`', content)).toBe(true);
  });

  it('8: a quote of many parts is not called too short', () => {
    const text = Array.from({ length: 11 }, (_, i) => `const value${i + 1} = 1;`).join(' ... ');
    expect(one(`src/a.ts:1 \`${text}\``, 'x').said).toBe('no quote was checked; not clear enough to check: src/a.ts:1');
  });

  it('8: the time limit holds while the answer is read, and is always mentioned', () => {
    const row = 'src/a.ts:2 | const wait = Math.min(limit, 5_000);\n';
    const files = [given('src/a.ts')];
    expect(checkQuotes({ text: row, files, only: true, until: performance.now() - 1, read: () => ({ text: code }) }).said).toContain('later quotes were not checked');
    // the second look at the clock is late: the first row was checked, the others do not speak against the column
    let reads = 0;
    const until = performance.now() + 60;
    const slow = () => {
      if (reads++) while (performance.now() < until);
      return { text: code };
    };
    const names = [given('src/a.ts'), given('src/b.ts')];
    const out = checkQuotes({ text: row + 'src/b.ts:2 | const wait = Math.min(limit, 5_000);\nsrc/b.ts:3 | another remark here\nsrc/b.ts:4 | one more remark here', files: names, only: false, until, read: slow });
    expect(out.said).toMatch(/^1 of 1 quote beside a place stands there; later quotes were not checked/);
  });

  it('8: a line break in a quote does not hide that a comment was joined with code', () => {
    const content = 'start(files);\n// not used any more\nremoveAll(files);\n';
    expect(stands(JSON.stringify([{ line: 2, quote: 'start(files);\n// not used any more removeAll(files);' }]), content)).toBe(false);
    expect(stands(JSON.stringify([{ line: 2, quote: 'start(files);\n// not used any more\nremoveAll(files);' }]), content)).toBe(true);
  });
});

describe('source lines after the check', () => {
  const content = Array.from({ length: 2000 }, (_, i) => `const value${i + 1} = read(${i + 1});`).join('\n');
  const answer = (text: string): Answer => {
    const a = { text, files: [given('src/a.ts', content)], read: () => ({ text: content }) };
    return { ...a, places: checkQuotes({ ...a, only: true }).places };
  };
  const quoted = (line: number, of = line) => `src/a.ts:${line} \`const value${of} = read(${of});\``;

  it('are left out where every quote stands', () => {
    expect(sourceLines([answer([10, 500, 900].map((n) => quoted(n)).join('\n'))])).toBeUndefined();
  });

  it('go first to quotes that do not stand, then to places without one', () => {
    const out = sourceLines([answer([quoted(10), ...Array.from({ length: 60 }, (_, i) => `src/a.ts:${100 + i * 20}`), quoted(1900, 5000)].join('\n'))])!;
    expect(out.files[0]!.lines).toContain('1900| ');
    expect(out.files[0]!.lines).toContain('\n100| ');
    expect(out.files[0]!.lines).not.toContain('\n10| ');
    expect(out.more).toBeGreaterThan(0);
  });

  it('go to the wrong quotes of every answer before the other places of any', () => {
    const open = answer(Array.from({ length: 30 }, (_, i) => `src/a.ts:${100 + i * 20}`).join('\n'));
    const wrong = Array.from({ length: 8 }, (_, i) => 1000 + i * 100);
    const shown = sourceLines([open, answer(wrong.map((n) => quoted(n, 5000)).join('\n'))])!.files[0]!.lines;
    for (const n of wrong) expect(shown).toContain(`${n}| `);
  });

  it('come for a place that one copy confirmed and another did not', () => {
    expect(sourceLines([answer(quoted(10)), answer('Wrong at src/a.ts:10.')])!.files[0]!.lines).toContain('\n10| ');
  });

  it('come when only one of two quotes at a place stands', () => {
    expect(sourceLines([answer(`${quoted(10)}\n${quoted(10, 5000)}`)])!.files[0]!.lines).toContain('\n10| ');
  });
});

describe('the results Claude gets', () => {
  const cleanups: (() => unknown)[] = [];
  let repo: string;
  beforeEach(() => {
    repo = path.join(fs.realpathSync.native(tempHome()), 'project');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    process.env.OMNITRIX_HOME = path.join(path.dirname(repo), 'home');
    spawnSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'src/a.ts'), code);
  });
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });
  async function run(answer: string, over = {}) {
    const p = await mockProvider(() => ({ json: chatReply(answer, { prompt_tokens: 10, completion_tokens: 5 }) }));
    cleanups.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([buildServer(new Engine()).connect(one), client.connect(two)]);
    cleanups.push(() => client.close());
    const call = async (name: string, args: Record<string, unknown>): Promise<any> => client.callTool({ name, arguments: args });
    const res = await call('dispatch', { wait: true, tasks: [{ title: 'read', type: 'long_context', prompt: 'Read it.', repo, files: ['src/a.ts'], ...over }] });
    expect(res.isError, res.content[0].text).toBeFalsy();
    return { call, res, results: res.structuredContent.results };
  }
  it('are explained to Claude in few words, with what a quote does not prove', () => {
    expect(taskSchema.shape.prompt.description).toMatch(/review or reading, ask for path:line and an exact quote/);
    expect(INSTRUCTIONS).toMatch(/in "quotes" need no second look: check only that the answer follows, which they do not prove\. Open files only for exceptions/);
  });

  const good = 'src/a.ts:2 `const wait = Math.min(limit, 5_000);`';

  it('say it in one field of the job, without source lines when all stand', async () => {
    const { res, results } = await run(good);
    expect(results.jobs[0].quotes).toBe('1 of 1 quote beside a place stands there');
    expect(results).not.toHaveProperty('source');
    expect(res.content[0].text).toContain('"quotes":"1 of 1 quote beside a place stands there"');
  });

  it('have no such field without a quote, for a secret task, or for a file the task did not give', async () => {
    for (const [answer, over] of [['Wrong at src/a.ts:2.', {}], [good, { privacy: 'secret' }], ['src/b.ts:2 `const wait = Math.min(limit, 5_000);`', {}]] as const) {
      expect((await run(answer, over)).results.jobs[0]).not.toHaveProperty('quotes');
    }
  });

  it('count a bare line number only when the task named one file, also when the second cannot be read', async () => {
    const row = '1 | 5000 | 2 | “const wait = Math.min(limit, 5_000);”';
    expect((await run(row)).results.jobs[0].quotes).toBe('1 of 1 quote beside a place stands there');
    fs.writeFileSync(path.join(repo, 'src/b.bin'), 'a\0b');
    expect((await run(row, { files: ['src/a.ts', 'src/b.bin'] })).results.jobs[0]).not.toHaveProperty('quotes');
  });

  it('do not take a bare name for one file when another of that name could not be read', async () => {
    fs.mkdirSync(path.join(repo, 'lib'));
    fs.writeFileSync(path.join(repo, 'lib/a.ts'), 'a\0b');
    const { results } = await run(`${good.replace('src/', '')}\n${good}`, { files: ['lib/a.ts', 'src/a.ts'] });
    expect(results.jobs[0].quotes).toMatch(/^1 of 1 /);
    const bare = (await run(`${good.replace('src/', '')}`, { files: ['lib/a.ts', 'src/a.ts'] })).results;
    expect(bare.jobs[0]).not.toHaveProperty('quotes');
    expect(bare).not.toHaveProperty('source');
    // named in full, it is a place that could not be checked
    expect((await run(`${good}\nlib/a.ts:2 \`const wait = Math.min(limit, 5_000);\``, { files: ['lib/a.ts', 'src/a.ts'] })).results.jobs[0].quotes).toMatch(/cannot be shown: lib\/a\.ts:2/);
  });

  it('do not confirm a quote after the file changed', async () => {
    const { call, results } = await run(good);
    fs.appendFileSync(path.join(repo, 'src/a.ts'), '\n// more');
    const later = (await call('get_results', { job_ids: [results.jobs[0].job_id] })).structuredContent;
    expect(later.jobs[0].quotes).toBe('no quote was checked; not checked, since the file changed or cannot be shown: src/a.ts:2');
    expect(later.source.not_shown[0]).toMatch(/not the version the worker read/);
  });

  it('check the whole answer when only its start is shown', async () => {
    const long = `${good}\n${'x'.repeat(39_000)}\nsrc/a.ts:3 \`return retry(wait, limit);\``;
    const { results } = await run(long);
    expect(results.jobs[0].truncated).toBeTruthy();
    expect(results.jobs[0].quotes).toBe('1 of 2 quotes beside a place stand there; not in the file (wrong, or a suggestion): src/a.ts:3');
    expect(results.source.files[0].lines).toContain('3|   return retry(wait);');
  });

  it('three dots that spread a value are code and no part left out', () => {
    const content = 'for (const { id, to_file, ...rest } of tasks) {\n  call(first, second, ...args);';
    const quoted = (line: number, quote: string) => check(`src/a.ts:${line} \`${quote}\``, { content }).places.every((p) => p.ok);
    expect(quoted(1, 'for (const { id, ...rest } of tasks) {')).toBe(false);
    expect(quoted(2, 'call(first, ...args);')).toBe(false);
    expect(quoted(1, 'for (const { id, to_file, ...rest } of tasks) {')).toBe(true);
    expect(quoted(2, 'call(first, second, ...args);')).toBe(true);
    expect(quoted(1, 'for (const { id, ... } of tasks) {')).toBe(true);
  });
});
