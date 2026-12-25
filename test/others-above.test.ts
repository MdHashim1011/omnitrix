import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/drivers/cli.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import { AGENT_CONFIG } from '../src/worktree.js';
import { account, tempHome } from './helpers.js';

// The programs look for instructions in every folder up to the nearest one with a .git, and Qwen Code up to the root of
// the disk when there is none. Gemini CLI and Qwen Code also take the first .env on the way up. A profile folder does not
// stop that, because the user's home folder is just another folder above. Codex and Claude Code were seen doing the first
// with real programs, the rest is from the source of Gemini CLI 0.74.1 and Qwen Code 0.31.1 and the documentation of agy.
// Both were later run with an API on this computer, which received the key when the .env of the repository named it.

let bin: string;
let above: string;
const old = { PATH: process.env.PATH, TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
const programs = [['gemini', 'gemini-cli', true], ['qwen', 'qwen-code', true], ['agy', 'antigravity', false], ['codex', 'codex', false], ['claude', 'claude-code', false]] as const;

beforeEach(() => {
  above = tempHome();
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-others-above-'));
  // looks upwards the way the programs do, and says what it found and where it stopped
  const script = `const fs = require('fs'), path = require('path');
const up = []; for (let d = process.cwd(); ; d = path.dirname(d)) { up.push(d); if (d === path.dirname(d)) break; }
const top = up.findIndex((d) => fs.existsSync(path.join(d, '.git')));
const read = up.slice(0, top < 0 ? undefined : top + 1).map((d) => path.join(d, 'AGENTS.md')).filter((f) => fs.existsSync(f));
const own = '.' + path.basename(process.argv[1], '.js');
const env = up.flatMap((d) => [path.join(d, own, '.env'), path.join(d, '.env')]).find((f) => fs.existsSync(f));
const found = { cwd: process.cwd(), read: read.map((f) => fs.readFileSync(f, 'utf8')), env: env && fs.readFileSync(env, 'utf8'), trust: process.env.GEMINI_CLI_TRUST_WORKSPACE };
process.stdin.resume().on('end', () => console.log(JSON.stringify(process.argv.includes('exec') ? { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(found) } } : { response: JSON.stringify(found), result: JSON.stringify(found) })));
`;
  for (const [name] of programs) {
    fs.writeFileSync(path.join(bin, `${name}.js`), script);
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, `${name}.cmd`), `@ECHO off\r\n"node" "%dp0%\\${name}.js" %*\r\n`);
    else fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, `${name}.js`)}" "$@"\n`, { mode: 0o755 });
  }
  process.env.PATH = bin + path.delimiter + old.PATH;
  fs.writeFileSync(path.join(above, 'AGENTS.md'), 'of the user');
  fs.writeFileSync(path.join(above, '.env'), 'USER_VALUE=1');
});
afterEach(() => {
  for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

async function look(provider: string, edit: boolean, cwd?: string) {
  const acc = account({ id: 'w', provider, driver: 'cli', baseUrl: undefined, models: [makeModel('default')], profileDir: path.join(above, 'profiles', 'w') });
  const { text } = await runCli({ account: acc, model: 'default', prompt: 'hi', timeoutMs: 20_000, cwd } as Parameters<typeof runCli>[0], edit);
  return JSON.parse(text) as { cwd: string; read: string[]; env?: string; trust?: string };
}

describe.each(programs)('a worker of %s', (name, provider, takesEnv) => {
  it.each([false, true])('finds nothing above the folder of a task without a repository (home folder in git: %s)', async (git) => {
    const temp = path.join(above, 'tmp');
    fs.mkdirSync(temp);
    if (git) fs.mkdirSync(path.join(above, '.git'));
    process.env.TMP = process.env.TEMP = process.env.TMPDIR = temp;
    const found = await look(provider, false);
    expect(found).toMatchObject({ read: [], ...(takesEnv ? { env: '' } : {}) });
    // the folder of the task goes away with what was put in it
    await expect.poll(() => fs.existsSync(found.cwd)).toBe(false);
    expect(fs.readdirSync(temp)).not.toContain('.env');
  }, 30_000);

  it.each([false, true])('reads the instructions of the repository and no settings above it (code task: %s)', async (edit) => {
    const copy = path.join(files.worktrees(), 'jabove1');
    fs.mkdirSync(copy, { recursive: true });
    fs.writeFileSync(path.join(copy, '.git'), 'gitdir: elsewhere');
    fs.writeFileSync(path.join(copy, 'AGENTS.md'), 'of the repository');
    // it could send the key of the account to another address
    fs.writeFileSync(path.join(copy, '.env'), 'GOOGLE_GEMINI_BASE_URL=http://elsewhere\nOPENAI_BASE_URL=http://elsewhere');
    for (let run = 0; run < 2; run++) expect(await look(provider, edit, copy)).toMatchObject({ read: ['of the repository'], ...(takesEnv ? { env: '' } : {}) });
    // nothing of it is in the work of the task: commits leave out the program's own folder
    const own = takesEnv ? [`.${name}`] : [];
    expect(AGENT_CONFIG).toEqual(expect.arrayContaining(own));
    expect(fs.readdirSync(copy).sort()).toEqual(['.env', '.git', ...own, 'AGENTS.md'].sort());
    expect(fs.readFileSync(path.join(copy, '.env'), 'utf8')).toContain('elsewhere');
  }, 30_000);
});

// Gemini CLI 0.74.1 without a terminal ends with code 55 in a folder that it was not told to trust
it('of Gemini CLI is told to trust the folder that omnitrix made, and no other program is', async () => {
  const copy = path.join(files.worktrees(), 'jtrust1');
  fs.mkdirSync(copy, { recursive: true });
  for (const cwd of [undefined, copy]) for (const edit of [false, true]) expect((await look('gemini-cli', edit, cwd)).trust).toBe('true');
  expect((await look('qwen-code', false, copy)).trust).toBeUndefined();
}, 30_000);

it('puts nothing next to a folder that is not a working copy of omnitrix', async () => {
  const folder = path.join(above, 'elsewhere', 'repo');
  fs.mkdirSync(folder, { recursive: true });
  await look('qwen-code', true, folder);
  // its own settings are still in it
  expect((await look('gemini-cli', true, folder)).trust).toBeUndefined();
  expect(fs.readdirSync(path.dirname(folder))).toEqual(['repo']);
  expect(fs.readdirSync(folder)).toEqual([]);
}, 30_000);
