import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { account, tempHome, writeConfig } from './helpers.js';
import { files } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { ACCEPTANCE_MAX, buildServer, PROMPT_MAX } from '../src/mcp.js';

async function connect() {
  const engine = new Engine();
  const server = buildServer(engine);
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(one), client.connect(two)]);
  return { engine, client };
}

const jobFiles = () => (fs.existsSync(files.jobs()) ? fs.readdirSync(files.jobs()).filter((f) => f.endsWith('.json')) : []);

describe('limits on the text fields of a task', () => {
  const base = { title: 't', type: 'writing', prompt: 'p' };
  const tooLong: [string, Record<string, unknown>][] = [
    ['prompt', { prompt: 'x'.repeat(PROMPT_MAX + 1) }],
    ['acceptance', { acceptance: 'x'.repeat(ACCEPTANCE_MAX + 1) }],
    ['repo', { repo: 'C:/' + 'x'.repeat(998) }],
    ['use', { use: 'a/' + 'x'.repeat(199) }],
  ];
  for (const [field, over] of tooLong) {
    it(`dispatch refuses a ${field} one character over its limit, and makes no job`, async () => {
      tempHome();
      writeConfig([account({ id: 'a' })]);
      const { client } = await connect();
      const res: any = await client.callTool({ name: 'dispatch', arguments: { tasks: [{ ...base, ...over }] } });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(new RegExp(field));
      expect(jobFiles()).toEqual([]);
      const preview: any = await client.callTool({ name: 'route_preview', arguments: { tasks: [{ ...base, ...over }] } });
      expect(preview.isError).toBe(true);
      await client.close();
    });
  }

  it('takes a prompt and an acceptance line at their limits', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'route_preview', arguments: { tasks: [{ ...base, prompt: 'x'.repeat(PROMPT_MAX), acceptance: 'y'.repeat(ACCEPTANCE_MAX) }] } });
    expect(res.isError).toBeFalsy();
    await client.close();
  });

  it('tells clients the limits in the input schema', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const { client } = await connect();
    const { tools } = await client.listTools();
    const task: any = (tools.find((t) => t.name === 'dispatch')!.inputSchema.properties as any).tasks.items.properties;
    expect([task.prompt.maxLength, task.acceptance.maxLength, task.repo.maxLength, task.use.maxLength]).toEqual([PROMPT_MAX, ACCEPTANCE_MAX, 1000, 200]);
    await client.close();
  });
});

describe('the task fields of route_preview', () => {
  it('are those of dispatch with the same limits, and only dispatch describes them', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const { client } = await connect();
    const { tools } = await client.listTools();
    const fields = (name: string) => (tools.find((t) => t.name === name)!.inputSchema.properties as any).tasks.items;
    const bare = (node: any): any => (Array.isArray(node) ? node.map(bare) : node && typeof node === 'object' ? Object.fromEntries(Object.entries(node).filter(([k, v]) => k !== 'description' || typeof v !== 'string').map(([k, v]) => [k, bare(v)])) : node);
    expect(fields('dispatch').properties.privacy.description).toMatch(/private/);
    expect(JSON.stringify(fields('route_preview'))).not.toContain('"description"');
    expect(fields('route_preview')).toEqual(bare(fields('dispatch')));
    await client.close();
  });
});

describe('the escalate description', () => {
  it('names every way omnitrix can tell that the cheap attempt failed', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const { client } = await connect();
    const { tools } = await client.listTools();
    const escalate: string = (tools.find((t) => t.name === 'dispatch')!.inputSchema.properties as any).tasks.items.properties.escalate.description;
    expect(escalate).toMatch(/Needs check, output_schema, or test for a code task/);
    expect(escalate).toMatch(/does not match output_schema/);
    const skill = fs.readFileSync('skills/delegation/SKILL.md', 'utf8');
    expect(skill).toMatch(/`escalate` true with `check`, with `output_schema`, or with `test` for code/);
    await client.close();
  });
});
