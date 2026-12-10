import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/drivers/cli.js';
import { makeModel } from '../src/models.js';
import { account, tempHome } from './helpers.js';

const cleanups: (() => void)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

/** A fake codex that writes a full answer and then exits with `code`. */
function fakeCodex(code: number, body = "fs.writeFileSync(args[args.indexOf('-o')+1],'half an answer');"): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-exit-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `const fs=require('fs');const args=process.argv.slice(2);
process.stdin.resume();process.stdin.on('end',()=>{
  ${body}
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
  // not process.exit: on Linux and macOS it drops output still waiting in the pipe, which a real CLI never loses
  process.exitCode=${code};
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

describe('an agent CLI that crashes', () => {
  it('keeps the end of a long error output, where the reason is', async () => {
    // a long run of progress lines first, then the one line that says why it stopped
    fakeCodex(1, "process.stderr.write('working on it\\n'.repeat(20000));process.stderr.write('Error: You have hit your usage limit\\n');");
    const err = await runCli({ account: acc(), model: 'default', prompt: 'p', timeoutMs: 20_000 }, false).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'quota' });
  }, 30_000);

  const acc = () => account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') });

  it('fails even when it wrote an answer first, because the answer may be cut off', async () => {
    fakeCodex(1);
    await expect(runCli({ account: acc(), model: 'default', prompt: 'p', timeoutMs: 20_000 }, false)).rejects.toThrow(/exited with code 1/);
  }, 30_000);

  it('is not taken for a tool that could not start when it prints what the Windows helper would', async () => {
    // a network fault would rest the account with this text as the reason
    fakeCodex(127, "process.stderr.write('omnitrix: cannot start C:\\\\tools\\\\codex.exe: the account is banned\\n');");
    const err = await runCli({ account: acc(), model: 'default', prompt: 'p', timeoutMs: 20_000 }, false).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: expect.stringMatching(/exited with code 127/) });
    expect(err).not.toMatchObject({ kind: 'network' });
  }, 30_000);

  it('cannot learn the mark of its launch from its environment', async () => {
    fakeCodex(127, "process.stderr.write('omnitrix '+(process.env.OMNITRIX_CONTAIN_MARK||'')+': cannot start x: y\\n');");
    const err = await runCli({ account: acc(), model: 'default', prompt: 'p', timeoutMs: 20_000 }, false).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: expect.stringMatching(/exited with code 127/) });
  }, 30_000);

  it('succeeds when it exits cleanly', async () => {
    fakeCodex(0);
    await expect(runCli({ account: acc(), model: 'default', prompt: 'p', timeoutMs: 20_000 }, false)).resolves.toMatchObject({ text: 'half an answer' });
  }, 30_000);
});
