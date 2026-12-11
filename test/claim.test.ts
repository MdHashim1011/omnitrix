import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { claimFile } from '../src/claim.js';
import { files } from '../src/store.js';
import { tempHome } from './helpers.js';

const dist = pathToFileURL(path.resolve(__dirname, '..', 'dist', 'claim.js')).href;
let home = '';
beforeEach(() => {
  home = tempHome();
});

describe('a claim whose process still runs with an old heartbeat', () => {
  // A rebase blocked in a long git call, or a clean on a computer that has just woken, still works on the checkout.
  it('is not taken over until it is older than any rebase runs', () => {
    const claim = path.join(files.jobs(), 'jclaimold1.rebasing');
    fs.mkdirSync(files.jobs(), { recursive: true });
    fs.writeFileSync(claim, JSON.stringify({ owner: `${process.pid}.0ldbeat0`, pid: process.pid }));
    expect(claimFile(claim)).toBe(false);
    const hours = (n: number) => (Date.now() - n * 3600_000) / 1000;
    fs.utimesSync(claim, hours(1.5), hours(1.5));
    expect(claimFile(claim)).toBe(false);
    fs.utimesSync(claim, hours(3), hours(3));
    expect(claimFile(claim)).toBe(true);
  });

  it('is taken over at once when its process is gone', () => {
    const claim = path.join(files.jobs(), 'jclaimgone1.rebasing');
    fs.mkdirSync(files.jobs(), { recursive: true });
    fs.writeFileSync(claim, JSON.stringify({ owner: '2000000000.deadbeef', pid: 2_000_000_000 }));
    expect(claimFile(claim)).toBe(true);
  });
});

describe('a claim taken by a process without an Engine', () => {
  // `omnitrix clean` runs no Engine, so nothing else keeps its heartbeat fresh. Without one, every other process
  // would read its claim as abandoned and take it over.
  it('is seen as held by another process', async () => {
    const claim = path.join(files.jobs(), 'jclaimbeat1.rebasing');
    fs.mkdirSync(files.jobs(), { recursive: true });
    const script = `const { claimFile } = await import(${JSON.stringify(dist)}); console.log(claimFile(${JSON.stringify(claim)}) ? 'ok' : 'no'); setTimeout(() => {}, 20000);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, OMNITRIX_HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const said = await new Promise<string>((resolve, reject) => {
        child.stdout.on('data', (d: Buffer) => resolve(d.toString().trim()));
        child.on('exit', (code) => reject(new Error(`child exited ${code}`)));
      });
      expect(said).toBe('ok');
      expect(claimFile(claim)).toBe(false);
    } finally {
      child.kill();
    }
  });
});
