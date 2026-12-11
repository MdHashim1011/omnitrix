import fs from 'node:fs';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import type { Skills } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

// check: true is refused at dispatch when no account could ever check the result: the checker is another
// account than the worker, answers without tools, keeps the task's privacy and is not much weaker than the
// worker. Before, dispatch asked only whether any account without tools was enabled, and the check then
// ended "unavailable" after the worker had spent its quota.

let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(() => {});

const jobFiles = () => (fs.existsSync(files.jobs()) ? fs.readdirSync(files.jobs()).filter((f) => f.endsWith('.json')) : []);
const all = (n: number): Skills => ({ coding: n, reasoning: n, writing: n, longContext: n, vision: n, speed: n });
const agent = () => account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') });
const task = { title: 'w', type: 'writing' as const, prompt: 'p', check: true, acceptance: 'a list' };

describe('a check that no account could ever run', () => {
  it('is refused when the only account without tools is the worker itself', () => {
    writeConfig([account({ id: 'api' })]);
    const engine = new Engine();
    expect(() => engine.dispatch([task])).toThrow(/check/);
    expect(jobFiles()).toEqual([]);
  });

  it('is refused when the task is held to that account', () => {
    writeConfig([agent(), account({ id: 'api' })]);
    const engine = new Engine();
    expect(() => engine.dispatch([{ ...task, use: 'api', strict: true }])).toThrow(/check/);
    // with an agent program that can do the work, the API account is free to check it
    expect(engine.dispatch([{ ...task, use: 'cx', strict: true }])).toHaveLength(1);
  });

  it('is refused for a secret task when every other account runs in the cloud', () => {
    writeConfig([account({ id: 'loc', local: true, baseUrl: 'http://127.0.0.1:1/v1' }), account({ id: 'api' })]);
    const engine = new Engine();
    expect(() => engine.dispatch([{ ...task, privacy: 'secret' }])).toThrow(/check/);
    // a private task may be checked in the cloud
    expect(engine.dispatch([{ ...task, privacy: 'private' }])).toHaveLength(1);
  });

  it('is refused when every possible checker is much weaker than the worker', () => {
    writeConfig([account({ id: 'strong', models: [makeModel('big', { skills: all(10) })] }), account({ id: 'weak', models: [makeModel('tiny', { skills: all(1) })] })]);
    const engine = new Engine();
    expect(() => engine.dispatch([{ ...task, use: 'strong', strict: true }])).toThrow(/check/);
    // the strong model can check the weak one
    expect(engine.dispatch([{ ...task, use: 'weak', strict: true }])).toHaveLength(1);
  });

  it('is refused when the other accounts are all agent programs', () => {
    const second = account({ id: 'cx2', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx2') });
    writeConfig([agent(), second]);
    const engine = new Engine();
    expect(() => engine.dispatch([task])).toThrow(/check/);
  });

  it('is accepted when two accounts can check each other', () => {
    writeConfig([account({ id: 'a' }), account({ id: 'b' })]);
    const engine = new Engine();
    expect(engine.dispatch([task])).toHaveLength(1);
    expect(engine.refusal(task)).toBeUndefined();
  });
});

describe('a follow-up with a check', () => {
  it('is judged as dispatch sends it, on the earlier model and with the earlier privacy', () => {
    // b may train on prompts, so a private task cannot run there; the earlier job was public and ran on b,
    // so the follow-up goes to b, and a can check it
    writeConfig([account({ id: 'a' }), account({ id: 'b', trainsOnData: true })], { protectPrivate: true });
    const now = Date.now();
    const earlier = { id: 'jearlier01', task: { title: 'e', type: 'writing', prompt: 'p', privacy: 'public' }, status: 'done', accountId: 'b', model: 'test-model', preview: 'an answer', createdAt: now, updatedAt: now, attempts: [] };
    fs.mkdirSync(files.jobs(), { recursive: true });
    fs.writeFileSync(path.join(files.jobs(), 'jearlier01.json'), JSON.stringify(earlier));
    const engine = new Engine();
    const followUp = { ...task, followUpOf: 'jearlier01' };
    expect(engine.refusal(followUp)).toBeUndefined();
    expect(engine.dispatch([followUp])).toHaveLength(1);
  });
});

describe('a follow-up that dispatch would refuse', () => {
  it('has the reason from refusal', () => {
    writeConfig([account({ id: 'a' })]);
    const engine = new Engine();
    expect(engine.refusal({ title: 'f', type: 'writing', prompt: 'p', followUpOf: 'jnosuchjob1' })).toMatch(/follow_up_of/);
  });

  it('is shown as refused by route_preview, and the other tasks are still previewed', async () => {
    writeConfig([account({ id: 'a' })]);
    const server = buildServer(new Engine());
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    try {
      const r: any = await client.callTool({ name: 'route_preview', arguments: { tasks: [{ title: 'f', type: 'writing', prompt: 'p', follow_up_of: 'jnosuchjob1' }, { title: 'w', type: 'writing', prompt: 'p' }] } });
      expect(r.isError).toBeFalsy();
      const text: string = r.content[0].text;
      expect(text).toMatch(/## f \(writing\)\n {2}dispatch would refuse it: .*follow_up_of/);
      expect(text).toMatch(/## w \(writing\)\n {2}1\. a\//);
    } finally {
      await client.close();
    }
  });
});
