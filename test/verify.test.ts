import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { jobView } from '../src/mcp.js';
import { files, writeJson } from '../src/store.js';
import type { JobVerify } from '../src/types.js';
import { runTest, verifySummary } from '../src/verify.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A fake codex that writes hello.txt, and extra.txt too when the prompt asks for EXTRA. */
function fakeCodex(): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-verify-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `const fs=require('fs'),path=require('path');const args=process.argv.slice(2);let stdin='';
process.stdin.on('data',d=>stdin+=d);process.stdin.on('end',()=>{
  const cwd=args[args.indexOf('-C')+1];
  fs.writeFileSync(path.join(cwd,'hello.txt'),'hi');
  if(stdin.includes('EXTRA')) fs.writeFileSync(path.join(cwd,'extra.txt'),'x');
  if(stdin.includes('MANY')) fs.writeFileSync(path.join(cwd,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages:Object.fromEntries(Array.from({length:150},(_,i)=>['node_modules/p'+i,{version:'1.0.0'}]))}));
  if(stdin.includes('LOCK')) fs.writeFileSync(path.join(cwd,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages:{'node_modules/a':{version:'2.0.0'},'node_modules/b':{version:'1.0.0'}}}));
  if(stdin.includes('MOVE')){fs.mkdirSync(path.join(cwd,'src'),{recursive:true});fs.renameSync(path.join(cwd,'secret','x.txt'),path.join(cwd,'src','x.txt'))}
  fs.writeFileSync(args[args.indexOf('-o')+1],'done');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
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

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-verify-'));
  const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  g('init', '-q');
  fs.writeFileSync(path.join(dir, 'README.md'), 'r');
  g('add', '-A');
  g('commit', '-q', '-m', 'init');
  return dir;
}

function setup(settings = {}) {
  fakeCodex();
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })], settings);
  return new Engine();
}

const node = (code: string) => [process.execPath, '-e', code];

describe('the check omnitrix makes of a code job', () => {
  it('lists the changed files and flags those the task did not name', async () => {
    const engine = setup();
    const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt EXTRA', repo: repo(), files: ['hello.txt'] }]);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.status).toBe('done');
    expect(done!.verify!.files.sort()).toEqual(['extra.txt', 'hello.txt']);
    expect(done!.verify!.outside).toEqual(['extra.txt']);
    expect(verifySummary(done!.verify!)).toMatch(/changed 2 files; 1 not named in the task: extra\.txt/);
  }, 40_000);

  it('reports which packages a changed lockfile added, changed or removed', async () => {
    const engine = setup();
    const r = repo();
    fs.writeFileSync(path.join(r, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/a': { version: '1.0.0' } } }));
    spawnSync('git', ['add', '-A'], { cwd: r });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'lock'], { cwd: r });
    const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt LOCK', repo: r }]);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.verify!.files).toContain('package-lock.json');
    expect(done!.verify!.lockfiles).toEqual([
      { file: 'package-lock.json', supported: true, added: ['b@1.0.0'], changed: [{ name: 'a', from: '1.0.0', to: '2.0.0' }], removed: [], additiveOnly: false },
    ]);
    expect(verifySummary(done!.verify!)).toContain('package-lock.json: 1 added (b@1.0.0), 1 changed (a 1.0.0 -> 2.0.0)');
  });

  it('keeps the start of a long list of packages in the job record, with the real numbers, also after a rebase', async () => {
    const engine = setup();
    const r = repo();
    const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt MANY', repo: r }]);
    const [done] = await engine.wait([job!.id], 30);
    const check = (verify: JobVerify | undefined) => {
      expect(verify!.lockfiles![0]!.added).toHaveLength(100);
      expect(verify!.lockfiles![0]!.total).toEqual({ added: 150, changed: 0, removed: 0 });
      expect(verifySummary(verify!)).toContain('package-lock.json: 150 added');
    };
    check(done!.verify);
    expect((jobView(done!, false, engine) as any).verify.lockfiles[0].more).toBe(130);
    fs.writeFileSync(path.join(r, 'README.md'), 'r2');
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-a', '-m', 'moved on'], { cwd: r });
    const out = await engine.rebase(job!.id);
    expect(out.status).toBe('rebased');
    check(engine.getJob(job!.id)!.verify);
  }, 60_000);

  it('leaves the lockfile check out when a job changes no lockfile', async () => {
    const engine = setup();
    const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo: repo() }]);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.verify!.lockfiles).toBeUndefined();
  });

  it('makes no claim about scope when the task names no files', async () => {
    const engine = setup();
    const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo: repo() }]);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.verify!.files).toEqual(['hello.txt']);
    expect(done!.verify!.outside).toBeUndefined();
  }, 40_000);

  it('runs the named test in the job\'s own copy and waits for it before the job counts as finished', async () => {
    const engine = setup();
    const r = repo();
    const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo: r, test: node("process.exit(require('fs').existsSync('hello.txt')?0:1)") }]);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.verify!.test).toMatchObject({ status: 'passed', exitCode: 0 });
    expect(done!.verify!.test!.durationMs).toBeGreaterThanOrEqual(0);
    // the real checkout never had the worker's file, so the test ran in the job's worktree
    expect(fs.existsSync(path.join(r, 'hello.txt'))).toBe(false);
    expect(verifySummary(done!.verify!)).toMatch(/tests passed/);
  }, 40_000);

  it('reports a failing test with its exit code and the end of its output, without keys', async () => {
    process.env.ACME_VERIFY_TOKEN = 'very-secret-value';
    cleanups.push(() => delete process.env.ACME_VERIFY_TOKEN);
    const engine = setup();
    const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo: repo(), test: node("console.log('boom', process.env.ACME_VERIFY_TOKEN || 'no token'); process.exit(3)") }]);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.status).toBe('done');
    expect(done!.verify!.test).toMatchObject({ status: 'failed', exitCode: 3 });
    expect(done!.verify!.test!.output).toContain('boom no token');
    expect(verifySummary(done!.verify!)).toMatch(/tests failed \(exit code 3, /);
  }, 40_000);

  it('stops a test that runs past the job time limit', async () => {
    const engine = setup({ jobTimeoutSec: 3 });
    const [job] = engine.dispatch([{ title: 'add hello', type: 'code', prompt: 'write hello.txt', repo: repo(), test: node('setInterval(()=>{},1000)') }]);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.verify!.test).toMatchObject({ status: 'error' });
    expect(done!.verify!.test!.output).toMatch(/stopped after 3 s/);
  }, 40_000);

  it.runIf(process.platform === 'win32')('starts a Windows .cmd program from a folder with spaces, with arguments passed safely', async () => {
    const { runTest } = await import('../src/verify.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix cmd dir '));
    const bat = path.join(dir, 'echo args.cmd');
    fs.writeFileSync(bat, '@echo off\r\necho first=%1 second=%2\r\nexit /b 0\r\n');
    const ok = await runTest([bat, 'a b', 'x&echo injected'], dir, 10_000);
    expect(ok.status).toBe('passed');
    expect(ok.output).toContain('first="a b" second="x&echo injected"');
    expect(ok.output).not.toMatch(/^injected/m);
    // an argument cmd.exe could still read as a command is refused, not run
    const refused = await runTest([bat, '%PATH%'], dir, 10_000);
    expect(refused.status).toBe('error');
  });

  it('says a test could not run when its program is missing, rather than that it failed', async () => {
    const { runTest } = await import('../src/verify.js');
    expect((await runTest(['no-such-program-omnitrix'], os.tmpdir(), 10_000)).status).toBe('error');
    expect((await runTest(['npm;rm', '-rf'], os.tmpdir(), 10_000)).status).toBe('error');
    // a wildcard would let the program search pick some other program, so it is not a program name
    expect((await runTest(['node*', '-e', 'process.exit(0)'], os.tmpdir(), 10_000)).status).toBe('error');
  });

  it('still reports the test when its temporary home folder cannot be removed', async () => {
    // a leftover process on Windows can hold a file there; the error must not escape the close handler
    const { runTest } = await import('../src/verify.js');
    const real = fs.rmSync;
    fs.rmSync = () => {
      throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    };
    try {
      const r = await runTest([process.execPath, '-e', 'process.exit(0)'], os.tmpdir(), 10_000);
      expect(r.status).toBe('passed');
    } finally {
      fs.rmSync = real;
    }
  });

  it('refuses a test command on a task that does not edit code', () => {
    const engine = setup();
    expect(() => engine.dispatch([{ title: 'r', type: 'review', prompt: 'p', test: ['npm', 'test'] }])).toThrow(/test/);
  });

  it('marks a test as interrupted when the process running it is gone', async () => {
    writeConfig([]);
    fs.mkdirSync(files.jobs(), { recursive: true });
    const id = 'jdeadtest1';
    writeJson(path.join(files.jobs(), `${id}.json`), { id, owner: '999999.dead', pid: 999999, status: 'done', createdAt: Date.now(), updatedAt: Date.now(), attempts: [], task: { title: 't', type: 'code', prompt: 'p' }, verify: { files: ['a'], test: { command: 'npm test', status: 'running' } } });
    const [j] = await new Engine().wait([id], 5);
    expect(j!.verify!.test!.status).toBe('interrupted');
  });

  it('lists both names of a moved file, so a move cannot hide a change outside the task', async () => {
    const engine = setup();
    const r = repo();
    fs.mkdirSync(path.join(r, 'secret'));
    fs.writeFileSync(path.join(r, 'secret', 'x.txt'), 'the same text in both places, long enough to count as a rename');
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: r });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'secret'], { cwd: r });
    const [job] = engine.dispatch([{ title: 'move', type: 'code', prompt: 'MOVE', repo: r, files: ['src/', 'hello.txt'] }]);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.verify!.outside).toEqual(['secret/x.txt']);
  }, 40_000);

  it('gives the test its own empty home folder and no passwords inside addresses', async () => {
    process.env.ACME_DB_URL = 'postgres://admin:hunter2@db.example.com/prod';
    cleanups.push(() => delete process.env.ACME_DB_URL);
    const engine = setup();
    const show = "console.log('home=' + require('os').homedir() + ' db=' + (process.env.ACME_DB_URL || 'none') + ' nocwd=' + (process.env.NoDefaultCurrentDirectoryInExePath || 'unset'))";
    const [job] = engine.dispatch([{ title: 'env', type: 'code', prompt: 'write hello.txt', repo: repo(), test: node(show) }]);
    const [done] = await engine.wait([job!.id], 30);
    const out = done!.verify!.test!.output!;
    // a fresh folder of its own, not the user's home folder
    expect(out).toMatch(/home=\S*omnitrix-test-home-/);
    expect(out).not.toMatch(new RegExp(`home=${os.homedir().replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\s`));
    expect(out).toContain('db=none');
    if (process.platform === 'win32') expect(out).toContain('nocwd=1');
  }, 40_000);

  it('can be cancelled while the test runs', async () => {
    const engine = setup();
    const [job] = engine.dispatch([{ title: 'slow', type: 'code', prompt: 'write hello.txt', repo: repo(), test: node('setInterval(()=>{},1000)') }]);
    await expect.poll(() => engine.getJob(job!.id)?.verify?.test?.status, { timeout: 20_000 }).toBe('running');
    expect(engine.cancel(job!.id)).toBe(true);
    const [done] = await engine.wait([job!.id], 10);
    expect(done!.verify!.test).toMatchObject({ status: 'cancelled' });
    expect(done!.verify!.test!.output).toMatch(/cancelled/);
    expect(verifySummary(done!.verify!)).toMatch(/tests cancelled \(/);
    expect(verifySummary(done!.verify!)).not.toMatch(/could not run/);
  }, 40_000);

  it('keeps the time limit as the reason when a cancel comes after it', async () => {
    const stop = new AbortController();
    const run = runTest(node('setInterval(()=>{},1000)'), repo(), 300, stop.signal);
    await new Promise((r) => setTimeout(r, 800));
    stop.abort();
    const t = await run;
    expect(t.status).toBe('error');
    expect(t.output).toMatch(/stopped after/);
  }, 20_000);

  it('never hangs on an argument that cannot be passed to a program', async () => {
    const { runTest } = await import('../src/verify.js');
    expect((await runTest([process.execPath, 'a\u0000b'], os.tmpdir(), 10_000)).status).toBe('error');
    const engine = setup();
    expect(() => engine.dispatch([{ title: 'nul', type: 'code', prompt: 'p', repo: repo(), test: ['npm', 'a\u0000b'] }])).toThrow(/test/);
  }, 40_000);

  it('keeps a character whole when the test prints it in two pieces', async () => {
    const { runTest } = await import('../src/verify.js');
    // "é" is two bytes in UTF-8; the test prints them with a pause in between
    const r = await runTest(node("process.stdout.write(Buffer.from([0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xa9, 0x0a])), 200)"), os.tmpdir(), 10_000);
    expect(r.output).toContain('é');
  });

  it('removes terminal colour codes from the test output', async () => {
    const { runTest } = await import('../src/verify.js');
    const r = await runTest(node("console.log('\\u001b[32m✓\\u001b[39m 331 passed \\u001b[2m(212s)\\u001b[22m')"), os.tmpdir(), 10_000);
    expect(r.output).toContain('✓ 331 passed (212s)');
    expect(r.output).not.toContain('\u001b');
  });

  it('says when a job changes no files', () => {
    expect(verifySummary({ files: [], outside: [] })).toBe('changed no files');
    expect(verifySummary({ files: [] })).toBe('changed no files');
  });

  it('says when a test was stopped by a signal', () => {
    expect(verifySummary({ files: [], test: { command: 'npm test', status: 'failed', durationMs: 400 } })).toMatch(/stopped by a signal/);
    // the seconds shown and the seconds reported agree
    expect(verifySummary({ files: [], test: { command: 'npm test', status: 'passed', durationMs: 400 } })).toMatch(/npm test, 1 s/);
  });

  it.runIf(process.platform === 'win32')('runs a .cmd program whose own path contains a percent sign, without expanding it', async () => {
    const { runTest } = await import('../src/verify.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix %TEMP% '));
    const bat = path.join(dir, 'x.cmd');
    fs.writeFileSync(bat, '@echo off\r\necho ran from %~dp0\r\nexit /b 0\r\n');
    const r = await runTest([bat], dir, 10_000);
    expect(r.status).toBe('passed');
    // the folder name reached cmd.exe as text, so "%TEMP%" stayed as it is
    expect(r.output).toContain('omnitrix %TEMP% ');
  });
});

describe('a test that leaves a program running', () => {
  it('reports the time limit even when a program it started keeps its output open', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-test-left-'));
    const pidFile = path.join(dir, 'pid');
    // the test starts a program of its own that keeps the output pipe, and exits before it
    const script = path.join(dir, 'left.js');
    fs.writeFileSync(script, `const { spawn } = require('child_process'); const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); require('fs').writeFileSync(process.argv[2], String(c.pid)); c.unref();`);
    cleanups.push(() => {
      try {
        process.kill(Number(fs.readFileSync(pidFile, 'utf8')));
      } catch {
        // already gone
      }
    });
    const started = Date.now();
    // the path goes in as an argument, not as text pasted into the program
    const r = await runTest([process.execPath, script, pidFile], dir, 2000);
    // the program got its path, so the cleanup can stop what it left running
    const left = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(left).toBeGreaterThan(0);
    if (process.platform === 'win32') {
      // the helper in contain.ts stops it as the test exits, which closes the output, so the test simply passes
      expect(r.status, r.output).toBe('passed');
      expect(() => process.kill(left, 0)).toThrow();
    } else {
      // a detached program leaves the test's process group, so only the time limit ends the wait
      expect(r.status).toBe('error');
      expect(r.output).toContain('stopped after 2 s');
    }
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);

  // On Windows the helper in contain.ts stops the whole tree, so the output always closes and the result never
  // comes from the fallback a few seconds after the stop.
  const holdsOutput = (dir: string, pidFile: string) => {
    const script = path.join(dir, 'hold.js');
    fs.writeFileSync(script, `const { spawn } = require('child_process'); const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); require('fs').writeFileSync(process.argv[2], String(c.pid)); c.unref(); setInterval(() => {}, 1000);`);
    cleanups.push(() => {
      try {
        process.kill(Number(fs.readFileSync(pidFile, 'utf8')));
      } catch {
        // already gone
      }
    });
    return [process.execPath, script, pidFile];
  };

  it.skipIf(process.platform === 'win32')('says cancelled when a cancelled test leaves its output open', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-test-held-'));
    const stop = new AbortController();
    const run = runTest(holdsOutput(dir, path.join(dir, 'pid')), dir, 60_000, stop.signal);
    await new Promise((r) => setTimeout(r, 1000));
    stop.abort();
    const r = await run;
    expect(r.status).toBe('cancelled');
    expect(r.output).toMatch(/cancelled$/);
  }, 30_000);

  it.skipIf(process.platform === 'win32')('keeps the time limit as the reason when a cancel comes while the output is still open', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-test-held-'));
    const stop = new AbortController();
    const run = runTest(holdsOutput(dir, path.join(dir, 'pid')), dir, 1000, stop.signal);
    // after the time limit, within the few seconds before the result is given
    await new Promise((r) => setTimeout(r, 2500));
    stop.abort();
    const r = await run;
    expect(r.status).toBe('error');
    expect(r.output).toMatch(/stopped after 1 s$/);
  }, 30_000);
});

// Found by the Part 26 review of verify.ts.
describe('the test run, in edge cases', () => {
  it('keeps the end of one long last line instead of returning nothing', async () => {
    const r = await runTest(node("console.error('AssertionError: ' + 'x'.repeat(4100))"), os.tmpdir(), 10_000);
    expect(r.output!.length).toBeGreaterThan(3000);
    expect(r.output).toMatch(/x{3000}/);
  });

  it("does not hand the test the user's own XDG data, state and cache folders", async () => {
    const names = ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'] as const;
    const old = names.map((n) => process.env[n]);
    names.forEach((n, i) => (process.env[n] = path.join(os.tmpdir(), `users-own-${i}`)));
    try {
      const r = await runTest(node("console.log([process.env.XDG_DATA_HOME, process.env.XDG_STATE_HOME, process.env.XDG_CACHE_HOME].join('|'))"), os.tmpdir(), 10_000);
      expect(r.output).not.toMatch(/users-own-/);
      expect(r.output!.split('|').every((p) => p.includes('omnitrix-test-home-'))).toBe(true);
    } finally {
      names.forEach((n, i) => (old[i] === undefined ? delete process.env[n] : (process.env[n] = old[i])));
    }
  });
});
