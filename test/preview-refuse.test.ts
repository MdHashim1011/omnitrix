import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { account, tempHome, writeConfig } from './helpers.js';

// route_preview shows what dispatch would do with a task, so a task that dispatch would refuse is shown as
// refused, with the reason, instead of with the accounts that would get it.

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function plainDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-preview-plain-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('a task that dispatch would refuse', () => {
  it('has the reason from refusal, and a valid one has none', () => {
    writeConfig([account({ id: 'a' })]);
    const engine = new Engine();
    expect(engine.refusal({ title: 'r', type: 'review', prompt: 'p', repo: plainDir() })).toMatch(/not a git repository/);
    expect(engine.refusal({ title: 'w', type: 'writing', prompt: 'p' })).toBeUndefined();
  });

  it('is shown as refused by route_preview', async () => {
    writeConfig([account({ id: 'a' })]);
    const server = buildServer(new Engine());
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(one), client.connect(two)]);
    try {
      const r: any = await client.callTool({ name: 'route_preview', arguments: { tasks: [{ title: 'r', type: 'review', prompt: 'p', repo: plainDir() }, { title: 'w', type: 'writing', prompt: 'p' }] } });
      const text: string = r.content[0].text;
      expect(text).toMatch(/## r \(review\)\n {2}dispatch would refuse it: .*not a git repository/);
      // a refused task lists no accounts
      expect(text).not.toMatch(/## r \(review\)\n[^#]*\b1\. /);
      // the valid task is still previewed as before
      expect(text).toMatch(/## w \(writing\)\n {2}1\. a\//);
      // escalate may rest on output_schema, which the preview passes on to the checks
      const s: any = await client.callTool({ name: 'route_preview', arguments: { tasks: [{ title: 'e', type: 'bulk', prompt: 'p', escalate: true, output_schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } }] } });
      expect(s.content[0].text).not.toMatch(/refuse/);
    } finally {
      await client.close();
    }
  });
});
