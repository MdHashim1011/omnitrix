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
    expect(said(text, { names: ['src/a.ts', 'src/b.ts'] })).toBe('1 of 1 stands at its line');
  });

  it('may be two lines off, and no more', () => {
    for (const line of [20, 21, 22, 23, 24]) expect(said(`src/a.ts:${line} \`if (item.length > 80 || !item) continue;\``)).toBe('1 of 1 stands at its line');
    for (const line of [19, 25]) expect(said(`src/a.ts:${line} \`if (item.length > 80 || !item) continue;\``)).toBe(`0 of 1 stand at their lines; src/a.ts:${line} stands at line 22`);
  });

  it('is named with its place when it stands elsewhere or nowhere, and the rest is only counted', () => {
    expect(said([
      'src/a.ts:2 `const wait = Math.min(limit, 5_000);`',
      'src/a.ts:9 `for (const item of items) {`',
      'src/a.ts:3 `return retry(wait, limit);`',
    ].join('\n'))).toBe('1 of 3 stand at their lines; src/a.ts:9 stands at line 21; src/a.ts:3 is not in the file');
  });

  it('is compared without regard to white space and line breaks', () => {
    expect(said('src/a.ts:21 `for (const item   of items) {  if (item.length > 80 || !item) continue;`')).toBe('1 of 1 stands at its line');
  });

  it('may leave out a part as "..."', () => {
    for (const gap of ['...', '…', '[...]']) expect(said(`src/a.ts:20 \`export function second(items: string[]) ${gap} send(item, "to the queue")\``)).toBe('1 of 1 stands at its line');
    // the parts must stand in this order, and near each other
    expect(said('src/a.ts:20 `send(item, "to the queue") ... export function second(items: string[])`')).toContain('is not in the file');
    const far = `const start = begin();\n${'// between\n'.repeat(60)}const finish = close();\n`;
    expect(said('src/a.ts:1 `const start = begin(); ... const finish = close();`', { content: far })).toContain('is not in the file');
    // each part has to say enough by itself
    expect(said('src/a.ts:20 `export function second(items: string[]) ... item`')).toBeUndefined();
  });

  it('does not count when it ends inside a word or a number', () => {
    expect(said('src/a.ts:2 `const wait = Math.min(limit, 5_00`')).toContain('is not in the file');
    expect(said('src/a.ts:1 `the limit is set to 10`', { content: 'the limit is set to 10.5 seconds' })).toContain('is not in the file');
    expect(said('src/a.ts:1 `the limit is set to 10`', { content: 'the limit is set to 10.' })).toBe('1 of 1 stands at its line');
  });

  it('is not taken for confirmed when it is too short to mean anything', () => {
    const out = check('src/a.ts:3 `return x;`\nsrc/a.ts:2 `const wait = Math.min(limit, 5_000);`', { content: `${code}\nreturn x;` });
    expect(out.said).toBe('1 of 1 stands at its line; 1 too short to check');
    expect(out.places).toEqual([{ file: 0, from: 2, to: 2, ok: true }]);
    expect(said('src/a.ts:4 `}`')).toBeUndefined();
  });

  it('is not seen in a name, in a suggested change or in text further on', () => {
    for (const text of ['src/a.ts:22 `validateTheWholeInput()` fails', 'src/a.ts:22 should be `if (item.length >= 80) continue;`', 'src/a.ts:22', 'src/a.ts:22 | high | the limit is wrong here', 'All good.']) expect(said(text), text).toBeUndefined();
    expect(said('src/a.ts:22: `if (item.length > 80 || !item) continue;` -> `if (item.length >= 80) continue;`')).toBe('1 of 1 stands at its line');
  });

  it('goes with the right place when a line names several', () => {
    expect(said('`const wait = Math.min(limit, 5_000);` (src/a.ts:2), `send(item, "to the queue");` (src/a.ts:23)')).toBe('2 of 2 stand at their lines');
    expect(said('src/a.ts:2 `const wait = Math.min(limit, 5_000);`, src/a.ts:23 `send(item, "to the queue");`')).toBe('2 of 2 stand at their lines');
    expect(said('src/a.ts:2,23 | `const wait = Math.min(limit, 5_000);` `send(item, "to the queue");`')).toBe('2 of 2 stand at their lines');
  });

  it('is looked for in the file that the place names', () => {
    const files = [given('src/a.ts'), given('src/b.ts', 'other text')];
    const out = checkQuotes({ text: 'src/b.ts:2 `const wait = Math.min(limit, 5_000);`', files, only: false, read: (f) => ({ text: f.name === 'src/a.ts' ? code : 'other text' }) });
    expect(out.said).toContain('src/b.ts:2 is not in the file');
  });

  it('keeps its place when the answer writes double backslashes', () => {
    expect(said('C:\\\\p\\\\x and src\\\\a.ts:2 `const wait = Math.min(limit, 5_000);`')).toBe('1 of 1 stands at its line');
  });
});

describe('several quotes in one cell', () => {
  it('are counted one by one, and a short one among them is no exception', () => {
    expect(said('src/a.ts:22-23 | `if (item.length > 80 || !item) continue;` `send(item, "to the queue");` `}`')).toBe('2 of 2 stand at their lines');
    expect(said('src/a.ts:22-23 | `if (item.length > 80 || !item) continue;` `x += 1;`')).toBe('1 of 1 stands at its line; 1 too short to check');
  });

  it('may be one quote of code with backticks in it', () => {
    expect(said('src/a.ts:1 | `const text = `${first} and ${second}`;` | x', { content: 'const text = `${first} and ${second}`;' })).toBe('1 of 1 stands at its line');
  });
});

describe('a column of quotes without quotation marks', () => {
  const rows = ['src/a.ts:2 | const wait = Math.min(limit, 5_000);', 'src/a.ts:23 | send(item, "to the queue");'];
  it('is told from a column of remarks by what stands in the file', () => {
    expect(said([...rows, 'src/a.ts:25 | return items.length + 1;'].join('\n'))).toBe('2 of 3 stand at their lines; src/a.ts:25 is not in the file');
    expect(said('src/a.ts:2 | the wait has no lower bound\nsrc/a.ts:23 | the queue is never closed')).toBeUndefined();
  });

  it('is known by its heading, even when nothing in it stands in the file', () => {
    expect(said('| place | quote |\n|---|---|\n| src/a.ts:25 | return items.length + 1; |')).toContain('src/a.ts:25 is not in the file');
  });
});

describe('a line number in a column of its own', () => {
  const table = '1 | 5000 | 2 | “const wait = Math.min(limit, 5_000);”\n2 | 80 | 22 | “if (item.length > 80 || !item) continue;”\n3 | 7 | 25 | “return items.length + 1;”';
  it('is a place when the task had one file and the quote is there', () => {
    const out = check(table);
    expect(out.said).toBe('2 of 3 stand at their lines; src/a.ts:25 is not in the file');
    expect(out.places).toContainEqual({ file: 0, from: 25, to: 25, ok: false });
    expect(said(table.replaceAll(/[“”]/g, ''))).toBe(out.said);
  });

  it('may have a remark after its quote, in the same cell', () => {
    expect(said('1 | 5000 | 2 | “const wait = Math.min(limit, 5_000);” There is no lower bound.\n2 | 80 | 22 | “if (item.length > 80 || !item) continue;” (see line 21)')).toBe('2 of 2 stand at their lines');
  });

  it('is none when the task had more files', () => {
    expect(said(table, { names: ['src/a.ts', 'src/b.ts'] })).toBeUndefined();
    expect(said(table, { only: false })).toBeUndefined();
  });

  it('is not the number of the row, wherever the line stands', () => {
    expect(said('1 | “const wait = Math.min(limit, 5_000);” | 2\n2 | “if (item.length > 80 || !item) continue;” | 22\n3 | “send(item, "to the queue");” | 23')).toBe('3 of 3 stand at their lines');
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
    expect(said(JSON.stringify(value), over(value))).toBe('1 of 1 stands at its line');
    expect(said(`\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``)).toBe('1 of 1 stands at its line');
  });

  it('belong to the only file when they name none', () => {
    const value = [{ answer: 5000, line: 2, quote }, { answer: 1, line: 9, quote: 'nothing like this is there' }];
    expect(said(JSON.stringify(value))).toBe('1 of 2 stand at their lines; src/a.ts:9 is not in the file');
    expect(said(JSON.stringify(value), { names: ['src/a.ts', 'src/b.ts'] })).toBeUndefined();
  });

  it('are not seen in evidence that is a sentence', () => {
    expect(said(JSON.stringify([{ file: 'src/a.ts', line: 2, evidence: 'The wait has no lower bound at all.' }]))).toBeUndefined();
  });
});

describe('the limits of the check', () => {
  it('never says that a quote stands when the file cannot be compared', () => {
    const out = checkQuotes({ text: 'src/a.ts:2 `const wait = Math.min(limit, 5_000);`', files: [given('src/a.ts')], only: true, read: () => ({ why: 'changed' }) });
    expect(out.said).toBe('1 not checked, since the file changed or cannot be shown');
    expect(out.places).toEqual([{ file: 0, from: 2, to: 2, ok: false }]);
  });

  it('names at most ten exceptions and checks at most 200 quotes', () => {
    const many = Array.from({ length: 300 }, (_, i) => `src/a.ts:${i + 1} \`there is no such text ${i}\``).join('\n');
    const text = said(many)!;
    expect(text).toMatch(/^0 of 200 stand at their lines; /);
    expect(text.match(/is not in the file/g)).toHaveLength(10);
    expect(text).toMatch(/and 190 more; later quotes were not checked$/);
    expect(text.length).toBeLessThan(700);
    const data = Array.from({ length: 300 }, (_, i) => ({ line: i + 1, quote: `there is no such text ${i}` }));
    expect(said(JSON.stringify(data))).toMatch(/^0 of 200 .*; and 190 more; later quotes were not checked$/);
  });

  it('say so when the time ran out or a quote is too long', () => {
    const a = { text: 'src/a.ts:2 `const wait = Math.min(limit, 5_000);`', files: [given('src/a.ts')], only: true, read: () => ({ text: code }) };
    expect(checkQuotes({ ...a, until: performance.now() - 1 })).toEqual({ said: 'later quotes were not checked', places: [{ file: 0, from: 2, to: 2, ok: false }] });
    expect(said(`src/a.ts:2 \`${'word '.repeat(500)}\``)).toBe('1 too long to check');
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
    expect(results.jobs[0].quotes).toBe('1 of 1 stands at its line');
    expect(results).not.toHaveProperty('source');
    expect(res.content[0].text).toContain('"quotes":"1 of 1 stands at its line"');
  });

  it('have no such field without a quote, for a secret task, or for a file the task did not give', async () => {
    for (const [answer, over] of [['Wrong at src/a.ts:2.', {}], [good, { privacy: 'secret' }], ['src/b.ts:2 `const wait = Math.min(limit, 5_000);`', {}]] as const) {
      expect((await run(answer, over)).results.jobs[0]).not.toHaveProperty('quotes');
    }
  });

  it('count a bare line number only when the task named one file, also when the second cannot be read', async () => {
    const row = '1 | 5000 | 2 | “const wait = Math.min(limit, 5_000);”';
    expect((await run(row)).results.jobs[0].quotes).toBe('1 of 1 stands at its line');
    fs.writeFileSync(path.join(repo, 'src/b.bin'), 'a\0b');
    expect((await run(row, { files: ['src/a.ts', 'src/b.bin'] })).results.jobs[0]).not.toHaveProperty('quotes');
  });

  it('do not confirm a quote after the file changed', async () => {
    const { call, results } = await run(good);
    fs.appendFileSync(path.join(repo, 'src/a.ts'), '\n// more');
    const later = (await call('get_results', { job_ids: [results.jobs[0].job_id] })).structuredContent;
    expect(later.jobs[0].quotes).toBe('1 not checked, since the file changed or cannot be shown');
    expect(later.source.not_shown[0]).toMatch(/not the version the worker read/);
  });

  it('check the whole answer when only its start is shown', async () => {
    const long = `${good}\n${'x'.repeat(39_000)}\nsrc/a.ts:3 \`return retry(wait, limit);\``;
    const { results } = await run(long);
    expect(results.jobs[0].truncated).toBeTruthy();
    expect(results.jobs[0].quotes).toBe('1 of 2 stand at their lines; src/a.ts:3 is not in the file');
    expect(results.source.files[0].lines).toContain('3|   return retry(wait);');
  });
});
