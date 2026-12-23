import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { account, tempHome, writeConfig } from './helpers.js';
import { files, writeJson } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';

async function connect() {
  const engine = new Engine();
  const server = buildServer(engine);
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(one), client.connect(two)]);
  return { engine, client };
}

function seed(id: string, over: Record<string, unknown>) {
  fs.mkdirSync(files.jobs(), { recursive: true });
  writeJson(path.join(files.jobs(), `${id}.json`), {
    id, status: 'done', createdAt: Date.now(), updatedAt: Date.now(), attempts: [], accountId: 'a', model: 'm', preview: 'done',
    task: { title: 'edit', type: 'writing', prompt: 'p' },
    ...over,
  });
}

describe('pool_status with damaged or unsavable data', () => {
  it('shows an account whose limits were edited to a number without end or to text', async () => {
    tempHome();
    writeConfig([account({ id: 'a', limits: { requestsPerDay: 987654, requestsPerWeek: '50' as unknown as number, tokensPerDay: 'many' as unknown as number } })]);
    fs.writeFileSync(files.config(), fs.readFileSync(files.config(), 'utf8').replace('987654', '1e400'));
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'pool_status', arguments: {} });
    expect(res.isError).toBeFalsy();
    // the limit that can still be read holds
    expect(res.structuredContent.accounts[0].windows).toEqual([expect.objectContaining({ name: '7 days', limit: 50, remaining: 50 })]);
    await client.close();
  });

  it('counts a usage line without token counts as no tokens', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    fs.appendFileSync(files.ledger(), JSON.stringify({ ts: Date.now(), accountId: 'a', jobId: 'j0001', ok: true }) + '\n');
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'pool_status', arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.delegated).toMatchObject({ jobs: 1, tokens: 0 });
    await client.close();
  });

  it('shows a job whose saved token counts are missing without failing get_results', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    seed('jnotokens01', { usage: { inputTokens: 5 } });
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'get_results', arguments: { job_ids: ['jnotokens01'], wait_seconds: 0 } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.jobs[0].tokens).toBe(5);
    await client.close();
  });

  it('still returns the pool when the Claude usage it was given cannot be saved', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const { client } = await connect();
    const denied = Object.assign(new Error(`EACCES: permission denied, mkdir '${path.dirname(files.lead())}'`), { code: 'EACCES' });
    const spy = vi.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => {
      throw denied;
    });
    try {
      const res: any = await client.callTool({ name: 'pool_status', arguments: { claude_usage: [{ window: '5 hours', used_percent: 40 }] } });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent.accounts.map((a: any) => a.id)).toEqual(['a']);
      expect(res.content[0].text).toMatch(/could not be saved/);
      expect(res.content[0].text).not.toMatch(/EACCES/);
      expect(res.structuredContent.lead_unsaved).toBe(true);
    } finally {
      spy.mockRestore();
    }
    await client.close();
  });

  it('says so when the figures cannot be written, also with no accounts', async () => {
    tempHome();
    writeConfig([]);
    const { client } = await connect();
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('lead-quota.json')) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      return rename(from, to);
    });
    try {
      const res: any = await client.callTool({ name: 'pool_status', arguments: { claude_usage: [{ window: '7 days', used_percent: 10 }] } });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({ total: 0, lead_unsaved: true });
      expect(res.content[0].text).toMatch(/could not be saved/);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readdirSync(path.dirname(files.lead())).filter((f) => f.startsWith('lead-quota'))).toEqual([]);
    await client.close();
  });

  it('leaves lead_unsaved out when the figures were saved', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'pool_status', arguments: { claude_usage: [{ window: '7 days', used_percent: 10 }] } });
    expect(res.structuredContent.lead_unsaved).toBeUndefined();
    expect(res.structuredContent.lead.windows).toEqual([{ name: '7 days', used_percent: 10, resets_at: null }]);
    await client.close();
  });

  it('still describes claude_usage to clients as a list of one or two windows', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const { client } = await connect();
    const { tools } = await client.listTools();
    const usage: any = (tools.find((t) => t.name === 'pool_status')!.inputSchema.properties as any).claude_usage;
    expect(usage).toMatchObject({ type: 'array', minItems: 1, maxItems: 2 });
    await client.close();
  });

  it('refuses the same Claude usage window twice', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'pool_status', arguments: { claude_usage: [{ window: '5 hours', used_percent: 40 }, { window: '5 hours', used_percent: 90 }] } });
    expect(res.isError).toBe(true);
    expect(fs.existsSync(files.lead())).toBe(false);
    await client.close();
  });
});
