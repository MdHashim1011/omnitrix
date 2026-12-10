import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { seatCosts, seatsTaken, takeSeat } from '../src/seats.js';
import { files, loadConfig, saveConfig, writeJson } from '../src/store.js';
import { fingerprint } from '../src/team.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// After the computer sleeps for longer than the heartbeat allows, every other process looks dead until its next
// beat, though its pid is alive and its request still runs. Its seat must still count, and must not be deleted.
const OTHER = `${process.pid}.0ther5ee`;

function seatOfSleeper(accountId: string, jobId: string, usd = 0): string {
  fs.mkdirSync(files.jobs(), { recursive: true });
  writeJson(path.join(files.jobs(), `${jobId}.json`), { id: jobId, status: 'running', owner: OTHER, pid: process.pid, createdAt: Date.now(), updatedAt: Date.now(), attempts: [], task: { title: 'x', type: 'writing', prompt: 'p' } });
  fs.mkdirSync(files.owners(), { recursive: true });
  const beat = path.join(files.owners(), OTHER);
  fs.writeFileSync(beat, '');
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(beat, old, old);
  const dir = path.join(files.seats(), accountId);
  fs.mkdirSync(dir, { recursive: true });
  const seat = path.join(dir, `${process.pid}-${jobId}`);
  fs.writeFileSync(seat, usd ? String(usd) : '');
  return seat;
}

describe('seats of a live process whose heartbeat is old', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });

  it('still count, and are kept, while owners are not judged', () => {
    tempHome();
    const seat = seatOfSleeper('acct', 'jsleeper000001', 0.5);
    expect(seatsTaken('acct', false)).toBe(1);
    expect(seatCosts('acct', false)).toBe(0.5);
    expect(takeSeat('acct', 1, 'jmine00000001', undefined, false)).toBeUndefined();
    expect(fs.existsSync(seat)).toBe(true);
  });

  it('are freed once owners are judged again and the heartbeat is still old', () => {
    tempHome();
    const seat = seatOfSleeper('acct', 'jsleeper000002', 0.5);
    expect(seatsTaken('acct')).toBe(0);
    expect(seatCosts('acct')).toBe(0);
    expect(takeSeat('acct', 1, 'jmine00000002')).toBeDefined();
    expect(fs.existsSync(seat)).toBe(false);
  });

  type Clock = { lastTick: number; steadySince: number; awakeSince: number };
  const now = () => Date.now();
  const cases: [string, ((c: Clock) => void) | undefined][] = [
    // the one-second tick did not run while the computer slept
    ['has just woken', (c) => { c.lastTick = now() - 20 * 60_000; c.awakeSince = now() - 30 * 60_000; }],
    // its own beat has run on time again for a few seconds, but the other process is held up, as by a slow git call
    ['woke a few seconds ago', (c) => { c.lastTick = now(); c.steadySince = c.awakeSince = now() - 4000; }],
    // started right after the wake, before the other processes beat again
    ['has just started', undefined],
  ];
  for (const [when, set] of cases) {
    it(`keep a job waiting in a process that ${when}`, async () => {
      tempHome();
      const p = await mockProvider(() => ({ json: chatReply('done') }));
      closers.push(p.close);
      writeConfig([account({ id: 'a', baseUrl: p.url, local: true, concurrency: 1 })]);
      const engine = new Engine();
      const seat = seatOfSleeper('a', `jsleeper0000${when.length}`);
      set?.(engine as unknown as Clock);
      const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
      await new Promise((r) => setTimeout(r, 1200));
      expect(p.calls).toHaveLength(0);
      expect(fs.existsSync(seat)).toBe(true);
      expect(engine.getJob(job!.id)!.status).toBe('queued');
      engine.cancel(job!.id);
    }, 20_000);
  }

  it('are freed by a process that has been awake for longer than a heartbeat may be old', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: chatReply('done') }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true, concurrency: 1 })]);
    const engine = new Engine();
    const seat = seatOfSleeper('a', 'jsleeper000009');
    (engine as unknown as Clock).awakeSince = now() - 11 * 60_000;
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
    const [done] = await engine.wait([job!.id], 10);
    expect(done!.status).toBe('done');
    expect(fs.existsSync(seat)).toBe(false);
  }, 20_000);

  it('count in routing and in team budgets in a process that has just woken', () => {
    const home = tempHome();
    writeConfig([account({ id: 'a', concurrency: 2, limits: { requestsPerMinute: 1 } }), account({ id: 'mine', priority: 5000 })]);
    const file = path.join(home, 'omnitrix.team.json');
    const text = JSON.stringify({
      version: 1,
      name: 'Acme',
      accounts: [{ id: 'acme-api', provider: 'custom-openai', keyEnv: 'ACME_SLEEP_KEY', baseUrl: 'https://placeholder.invalid/v1', models: ['team-model'] }],
      prices: { 'team-model': { input: 2, output: 8 } },
      budgets: { usdPerDay: 1 },
    });
    fs.writeFileSync(file, text);
    const cfg = loadConfig();
    cfg.settings.team = { file, user: 'dev@acme.com', sha256: fingerprint(text) };
    saveConfig(cfg);
    process.env.ACME_SLEEP_KEY = 'test-key';
    closers.push(async () => { delete process.env.ACME_SLEEP_KEY; });
    const engine = new Engine();
    seatOfSleeper('a', 'jsleeper000004');
    seatOfSleeper('acme-api', 'jsleeper000005', 1.2);
    (engine as unknown as { lastTick: number }).lastTick = Date.now() - 20 * 60_000;
    const preview = engine.preview({ title: 't', type: 'writing', prompt: 'q' });
    expect(preview.rejected).toContainEqual(expect.objectContaining({ accountId: 'a' }));
    expect(preview.rejected).toContainEqual(expect.objectContaining({ accountId: 'acme-api', reason: expect.stringMatching(/\(\$1\.20 of \$1\.00\)/) }));
  });
});
