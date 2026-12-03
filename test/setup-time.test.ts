import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { describeSetup, duration, readSetup, recordAccepted, recordSetup } from '../src/setup-time.js';
import { files } from '../src/store.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

const cliJs = path.resolve(__dirname, '..', 'dist', 'cli.js');
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

const T0 = Date.parse('2026-12-03T10:00:00.000Z');

describe('setup timing: what is recorded', () => {
  it('times only a first setup that connected something, and never replaces the record', () => {
    tempHome();
    recordSetup(T0, 1, 2, '1.0.0', T0 + 1000);
    expect(readSetup()).toBeUndefined();
    recordSetup(T0, 0, 0, '1.0.0', T0 + 1000);
    expect(readSetup()).toBeUndefined();
    recordSetup(T0, 0, 2, '1.0.0', T0 + 90_000);
    expect(readSetup()).toEqual({ startedAt: '2026-12-03T10:00:00.000Z', finishedAt: '2026-12-03T10:01:30.000Z', version: '1.0.0', accounts: 2 });
    recordSetup(T0 + 3_600_000, 0, 1, '2.0.0');
    expect(readSetup()!.version).toBe('1.0.0');
  });

  it('keeps the first accepted job dispatched after setup began', () => {
    tempHome();
    recordAccepted({ id: 'jnone1', createdAt: T0 + 1 }, T0 + 2);
    expect(fs.existsSync(files.setup())).toBe(false);
    recordSetup(T0, 0, 1, '1.0.0', T0 + 60_000);
    recordAccepted({ id: 'jolder', createdAt: T0 - 1, accountId: 'a' }, T0 + 100_000);
    expect(readSetup()!.firstAccepted).toBeUndefined();
    recordAccepted({ id: 'jfirst', createdAt: T0, accountId: 'codex-main' }, T0 + 200_000);
    recordAccepted({ id: 'jlater', createdAt: T0 + 5, accountId: 'b' }, T0 + 300_000);
    expect(readSetup()!.firstAccepted).toEqual({ at: '2026-12-03T10:03:20.000Z', jobId: 'jfirst', accountId: 'codex-main' });
  });

  it('ignores a damaged file', () => {
    tempHome();
    fs.mkdirSync(path.dirname(files.setup()), { recursive: true });
    for (const bad of ['{"startedAt":"not a time","finishedAt":"2026-12-03T10:00:00.000Z"}', '{"startedAt":"2026-12-03T10:00:00.000Z","finishedAt":{"toString":null}}', '[]', '"x"']) {
      fs.writeFileSync(files.setup(), bad);
      expect(readSetup()).toBeUndefined();
      expect(describeSetup(readSetup())).toBeUndefined();
      recordAccepted({ id: 'jx1234', createdAt: Date.now() });
      expect(fs.readFileSync(files.setup(), 'utf8')).toBe(bad);
    }
  });

  it('treats a damaged first-accepted entry as missing, so the next accepted job is still recorded', () => {
    tempHome();
    fs.mkdirSync(path.dirname(files.setup()), { recursive: true });
    for (const bad of [{}, { at: 'soon', jobId: 'j1' }, { at: '2026-12-03T10:02:00.000Z' }]) {
      fs.writeFileSync(files.setup(), JSON.stringify({ startedAt: '2026-12-03T10:00:00.000Z', finishedAt: '2026-12-03T10:01:00.000Z', version: '1.0.0', accounts: 1, firstAccepted: bad }));
      expect(describeSetup(readSetup())).toMatch(/no accepted job dispatched since then has been recorded yet$/);
      recordAccepted({ id: 'jgood1', createdAt: T0 + 1 }, T0 + 60_000);
      expect(readSetup()!.firstAccepted).toEqual({ at: '2026-12-03T10:01:00.000Z', jobId: 'jgood1' });
    }
  });
});

describe('setup timing: how it reads', () => {
  it('formats durations', () => {
    expect(duration(59_400)).toBe('59 s');
    expect(duration(60_000)).toBe('1 min 0 s');
    expect(duration(5 * 60_000 + 10_000)).toBe('5 min 10 s');
    expect(duration(3_600_000 + 120_000)).toBe('1 h 2 min');
    expect(duration(-5)).toBe('0 s');
  });

  it('says how long setup took and when the first job was accepted', () => {
    const base = { startedAt: '2026-12-03T10:00:00.000Z', finishedAt: '2026-12-03T10:01:50.000Z', version: '0.8.28', accounts: 1 };
    expect(describeSetup(undefined)).toBeUndefined();
    expect(describeSetup(base)).toMatch(/^first setup: "omnitrix init --apply" on .+ \(omnitrix 0\.8\.28\), took 1 min 50 s; no accepted job dispatched since then has been recorded yet$/);
    const done = describeSetup({ ...base, firstAccepted: { at: '2026-12-03T10:05:10.000Z', jobId: 'jabc12', accountId: 'codex-main' } });
    expect(done).toMatch(/the first job Claude accepted \(jabc12 on codex-main\) came 5 min 10 s after it began$/);
  });
});

describe('setup timing: the engine notes the first accepted job', () => {
  it('counts an accepted verdict, not a rejected one', async () => {
    tempHome();
    const p = await mockProvider(() => ({ json: chatReply('ok') }));
    closers.push(p.close);
    writeConfig([account({ id: 'gemini-main', baseUrl: p.url, local: true })]);
    recordSetup(Date.now() - 1000, 0, 1, '1.0.0');
    const engine = new Engine();
    const [a, b] = engine.dispatch([{ title: 'a', type: 'bulk', prompt: 'a' }, { title: 'b', type: 'bulk', prompt: 'b' }]);
    await engine.wait([a!.id, b!.id], 10);
    engine.verdict(a!.id, false);
    expect(readSetup()!.firstAccepted).toBeUndefined();
    engine.verdict(b!.id, true);
    engine.verdict(a!.id, true);
    expect(readSetup()!.firstAccepted).toMatchObject({ jobId: b!.id, accountId: 'gemini-main' });
  });
});

describe('setup timing: init --apply and doctor', () => {
  // Only a fake Codex and the system's own programs: no real agent CLI and no provider key from this computer.
  function run(home: string, bin: string, args: string[]) {
    const env: Record<string, string> = { OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', PATH: [bin, ...(process.platform === 'win32' ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin'])].join(path.delimiter) };
    for (const name of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) if (process.env[name]) env[name] = process.env[name]!;
    // a home folder of its own, so nothing signed in on this computer is visible
    env.HOME = env.USERPROFILE = home;
    return spawnSync(process.execPath, [cliJs, ...args], { env, encoding: 'utf8', timeout: 30_000 });
  }

  /** init only looks the command up, so the fake just has to exist and succeed. */
  function fakeCodex(): string {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-bin-'));
    closers.push(() => fs.rmSync(bin, { recursive: true, force: true }));
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), '@exit /b 0\r\n');
    else fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return bin;
  }

  const providers = (home: string) => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).accounts.map((a: { provider: string }) => a.provider);

  it('records the first setup and doctor shows it', () => {
    const home = tempHome();
    const bin = fakeCodex();
    const before = Date.now();
    const r = run(home, bin, ['init', '--apply', '--no-open']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/\+ .*the codex command is installed/);
    const t = readSetup()!;
    expect(Date.parse(t.startedAt)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(t.finishedAt)).toBeGreaterThanOrEqual(Date.parse(t.startedAt));
    expect(providers(home)).toContain('codex');
    expect(t.accounts).toBe(providers(home).length);
    const doctor = run(home, bin, ['doctor']);
    expect(doctor.stdout).toMatch(/note {2}first setup: "omnitrix init --apply" on .+, took \d+ s; no accepted job dispatched since then has been recorded yet/);
  }, 60_000);

  it('does not time init --apply on a computer that already has accounts', () => {
    const home = tempHome();
    writeConfig([account({ id: 'old' })]);
    const r = run(home, fakeCodex(), ['init', '--apply', '--no-open']);
    expect(r.status, r.stderr).toBe(0);
    expect(providers(home)).toContain('codex');
    expect(fs.existsSync(files.setup())).toBe(false);
  }, 60_000);
});
