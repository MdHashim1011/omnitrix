import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { account, tempHome, writeConfig } from './helpers.js';
import { files } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { ACCEPTANCE_MAX, buildServer, PROMPT_MAX, taskSchema } from '../src/mcp.js';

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

describe('a task that breaks a rule of a field', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `f${i}`);
  // every limit and format of each field, so that a field of route_preview that lost one shows here
  const bad: Record<string, unknown[]> = {
    title: [undefined, '', 'x'.repeat(201)],
    type: [undefined, 'poetry'],
    prompt: [undefined, '', 'x'.repeat(PROMPT_MAX + 1)],
    acceptance: ['x'.repeat(ACCEPTANCE_MAX + 1)],
    privacy: ['open'],
    files: ['a.ts', [''], ['x'.repeat(1001)], ['a\nb'], ['a\u007fb'], many(51)],
    repo: ['x'.repeat(1001)],
    use: ['x'.repeat(201)],
    strict: ['yes'],
    size: ['huge'],
    effort: ['extreme'],
    check: ['yes'],
    fast: ['yes'],
    skill: ['../other'],
    web: ['yes'],
    route: ['', 'x'.repeat(41)],
    escalate: ['yes'],
    output_schema: ['string'],
    to_file: ['yes'],
    follow_up_of: ['../config'],
    copies: [1, 6, 2.5],
    test: ['npm test', [], [''], ['x'.repeat(501)], ['a\0b'], many(31)],
  };

  it('is refused by route_preview with the words of dispatch', async () => {
    expect(Object.keys(bad).sort()).toEqual(Object.keys(taskSchema.shape).sort());
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const { client } = await connect();
    for (const [field, values] of Object.entries(bad)) {
      for (const value of values) {
        const args = { tasks: [{ title: 't', type: 'writing', prompt: 'p', [field]: value }] };
        const said = async (name: string) => {
          const r: any = await client.callTool({ name, arguments: args });
          expect(r.isError, `${name} ${field} ${JSON.stringify(value)?.slice(0, 40)}`).toBe(true);
          return r.content[0].text.replaceAll(name, 'TOOL');
        };
        const refusal = await said('dispatch');
        expect(refusal).toContain(field);
        // the schema refused it, not a later check
        expect(refusal).toMatch(/validation/i);
        expect(await said('route_preview')).toBe(refusal);
      }
    }
    expect(jobFiles()).toEqual([]);
    await client.close();
  });
});

describe('what Claude loads before its first dispatch', () => {
  it('still holds the rules that keep a hand-over safe', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const { client } = await connect();
    const { tools } = await client.listTools();
    const said = (name: string) => tools.find((t) => t.name === name)!;
    const task = (said('dispatch').inputSchema.properties as any).tasks.items.properties;
    expect(task.privacy.description).toMatch(/private \(default\): no accounts flagged as possibly training on prompts.*secret: local models only.*public: only for material that is already public/);
    expect(task.web.description).toMatch(/put nothing confidential in the prompt or files/);
    expect(task.test.description).toMatch(/without a sandbox, so give one only for repositories whose tests the user would run/);
    expect(task.route.description).toMatch(/claude \(only when the user asks/);
    expect(task.prompt.description).toMatch(/sees nothing of this conversation.*greatest length.*path:line/);
    expect(said('read_output').description).toMatch(/untrusted/);
    expect(said('rate_result').description).toMatch(/keeps its privacy level and check/);
    await client.close();
  });

  it('stays small: names, descriptions and input fields of the four tools that a hand-over uses', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const { client } = await connect();
    const { tools } = await client.listTools();
    const four = tools.filter((t) => ['dispatch', 'get_results', 'read_output', 'rate_result'].includes(t.name));
    // it was 10,724 characters, about 3,500 tokens, in every session that uses the pool, and later 9,373
    expect(JSON.stringify(four.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))).length).toBeLessThan(6800);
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
    const options = fs.readFileSync('skills/delegation/options.md', 'utf8');
    expect(options).toMatch(/`escalate` true with `check`, with `output_schema`, or with `test` for code/);
    await client.close();
  });
});
