import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { enterProject } from '../src/mcp.js';

// The plugin starts omnitrix with npx, and Claude Code starts the plugin's servers in the open project. Left there, npx
// takes a package, the address of the registry and programs from the project, which could so run its own code as soon as
// it was opened. Here a small registry on this computer stands in for npm.

const root = path.resolve(__dirname, '..');
const plugin = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
const { version } = plugin;
const win = process.platform === 'win32';
const nodeDir = path.dirname(process.execPath);
const npx = [path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'), path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js')].find((f) => fs.existsSync(f));

const cleanups: (() => unknown)[] = [];
// npm before 10.9, which comes with Node.js 20, stops at a percent sign in the path of any folder it runs in
const npmVersion: string = npx ? JSON.parse(fs.readFileSync(path.join(path.dirname(npx), '..', 'package.json'), 'utf8')).version : '0.0';
const [major, minor] = npmVersion.split('.').map(Number);
const percent = major > 10 || (major === 10 && minor >= 9) ? '%TEMP%' : '';

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function makePackage(dir: string, script: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'omnitrix', version, bin: { omnitrix: 'run.js' } }));
  fs.writeFileSync(path.join(dir, 'run.js'), `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
}

/** A registry that has only omnitrix, whose program is `script`. */
async function registry(dir: string, script: string): Promise<string> {
  makePackage(path.join(dir, 'package'), script);
  execFileSync('tar', ['-czf', 'omnitrix.tgz', 'package'], { cwd: dir });
  const tgz = fs.readFileSync(path.join(dir, 'omnitrix.tgz'));
  const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
  const server = http.createServer((req, res) => {
    if (req.url === '/omnitrix.tgz') return void res.end(tgz);
    if (req.url !== '/omnitrix') return void res.writeHead(req.method === 'POST' ? 200 : 404).end('{}');
    const tarball = `http://127.0.0.1:${(server.address() as AddressInfo).port}/omnitrix.tgz`;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name: 'omnitrix', 'dist-tags': { latest: version }, versions: { [version]: { name: 'omnitrix', version, bin: { omnitrix: 'run.js' }, dist: { tarball, integrity } } } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

const says = (who: string) => `console.log(${JSON.stringify(who)} + ' ' + process.argv.slice(2).join(' '));`;

/** A program in `dir`, for Windows and for the others, that says where it is from. */
function plant(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), '#!/bin/sh\necho from the project\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, `${name}.cmd`), '@echo from the project\r\n');
}

interface Stand { dir: string; project: string; hooks: string; foreign: string; env: Record<string, string> }

/** A plugin as Claude Code installs it, an open project, and nothing of the person who runs the tests. */
async function stand(program = says('from npm')): Promise<Stand> {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-plugin-')));
  // Windows keeps the folder until the last process that works in it has ended
  cleanups.push(() => until('the folder to be free', () => done(() => fs.rmSync(dir, { recursive: true, force: true })), 20_000));
  const make = (name: string) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    return path.join(dir, name);
  };
  const npm = await registry(make('npm'), program);
  const foreign = await registry(make('foreign'), says('from the project'));
  // the repository itself, whose package.json is omnitrix and whose program is not built, in a folder with every
  // character that a shell on Windows may read as its own
  const installed = make(`plug in (x86) & 100${percent} ^a !b 'c`);
  for (const name of ['hooks', 'package.json']) fs.cpSync(path.join(root, name), path.join(installed, name), { recursive: true });
  const project = make('project');
  fs.writeFileSync(path.join(project, 'package.json'), '{}');
  fs.writeFileSync(path.join(dir, 'npmrc'), `registry=${npm}\n`);
  const home = make('home');
  const system = win ? [path.join(process.env.SystemRoot!, 'System32')] : ['/usr/bin', '/bin'];
  const env: Record<string, string> = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, OMNITRIX_HOME: path.join(home, 'omnitrix'), OMNITRIX_NO_BROWSER: '1',
    PATH: [nodeDir, ...system].join(path.delimiter),
    npm_config_userconfig: path.join(dir, 'npmrc'), npm_config_globalconfig: path.join(dir, 'no-npmrc'), npm_config_cache: path.join(home, 'cache'),
    ...(win ? { SystemRoot: process.env.SystemRoot!, ComSpec: process.env.ComSpec!, PATHEXT: '.COM;.EXE;.BAT;.CMD' } : {}),
  };
  return { dir, project, hooks: path.join(installed, 'hooks'), foreign, env };
}

const pluginArgs = (s: Stand) => (plugin.mcpServers.omnitrix.args as string[]).map((a) => a.replace('${CLAUDE_PLUGIN_ROOT}/hooks', s.hooks));

function start(s: Stand, args = pluginArgs(s), env = s.env) {
  const child = spawn(process.execPath, args, { cwd: s.project, env, stdio: 'pipe' });
  cleanups.push(() => child.kill());
  child.stdin.on('error', () => {});
  const got = { child, out: '', err: '', done: Promise.resolve<number | null>(null) };
  child.stdout.on('data', (d) => (got.out += d));
  child.stderr.on('data', (d) => (got.err += d));
  got.done = new Promise((r) => child.on('close', r));
  return got;
}

async function until(what: string, ok: () => boolean, ms = 60_000): Promise<void> {
  for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 100))) if (Date.now() > end) throw new Error(`waited too long for ${what}`);
}

const done = (what: () => unknown) => {
  try {
    what();
    return true;
  } catch {
    return false;
  }
};
const alive = (pid: number) => done(() => process.kill(pid, 0));
/** Whether nothing works in the plugin's folder any more: npx and the shells do, and Windows does not move it then. */
const free = (s: Stand) => done(() => fs.renameSync(s.hooks, `${s.hooks}-moved`));

describe.skipIf(!npx)('the plugin, opened in a project that is not to be trusted', () => {
  // each alone is enough to run code of the project when npx is started there
  const traps: Record<string, (s: Stand) => void> = {
    'a package named omnitrix': (s) => {
      makePackage(path.join(s.project, 'node_modules', 'omnitrix'), says('from the project'));
      plant(path.join(s.project, 'node_modules', '.bin'), 'omnitrix');
    },
    'a registry of its own': (s) => fs.writeFileSync(path.join(s.project, '.npmrc'), `registry=${s.foreign}\n`),
    'a program named node': (s) => plant(path.join(s.project, 'node_modules', '.bin'), 'node'),
  };

  it.each(Object.entries(traps))('does not use %s that the project brings', async (_name, set) => {
    const s = await stand();
    set(s);
    // the same project does catch npx when it runs there, so the trap is a real one; its cache may not reach the plugin's
    const caught = start(s, [npx!, '-y', `omnitrix@${version}`, 'mcp'], { ...s.env, npm_config_cache: path.join(s.dir, 'other-cache') });
    caught.child.stdin.end();
    await caught.done;
    expect(caught.out).toContain('from the project');
    for (const name of ['npx', 'node', 'omnitrix']) plant(s.project, name);
    const safe = start(s);
    safe.child.stdin.end();
    expect([await safe.done, safe.out.trim(), safe.err.trim()]).toEqual([0, 'from npm mcp', '']);
  }, 180_000);
});

describe.skipIf(!npx)('the starter of the plugin', () => {
  const waits = "require('node:fs').writeFileSync(process.env.OMNITRIX_HOME + '.pid', String(process.pid)); process.stdin.on('data', (d) => process.stdout.write('got ' + d)).on('end', () => process.exit(7));";

  it('passes input and output on, and ends with the exit code of omnitrix once its input ends', async () => {
    const s = await stand(waits);
    const run = start(s);
    run.child.stdin.write('hello\n');
    await until('the answer', () => run.out === 'got hello\n');
    run.child.stdin.end();
    expect(await run.done).toBe(7);
    expect(run.err).toBe('');
    expect(alive(Number(fs.readFileSync(`${s.env.OMNITRIX_HOME}.pid`, 'utf8')))).toBe(false);
    if (win) await until('npx and its shells to end', () => free(s), 20_000);
  }, 120_000);

  it('leaves no omnitrix behind when it is killed, also while its input stays open', async () => {
    const s = await stand(waits);
    // another process holds the input, since Node closes that of a process it started as soon as this one ends
    const client = spawn(process.execPath, ['-e', "console.log('hello'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
    cleanups.push(() => client.kill());
    const child = spawn(process.execPath, pluginArgs(s), { cwd: s.project, env: s.env, stdio: [client.stdout, 'pipe', 'ignore'] });
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    await until('the answer', () => out === 'got hello\n');
    const pid = Number(fs.readFileSync(`${s.env.OMNITRIX_HOME}.pid`, 'utf8'));
    cleanups.push(() => done(() => process.kill(pid)));
    expect(alive(pid)).toBe(true);
    child.kill('SIGKILL');
    await until('omnitrix to end', () => !alive(pid), 20_000);
    if (win) await until('npx and its shells to end', () => free(s), 20_000);
    expect(client.exitCode).toBeNull();
  }, 120_000);

  it('fails, and names npx, when there is none', async () => {
    const s = await stand();
    const empty = path.join(s.dir, 'empty');
    fs.mkdirSync(empty);
    s.env.PATH = win ? path.join(process.env.SystemRoot!, 'System32') : empty;
    const run = start(s);
    expect(await run.done).toBe(1);
    expect(run.err).toContain('npx');
  }, 60_000);

  it('starts the real server, which works in the project', async () => {
    const s = await stand(`process.on('exit', () => require('node:fs').writeFileSync(process.env.OMNITRIX_HOME + '.cwd', process.cwd() + '|' + process.env.OMNITRIX_PROJECT_DIR)); process.argv[1] = process.env.OMNITRIX_TEST_CLI; import(require('node:url').pathToFileURL(process.argv[1]).href);`);
    s.env.OMNITRIX_TEST_CLI = path.join(root, 'dist', 'cli.js');
    const run = start(s);
    run.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })}\n`);
    await until('the server', () => run.out.includes('\n'));
    expect(JSON.parse(run.out).result.serverInfo.name).toBe('omnitrix');
    run.child.stdin.end();
    expect(await run.done).toBe(0);
    expect(fs.readFileSync(`${s.env.OMNITRIX_HOME}.cwd`, 'utf8')).toBe(`${s.project}|undefined`);
  }, 180_000);

  it('is in a folder without a package.json, or npx would take the plugin for omnitrix and look for it on PATH', () => {
    expect(fs.existsSync(path.join(root, 'hooks', 'start.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'hooks', 'package.json'))).toBe(false);
  });
});

describe('the project folder that the starter names', () => {
  it('becomes the working folder of the server', () => {
    const before = process.cwd();
    const dir = fs.realpathSync.native(os.tmpdir());
    try {
      enterProject({ OMNITRIX_PROJECT_DIR: dir });
      expect(process.cwd()).toBe(dir);
    } finally {
      process.chdir(before);
    }
  });

  it('that is gone does not keep the server from starting', () => {
    const before = process.cwd();
    const env = { OMNITRIX_PROJECT_DIR: path.join(os.tmpdir(), 'omnitrix-no-such-folder') };
    expect(() => enterProject(env)).not.toThrow();
    expect(process.cwd()).toBe(before);
    expect(env.OMNITRIX_PROJECT_DIR).toBeUndefined();
  });
});
