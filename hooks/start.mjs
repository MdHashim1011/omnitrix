#!/usr/bin/env node
// Starts the omnitrix server for the plugin: npx with the arguments given, in this folder instead of the open project.
// npx takes a package, a registry and programs (node_modules/.bin comes before PATH) from the folder it runs in, and on
// Windows the shell looks there first of all, so a project could have its own code run as soon as it was opened.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
// --prefix: the folder above is omnitrix itself, not built, and npx would look for its program on PATH. The dot keeps
// the path of this folder, which may hold any character, out of the command line.
const args = ['--prefix', '.', '-y', ...process.argv.slice(2)];
const options = {
  cwd: path.dirname(fileURLToPath(import.meta.url)),
  // the server goes back to the project once it runs: relative paths in tasks start there
  env: { ...process.env, OMNITRIX_PROJECT_DIR: process.cwd() },
  // the server ends when its input does. Through a pipe that also happens when this process is killed.
  stdio: ['pipe', 'inherit', 'inherit'],
  windowsHide: true,
};
// npx is a .cmd file on Windows, which only a shell starts; the arguments are the fixed ones of plugin.json
const child = windows ? spawn(`npx ${args.join(' ')}`, { ...options, shell: true }) : spawn('npx', args, options);
child.stdin.on('error', () => {}); // it has ended; the exit below follows
process.stdin.pipe(child.stdin);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('error', (err) => {
  process.stderr.write(`omnitrix: npx could not be started (${err.message}); it comes with Node.js\n`);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 1));
