import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { files } from '../src/store.js';
import { LedgerTail, readLedger } from '../src/usage.js';
import { tempHome } from './helpers.js';

// Another process starts compacting in the instant between this reader's first look and its read: it renames the
// ledger to its own .compacting file, and other processes then start a fresh ledger.
const record = (i: number) => JSON.stringify({ ts: Date.now() - 1000, accountId: 'a', model: 'm', inputTokens: i, outputTokens: 1, ok: true });

function seed(n: number): string {
  tempHome();
  fs.mkdirSync(path.dirname(files.ledger()), { recursive: true });
  const live = files.ledger();
  fs.writeFileSync(live, Array.from({ length: n }, (_, i) => record(i)).join('\n') + '\n');
  return live;
}

/** On the first touch of the ledger by `fn`, renames it as a compacting process would, and maybe starts a new one. */
function compactOnFirstTouch(live: string, fns: ('statSync' | 'openSync' | 'readFileSync')[], freshLines = 0) {
  let done = false;
  const spies = fns.map((name) =>
    vi.spyOn(fs, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (!done && args[0] === live) {
        done = true;
        spies.forEach((s) => s.mockRestore());
        fs.renameSync(live, `${live}.compacting.424242`);
        if (freshLines) fs.writeFileSync(live, Array.from({ length: freshLines }, (_, i) => record(100 + i)).join('\n') + '\n');
      }
      return (fs[name] as (...a: unknown[]) => unknown)(...args);
    } as never),
  );
  return () => spies.forEach((s) => s.mockRestore());
}

describe('reading the usage ledger while another process compacts it', () => {
  const undo: (() => void)[] = [];
  afterEach(() => {
    while (undo.length) undo.pop()!();
  });

  it('the running reader does not see usage drop to nothing', () => {
    const live = seed(5);
    undo.push(compactOnFirstTouch(live, ['statSync', 'openSync']));
    expect(new LedgerTail().read(0)).toHaveLength(5);
  });

  it('the running reader counts the old lines too once a fresh ledger has started', () => {
    const live = seed(5);
    undo.push(compactOnFirstTouch(live, ['statSync', 'openSync'], 2));
    expect(new LedgerTail().read(0)).toHaveLength(7);
  });

  it('a reader that already counted the ledger keeps counting it', () => {
    const live = seed(5);
    const tail = new LedgerTail();
    expect(tail.read(0)).toHaveLength(5);
    undo.push(compactOnFirstTouch(live, ['statSync', 'openSync'], 2));
    expect(tail.read(0)).toHaveLength(7);
  });

  it('a full read does not lose the lines renamed between the listing and the read', () => {
    const live = seed(5);
    undo.push(compactOnFirstTouch(live, ['readFileSync']));
    expect(readLedger(0)).toHaveLength(5);
  });
});
