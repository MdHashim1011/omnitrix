import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI_TOOLS, runCli } from '../src/drivers/cli.js';
import { Engine } from '../src/engine.js';
import { jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { account, tempHome, writeConfig } from './helpers.js';

// Codex 0.167.1 on Windows refuses every command of a read-only task when it has no sandbox to run it in. It says so to
// its model and on standard error, not in its events, and the answer may not mention it.

const cleanups: (() => void)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(() => {
  vi.unstubAllGlobals();
  while (cleanups.length) cleanups.pop()!();
});

// as 0.167.1 prints it
const REFUSED = String.raw`2026-12-25T08:42:55.771118Z ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: "Rejected(\"${'`'}\\\"C:\\\\Windows\\\\powershell.exe\\\" -Command 'Get-Content a.txt'${'`'} rejected: blocked by policy\")" }` + '\n';
const DECLINED = { type: 'item.completed', item: { type: 'command_execution', command: 'npm test', aggregated_output: '', exit_code: null, status: 'declined' } };
const ran = (output = 'ok', code = 0) => ({ type: 'item.completed', item: { type: 'command_execution', command: 'type a.txt', aggregated_output: output, exit_code: code, status: code ? 'failed' : 'completed' } });
const SAID = { type: 'item.completed', item: { type: 'agent_message', text: 'the review' } };

function fakeCodex(events: object[], err = '', code = 0): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-ro-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(path.join(bin, 'err'), err);
  fs.writeFileSync(path.join(bin, 'out'), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  fs.writeFileSync(script, `const read=(name)=>require('fs').readFileSync(require('path').join(__dirname,name));process.stdin.resume();process.stdin.on('end',()=>{process.stderr.write(read('err'));process.stdout.write(read('out'));process.exitCode=${code};});`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  cleanups.push(() => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });
}
const codex = () => account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') });
const run = () => runCli({ account: codex(), model: 'default', prompt: 'p', timeoutMs: 30_000 }, false);

describe('the sandbox of a Codex task on Windows', () => {
  const args = (edit: boolean, existing?: string) => CLI_TOOLS.codex!.args({ edit, existing, cwd: home, outFile: 'o' }).join(' ');
  const on = (platform: string) => vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));

  it('is asked for in a read-only task, with either sign-in', () => {
    on('win32');
    expect(args(false)).toContain('--sandbox read-only -c features.prefer_mxc=true');
    expect(args(false, home)).toContain('--sandbox read-only -c features.prefer_mxc=true');
  });

  it('stays as it is for a task that edits, and on other systems', () => {
    on('win32');
    expect(args(true)).not.toContain('mxc');
    on('linux');
    expect(args(false)).toContain('--sandbox read-only');
    expect(args(false)).not.toContain('mxc');
  });
});

describe('a worker whose commands were refused', () => {
  it('is reported when none of them ran', async () => {
    fakeCodex([DECLINED, SAID], REFUSED + REFUSED);
    expect(await run()).toMatchObject({ text: 'the review', refused: 3 });
  }, 60_000);

  it('is not reported when one ran, also one that failed', async () => {
    fakeCodex([ran('no such file', 1), SAID], REFUSED);
    expect((await run()).refused).toBeUndefined();
  }, 60_000);

  it('is not reported for a text that a command or the answer holds', async () => {
    fakeCodex([{ type: 'item.completed', item: { type: 'agent_message', text: REFUSED } }], 'a warning: blocked by policy\n');
    expect((await run()).refused).toBeUndefined();
  }, 60_000);

  it('is told to Claude with the result', async () => {
    fakeCodex([SAID], REFUSED);
    writeConfig([codex()]);
    const engine = new Engine();
    const [j] = engine.dispatch([{ title: 't', type: 'review', prompt: 'p' }]);
    const [done] = await engine.wait([j!.id], 60);
    expect(done).toMatchObject({ status: 'done', refused: 1 });
    expect(jobView(done!, false, engine).commands_refused).toMatch(/could not open a file.*"files"/s);
  }, 90_000);

  it('gives no note for a job whose commands ran', async () => {
    fakeCodex([ran(), SAID]);
    writeConfig([codex()]);
    const engine = new Engine();
    const [j] = engine.dispatch([{ title: 't', type: 'review', prompt: 'p' }]);
    const [done] = await engine.wait([j!.id], 60);
    expect(jobView(done!, false, engine).commands_refused).toBeUndefined();
  }, 90_000);
});
