import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { files } from '../src/store.js';
import { tempHome } from './helpers.js';

beforeEach(() => {
  tempHome();
});

describe('the rebase claim', () => {
  // Another process may finish a rebase of the same job just before this one claims it, and move the job's
  // checkout. A copy of the job read before the claim would still name the old checkout.
  it('is held before the job is read, so the rebase works from the job as the last rebase left it', async () => {
    const engine = new Engine();
    const id = 'jclaimorder1';
    const claim = path.join(files.jobs(), `${id}.rebasing`);
    const heldAtRead: boolean[] = [];
    const read = vi.spyOn(engine, 'getJob').mockImplementation(() => {
      heldAtRead.push(fs.existsSync(claim));
      return undefined;
    });
    expect(await engine.rebase(id)).toEqual({ status: 'not_possible', reason: `no job "${id}"` });
    expect(read).toHaveBeenCalled();
    expect(heldAtRead.every(Boolean)).toBe(true);
    expect(fs.existsSync(claim)).toBe(false);
  });

  it('is not taken for a name that is not a job id', async () => {
    const engine = new Engine();
    // a claim for "../x" would land beside the jobs folder
    const engineClaim = vi.spyOn(fs, 'writeFileSync');
    expect(await engine.rebase('../x')).toEqual({ status: 'not_possible', reason: 'no job "../x"' });
    expect(engineClaim.mock.calls.map((c) => String(c[0])).filter((f) => f.includes('.rebasing'))).toEqual([]);
    for (const dir of [files.jobs(), path.dirname(files.jobs())]) expect(fs.readdirSync(dir).filter((n) => n.endsWith('.rebasing'))).toEqual([]);
  });
});
