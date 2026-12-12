import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { files } from '../src/store.js';
import { LedgerTail, recordUsage } from '../src/usage.js';
import { tempHome } from './helpers.js';

// A compaction whose last step, removing its .compacting file, fails empties that file instead and leaves it for the
// next compaction, up to an hour later. An empty file holds no lines, so readers must not read the whole ledger
// again because of it: the engine reads the ledger on every seat it takes for an account with a request limit.
const rec = (i: number) => ({ ts: Date.now(), accountId: 'a', model: 'm', inputTokens: i, outputTokens: 1, ok: true });

describe('an empty .compacting file left behind', () => {
  afterEach(() => vi.restoreAllMocks());

  it('does not make the ledger reader read everything again', () => {
    tempHome();
    for (let i = 0; i < 5; i++) recordUsage(rec(i));
    const live = files.ledger();
    fs.writeFileSync(`${live}.compacting.424243`, '');
    const tail = new LedgerTail();
    expect(tail.read(0)).toHaveLength(5);
    recordUsage(rec(5));
    const whole = vi.spyOn(fs, 'readFileSync');
    expect(tail.read(0)).toHaveLength(6);
    // only the new line is read, from the open ledger, not the whole file through readFileSync
    expect(whole.mock.calls.filter((c) => String(c[0]).startsWith(live))).toHaveLength(0);
  });

  it('still counts a .compacting file that holds lines', () => {
    tempHome();
    for (let i = 0; i < 3; i++) recordUsage(rec(i));
    const live = files.ledger();
    const tail = new LedgerTail();
    expect(tail.read(0)).toHaveLength(3);
    fs.renameSync(live, `${live}.compacting.424244`);
    recordUsage(rec(3));
    expect(tail.read(0)).toHaveLength(4);
  });

  it('counts a .compacting file that cannot be looked at, as its lines may be anywhere', () => {
    tempHome();
    for (let i = 0; i < 3; i++) recordUsage(rec(i));
    const live = files.ledger();
    const tail = new LedgerTail();
    expect(tail.read(0)).toHaveLength(3);
    const aside = `${live}.compacting.424245`;
    fs.renameSync(live, aside);
    recordUsage(rec(3));
    const stat = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === aside) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return (stat as (...a: unknown[]) => unknown)(p, ...rest);
    }) as never);
    expect(tail.read(0)).toHaveLength(4);
  });
});
