import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeRule, instructionsAbove, runCli } from '../src/drivers/cli.js';
import { makeModel } from '../src/models.js';
import { account, tempHome } from './helpers.js';

// Claude Code looks for instructions and MCP servers in every folder above the one it works in. A worker's folder is
// inside the user's home folder, so their own CLAUDE.md reached it and the servers in their .mcp.json were started.

let home: string;
let bin: string;
const oldPath = process.env.PATH;
beforeEach(() => {
  home = tempHome();
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-'));
  fs.writeFileSync(path.join(bin, 'fake.js'), `const fs = require('fs'), args = process.argv.slice(2);
const file = args[args.indexOf('--settings') + 1];
fs.writeFileSync(__dirname + '/call.json', JSON.stringify({ args, file, settings: JSON.parse(fs.readFileSync(file, 'utf8')) }));
process.stdin.resume().on('end', () => console.log(JSON.stringify({ type: 'result', result: fs.existsSync(__dirname + '/fail') ? '' : 'done' })));
`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), '@ECHO off\r\n"node" "%dp0%\\fake.js" %*\r\n');
  else fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake.js')}" "$@"\n`, { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + oldPath;
});
afterEach(() => {
  process.env.PATH = oldPath;
});

describe('a Claude Code worker', () => {
  it('is told to leave out what lies above its folder, and nothing in it', () => {
    const cwd = path.join(home, 'worktrees', 'job 1');
    fs.mkdirSync(cwd, { recursive: true });
    const found = instructionsAbove(cwd);
    // a short name such as RUNNER~1 has a sign that the patterns give as "?"
    const slash = (p: string) => p.replace(/\\/g, '/').replace(/~/g, '?');
    for (const dir of [path.dirname(cwd), home, path.dirname(home)]) {
      for (const name of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/**']) expect(found).toContain(`${slash(dir)}/${name}`);
    }
    expect(found).toContain(`${slash(path.parse(cwd).root)}CLAUDE.md`);
    expect(found.some((f) => f.startsWith(slash(cwd)))).toBe(false);
  });

  it('gets no pattern signs from the name of a folder', () => {
    const cwd = path.join(home, 'a (b) [c] {d} !é', 'job');
    fs.mkdirSync(cwd, { recursive: true });
    expect(instructionsAbove(cwd).some((f) => f.endsWith('/a ?b? ?c? ?d? ?é/CLAUDE.md'))).toBe(true);
  });

  it('knows the folder by its real name too', () => {
    const real = path.join(home, 'real');
    fs.mkdirSync(path.join(real, 'job'), { recursive: true });
    fs.symlinkSync(real, path.join(home, 'link'), 'junction');
    const found = instructionsAbove(path.join(home, 'link', 'job')).join('\n');
    expect(found).toContain('/link/CLAUDE.md');
    expect(found).toContain('/real/CLAUDE.md');
  });

  it.each([false, true])('starts without the servers and local settings of the user, and the file goes away (failing: %s)', async (fails) => {
    if (fails) fs.writeFileSync(path.join(bin, 'fail'), '');
    const cwd = path.join(home, 'worktrees', 'job');
    fs.mkdirSync(cwd, { recursive: true });
    const acc = account({ id: 'cc', provider: 'claude-code', driver: 'cli', baseUrl: undefined, models: [makeModel('sonnet')], profileDir: path.join(home, 'profiles', 'cc') });
    const job = runCli({ account: acc, model: 'sonnet', prompt: 'hi', timeoutMs: 20_000, cwd } as Parameters<typeof runCli>[0], false);
    if (fails) await expect(job).rejects.toThrow();
    else expect((await job).text).toBe('done');
    const call = JSON.parse(fs.readFileSync(path.join(bin, 'call.json'), 'utf8'));
    expect(call.args.join(' ')).toContain('--strict-mcp-config --setting-sources user,project --settings ');
    // no account is saved here, so these are all: the keys of omnitrix, and the user's own sign-ins of Claude Code and Codex
    const closed = [path.join(home, 'secrets.json'), path.join(os.homedir(), '.claude', '.credentials.json'), path.join(os.homedir(), '.codex', 'auth.json')];
    expect(call.settings).toEqual({ claudeMdExcludes: instructionsAbove(cwd), permissions: { deny: closed.map(claudeRule) } });
    await expect.poll(() => fs.existsSync(call.file)).toBe(false);
  }, 30_000);
});
