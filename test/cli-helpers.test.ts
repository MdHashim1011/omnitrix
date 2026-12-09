import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { processAlive } from '../src/store.js';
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
