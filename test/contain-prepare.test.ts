import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { containProgram, prepareContain } from '../src/contain.js';

// The MCP server builds the Windows helper in the background as it starts, so the first job does not hold up the
// server while the compiler runs.

const made: string[] = [];
const restore: (() => void)[] = [];
afterEach(() => {
  while (restore.length) restore.pop()!();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function madeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

function setEnv(name: string, value: string | undefined): void {
  const old = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  restore.push(() => {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  });
}

describe.runIf(process.platform === 'win32')('building the Windows helper in the background', () => {
  it('lets other work run while the compiler runs, and the first job uses what it built', async () => {
    const cache = madeDir('omnitrix-contain-bg-');
    setEnv('LOCALAPPDATA', cache);
    let ticked = false;
    setTimeout(() => (ticked = true), 0);
    await prepareContain();
    // a build that blocked would finish before the timer could run
    expect(ticked).toBe(true);
    const left = fs.readdirSync(path.join(cache, 'omnitrix'));
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(/^contain-[0-9a-f]{12}\.exe$/);
    const exe = path.join(cache, 'omnitrix', left[0]);
    const builtAt = fs.statSync(exe).mtimeMs;
    expect(containProgram()).toBe(exe);
    expect(fs.statSync(exe).mtimeMs).toBe(builtAt);
  }, 120_000);

  it('does not fail when a file it made cannot be removed, as when an antivirus program holds it', async () => {
    setEnv('LOCALAPPDATA', madeDir('omnitrix-contain-bg-'));
    const rm = fs.rmSync;
    const held = vi.spyOn(fs, 'rmSync').mockImplementation((p, o) => {
      if (/\.bg\.(cs|tmp\.exe)$/.test(String(p))) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return rm(p, o);
    });
    restore.push(() => held.mockRestore());
    // nothing awaits it in the server, so a rejection there would end the process
    await expect(prepareContain()).resolves.toBeUndefined();
    expect(held).toHaveBeenCalled();
  }, 120_000);

  it('says nothing when it cannot build, and leaves the report to the first use', async () => {
    setEnv('LOCALAPPDATA', madeDir('omnitrix-contain-bg-'));
    setEnv('SystemRoot', madeDir('omnitrix-no-windows-'));
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    restore.push(() => said.mockRestore());
    await prepareContain();
    expect(said).not.toHaveBeenCalled();
    expect(containProgram()).toBeUndefined();
    expect(said.mock.calls.map((c) => String(c[0])).join('')).toContain('could not build');
  });
});

describe.skipIf(process.platform === 'win32')('outside Windows', () => {
  it('builds nothing', async () => {
    const cache = madeDir('omnitrix-contain-bg-');
    setEnv('LOCALAPPDATA', cache);
    await prepareContain();
    expect(fs.readdirSync(cache)).toEqual([]);
  });
});
