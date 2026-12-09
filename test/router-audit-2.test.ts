import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { attachedSize } from '../src/engine.js';
import { contextLimitKey, route, type RouteContext } from '../src/router.js';
import type { Account, TaskSpec } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

let home = '';
beforeEach(() => {
  home = tempHome();
});

function ctx(accounts: Account[], over: Partial<RouteContext> = {}): RouteContext {
  return { config: writeConfig(accounts), health: {}, usage: {}, running: {}, stats: {}, ...over };
}

describe('a privacy level that is not one of the three', () => {
  it('is treated as private, never as public', () => {
    const c = ctx([account({ id: 'trains', trainsOnData: true })]);
    for (const privacy of ['Private', 'confidential', '']) {
      const r = route({ title: 't', type: 'writing', prompt: 'p', privacy } as unknown as TaskSpec, c);
      expect(r.candidates, privacy).toEqual([]);
    }
    expect(route({ title: 't', type: 'writing', prompt: 'p', privacy: 'public' }, c).candidates).toHaveLength(1);
  });
});

describe('a task forced onto an account', () => {
  it('says so when no account has that id', () => {
    const r = route({ title: 't', type: 'writing', prompt: 'p', use: 'nosuch' }, ctx([account({ id: 'a' })]));
    expect(r.candidates).toEqual([]);
    expect(r.rejected).toContainEqual(expect.objectContaining({ accountId: 'nosuch', reason: expect.stringMatching(/no account/) }));
  });
});

describe('a route removed while a task waits for it', () => {
  it('takes no account, so the route limits are never dropped', () => {
    const r = route({ title: 't', type: 'writing', prompt: 'p', route: 'gone' }, ctx([account({ id: 'a' })]));
    expect(r.candidates).toEqual([]);
    expect(r.rejected).toContainEqual(expect.objectContaining({ accountId: 'a', reason: expect.stringMatching(/route "gone"/) }));
  });
});

describe('files attached to a task', () => {
  it('count toward its size for a model that read only part of a longer prompt', () => {
    const c = ctx([account({ id: 'a' })], {
      health: { [contextLimitKey('a', 'test-model')]: { state: 'ready', contextTokens: 8000, until: Date.now() + 60_000 } },
      attachedChars: () => 200_000,
    });
    const r = route({ title: 't', type: 'review', prompt: 'short', files: ['big.ts'] }, c);
    expect(r.candidates).toEqual([]);
    expect(r.rejected).toContainEqual(expect.objectContaining({ accountId: 'a', reason: expect.stringMatching(/reads only about/) }));
  });

  it('are measured from the disk, up to what a prompt may hold', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-attach-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x'.repeat(1000));
    fs.writeFileSync(path.join(dir, 'b.txt'), 'y'.repeat(2000));
    fs.writeFileSync(path.join(dir, 'huge.txt'), 'z'.repeat(900_000));
    expect(attachedSize({ title: 't', type: 'review', prompt: 'p', repo: dir, files: ['a.txt', 'b.txt', 'missing.txt'] })).toBe(3000);
    expect(attachedSize({ title: 't', type: 'review', prompt: 'p', repo: dir, files: ['huge.txt'] })).toBe(400_000);
    expect(home).toBeTruthy();
  });
});
