import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { files, loadHealth } from '../src/store.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// Another process pauses the account in the instant between this process deciding that its success is the latest
// news and writing "ready". The pause lands on disk just before the write, as it would from another process.
let armed = false;
function pauseFromAnotherProcess(): void {
  if (!armed) return;
  armed = false;
  const now = Date.now();
  const current = fs.existsSync(files.health()) ? JSON.parse(fs.readFileSync(files.health(), 'utf8')) : {};
  fs.writeFileSync(files.health(), JSON.stringify({ ...current, a: { state: 'cooling', reason: 'rate limited, seen by another process', until: now + 60_000, at: now } }));
}

vi.mock('../src/store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/store.js')>();
  const wrapped: Record<string, unknown> = {
    saveHealth: (update: Record<string, { state?: string }>) => {
      if (update.a?.state === 'ready') pauseFromAnotherProcess();
      return real.saveHealth(update as never);
    },
  };
  const update = (real as Record<string, unknown>).updateHealth as ((...a: unknown[]) => unknown) | undefined;
  if (update) wrapped.updateHealth = (...args: unknown[]) => {
    pauseFromAnotherProcess();
    return update(...args);
  };
  return { ...real, ...wrapped };
});

describe('an account paused by another process during a success', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });

  it('stays paused: the success does not write "ready" over the newer pause', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: chatReply('done') }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    armed = true;
    const errors = vi.spyOn(process.stderr, 'write');
    try {
      const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
      const [done] = await engine.wait([job!.id], 15);
      expect(done!.status).toBe('done');
      expect(armed).toBe(false);
      expect(loadHealth().a).toMatchObject({ state: 'cooling', reason: 'rate limited, seen by another process' });
      // kept because it was newer, not because the write failed
      expect(errors.mock.calls.map((c) => String(c[0])).filter((t) => t.includes('could not save account health'))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  }, 20_000);

  it('becomes ready after a success when nothing newer was written', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: chatReply('done') }));
    closers.push(p.close);
    writeConfig([account({ id: 'a', baseUrl: p.url, local: true })]);
    const engine = new Engine();
    armed = false;
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
    await engine.wait([job!.id], 15);
    expect(loadHealth().a).toMatchObject({ state: 'ready' });
    // this process's own copy, which it routes by, says the same
    expect((engine as unknown as { health: Record<string, { state: string }> }).health.a).toMatchObject({ state: 'ready' });
  }, 20_000);
});
