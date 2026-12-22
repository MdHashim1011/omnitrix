import fs from 'node:fs';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { files, writeJson } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

// route_preview judges each task alone: one that dispatch would refuse, or one that cannot be previewed,
// says why, and the other tasks of the call are still previewed.

async function connect(engine = new Engine()) {
  const server = buildServer(engine);
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(one), client.connect(two)]);
  return { engine, client };
}

describe('route_preview, task by task', () => {
  it('shows the reason for each task that dispatch would refuse, and previews the rest', async () => {
    tempHome();
    writeConfig([account({ id: 'a' }), account({ id: 'b' })]);
    fs.mkdirSync(files.jobs(), { recursive: true });
    writeJson(path.join(files.jobs(), 'jqueuedjob1.json'), { id: 'jqueuedjob1', status: 'queued', createdAt: Date.now(), updatedAt: Date.now(), attempts: [], owner: 'elsewhere', pid: process.pid, task: { title: 'x', type: 'writing', prompt: 'p' } });
    const { client } = await connect();
    const tasks = [
      { title: 'c1', type: 'code', prompt: 'p' },
      { title: 'c2', type: 'writing', prompt: 'p', escalate: true, check: true, acceptance: 'ok', use: 'a' },
      { title: 'c3', type: 'writing', prompt: 'p', check: true },
      { title: 'c4', type: 'writing', prompt: 'p', follow_up_of: 'jqueuedjob1' },
      { title: 'ok', type: 'writing', prompt: 'p' },
    ];
    const r: any = await client.callTool({ name: 'route_preview', arguments: { tasks } });
    expect(r.isError).toBeFalsy();
    const text: string = r.content[0].text;
    expect(text).toMatch(/## c1 \(code\)\n {2}dispatch would refuse it: .*code tasks need "repo"/);
    expect(text).toMatch(/## c2 \(writing\)\n {2}dispatch would refuse it: .*cannot be combined with use/);
    expect(text).toMatch(/## c3 \(writing\)\n {2}dispatch would refuse it: .*a check needs "acceptance"/);
    expect(text).toMatch(/## c4 \(writing\)\n {2}dispatch would refuse it: .*follow_up_of must name a job that has finished/);
    expect(text).toMatch(/## ok \(writing\)\n {2}1\. [ab]\//);
    await client.close();
  });

  it('says a task could not be previewed when routing it fails, and goes on with the next', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const engine = new Engine();
    const real = engine.previewTask.bind(engine);
    vi.spyOn(engine, 'previewTask').mockImplementation((t) => {
      if (t.title === 'bad') throw new Error('stats.json is damaged');
      return real(t);
    });
    const { client } = await connect(engine);
    const r: any = await client.callTool({ name: 'route_preview', arguments: { tasks: [{ title: 'bad', type: 'writing', prompt: 'p' }, { title: 'ok', type: 'writing', prompt: 'p' }] } });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toMatch(/## bad \(writing\)\n {2}could not be previewed: stats\.json is damaged\n## ok \(writing\)\n {2}1\. a\//);
    await client.close();
  });
});
