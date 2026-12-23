import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import type { TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig, type MockCall } from './helpers.js';

// A checker and a follow-up get at most 20,000 characters of an answer. They got the first ones and no word about
// the rest, so a good text could fail for a missing end, a bad end could pass, and "fix the end" could not work.

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const said = (c: MockCall) => (c.body.messages as { content: string }[]).at(-1)!.content;
const isCheck = (c: MockCall) => said(c).includes("Check whether a worker's result");
// as many tokens as were sent, or the prompt would count as cut by the provider
const whole = (c: MockCall, text: string) => ({ json: chatReply(text, { prompt_tokens: Math.round(said(c).length / 4), completion_tokens: 5 }) });

async function start(answer: string) {
  const p = await mockProvider((c) => whole(c, isCheck(c) ? 'PASS\nfine' : answer));
  cleanups.push(p.close);
  writeConfig([
    account({ id: 'w', baseUrl: p.url, local: true, models: [makeModel('m1')] }),
    account({ id: 'c', baseUrl: p.url, local: true, models: [makeModel('m2')] }),
  ]);
  const engine = new Engine();
  const run = async (over: Partial<TaskSpec>) => {
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'write it', ...over }]);
    return (await engine.wait([job!.id], 15))[0]!;
  };
  return { p, run };
}
const LONG = `START ${'a'.repeat(9_994)}${'m'.repeat(70_020)}${'z'.repeat(9_996)} END`;

describe('a long answer', () => {
  it('reaches its checker with its start and its end, and the checker is told what is left out', async () => {
    const { p, run } = await start(LONG);
    expect((await run({ use: 'w', check: true, acceptance: 'has START and END' })).check!.status).toBe('pass');
    const sent = said(p.calls.find(isCheck)!);
    expect(sent).toContain(`START ${'a'.repeat(9_994)}\n[... 70020 characters left out here ...]\n${'z'.repeat(9_996)} END`);
    expect(sent).not.toContain('mm');
    // said outside the markers as well: what stands between them is the worker's
    expect(sent.slice(0, sent.indexOf('\n<<<RESULT-'))).toMatch(/omnitrix left out 70020 characters/);
  });

  it('reaches a follow-up the same way', async () => {
    const { p, run } = await start(LONG);
    const first = await run({ use: 'w' });
    await run({ followUpOf: first.id, prompt: 'fix the end' });
    const sent = said(p.calls.at(-1)!);
    expect(sent).toContain('omnitrix left out 70020 characters');
    expect(sent).toContain(`${'z'.repeat(9_996)} END`);
    expect(sent).not.toContain('mm');
  });

  it('is not said to be shortened when it fits', async () => {
    const fits = `START ${'a'.repeat(19_990)} END`;
    const { p, run } = await start(fits);
    const first = await run({ use: 'w', check: true, acceptance: 'has START and END' });
    await run({ followUpOf: first.id, prompt: 'more' });
    for (const sent of [said(p.calls.find(isCheck)!), said(p.calls.at(-1)!)]) {
      expect(sent).toContain(fits);
      expect(sent).not.toContain('left out');
    }
  });

  it('is never split inside a character', async () => {
    const emoji = String.fromCodePoint(0x1f600);
    const { p, run } = await start(`${'a'.repeat(9_999)}${emoji}${'m'.repeat(5_000)}${emoji}${'z'.repeat(9_999)}`);
    await run({ use: 'w', check: true, acceptance: 'fine' });
    const sent = said(p.calls.find(isCheck)!);
    expect(sent).toContain('[... 5004 characters left out here ...]');
    expect(sent.isWellFormed()).toBe(true);
  });
});
