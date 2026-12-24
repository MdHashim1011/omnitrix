import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agreement, findingsOf } from '../src/agreement.js';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

let closers: (() => Promise<void>)[] = [];
beforeEach(() => {
  tempHome();
  closers = [];
});
afterEach(async () => {
  for (const c of closers) await c();
});

describe('findings in an answer', () => {
  it('takes an answer that is a list of findings', () => {
    expect(findingsOf([{ file: 'a.ts', line: 3, problem: 'off by one' }])).toEqual([{ file: 'a.ts', line: 3, text: 'off by one' }]);
  });

  it('takes the first list of objects inside an answer', () => {
    const value = { summary: 'two bugs', findings: [{ path: './src\\b.ts', function: 'parse', line_number: 12, issue: 'no check' }, { function: 'save', message: 'leaks' }] };
    expect(findingsOf(value)).toEqual([
      { file: 'src/b.ts', function: 'parse', line: 12, text: 'no check' },
      { function: 'save', text: 'leaks' },
    ]);
  });

  it('counts an empty list as an answer that found nothing', () => {
    expect(findingsOf({ findings: [] })).toEqual([]);
  });

  it('has no findings in an answer without a list of objects', () => {
    expect(findingsOf('looks fine')).toBeUndefined();
    expect(findingsOf({ verdict: 'ok', notes: ['a', 'b'] })).toBeUndefined();
  });

  it('keeps a whole-number line given as text and drops other lines', () => {
    expect(findingsOf([{ file: 'a.ts', line: '7' }, { file: 'b.ts', line: 'near the top' }, { file: 'c.ts', line: 2.5 }])).toEqual([
      { file: 'a.ts', line: 7 },
      { file: 'b.ts' },
      { file: 'c.ts' },
    ]);
  });

  it('skips a blank field for the next name and trims the one it keeps', () => {
    expect(findingsOf([{ file: '  ', path: ' a.ts ', function: ' load ', line: 1 }])).toEqual([{ file: 'a.ts', function: 'load', line: 1 }]);
  });

  it('shortens long descriptions', () => {
    const [f] = findingsOf([{ line: 1, description: 'x'.repeat(500) }])!;
    expect(f!.text!.length).toBeLessThanOrEqual(200);
  });
});

describe('agreement between copies', () => {
  const a = (jobId: string, value: unknown) => ({ jobId, value });

  it('puts first the findings that most copies report', () => {
    const result = agreement([
      a('j1', [{ file: 'a.ts', line: 10, problem: 'null check missing' }, { file: 'a.ts', line: 40, problem: 'style' }]),
      a('j2', [{ file: 'a.ts', line: 12, problem: 'may be null' }]),
      a('j3', [{ file: 'a.ts', line: 9 }, { file: 'b.ts', line: 1 }]),
    ])!;
    expect(result.copies).toBe(3);
    expect(result.shared).toBe(1);
    expect(result.findings).toEqual([
      { found_by: 3, jobs: ['j1', 'j2', 'j3'], file: 'a.ts', line: 10, text: 'null check missing' },
      { found_by: 1, jobs: ['j1'], file: 'a.ts', line: 40, text: 'style' },
      { found_by: 1, jobs: ['j3'], file: 'b.ts', line: 1 },
    ]);
  });

  it('matches lines at most 3 apart', () => {
    const near = agreement([a('j1', [{ line: 10 }]), a('j2', [{ line: 13 }])])!;
    expect(near.findings.map((f) => f.found_by)).toEqual([2]);
    const far = agreement([a('j1', [{ line: 10 }]), a('j2', [{ line: 14 }])])!;
    expect(far.findings.map((f) => f.found_by)).toEqual([1, 1]);
  });

  it('never matches findings in different files or functions', () => {
    const files = agreement([a('j1', [{ file: 'a.ts', line: 5 }]), a('j2', [{ file: 'b.ts', line: 5 }])])!;
    expect(files.shared).toBe(0);
    const fns = agreement([a('j1', [{ function: 'load', line: 5 }]), a('j2', [{ function: 'save', line: 5 }])])!;
    expect(fns.shared).toBe(0);
  });

  it('matches the same function without lines, but not the same file alone', () => {
    const fn = agreement([a('j1', [{ file: 'a.ts', function: 'load' }]), a('j2', [{ function: ' load ' }])])!;
    expect(fn.shared).toBe(1);
    // two different bugs in one file would look like agreement
    const file = agreement([a('j1', [{ file: 'a.ts', text: 'x' }]), a('j2', [{ file: 'a.ts' }])])!;
    expect(file.shared).toBe(0);
  });

  it('counts a copy once per finding, even when it reports the same place twice', () => {
    const result = agreement([a('j1', [{ line: 10 }, { line: 11 }]), a('j2', [{ line: 10 }])])!;
    expect(result.findings.map((f) => [f.found_by, f.jobs])).toEqual([
      [2, ['j1', 'j2']],
      [1, ['j1']],
    ]);
  });

  it('counts a copy that found nothing, so a lone finding stays alone', () => {
    const result = agreement([a('j1', { findings: [{ line: 3 }] }), a('j2', { findings: [] })])!;
    expect(result).toEqual({ copies: 2, shared: 0, findings: [{ found_by: 1, jobs: ['j1'], line: 3 }] });
  });

  it('says nothing with fewer than two answers that list findings', () => {
    expect(agreement([a('j1', [{ line: 1 }])])).toBeUndefined();
    expect(agreement([a('j1', [{ line: 1 }]), a('j2', 'no bugs')])).toBeUndefined();
  });

  it('compares names exactly, since files and functions can differ only in case', () => {
    expect(agreement([a('j1', [{ file: 'src/API.ts', line: 10 }]), a('j2', [{ file: 'src/api.ts', line: 10 }])])!.shared).toBe(0);
    expect(agreement([a('j1', [{ function: 'Parse' }]), a('j2', [{ function: 'parse' }])])!.shared).toBe(0);
  });

  it('matches the same function even when the lines are far apart', () => {
    expect(agreement([a('j1', [{ file: 'a.ts', function: 'parse', line: 10 }]), a('j2', [{ file: 'a.ts', function: 'parse', line: 25 }])])!.shared).toBe(1);
  });

  it('joins a finding to a group only when it fits every finding there, whatever the order', () => {
    const one = { line: 13 };
    const inA = { file: 'a.ts', line: 10 };
    const inB = { file: 'b.ts', line: 16 };
    for (const order of [[one, inA, inB], [inA, one, inB], [inB, inA, one]]) {
      const result = agreement(order.map((f, i) => a(`j${i}`, [f])))!;
      // a finding without a file must not tie two different files together
      expect(result.findings.every((f) => f.found_by <= 2)).toBe(true);
    }
  });

  it('pairs the closest findings first, so one cannot take the only match of another', () => {
    const result = agreement([a('j1', [{ file: 'a.ts', line: 10 }, { file: 'a.ts', line: 15 }]), a('j2', [{ file: 'a.ts', line: 12 }, { file: 'a.ts', line: 9 }])])!;
    expect(result.shared).toBe(2);
    expect(result.findings.map((f) => f.line)).toEqual([10, 15]);
  });

  it('counts a place named twice in one answer once', () => {
    const twice = [{ file: 'a.ts', line: 10, problem: 'missing guard' }, { file: 'a.ts', line: 10, problem: 'missing guard' }];
    expect(agreement([a('j1', twice), a('j2', twice)])).toMatchObject({ shared: 1, findings: [{ found_by: 2 }] });
  });

  it('prefers a list named findings to an empty list before it', () => {
    expect(findingsOf({ notes: [], findings: [{ file: 'a.ts', line: 10 }] })).toEqual([{ file: 'a.ts', line: 10 }]);
    expect(findingsOf({ notes: [], extra: [{ line: 4 }] })).toEqual([{ line: 4 }]);
    // a named list wins even over a fuller list before it, and an empty one means nothing was found
    expect(findingsOf({ notes: [{ line: 99 }], findings: [{ line: 10 }] })).toEqual([{ line: 10 }]);
    expect(findingsOf({ notes: [{ line: 99 }], issues: [] })).toEqual([]);
    // a list of plain values is not a list of findings
    expect(findingsOf({ tags: ['x'], extra: [{ line: 4 }] })).toEqual([{ line: 4 }]);
  });

  it('takes no findings from a list of other data', () => {
    expect(findingsOf({ accounts: [{ id: 'one' }, { id: 'two' }] })).toBeUndefined();
    expect(findingsOf([{ id: 'one' }, { line: 3 }])).toEqual([{ line: 3 }]);
  });

  it('reads at most 200 findings of one answer', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ file: `f${i}.ts`, line: 1 }));
    expect(findingsOf(many)).toHaveLength(200);
  });

  it('lists at most 30 findings and counts the rest', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ file: `f${i}.ts`, line: 1 }));
    const result = agreement([a('j1', many), a('j2', [{ file: 'f39.ts', line: 1 }])])!;
    expect(result.findings).toHaveLength(30);
    expect(result.more).toBe(10);
    expect(result.findings[0]).toMatchObject({ file: 'f39.ts', found_by: 2 });
  });
});

describe('agreement in get_results', () => {
  const schema = { type: 'object', properties: { findings: { type: 'array', items: { type: 'object' } } }, required: ['findings'] };

  async function threeReviewers(answers: unknown[]) {
    const servers = await Promise.all(answers.map((ans) => mockProvider(() => ({ json: chatReply(JSON.stringify(ans)) }))));
    closers.push(...servers.map((s) => s.close));
    writeConfig(servers.map((s, i) => account({ id: `acc${i}`, baseUrl: s.url, local: true, priority: i, models: [makeModel(`model${i}`)] })));
  }

  async function results(engine: Engine, ids: string[]) {
    const server = buildServer(engine);
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    closers.push(() => client.close());
    await client.listTools();
    return (await client.callTool({ name: 'get_results', arguments: { job_ids: ids, wait_seconds: 10 } })) as any;
  }

  it('shows which findings several copies of a review share', async () => {
    await threeReviewers([
      { findings: [{ file: 'pay.ts', line: 20, problem: 'rounds down' }] },
      { findings: [{ file: 'pay.ts', line: 21, problem: 'rounding' }, { file: 'pay.ts', line: 80, problem: 'naming' }] },
      { findings: [] },
    ]);
    const engine = new Engine();
    const jobs = engine.dispatch([{ title: 'Review pay', type: 'review', prompt: 'Review pay.ts.', copies: 3, outputSchema: schema }]);
    const res = await results(engine, jobs.map((j) => j.id));
    const [group] = res.structuredContent.agreement;
    expect(group).toMatchObject({ title: 'Review pay', copies: 3, shared: 1 });
    expect(group.findings.map((f: any) => [f.found_by, f.line])).toEqual([
      [2, 20],
      [1, 80],
    ]);
    expect(res.structuredContent.next).toMatch(/more than one copy reported a finding at 1 place. The comparison is by place only/);
    expect(res.content[0].text).toContain('"found_by": 2');
  });

  it('leaves out an answer that does not match its schema', async () => {
    // the list is there, but the schema asks for "findings"
    await threeReviewers([{ notes: [{ line: 1 }] }, { findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }]);
    const engine = new Engine();
    const jobs = engine.dispatch([{ title: 'Review', type: 'review', prompt: 'Review it.', copies: 3, outputSchema: schema }]);
    const res = await results(engine, jobs.map((j) => j.id));
    expect(res.structuredContent.agreement[0].copies).toBe(2);
  });

  it('leaves out a copy that was cut off after a draft', async () => {
    const draft = '```json\n{"findings":[]}\n```\nBut on second thought, the';
    const servers = await Promise.all([0, 1, 2].map((i) => mockProvider(() => {
      const reply = chatReply(i ? '{"findings":[{"line":1}]}' : draft);
      if (!i) reply.choices[0]!.finish_reason = 'length';
      return { json: reply };
    })));
    closers.push(...servers.map((s) => s.close));
    writeConfig(servers.map((s, i) => account({ id: `acc${i}`, baseUrl: s.url, local: true, priority: i, models: [makeModel(`model${i}`)] })));
    const engine = new Engine();
    const jobs = engine.dispatch([{ title: 'Review', type: 'review', prompt: 'Review it.', copies: 3, outputSchema: schema }]);
    const res = await results(engine, jobs.map((j) => j.id));
    expect(res.structuredContent.agreement[0]).toMatchObject({ copies: 2, shared: 1 });
  });

  it('waits until every copy asked for has finished', async () => {
    await threeReviewers([{ findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }]);
    const engine = new Engine();
    const jobs = engine.dispatch([{ title: 'Review', type: 'review', prompt: 'Review it.', copies: 3, outputSchema: schema }]);
    await engine.wait(jobs.map((j) => j.id), 10);
    // a copy still running would change the counts, so a group with one is left out
    const running = engine.getJob(jobs[2]!.id)!;
    running.status = 'running';
    const res = await results(engine, jobs.map((j) => j.id));
    expect(res.structuredContent.agreement).toBeUndefined();
  });

  it('leaves out a copy that Claude rejected', async () => {
    await threeReviewers([{ findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }]);
    const engine = new Engine();
    const jobs = engine.dispatch([{ title: 'Review', type: 'review', prompt: 'Review it.', copies: 3, outputSchema: schema }]);
    await engine.wait(jobs.map((j) => j.id), 10);
    engine.verdict(jobs[0]!.id, false, 'invented the bug');
    const res = await results(engine, jobs.map((j) => j.id));
    const [group] = res.structuredContent.agreement;
    expect([group.copies, group.findings[0].found_by, group.findings[0].jobs]).toEqual([2, 2, [jobs[1]!.id, jobs[2]!.id]]);
  });

  it('counts a job asked for twice once', async () => {
    await threeReviewers([{ findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }]);
    const engine = new Engine();
    const jobs = engine.dispatch([{ title: 'Review', type: 'review', prompt: 'Review it.', copies: 2, outputSchema: schema }]);
    const [x, y] = jobs.map((j) => j.id);
    const res = await results(engine, [x!, x!, y!, y!]);
    expect(res.structuredContent.agreement[0]).toMatchObject({ copies: 2, shared: 1 });
    const alone = await results(engine, [x!, x!]);
    expect(alone.structuredContent.agreement).toBeUndefined();
  });

  it('counts two answers of one model once, since they are not independent', async () => {
    await threeReviewers([{ findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }]);
    const engine = new Engine();
    const jobs = engine.dispatch([{ title: 'Review', type: 'review', prompt: 'Review it.', copies: 3, outputSchema: schema }]);
    await engine.wait(jobs.map((j) => j.id), 10);
    // as when two accounts serve the same model, or a copy fell back to another copy's model
    engine.getJob(jobs[1]!.id)!.model = jobs[0]!.model;
    const res = await results(engine, jobs.map((j) => j.id));
    expect(res.structuredContent.agreement[0]).toMatchObject({ copies: 2 });
  });

  it('counts a retried copy through its retry only, even if Claude accepts the first answer later', async () => {
    await threeReviewers([{ findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }]);
    const engine = new Engine();
    const jobs = engine.dispatch([{ title: 'Review', type: 'review', prompt: 'Review it.', copies: 2, outputSchema: schema }]);
    await engine.wait(jobs.map((j) => j.id), 10);
    const again = engine.retry(jobs[0]!.id, 'missed the main bug')!;
    await engine.wait([again.id], 10);
    engine.verdict(jobs[0]!.id, true);
    const res = await results(engine, [...jobs.map((j) => j.id), again.id]);
    const [group] = res.structuredContent.agreement;
    expect(group.copies).toBe(2);
    expect(group.findings[0].jobs.sort()).toEqual([jobs[1]!.id, again.id].sort());
  });

  it('asks for the finished copies together with the unfinished ones', async () => {
    await threeReviewers([{ findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }, { findings: [{ line: 1 }] }]);
    const engine = new Engine();
    const jobs = engine.dispatch([{ title: 'Review', type: 'review', prompt: 'Review it.', copies: 2, outputSchema: schema }]);
    await engine.wait(jobs.map((j) => j.id), 10);
    engine.getJob(jobs[1]!.id)!.status = 'running';
    const res = await results(engine, jobs.map((j) => j.id));
    expect(res.structuredContent.next).toMatch(/together with the finished copies/);
  });

  it('adds nothing for jobs that are not copies, even with findings', async () => {
    await threeReviewers([{ findings: [{ line: 5 }] }, { findings: [{ line: 5 }] }, { findings: [{ line: 5 }] }]);
    const engine = new Engine();
    const jobs = engine.dispatch([
      { title: 'Review one', type: 'review', prompt: 'Review one.', outputSchema: schema },
      { title: 'Review two', type: 'review', prompt: 'Review two.', outputSchema: schema },
    ]);
    const res = await results(engine, jobs.map((j) => j.id));
    expect(res.structuredContent.agreement).toBeUndefined();
  });

  it('adds nothing for copies without findings or for jobs that are not copies', async () => {
    await threeReviewers(['fine', 'fine', 'fine']);
    const engine = new Engine();
    const jobs = engine.dispatch([{ title: 'Review', type: 'review', prompt: 'Review it.', copies: 3 }]);
    const res = await results(engine, jobs.map((j) => j.id));
    expect(res.structuredContent.agreement).toBeUndefined();
  });

  it('keeps the copies of two tasks apart', async () => {
    await threeReviewers([{ findings: [{ line: 5 }] }, { findings: [{ line: 5 }] }, { findings: [{ line: 5 }] }]);
    const engine = new Engine();
    const jobs = engine.dispatch([
      { title: 'Review one', type: 'review', prompt: 'Review one.', copies: 2, outputSchema: schema },
      { title: 'Review two', type: 'review', prompt: 'Review two.', copies: 2, outputSchema: schema },
    ]);
    const res = await results(engine, jobs.map((j) => j.id));
    expect(res.structuredContent.agreement.map((g: any) => [g.title, g.copies, g.shared])).toEqual([
      ['Review one', 2, 1],
      ['Review two', 2, 1],
    ]);
  });
});
