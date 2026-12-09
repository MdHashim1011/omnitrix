import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { stopTree } from '../src/drivers/cli.js';
import { processAlive } from '../src/store.js';

const running: { kill: () => unknown }[] = [];
afterEach(() => {
  while (running.length) running.pop()!.kill();
});

function decoy() {
  // a tool leads its own process group elsewhere than Windows, as runCli starts it
  const p = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
  running.push(p);
  return p;
}

describe('stopping the process tree of a tool', () => {
  it.skipIf(process.platform !== 'win32')('leaves alone a process that took the number of a tool that has exited', async () => {
    // Windows gives the number of a process that has gone to the next one that starts; the decoy stands for it
    const other = decoy();
    await new Promise((r) => setTimeout(r, 300));
    stopTree({ pid: other.pid, exitCode: 0, signalCode: null });
    await new Promise((r) => setTimeout(r, 500));
    expect(processAlive(other.pid)).toBe(true);
    // a tool stopped by a signal has exited too
    stopTree({ pid: other.pid, exitCode: null, signalCode: 'SIGTERM' });
    await new Promise((r) => setTimeout(r, 500));
    expect(processAlive(other.pid)).toBe(true);
  });

  it('stops a tool that is still running', async () => {
    const tool = decoy();
    await new Promise((r) => setTimeout(r, 300));
    stopTree(tool);
    for (let i = 0; i < 50 && processAlive(tool.pid); i++) await new Promise((r) => setTimeout(r, 100));
    expect(processAlive(tool.pid)).toBe(false);
  });
});
