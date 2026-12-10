import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandLine, containProgram, contained, couldNotStart, quoteArg } from '../src/contain.js';
import type { Launch } from '../src/drivers/cli.js';
import { runTest } from '../src/verify.js';

// folders made for a test, removed after it so that local runs do not fill the temp folder
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
function madeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

const restore: (() => void)[] = [];
afterEach(() => {
  while (restore.length) restore.pop()!();
});

function setEnv(name: string, value: string | undefined): void {
  const old = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  restore.push(() => {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  });
}

describe('a command line for Windows', () => {
  it('quotes an argument the way programs read it back', () => {
    expect(quoteArg('')).toBe('""');
    expect(quoteArg('plain')).toBe('plain');
    expect(quoteArg('C:\\no\\spaces')).toBe('C:\\no\\spaces');
    expect(quoteArg('two words')).toBe('"two words"');
    expect(quoteArg('say "hi"')).toBe('"say \\"hi\\""');
    // backslashes count only before a quotation mark, including the closing one
    expect(quoteArg('C:\\with space\\')).toBe('"C:\\with space\\\\"');
    expect(quoteArg('a\\"b c')).toBe('"a\\\\\\"b c"');
  });

  it('keeps a verbatim command text as it is', () => {
    expect(commandLine({ file: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', '""%X%" "a b""'], verbatim: true })).toBe('C:\\Windows\\System32\\cmd.exe /d /s /c ""%X%" "a b""');
    expect(commandLine({ file: 'C:\\Program Files\\x.exe', args: ['a b', ''], verbatim: false })).toBe('"C:\\Program Files\\x.exe" "a b" ""');
  });

  it('changes nothing outside Windows', () => {
    if (process.platform === 'win32') return;
    const start: Launch = { file: '/usr/bin/codex', args: ['exec'], verbatim: false, env: {} };
    expect(contained(start)).toBe(start);
    expect(containProgram()).toBeUndefined();
  });
});

type Run = { code: number | null; out: string; err: string };
function run(start: Launch, input = ''): Promise<Run> {
  return new Promise((resolve) => {
    const c = spawn(start.file, start.args, { env: { ...process.env, ...start.env }, windowsVerbatimArguments: start.verbatim, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    c.stdin.end(input);
    c.on('close', (code) => resolve({ code, out, err }));
  });
}

describe.runIf(process.platform === 'win32')('the Windows helper that contains a program', () => {
  it('passes the arguments, standard streams and exit code through unchanged', async () => {
    const args = ['plain', 'two words', 'say "hi"', 'C:\\with space\\', 'a\\"b c', '', '%PATH%', '&|<>^'];
    const script = "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({argv:process.argv.slice(1),s,own:Object.keys(process.env).filter(k=>k.startsWith('OMNITRIX_CONTAIN'))}));process.stderr.write('to stderr');process.exit(7)})";
    const start = contained({ file: process.execPath, args: ['-e', script, ...args], verbatim: false, env: {} });
    expect(start.file).toMatch(/contain-[0-9a-f]{12}\.exe$/);
    expect(start.args).toEqual([]);
    const r = await run(start, 'the prompt');
    expect(r.code).toBe(7);
    // the helper's own variables are gone before the program starts
    expect(JSON.parse(r.out)).toEqual({ argv: args, s: 'the prompt', own: [] });
    expect(r.err).toBe('to stderr');
  }, 60_000);

  it('stops what the program left running once it exits', async () => {
    const dir = madeDir('omnitrix-contain-');
    const pidFile = path.join(dir, 'helper.pid');
    const helper = path.join(dir, 'helper.js');
    fs.writeFileSync(helper, `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},120000);`);
    // cmd.exe starts the helper in the background, away from the pipes, and exits at once
    const cmd = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
    const r = await run(contained({ file: cmd, args: ['/d', '/s', '/c', `"start "" /b node "${helper}" <nul >nul 2>nul & node -e "setTimeout(()=>{},1500)""`], verbatim: true, env: {} }));
    expect(r.code).toBe(0);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    restore.push(() => {
      try {
        process.kill(pid);
      } catch {
        // gone
      }
    });
    let gone = false;
    for (let i = 0; i < 25 && !gone; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((res) => setTimeout(res, 200));
      } catch {
        gone = true;
      }
    }
    expect(gone).toBe(true);
  }, 60_000);

  it('says when the program cannot be started', async () => {
    const missing = path.join(os.tmpdir(), 'omnitrix-no-such-program.exe');
    const start = contained({ file: missing, args: [], verbatim: false, env: {} });
    expect(start.mark).toMatch(/^[0-9a-f]{24}$/);
    const r = await run(start);
    expect(r.code).toBe(127);
    expect(r.err).toContain(`omnitrix ${start.mark}: cannot start ${missing}`);
    // callers read it back as a failure to start, as Node reported it before
    expect(couldNotStart(r.code, r.err, start.mark)).toMatch(new RegExp(`^${missing.replace(/[\\.]/g, (c) => `\\${c}`)}: .+`));
    expect(couldNotStart(1, r.err, start.mark)).toBeUndefined();
    expect(couldNotStart(127, 'some other failure', start.mark)).toBeUndefined();
    // only the launch that carries the mark: another launch, or one that did not go through the helper, has none
    expect(couldNotStart(r.code, r.err, 'f'.repeat(24))).toBeUndefined();
    expect(couldNotStart(r.code, r.err, undefined)).toBeUndefined();
    expect(couldNotStart(127, 'omnitrix undefined: cannot start x: y', undefined)).toBeUndefined();
    // the mark starts the line, so a program cannot print it inside a line of its own either
    expect(couldNotStart(127, `x omnitrix ${start.mark}: cannot start y: z`, start.mark)).toBeUndefined();
  }, 60_000);

  it('gives the program a different mark on every launch', () => {
    const a = contained({ file: process.execPath, args: [], verbatim: false, env: {} });
    const b = contained({ file: process.execPath, args: [], verbatim: false, env: {} });
    expect(a.mark).not.toBe(b.mark);
    expect(a.env.OMNITRIX_CONTAIN_MARK).toBe(a.mark);
  });

  it('reports a test that could not start as an error, not as a failed test', async () => {
    const bin = madeDir('omnitrix-contain-bin-');
    // a file Windows cannot run, which the helper is asked to start
    fs.writeFileSync(path.join(bin, 'broken-test.exe'), 'not a program');
    const r = await runTest([path.join(bin, 'broken-test.exe')], bin, 30_000);
    expect(r.status).toBe('error');
    expect(r.output).toMatch(/^cannot start .*broken-test\.exe: .*broken-test\.exe: .+/);
  }, 60_000);

  it('reports a test that prints what the helper would print as a failed test', async () => {
    const bin = madeDir('omnitrix-contain-bin-');
    // the program cannot know the mark, so the old message, on either stream, is its own output
    fs.writeFileSync(path.join(bin, 'gone-test.cmd'), '@ECHO off\r\necho omnitrix: cannot start C:\\tools\\gone.exe: The system cannot find the file specified 1>&2\r\necho omnitrix %OMNITRIX_CONTAIN_MARK%: cannot start C:\\tools\\gone.exe: guessed 1>&2\r\nexit /b 127\r\n');
    setEnv('PATH', bin + path.delimiter + process.env.PATH);
    const r = await runTest(['gone-test'], bin, 30_000);
    expect(r.status).toBe('failed');
    expect(r.exitCode).toBe(127);
    expect(r.output).toContain('omnitrix: cannot start C:\\tools\\gone.exe');
  }, 60_000);

  it('turns off shared build servers in contained runs, unless the user chose', () => {
    setEnv('MSBUILDDISABLENODEREUSE', undefined);
    setEnv('UseSharedCompilation', undefined);
    const env = contained({ file: process.execPath, args: [], verbatim: false, env: {} }).env;
    expect(env.MSBUILDDISABLENODEREUSE).toBe('1');
    expect(env.UseSharedCompilation).toBe('false');
    setEnv('MSBuildDisableNodeReuse', '0');
    const mine = contained({ file: process.execPath, args: [], verbatim: false, env: {} }).env;
    expect(mine.MSBUILDDISABLENODEREUSE).toBeUndefined();
    expect(mine.UseSharedCompilation).toBe('false');
  });

  it('builds the helper again when it was removed', () => {
    setEnv('LOCALAPPDATA', madeDir('omnitrix-contain-cache-'));
    const first = containProgram()!;
    fs.rmSync(first);
    expect(containProgram()).toBe(first);
    expect(fs.existsSync(first)).toBe(true);
  }, 60_000);

  it('runs the program as before when Windows will not run the helper', () => {
    const name = path.basename(containProgram()!);
    // a file where the helper should be that Windows cannot run, as when a policy or an antivirus program blocks it
    const cache = madeDir('omnitrix-contain-cache-');
    fs.mkdirSync(path.join(cache, 'omnitrix'));
    fs.writeFileSync(path.join(cache, 'omnitrix', name), 'not a program');
    setEnv('LOCALAPPDATA', cache);
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    restore.push(() => said.mockRestore());
    const start: Launch = { file: 'C:\\tools\\agent.exe', args: ['run'], verbatim: false, env: {} };
    expect(contained(start)).toBe(start);
    expect(said.mock.calls.map((c) => String(c[0])).join('')).toContain('Windows did not run it');
  }, 60_000);

  it('builds the helper once and reuses it', () => {
    const first = containProgram()!;
    const built = fs.statSync(first).mtimeMs;
    expect(containProgram()).toBe(first);
    expect(fs.statSync(first).mtimeMs).toBe(built);
  });

  it('runs the program as before when the helper cannot be built, and says so once', () => {
    // a cache folder with no helper in it, and no compiler where Windows keeps it
    setEnv('LOCALAPPDATA', madeDir('omnitrix-contain-cache-'));
    setEnv('SystemRoot', madeDir('omnitrix-no-windows-'));
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    restore.push(() => said.mockRestore());
    const start: Launch = { file: 'C:\\tools\\agent.exe', args: ['run'], verbatim: false, env: { A: '1' } };
    expect(contained(start)).toBe(start);
    expect(contained(start)).toBe(start);
    const notes = said.mock.calls.map((c) => String(c[0])).filter((t) => t.includes('could not build'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('compiler');
  });
});
