import { expect, it, vi } from 'vitest';
import { DriverError } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A program that was stopped can print once more while the next attempt runs already. That must not make a silent
// worker look busy.

const outputs: (() => void)[] = [];
let finish: (() => void) | undefined;
vi.mock('../src/drivers/index.js', async (original) => ({
  ...(await original<typeof import('../src/drivers/index.js')>()),
  runDriver: async (req: { onOutput?: () => void }) => {
    outputs.push(req.onOutput!);
    if (outputs.length === 1) throw new DriverError('it crashed', 'server');
    await new Promise<void>((resolve) => { finish = resolve; });
    return { text: 'fine' };
  },
}));

it('does not count the output of a stopped program for the attempt that follows', async () => {
  tempHome();
  writeConfig(['a', 'b'].map((id) => account({ id, local: true })));
  const { Engine } = await import('../src/engine.js');
  const engine = new Engine();
  const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'p' }]);
  await vi.waitFor(() => expect(finish).toBeDefined(), 20_000);
  outputs[0]!();
  expect(engine.getJob(job!.id)!.lastOutputAt).toBeUndefined();
  outputs[1]!();
  expect(engine.getJob(job!.id)!.lastOutputAt).toBeGreaterThan(0);
  finish!();
  expect((await engine.wait([job!.id], 20))[0]).toMatchObject({ status: 'done' });
}, 60_000);
