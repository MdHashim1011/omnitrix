import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { processAlive } from '../src/store.js';
import { runTest } from '../src/verify.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/**
 * A fake codex that starts a helper, as an agent starts a shell or an MCP server, and exits without stopping it.
 * The helper does not hold the output pipes, so the job ends as soon as the tool exits.
 */
function fakeCodex(pidFile: string): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-helper-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `const fs=require('fs'),{spawn}=require('child_process');
const args=process.argv.slice(2);let stdin='';
process.stdin.on('data',d=>stdin+=d);process.stdin.on('end',()=>{
  const helper=spawn(process.execPath,['-e','setTimeout(()=>{},120000)'],{stdio:'ignore',windowsHide:true});
  fs.writeFileSync(${JSON.stringify(pidFile)},String(helper.pid));
  helper.unref();
  fs.writeFileSync(args[args.indexOf('-o')+1],'reviewed');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
  setTimeout(()=>process.exit(0),100);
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

describe('helpers that an agent CLI leaves running', () => {
  it('are stopped once the tool has exited', async () => {
    const pidFile = path.join(home, 'helper.pid');
    fakeCodex(pidFile);
    writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'review', type: 'review', prompt: 'look' }]);
    const [done] = await engine.wait([job!.id], 20);
    expect(done!.status, done!.error).toBe('done');
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    cleanups.push(() => {
      try {
        process.kill(pid);
      } catch {
        // gone
      }
    });
    // stopping them takes a moment after the job ends
    const until = Date.now() + 10_000;
    while (processAlive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    expect(processAlive(pid)).toBe(false);
  }, 40_000);
});

/**
 * The same, for a native tool on Windows: cmd.exe starts the helper, not Node. Node's own job object holds only the
 * programs Node starts and lets their children leave it, so this helper ran on until omnitrix itself exited,
 * holding files in the job's folder.
 */
function nativeBin(pidFile: string): { bin: string; helper: string } {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-native-tool-'));
  const helper = path.join(bin, 'helper.js');
  fs.writeFileSync(helper, `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},120000);`);
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  cleanups.push(() => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true, maxRetries: 5 });
  });
  return { bin, helper };
}

async function expectStopped(pidFile: string): Promise<void> {
  const until = Date.now() + 10_000;
  while (!fs.existsSync(pidFile) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  cleanups.push(() => {
    try {
      process.kill(pid);
    } catch {
      // gone
    }
  });
  while (processAlive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  expect(processAlive(pid)).toBe(false);
}

describe.runIf(process.platform === 'win32')('helpers that a native tool leaves running on Windows', () => {
  it('are stopped once an agent has exited', async () => {
    const pidFile = path.join(home, 'native-helper.pid');
    const { bin, helper } = nativeBin(pidFile);
    const script = path.join(bin, 'fake-codex.js');
    fs.writeFileSync(script, `const fs=require('fs');
const args=process.argv.slice(2);
process.stdin.on('data',()=>{});process.stdin.on('end',()=>{
  fs.writeFileSync(args[args.indexOf('-o')+1],'reviewed');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
});`);
    // cmd.exe starts the helper in the background, away from the output pipes, then runs the tool and exits
    fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nstart "" /b node "${helper}" <nul >nul 2>nul\r\nnode "${script}" %*\r\n`);
    writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'review', type: 'review', prompt: 'look' }]);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.status, done!.error).toBe('done');
    expect(engine.readOutput(done!.id)).toBe('reviewed');
    await expectStopped(pidFile);
  }, 60_000);
});

describe('helpers that a test command leaves running', () => {
  it('are stopped once the test has exited', async () => {
    const pidFile = path.join(home, 'test-helper.pid');
    const { bin, helper } = nativeBin(pidFile);
    // a test script that starts a server in the background, away from the output pipes, runs for a moment and passes
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'serve-and-test.cmd'), `@ECHO off\r\nstart "" /b node "${helper}" <nul >nul 2>nul\r\nnode -e "setTimeout(()=>{},2000)"\r\necho tests passed\r\n`);
    else fs.writeFileSync(path.join(bin, 'serve-and-test'), `#!/bin/sh\nnode "${helper}" </dev/null >/dev/null 2>&1 &\nsleep 2\necho tests passed\n`, { mode: 0o755 });
    const result = await runTest(['serve-and-test'], home, 30_000);
    expect(result.status, result.output).toBe('passed');
    expect(result.output).toContain('tests passed');
    await expectStopped(pidFile);
  }, 60_000);
});
