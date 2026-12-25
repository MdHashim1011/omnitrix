import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAgyUsage } from '../src/antigravity.js';
import { stepReader } from '../src/drivers/cli.js';
import { runDriver } from '../src/drivers/index.js';
import { Engine } from '../src/engine.js';
import { compareLocks } from '../src/lockrun.js';
import { makeModel } from '../src/models.js';
import { loadQuotas, refreshQuotas } from '../src/quota.js';
import { files } from '../src/store.js';
import { fakeAgy } from './fake-agy.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A throw in an event handler or a timer ends the whole server, and Claude loses every tool of it. Vitest reports
// such a throw as an error of the run, so a test here fails also when nothing in it does.

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length) cleanups.pop()!();
});

/** A file that another program holds, as a virus scanner does on Windows. */
function held(name: RegExp): () => number {
  const { rmSync } = fs;
  let refused = 0;
  vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    if (!name.test(String(file))) return rmSync(file, options);
    refused++;
    throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
  });
  return () => refused;
}

describe('an answer of agy that nobody expected', () => {
  const good = { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 };
  const usage = (...buckets: unknown[]) => JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [null, 1, { buckets: 'x' }, { buckets }] } } });

  it('leaves out what is no bucket and keeps the rest', () => {
    expect(parseAgyUsage(usage(null, 1, 'x', {}, [], good))!.windows.map((w) => w.name)).toEqual(['Gemini, 7 days']);
    expect(parseAgyUsage(usage(null))).toBeUndefined();
    for (const odd of ['{"status":"SUCCESS"}', '{}', '[null]', '{"status":"SUCCESS","command":null}']) expect(parseAgyUsage(odd)).toBeUndefined();
  });

  it('counts as a failed reading, and the server goes on', async () => {
    const agy = fakeAgy({ usage: usage({ ...good, reset_time: { toString: 1, valueOf: 1 } }) });
    cleanups.push(agy.remove);
    await refreshQuotas([account({ id: 'ag-odd', provider: 'antigravity', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'ag-odd') })], 0);
    expect(loadQuotas()['ag-odd']).toMatchObject({ windows: [], failedAt: expect.any(Number) });
  }, 120_000);
});

it('a step that cannot be read is left out, and the steps after it are shown', () => {
  const found: string[] = [];
  const read = stepReader((e) => ({ text: e.text.trim() }), (s) => found.push(s.text));
  read('{"text":1}\n{"text":"two"}\n');
  expect(found).toEqual(['two']);
});

it('an answer still arrives when the settings file of its worker cannot be deleted', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-'));
  const script = path.join(bin, 'c.js');
  fs.writeFileSync(script, `process.stdin.resume().on('end', () => console.log(JSON.stringify({ type: 'result', result: 'fine', usage: {} })));`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const old = process.env.PATH;
  process.env.PATH = bin + path.delimiter + old;
  cleanups.push(() => {
    process.env.PATH = old;
    fs.rmSync(bin, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  });
  const refused = held(/settings/);
  const acc = account({ id: 'cc', provider: 'claude-code', driver: 'cli', baseUrl: undefined, models: [makeModel('sonnet')] });
  expect((await runDriver({ account: acc, model: 'sonnet', prompt: 'p', timeoutMs: 60_000 })).text).toBe('fine');
  expect(refused()).toBe(1);
}, 120_000);

it('a cancel note that cannot be deleted does not end the server, and is said once', async () => {
  writeConfig([account({ id: 'a' })]);
  const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const engine = new Engine();
  // a test that this process runs for a job, as `omnitrix rebase` does
  (engine as any).testControllers.set('jodd', new AbortController());
  cleanups.push(() => (engine as any).testControllers.clear());
  fs.mkdirSync(files.jobs(), { recursive: true });
  fs.writeFileSync(path.join(files.jobs(), 'jodd.cancel'), '');
  const refused = held(/jodd\.cancel$/);
  await vi.waitFor(() => expect(refused()).toBeGreaterThan(1), { timeout: 20_000 });
  expect(said.mock.calls.filter(([t]) => /EPERM/.test(String(t)))).toHaveLength(1);
}, 60_000);

it('a line that a program loaded through NODE_OPTIONS prints is no comparison of a lockfile', async () => {
  const dir = path.join(home, 'repo');
  fs.mkdirSync(dir);
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, windowsHide: true });
  git('init', '-q');
  for (const v of ['1', '2']) {
    fs.writeFileSync(path.join(dir, 'go.sum'), `example.com/m v${v}.0.0 h1:a=\n`);
    git('add', '-A');
    git('commit', '-q', '-m', 'c');
  }
  const noisy = path.join(home, 'noisy.cjs');
  fs.writeFileSync(noisy, "console.log('loaded'); console.log('null');");
  const old = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require "${noisy.replaceAll('\\', '/')}"`;
  cleanups.push(() => (old === undefined ? delete process.env.NODE_OPTIONS : (process.env.NODE_OPTIONS = old)));
  expect(await compareLocks(dir, undefined, ['go.sum'])).toMatchObject([{ file: 'go.sum', supported: true }]);
}, 120_000);
