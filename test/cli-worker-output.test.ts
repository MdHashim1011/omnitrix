import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLI_TOOLS, runCli } from '../src/drivers/cli.js';
import { makeModel } from '../src/models.js';
import { account, tempHome } from './helpers.js';

// An agent program's JSON events hold the output of the commands its worker ran. When a worker's git push or npm
// install is refused ("403", "unauthorized"), that is the task's trouble, not the account's: it must not log the
// account out or rest it. Plain output with no JSON is the program's own message and still counts.

const cleanups: (() => void)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

/** A fake codex that prints `out` on standard output and exits with code 1, without an answer. */
function fakeCodex(out: string): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-output-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `process.stdin.resume();process.stdin.on('end',()=>{
  process.stdout.write(${JSON.stringify(out)});
  process.exitCode=1;
});`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  cleanups.push(() => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });
}

const acc = () => account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') });
const run = () => runCli({ account: acc(), model: 'default', prompt: 'p', timeoutMs: 20_000 }, false).catch((e: unknown) => e);

describe("a worker's own command output in the agent's events", () => {
  it('does not log the account out or rest it', async () => {
    const events = [
      { type: 'thread.started' },
      { type: 'item.completed', item: { type: 'command_execution', command: 'git push', aggregated_output: 'remote: Permission to x denied. fatal: unable to access: The requested URL returned error: 403 unauthorized', exit_code: 128 } },
      { type: 'item.completed', item: { type: 'command_execution', command: 'npm install', aggregated_output: 'npm ERR! 429 Too Many Requests; you have hit your usage limit', exit_code: 1 } },
    ];
    fakeCodex(events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const err = await run();
    expect(err).toMatchObject({ message: expect.stringMatching(/exited with code 1/) });
    expect(err).toMatchObject({ kind: 'unknown' });
  }, 180_000);

  it('is not read from JSON printed over several lines either', async () => {
    fakeCodex(JSON.stringify({ items: [{ type: 'command_execution', aggregated_output: 'error: 401 unauthorized, please log in again' }] }, null, 2) + '\n');
    expect(await run()).toMatchObject({ kind: 'unknown' });
  }, 180_000);

  it("still reads the program's own failure event", async () => {
    fakeCodex([{ type: 'thread.started' }, { type: 'turn.failed', error: { message: "You've hit your usage limit." } }].map((e) => JSON.stringify(e)).join('\n') + '\n');
    expect(await run()).toMatchObject({ kind: 'quota' });
  }, 180_000);
});

describe("a program's own failure in its JSON answer", () => {
  it('is read from Qwen\'s is_error, so it still counts without the raw output', () => {
    const out = JSON.stringify([{ type: 'system' }, { type: 'result', is_error: true, result: '429 rate limit reached for requests' }]);
    expect(CLI_TOOLS.qwen!.parse(out, '')).toMatchObject({ error: '429 rate limit reached for requests' });
    expect(CLI_TOOLS.qwen!.parse(JSON.stringify([{ type: 'result', is_error: true, subtype: 'error_during_execution' }]), '')).toMatchObject({ error: 'error_during_execution' });
    // a run that went well has no error
    expect(CLI_TOOLS.qwen!.parse(JSON.stringify([{ type: 'result', is_error: false, result: 'done' }]), '')).toMatchObject({ text: 'done', error: undefined });
  });

  it('keeps the code of a Gemini error that has no message', () => {
    expect(CLI_TOOLS.gemini!.parse(JSON.stringify({ error: { code: 429 } }), '')).toMatchObject({ error: 'error (429)' });
    expect(CLI_TOOLS.gemini!.parse(JSON.stringify({ error: { message: 'Quota exceeded', code: 429 } }), '')).toMatchObject({ error: 'Quota exceeded (429)' });
  });
});

describe('plain output with no JSON', () => {
  it("is the program's own message and still counts", async () => {
    fakeCodex('Not logged in. Run codex login\n');
    expect(await run()).toMatchObject({ kind: 'auth' });
  }, 180_000);
});
