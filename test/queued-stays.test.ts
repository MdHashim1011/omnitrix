import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { files } from '../src/store.js';
import type { Job } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A server whose client had gone finished the job that ran and the one behind it, but ended at once when its only job
// waited for an account that rested, and that job was lost.

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const records = (): Job[] => fs.readdirSync(files.jobs()).filter((n) => /^j\w+\.json$/.test(n)).map((n) => JSON.parse(fs.readFileSync(path.join(files.jobs(), n), 'utf8')));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Starts the real server, sends `tasks` and closes its input once `ready`; gives how long it then lived. */
async function leave(tasks: object[], ready: () => boolean): Promise<{ ms: number; code: number | null }> {
  const env: Record<string, string | undefined> = { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', CI: '1' };
  const child = spawn(process.execPath, [path.resolve('dist/cli.js'), 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  cleanups.push(() => child.kill());
  let said = '';
  child.stdout.on('data', (d) => (said += d));
  child.stderr.on('data', (d) => (said += d));
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 20_000; !done() && Date.now() < end; ) await sleep(50);
    expect(done(), said).toBe(true);
  };
  const ended = new Promise<number | null>((r) => child.on('exit', r));
  const send = (o: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  await until(() => said.includes('"id":1'));
  send({ method: 'notifications/initialized' });
  if (tasks.length) send({ id: 2, method: 'tools/call', params: { name: 'dispatch', arguments: { tasks } } });
  await until(ready);
  const t = Date.now();
  child.stdin.end();
  const code = await Promise.race([ended, sleep(25_000).then(() => -1)]);
  return { ms: Date.now() - t, code };
}

describe('a server whose client has gone', () => {
  it('stays for a job that waits for a rest, then ends', async () => {
    // the server also asks for the model list when it starts
    let asked = 0;
    const p = await mockProvider((c) => (c.path.endsWith('/models') ? { json: { data: [{ id: 'test-model' }] } } : ++asked === 1 ? { status: 429, headers: { 'retry-after': '4' }, json: { error: { message: 'slow down' } } } : { json: chatReply('done after all') }));
    cleanups.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const { ms, code } = await leave([{ title: 'w', type: 'writing', prompt: 'p' }], () => fs.existsSync(files.jobs()) && records().some((j) => j.status === 'queued' && !!j.waitingUntil));
    expect(records()).toMatchObject([{ status: 'done', preview: 'done after all' }]);
    expect(code).toBe(0);
    expect(ms).toBeLessThan(20_000);
  }, 60_000);

  it('ends at once when it has no job', async () => {
    writeConfig([account({ id: 'a' })]);
    const { ms, code } = await leave([], () => fs.existsSync(files.jobs()));
    expect(code).toBe(0);
    expect(ms).toBeLessThan(10_000);
  }, 60_000);
});

describe('the timer of an engine', () => {
  const holds = (e: Engine) => ((e as any).timer as NodeJS.Timeout).hasRef();

  it('holds the process only while a job of its own is queued, and for half an hour at most', async () => {
    const p = await mockProvider(() => ({ json: chatReply('x'), delayMs: 1500 }));
    cleanups.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true, concurrency: 1 })]);
    const engine = new Engine();
    expect(holds(engine)).toBe(false);
    const t = { title: 'w', type: 'writing' as const, prompt: 'p' };
    const [, second] = engine.dispatch([t, t]);
    // at once, since the client can leave before the next tick
    expect(holds(engine)).toBe(true);
    second!.createdAt = Date.now() - 31 * 60_000;
    (engine as any).tick();
    expect(second!.status).toBe('queued');
    expect(holds(engine)).toBe(false);
    second!.createdAt = Date.now();
    (engine as any).tick();
    expect(holds(engine)).toBe(true);
    engine.cancel(second!.id);
    (engine as any).tick();
    expect(holds(engine)).toBe(false);
  }, 30_000);
});
