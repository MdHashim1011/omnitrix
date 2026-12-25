import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OPENCODE_READ_ONLY, runApiAgent, runCli } from '../src/drivers/cli.js';
import { makeModel } from '../src/models.js';
import type { Account } from '../src/types.js';
import { account, tempHome } from './helpers.js';

// OpenCode looks for settings, instructions and skills in the folders above its own. A task without a repository runs in
// the temp folder, on Windows inside the user's home folder: their instructions reached it and their MCP servers started.

let home: string;
let bin: string;
let repo: string;
const old = { PATH: process.env.PATH, OA_TEST_KEY: process.env.OA_TEST_KEY };
beforeEach(() => {
  home = tempHome();
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-opencode-above-'));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-above-repo-'));
  fs.writeFileSync(path.join(bin, 'fake.js'), `const e = process.env;
require('fs').writeFileSync(__dirname + '/env.json', JSON.stringify({ project: e.OPENCODE_DISABLE_PROJECT_CONFIG, skills: e.OPENCODE_DISABLE_EXTERNAL_SKILLS, config: e.OPENCODE_CONFIG_CONTENT && JSON.parse(e.OPENCODE_CONFIG_CONTENT) }));
process.stdin.resume().on('end', () => console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: 'done' } })));
`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'opencode.cmd'), '@ECHO off\r\n"node" "%dp0%\\fake.js" %*\r\n');
  else fs.writeFileSync(path.join(bin, 'opencode'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake.js')}" "$@"\n`, { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + old.PATH;
  process.env.OA_TEST_KEY = 'sk-test-above-123456';
});
afterEach(() => {
  for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

const cli = () => account({ id: 'oc', provider: 'opencode', driver: 'cli', baseUrl: undefined, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'oc') });
const api = () => account({ id: 'ds', provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'env:OA_TEST_KEY', models: [makeModel('m')] });
const req = (acc: Account, cwd?: string) => ({ account: acc, model: 'm', prompt: 'hi', timeoutMs: 20_000, cwd }) as Parameters<typeof runCli>[0];
const env = () => JSON.parse(fs.readFileSync(path.join(bin, 'env.json'), 'utf8'));
const inRepo = (name: string) => path.join(repo, name).replace(/\\/g, '/');

describe('an OpenCode worker', () => {
  it('finds nothing above its folder in a task without a repository', async () => {
    expect((await runCli(req(cli()), false)).text).toBe('done');
    expect(env()).toEqual({ project: '1', skills: '1', config: OPENCODE_READ_ONLY });
  }, 30_000);

  it.each([true, false])('keeps the instructions of the repository (code task: %s)', async (edit) => {
    await runCli(req(cli(), repo), edit);
    // a task that only reads has the settings for that as well
    const reads = edit ? {} : OPENCODE_READ_ONLY;
    // its skills are found without looking above, so they stay on
    expect(env()).toEqual(edit ? { project: '1' } : { project: '1', config: reads });
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'x');
    await runCli(req(cli(), repo), edit);
    expect(env()).toEqual({ project: '1', config: { ...reads, instructions: [inRepo('CLAUDE.md')] } });
    // OpenCode takes only the first of the two
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'x');
    await runCli(req(cli(), repo), edit);
    expect(env().config).toEqual({ ...reads, instructions: [inRepo('AGENTS.md')] });
  }, 60_000);

  it('does the same for the code task of an API account, whose settings stay', async () => {
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'x');
    await runApiAgent(req(api(), repo));
    expect(env()).toMatchObject({ project: '1', config: { model: 'omnitrix/m', enabled_providers: ['omnitrix'], instructions: [inRepo('AGENTS.md')] } });
    fs.rmSync(path.join(repo, 'AGENTS.md'));
    await runApiAgent(req(api(), repo));
    expect(env().config).toMatchObject({ model: 'omnitrix/m' });
    expect(env().config.instructions).toBeUndefined();
  }, 60_000);
});
