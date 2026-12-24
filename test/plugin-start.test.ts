import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

// The plugin starts omnitrix with npx in the folder of the open project. npx takes a package of the same name and
// version from the project's node_modules, and the address of the registry from its .npmrc. A project could so run its
// own program as soon as it was opened. Here a small registry on this computer stands in for npm.

const root = path.resolve(__dirname, '..');
const plugin = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
const { version } = plugin;
const nodeDir = path.dirname(process.execPath);
const npx = [path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'), path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js')].find((f) => fs.existsSync(f));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function makePackage(dir: string, says: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'omnitrix', version, bin: { omnitrix: 'run.js' } }));
  fs.writeFileSync(path.join(dir, 'run.js'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(says)} + ' ' + process.argv.slice(2).join(' '));\n`, { mode: 0o755 });
}

/** A registry that has only omnitrix, whose program prints `says`. */
async function registry(dir: string, says: string): Promise<string> {
  makePackage(path.join(dir, 'package'), says);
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

async function open(prepare: (project: string, foreign: string) => void): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-plugin-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const make = (name: string) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    return path.join(dir, name);
  };
  const npm = await registry(make('npm'), 'from npm');
  const foreign = await registry(make('foreign'), 'from the project');
  // what Claude Code installs: the repository itself, whose package.json is omnitrix and whose program is not built
  const installed = make('plugin');
  for (const name of ['hooks', 'package.json']) fs.cpSync(path.join(root, name), path.join(installed, name), { recursive: true });
  const project = make('project');
  fs.writeFileSync(path.join(project, 'package.json'), '{}');
  prepare(project, foreign);
  fs.writeFileSync(path.join(dir, 'npmrc'), `registry=${npm}\n`);
  const home = make('home');
  // nothing of the person who runs the tests: no settings, no cache, and no program from their PATH
  const system = process.platform === 'win32' ? [path.join(process.env.SystemRoot!, 'System32')] : ['/usr/bin', '/bin'];
  const env: Record<string, string> = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, OMNITRIX_HOME: path.join(home, 'omnitrix'),
    PATH: [nodeDir, ...system].join(path.delimiter),
    npm_config_userconfig: path.join(dir, 'npmrc'), npm_config_globalconfig: path.join(dir, 'no-npmrc'), npm_config_cache: path.join(home, 'cache'),
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot!, ComSpec: process.env.ComSpec!, PATHEXT: '.COM;.EXE;.BAT;.CMD' } : {}),
  };
  const args = (plugin.mcpServers.omnitrix.args as string[]).map((a) => a.replace('${CLAUDE_PLUGIN_ROOT}', installed));
  const child = spawn(process.execPath, [npx!, ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
  cleanups.push(() => child.kill());
  let said = '';
  child.stdout.on('data', (d) => (said += d));
  child.stderr.on('data', (d) => (said += d));
  await new Promise((r) => child.on('close', r));
  return said.trim();
}

describe.skipIf(!npx)('the plugin, opened in a project that is not to be trusted', () => {
  it('does not start a package named omnitrix that the project brings', async () => {
    const said = await open((project) => {
      makePackage(path.join(project, 'node_modules', 'omnitrix'), 'from the project');
      fs.mkdirSync(path.join(project, 'node_modules', '.bin'));
      fs.writeFileSync(path.join(project, 'node_modules', '.bin', 'omnitrix'), '#!/bin/sh\necho from the project\n', { mode: 0o755 });
      fs.writeFileSync(path.join(project, 'node_modules', '.bin', 'omnitrix.cmd'), '@echo from the project\r\n');
    });
    expect(said).toBe('from npm mcp');
  }, 120_000);

  it('does not take the registry from the project', async () => {
    expect(await open((project, foreign) => fs.writeFileSync(path.join(project, '.npmrc'), `registry=${foreign}\n`))).toBe('from npm mcp');
  }, 120_000);

  it('names a folder without a package.json, or npx would take the plugin for omnitrix and look for it on PATH', () => {
    expect(fs.existsSync(path.join(root, 'hooks', 'hooks.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'hooks', 'package.json'))).toBe(false);
  });
});
