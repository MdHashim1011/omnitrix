import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeEach, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { saveHealth } from '../src/store.js';
import type { AccountHealth } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

// The mod of the plugin asks the user before it sends work out, and tells them who could get it.
const claude = () => account({ id: 'cl', provider: 'claude-code', driver: 'cli', baseUrl: undefined, models: [makeModel('default')] });
const task = { title: 'r', type: 'review' as const, prompt: 'p' };
const engines: Engine[] = [];
const takers = () => { const e = new Engine(); engines.push(e); return e.takers(task); };
const resting = (): AccountHealth => ({ state: 'cooling', until: Date.now() + 600_000 }) as AccountHealth;

beforeEach(() => { tempHome(); });
afterAll(() => Promise.all(engines.map((e) => e.close())));

it('names the company of every account that may get the task, also one that rests now', () => {
  writeConfig([
    account({ id: 'a', provider: 'deepseek' }),
    account({ id: 'b', provider: 'mistral', trainsOnData: true }),
    account({ id: 'c', provider: 'codex', driver: 'cli', baseUrl: undefined, enabled: false, models: [makeModel('default')] }),
    account({ id: 'd', provider: 'groq' }),
    account({ id: 'e', provider: 'groq' }),
  ]);
  saveHealth({ a: resting() });
  expect(takers().sort()).toEqual(['DeepSeek', 'Groq']);
  saveHealth({ d: resting(), e: resting() });
  expect(takers()).toEqual([]);
});

it('says it when a provider may train on prompts and the user allowed private tasks there', () => {
  writeConfig([account({ id: 'b', provider: 'mistral', trainsOnData: true })], { protectPrivate: false });
  expect(takers()).toEqual(['Mistral, which may train on prompts']);
});

it('names an address that the user added by its host, and a model on this computer as that', () => {
  writeConfig([
    account({ id: 'l', provider: 'ollama', local: true, baseUrl: 'http://127.0.0.1:1/v1' }),
    account({ id: 'x', provider: 'custom-openai', baseUrl: 'https://llm.example.com/v1' }),
    account({ id: 'y', provider: 'custom-openai', baseUrl: 'http://192.168.1.9:1/v1', local: true }),
  ]);
  expect(takers().sort()).toEqual(['192.168.1.9', 'a model on this computer', 'llm.example.com']);
});

it('leaves out the Claude plan of the user, and is empty without another account', () => {
  writeConfig([claude()]);
  expect(takers()).toEqual([]);
  writeConfig([claude(), account({ id: 'd', provider: 'groq' })]);
  expect(takers()).toEqual(['Groq']);
  writeConfig([]);
  expect(takers()).toEqual([]);
});

it('is a line of route_preview, left out when nobody can take the task', async () => {
  writeConfig([account({ id: 'a', provider: 'deepseek' })]);
  const engine = new Engine();
  const server = buildServer(engine);
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [one, two] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(one), client.connect(two)]);
  try {
    const r: any = await client.callTool({ name: 'route_preview', arguments: { tasks: [task, { ...task, privacy: 'secret' }] } });
    expect(r.content[0].text.match(/^ *may go to.*$/gm)).toEqual(['  may go to: DeepSeek']);
  } finally {
    await client.close();
    await engine.close();
  }
});
