// Starts the dashboard in the background once, finds it again later, and opens at most one tab for it.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { dashboardFile } from './dashboard.js';
import { homeDir, processAlive, writeJson } from './store.js';
import { cmdProgram, pathMatches } from './programs.js';
import { VERSION } from './version.js';

export const DEFAULT_PORT = 4590;
// a page retries a lost stream every 2 s (see "retry" in dashboard.ts), so 3.5 s covers one retry and a slow start
const RECONNECT_WAIT_MS = 3500;

interface Ping {
  version: string;
  pid: number;
  viewers: number;
}

async function ask<T>(port: number, what: string, timeoutMs = 1500): Promise<T | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${what}`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!res.ok) return undefined;
    return (await res.json()) as T;
  } catch {
    return undefined;
  }
}

/** Whatever answers on this port as an omnitrix dashboard, if anything does. */
export async function ping(port: number): Promise<Ping | undefined> {
  const p = await ask<Ping & { omnitrix?: boolean }>(port, '/api/ping');
  return p?.omnitrix && typeof p.version === 'string' && Number.isInteger(p.pid) ? { version: p.version, pid: p.pid, viewers: typeof p.viewers === 'number' && p.viewers > 0 ? p.viewers : 0 } : undefined;
}

/**
 * What `omnitrix dashboard` does with a browser. The Claude desktop app's terminal sets TERM_PROGRAM to
 * claude-desktop; only Claude can open the app's browser pane, so a page opened from there would land in the
 * system browser instead, beside the app. There it prints how to see the dashboard in the pane.
 */
export function dashboardOpening(open: boolean, onlyToLook: boolean, env: NodeJS.ProcessEnv = process.env): { start: boolean; browser: boolean; paneHint: boolean } {
  // test runs and CI machines have no one to look at a browser
  const nobody = !open || env.OMNITRIX_NO_BROWSER === '1' || !!env.CI;
  const inClaude = !nobody && env.TERM_PROGRAM === 'claude-desktop';
  // after setup the dashboard is for looking at; with nobody to look, it is not started
  return { start: !(nobody && onlyToLook), browser: !nobody && !inClaude, paneHint: inClaude };
}

export function paneHint(url: string): string {
  return `To see it beside Claude, ask Claude to show the dashboard, or open Claude's browser pane and go to ${url}. A command cannot open that pane, so omnitrix does not open your web browser from the Claude app's terminal.`;
}

const startProgram = (cmd: string, args: string[]) => {
  spawnSync(cmd, args, { stdio: 'ignore', windowsHide: true });
};

/** Opens a page in the default browser. */
export function openBrowser(url: string, run = startProgram): void {
  // Every opener by its full path, so the folder omnitrix runs in cannot supply one. cmd's /d skips the
  // AutoRun commands a user may have set, which run before "start" and can end the shell.
  if (process.platform === 'win32') return run(cmdProgram(), ['/d', '/c', 'start', '', url]);
  const opener = pathMatches([process.platform === 'darwin' ? 'open' : 'xdg-open'])[0];
  if (opener) run(opener, [url]);
}

function recorded(port: number): { pid?: number; port?: number; background?: boolean } {
  try {
    const rec: unknown = JSON.parse(fs.readFileSync(dashboardFile(port), 'utf8'));
    return rec && typeof rec === 'object' ? rec : {};
  } catch {
    return {};
  }
}

/** Whether a dashboard on this port could write its record; what the record says stays as it is. */
function canRecord(port: number): boolean {
  const file = dashboardFile(port);
  const before = recorded(port);
  try {
    writeJson(file, before);
    if (before.pid === undefined) fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** True when this port is served by a dashboard that this omnitrix home started: its record names the same process. */
async function ours(port: number): Promise<Ping | undefined> {
  const p = await ping(port);
  return p && recorded(port).pid === p.pid ? p : undefined;
}

/** Stop the process that answered on the port as `pid`, and only that one. */
async function stopProcess(port: number, pid: number): Promise<boolean> {
  if ((await ping(port))?.pid !== pid) return false;
  try {
    process.kill(pid);
  } catch {
    return false;
  }
  for (let i = 0; i < 50 && processAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (recorded(port).pid === pid) fs.rmSync(dashboardFile(port), { force: true });
  return true;
}

/** Stop the background dashboard on a port, if this omnitrix home started one there. */
export async function stopDashboard(port = DEFAULT_PORT): Promise<boolean> {
  const p = await ours(port);
  if (!p) {
    // a record of a server that is gone is only litter
    if (recorded(port).pid !== undefined && (await ping(port)) === undefined) fs.rmSync(dashboardFile(port), { force: true });
    return false;
  }
  return stopProcess(port, p.pid);
}

/** The address of a running dashboard started from this omnitrix home, checked by asking it. */
export async function runningDashboard(): Promise<string | null> {
  let names: string[] = [];
  try {
    names = fs.readdirSync(homeDir()).filter((n) => /^dashboard-\d+\.json$/.test(n));
  } catch {
    return null;
  }
  for (const name of names) {
    const port = Number(/\d+/.exec(name)![0]);
    if (await ours(port)) return `http://127.0.0.1:${port}`;
  }
  return null;
}

/** True when version `a` ("0.1.26") comes before version `b`. */
export function olderVersion(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (x !== y) return x < y;
  }
  return false;
}

/**
 * Run when omnitrix starts. Each background dashboard from this omnitrix home is replaced when it runs an
 * older version, since installing an update does not stop it, and started again when its process ended
 * without `omnitrix dashboard --stop`, which removes the record. No tab opens; open pages reconnect by
 * themselves. A newer dashboard is left alone, so an older omnitrix cannot turn it back.
 */
export async function refreshDashboards(opts: { cli?: string } = {}): Promise<number[]> {
  let names: string[] = [];
  try {
    names = fs.readdirSync(homeDir()).filter((n) => /^dashboard-\d+\.json$/.test(n));
  } catch {
    return [];
  }
  const refreshed: number[] = [];
  for (const name of names) {
    const port = Number(/\d+/.exec(name)![0]);
    const p = await ping(port);
    const rec = recorded(port);
    const pid = rec.pid;
    if (p ? pid !== p.pid || !olderVersion(p.version, VERSION) : !Number.isInteger(pid) || processAlive(pid)) continue;
    // A dashboard run by hand with --serve that ended without Ctrl+C, for example when its window closed or a
    // tool stopped it, leaves its record behind. It was not started to keep running, so it is not started again
    // in the background; its record is only litter. Records written before this was recorded have no flag.
    if (!p && rec.background === false) {
      fs.rmSync(dashboardFile(port), { force: true });
      continue;
    }
    try {
      await ensureDashboard({ port, cli: opts.cli, open: false });
      refreshed.push(port);
    } catch {
      // `omnitrix dashboard` reports what is wrong, such as another program on the port
    }
  }
  return refreshed;
}

// A short-lived launcher starts the dashboard and exits at once. A program that closes its helpers on
// Windows closes their whole process tree, detached children included, and the dashboard would go with
// it. Its arguments arrive through argv, never as program text.
const LAUNCHER = "require('node:child_process').spawn(process.execPath,process.argv.slice(1),{detached:true,stdio:'ignore',windowsHide:true}).unref()";

export interface EnsureOptions {
  port?: number;
  /** the omnitrix program to start; the one running now by default */
  cli?: string;
  /** how to open a tab; false opens none */
  open?: ((url: string) => void) | false;
}

/**
 * Make sure a dashboard of this version runs on the port, starting one in the background if needed, and
 * open a tab unless a page is already open or one was opened moments ago. Running this twice starts
 * nothing twice.
 */
export async function ensureDashboard(opts: EnsureOptions = {}): Promise<{ url: string; started: boolean; opened: boolean }> {
  const port = opts.port ?? DEFAULT_PORT;
  const url = `http://127.0.0.1:${port}`;
  let running = await ping(port);
  // After an upgrade the old version gives way. Exactly the process that answered is stopped, so a new
  // server started meanwhile by another `omnitrix init` is never stopped by mistake. Only an older version
  // gives way: an older omnitrix still installed elsewhere must not stop a newer dashboard.
  if (running && olderVersion(running.version, VERSION)) {
    // only a dashboard this data folder started gives way; one from another folder belongs to someone else's setup
    if (recorded(port).pid !== running.pid) throw new Error(`port ${port} is used by an omnitrix dashboard (${running.version}) of another omnitrix data folder; stop it from there, or choose another port with --port`);
    await stopProcess(port, running.pid);
    running = await ping(port);
    if (running && olderVersion(running.version, VERSION)) throw new Error(`an older omnitrix dashboard on port ${port} could not be stopped; stop it, then try again`);
  }
  // a dashboard of this version answering without our record is some other program, or a dashboard of another
  // omnitrix home; a newer one is a dashboard of another omnitrix home
  if (running && !(await ours(port))) {
    if (running.version !== VERSION) throw new Error(`port ${port} is used by an omnitrix dashboard (${running.version}) of another omnitrix data folder; stop it from there, or choose another port with --port`);
    throw new Error(`port ${port} is used by an omnitrix dashboard (process ${running.pid}) that has no record in this data folder: it belongs to another data folder or another program, or its record could not be written. Stop it where it was started, or choose another port with --port`);
  }
  let started = false;
  if (!running) {
    const cli = opts.cli ?? process.argv[1]!;
    const args = [cli, 'dashboard', '--serve', '--port', String(port)];
    const child = spawn(process.execPath, process.platform === 'win32' ? ['-e', LAUNCHER, ...args] : args, { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, OMNITRIX_DASHBOARD_BACKGROUND: '1' } });
    child.unref();
    // a deadline rather than a count of tries: a port that takes connections and never answers makes each try
    // wait for its own timeout, and 80 of those took minutes
    const deadline = Date.now() + 8000;
    while (!running && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      running = await ours(port);
    }
    if (!running && !canRecord(port)) throw new Error(`the dashboard stopped, because it could not write its record, dashboard-${port}.json, in the data folder ${homeDir()}; check that the folder can be written and that its disk is not full, then try again`);
    if (!running) throw new Error(`the dashboard did not start; port ${port} may be used by another program, such as an older dashboard still running in a terminal (choose another with --port)`);
    started = true;
    // Pages that were open before a restart come back on their own within about two seconds; give them
    // the time, or a tab would open beside them. With no tab to open there is nothing to wait for.
    for (let i = 0; opts.open !== false && i < RECONNECT_WAIT_MS / 250 && running.viewers === 0; i++) {
      await new Promise((r) => setTimeout(r, 250));
      running = (await ping(port)) ?? running;
    }
  }
  let opened = false;
  if (opts.open !== false) {
    const claim = await ask<{ open: boolean }>(port, '/api/claim-open');
    if (claim?.open) {
      (opts.open ?? openBrowser)(url);
      opened = true;
    }
  }
  return { url, started, opened };
}
