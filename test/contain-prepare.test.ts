import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { containProgram, prepareContain } from '../src/contain.js';

// every program started while the caller waits
const waitedFor = vi.hoisted(() => [] as string[]);
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return { ...real, spawnSync: (file: string, ...rest: unknown[]) => (waitedFor.push(path.basename(file)), (real.spawnSync as (...a: unknown[]) => unknown)(file, ...rest)) };
});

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
    waitedFor.length = 0;
    expect(containProgram()).toBe(exe);
    expect(fs.statSync(exe).mtimeMs).toBe(builtAt);
    // it has run once already, so the first job does not wait for that either
    expect(waitedFor).toEqual([]);
  }, 120_000);

  it('also tries one that an earlier start built, and leaves one that does not run to the first use', async () => {
    const cache = madeDir('omnitrix-contain-bg-');
    setEnv('LOCALAPPDATA', cache);
    await prepareContain();
    const exe = path.join(cache, 'omnitrix', fs.readdirSync(path.join(cache, 'omnitrix'))[0]!);
    const later = madeDir('omnitrix-contain-bg-');
    fs.mkdirSync(path.join(later, 'omnitrix'));
    fs.copyFileSync(exe, path.join(later, 'omnitrix', path.basename(exe)));
    setEnv('LOCALAPPDATA', later);
    waitedFor.length = 0;
    await prepareContain();
    expect(containProgram()).toBe(path.join(later, 'omnitrix', path.basename(exe)));
    expect(waitedFor).toEqual([]);

    const broken = madeDir('omnitrix-contain-bg-');
    fs.mkdirSync(path.join(broken, 'omnitrix'));
    // starts, but is another program
    fs.copyFileSync(path.join(process.env.SystemRoot!, 'System32', 'where.exe'), path.join(broken, 'omnitrix', path.basename(exe)));
    setEnv('LOCALAPPDATA', broken);
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    restore.push(() => said.mockRestore());
    await prepareContain();
    expect(said).not.toHaveBeenCalled();
    expect(containProgram()).toBeUndefined();
    expect(waitedFor).toEqual([path.basename(exe)]);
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
