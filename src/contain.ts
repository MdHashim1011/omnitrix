import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Launch } from './drivers/cli.js';
import { fullPath, systemRoot } from './programs.js';
import { files } from './store.js';

/*
 * On Windows, a helper that a tool starts in the background (a server, a watcher, an MCP server) keeps running
 * after the tool exits. Node's own job object holds only the programs Node starts itself and lets their children
 * leave it, so nothing stops a helper that a native program or cmd.exe started: it ran until omnitrix exited and
 * could hold files in the job's folder. This small program runs the tool inside a job object of its own, which
 * Windows closes when the program exits, stopping everything still in it. omnitrix compiles it on first use with
 * the C# compiler that comes with .NET Framework 4 on every Windows 10 and 11 computer, so no program file ships
 * in the package.
 */
const SOURCE = `// Runs one program inside a Windows job object that stops everything in it when this helper exits.
// OMNITRIX_CONTAIN_FILE is the program, OMNITRIX_CONTAIN_LINE its full command line, OMNITRIX_CONTAIN_MARK a word
// that only omnitrix knows; all are cleared before it starts. Exits with the program's exit code, or 127 with the
// mark in its message when it cannot be started, so the program cannot pass for the helper.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

static class Contain {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long a; public long b; public uint LimitFlags; public UIntPtr c; public UIntPtr d; public uint e; public UIntPtr f; public uint g; public uint h; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong a; public ulong b; public ulong c; public ulong d; public ulong e; public ulong f; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic Basic; public Io Io; public UIntPtr i; public UIntPtr j; public UIntPtr k; public UIntPtr l; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct StartupInfo { public int cb; public string reserved; public string desktop; public string title; public int x; public int y; public int xSize; public int ySize; public int xChars; public int yChars; public int fill; public int flags; public short show; public short reserved2; public IntPtr reserved3; public IntPtr stdIn; public IntPtr stdOut; public IntPtr stdErr; }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process; public IntPtr thread; public int pid; public int tid; }

  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Extended info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, int mask, int flags);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcess(string app, StringBuilder line, IntPtr pa, IntPtr ta, bool inherit, int flags, IntPtr env, string cwd, ref StartupInfo si, out ProcessInfo pi);
  [DllImport("kernel32.dll")] static extern int WaitForSingleObject(IntPtr handle, int ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out int code);

  const int KillOnJobClose = 0x2000;
  // a program that asks to leave the job (CREATE_BREAKAWAY_FROM_JOB) may, as before; without this its start fails
  const int BreakawayOk = 0x800;
  const int ExtendedLimitInformation = 9;
  const int UseStdHandles = 0x100;

  static int Main() {
    string app = Environment.GetEnvironmentVariable("OMNITRIX_CONTAIN_FILE");
    string line = Environment.GetEnvironmentVariable("OMNITRIX_CONTAIN_LINE");
    string mark = Environment.GetEnvironmentVariable("OMNITRIX_CONTAIN_MARK");
    Environment.SetEnvironmentVariable("OMNITRIX_CONTAIN_FILE", null);
    Environment.SetEnvironmentVariable("OMNITRIX_CONTAIN_LINE", null);
    Environment.SetEnvironmentVariable("OMNITRIX_CONTAIN_MARK", null);
    if (String.IsNullOrEmpty(app) || String.IsNullOrEmpty(line)) {
      Console.Error.WriteLine("omnitrix: the contain helper was started without a program");
      return 127;
    }
    // Joining first means every process started from here on is in the job, with no moment to slip out.
    // If Windows refuses (an old version, or a job that forbids nesting), the program still runs, uncontained.
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job != IntPtr.Zero) {
      Extended info = new Extended();
      info.Basic.LimitFlags = KillOnJobClose | BreakawayOk;
      if (!SetInformationJobObject(job, ExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(typeof(Extended))) || !AssignProcessToJobObject(job, GetCurrentProcess())) job = IntPtr.Zero;
    }
    StartupInfo si = new StartupInfo();
    si.cb = Marshal.SizeOf(typeof(StartupInfo));
    si.flags = UseStdHandles;
    si.stdIn = GetStdHandle(-10);
    si.stdOut = GetStdHandle(-11);
    si.stdErr = GetStdHandle(-12);
    foreach (IntPtr h in new IntPtr[] { si.stdIn, si.stdOut, si.stdErr }) SetHandleInformation(h, 1, 1);
    ProcessInfo pi;
    // the program shares this helper's hidden console, as it would have shared Node's
    if (!CreateProcess(app, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref si, out pi)) {
      Console.Error.WriteLine("omnitrix " + mark + ": cannot start " + app + ": " + new Win32Exception().Message);
      return 127;
    }
    WaitForSingleObject(pi.process, -1);
    int code;
    GetExitCodeProcess(pi.process, out code);
    // returning closes the job, which stops whatever the program left running
    return code;
  }
}
`;

/**
 * One argument as Windows programs read it back from a command line (the rules of the Microsoft C runtime, which
 * Node follows too): quoted when it holds a space, a tab or a quotation mark, with backslashes doubled only where
 * a quotation mark follows them.
 */
export function quoteArg(arg: string): string {
  if (arg === '') return '""';
  if (!/[ \t"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      slashes++;
      continue;
    }
    out += ch === '"' ? `${'\\'.repeat(slashes * 2 + 1)}"` : `${'\\'.repeat(slashes)}${ch}`;
    slashes = 0;
  }
  return `${out}${'\\'.repeat(slashes * 2)}"`;
}

/** The command line Node would give the program; arguments of a verbatim launch are quoted already. */
export function commandLine(start: Pick<Launch, 'file' | 'args' | 'verbatim'>): string {
  return [quoteArg(start.file), ...(start.verbatim ? start.args : start.args.map(quoteArg))].join(' ');
}

function helperDir(): string {
  const local = process.env.LOCALAPPDATA;
  return fullPath(local) ? path.join(local, 'omnitrix') : path.join(path.dirname(files.ledger()), 'bin');
}

// the helper, or null when it could not be built, for each folder it is kept in
const built = new Map<string, string | null>();

/**
 * The helper program, built on first use; undefined outside Windows or when it cannot be built. It is kept with
 * the user's local application data, so it is built once per computer and source version, not once per omnitrix home.
 */
export function containProgram(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const dir = helperDir();
  const known = built.get(dir);
  // removed since, by a clean-up or an antivirus program: build it again rather than fail every job
  if (known && !fs.existsSync(known)) built.delete(dir);
  if (!built.has(dir)) built.set(dir, build(dir));
  return built.get(dir) ?? undefined;
}

/**
 * The reason the helper gives when it could not start the program: exit code 127 and its own message, which holds
 * the launch's mark. Without the helper, Node reported that as a failure to start rather than as the program's exit
 * code, and callers keep that. The program never sees the mark, so whatever it prints is read as its own output.
 */
export function couldNotStart(code: number | null, stderr: string, mark: string | undefined): string | undefined {
  if (code !== 127 || !mark) return undefined;
  const prefix = `omnitrix ${mark}: cannot start `;
  return stderr.split(/\r?\n/).find((l) => l.startsWith(prefix))?.slice(prefix.length).trim();
}

/** On Windows, a launch that runs through the helper, so that what the program leaves running stops with it. */
export function contained(start: Launch): Launch {
  if (process.platform !== 'win32' || start.error) return start;
  const helper = containProgram();
  if (!helper) return start;
  const mark = randomBytes(12).toString('hex');
  return { file: helper, args: [], verbatim: false, mark, env: { ...sharedBuildServersOff(), ...start.env, OMNITRIX_CONTAIN_FILE: start.file, OMNITRIX_CONTAIN_LINE: commandLine(start), OMNITRIX_CONTAIN_MARK: mark } };
}

/**
 * MSBuild and the C# compiler keep build servers running for later builds. Inside the job they stop with the run
 * that started them, so a build in another job that had connected to them would fail; they are turned off for
 * contained runs, unless the user chose a value.
 */
function sharedBuildServersOff(): Record<string, string> {
  const set = new Set(Object.keys(process.env).map((k) => k.toUpperCase()));
  const off: Record<string, string> = {};
  if (!set.has('MSBUILDDISABLENODEREUSE')) off.MSBUILDDISABLENODEREUSE = '1';
  if (!set.has('USESHAREDCOMPILATION')) off.UseSharedCompilation = 'false';
  return off;
}

/** Where the helper is kept, and how to compile it there; `tag` keeps one process's two builds apart. */
function compileIn(dir: string, tag: string) {
  const name = `contain-${createHash('sha256').update(SOURCE).digest('hex').slice(0, 12)}`;
  const exe = path.join(dir, `${name}.exe`);
  const framework = ['Framework64', 'Framework'].map((f) => path.join(systemRoot(), 'Microsoft.NET', f, 'v4.0.30319')).find((f) => fs.existsSync(path.join(f, 'csc.exe')));
  // each build writes its own files and moves the program into place, so two builds at once do not clash
  const source = path.join(dir, `${name}.${process.pid}${tag}.cs`);
  const temp = path.join(dir, `${name}.${process.pid}${tag}.tmp.exe`);
  // -noconfig: only the options given here, never a response file found beside the compiler; System.dll by its full
  // path, never one found in the folder the compiler runs in
  const args = framework ? ['-nologo', '-noconfig', '-optimize+', '-target:exe', `-r:${path.join(framework, 'System.dll')}`, `-out:${temp}`, source] : [];
  return { exe, csc: framework && path.join(framework, 'csc.exe'), args, source, temp };
}

function place(temp: string, exe: string): void {
  try {
    fs.renameSync(temp, exe);
  } catch (err) {
    // another build moved its copy into place first, and may be running it
    if (!fs.existsSync(exe)) throw err;
  }
}

function build(dir: string): string | null {
  const c = compileIn(dir, '');
  if (fs.existsSync(c.exe)) return usable(c.exe);
  if (!c.csc) return unbuilt('the C# compiler of .NET Framework 4 was not found');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(c.source, SOURCE);
    const r = spawnSync(c.csc, c.args, { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
    if (r.status !== 0) return unbuilt(`the compiler failed: ${(r.stdout || r.stderr || r.error?.message || `exit ${r.status}`).trim().slice(0, 300)}`);
    place(c.temp, c.exe);
    return usable(c.exe);
  } catch (err) {
    return unbuilt(err instanceof Error ? err.message : String(err));
  } finally {
    fs.rmSync(c.temp, { force: true });
    fs.rmSync(c.source, { force: true });
  }
}

/**
 * Compiles the helper and tries it once in the background, for the MCP server to call as it starts. On first use
 * instead, the compiler (up to two minutes on a slow computer) and the trial (up to a second) would hold up the whole
 * server, every other tool call included.
 * A failure here says nothing and never rejects: the build on first use tries again and reports it.
 */
export async function prepareContain(): Promise<void> {
  if (process.platform !== 'win32') return;
  const dir = helperDir();
  const c = compileIn(dir, '.bg');
  if (built.has(dir)) return;
  if (fs.existsSync(c.exe)) return tryOut(dir, c.exe);
  if (!c.csc) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(c.source, SOURCE);
    await new Promise<void>((resolve, reject) => execFile(c.csc!, c.args, { cwd: dir, windowsHide: true, timeout: 120_000 }, (err) => (err ? reject(err) : resolve())));
    // a job that came first built and checked its own copy, and may be running it
    if (!fs.existsSync(c.exe)) place(c.temp, c.exe);
    await tryOut(dir, c.exe);
  } catch {
    // the build on first use reports it
  } finally {
    // nothing awaits this build, so a file an antivirus program still holds must not end the server
    for (const left of [c.temp, c.source]) {
      try {
        fs.rmSync(left, { force: true });
      } catch {
        // left for the next build to write over
      }
    }
  }
}

/**
 * The helper, once it has run: a policy such as AppLocker, or an antivirus program, may refuse to start a program in
 * this folder, and every job would then fail instead of running without it. Started without a program, the helper
 * says so and exits with 127.
 */
function usable(exe: string): string | null {
  const r = spawnSync(exe, [], { env: withoutProgram(), encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  if (r.status === 127 && r.stderr.includes(SAYS_NO_PROGRAM)) return exe;
  return unbuilt(`Windows did not run it: ${(r.error?.message || r.stderr || `exit ${r.status}`).trim().slice(0, 300)}`);
}

const SAYS_NO_PROGRAM = 'started without a program';

function withoutProgram(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^OMNITRIX_CONTAIN_/i.test(k)));
}

/** The same trial without holding up this process. Only a helper that works is kept; the first use tries another again and reports it. */
function tryOut(dir: string, exe: string): Promise<void> {
  return new Promise((resolve) => {
    execFile(exe, [], { env: withoutProgram(), windowsHide: true, timeout: 30_000 }, (err, _stdout, stderr) => {
      if (err?.code === 127 && stderr.includes(SAYS_NO_PROGRAM) && !built.has(dir)) built.set(dir, exe);
      resolve();
    });
  });
}

function unbuilt(why: string): null {
  process.stderr.write(`omnitrix: could not build the Windows helper that stops programs a tool leaves running (${why}); until omnitrix restarts, tools run without it.\n`);
  return null;
}
