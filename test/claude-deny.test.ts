import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { claudeRule, CLI_TOOLS } from '../src/drivers/cli.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

// Claude Code 2.1.353 printed a planted sign-in file with Read and with Grep, and refuses it with these rules.

it('a Claude worker may not read the files with keys and tokens', () => {
  const home = tempHome();
  const cli = (provider: string) => account({ id: provider, provider, driver: 'cli', models: [makeModel('default')], profileDir: path.join(home, 'profiles', provider) });
  writeConfig(['codex', 'claude-code', 'gemini-cli', 'qwen-code', 'opencode'].map(cli));
  const { permissions, claudeMdExcludes } = CLI_TOOLS.claude!.settings!({ edit: false, cwd: home }) as { permissions: { deny: string[] }; claudeMdExcludes: unknown };
  const inProfile = (provider: string, file: string) => path.join(home, 'profiles', provider, file);
  expect(permissions.deny).toEqual(expect.arrayContaining([
    path.join(home, 'secrets.json'),
    path.join(os.homedir(), '.claude', '.credentials.json'),
    inProfile('codex', 'auth.json'),
    inProfile('claude-code', '.credentials.json'),
    inProfile('gemini-cli', '.gemini/oauth_creds.json'),
    inProfile('qwen-code', '.qwen/oauth_creds.json'),
    inProfile('opencode', '.local/share/opencode/auth.json'),
  ].map(claudeRule)));
  expect(claudeMdExcludes).toBeDefined();
  // an account with a folder that is no text takes away no rule of those after it
  writeConfig([{ ...cli('codex'), profileDir: 5 as unknown as string }, { ...cli('qwen-code'), profileDir: path.join(home, 'later') }]);
  expect(CLI_TOOLS.claude!.settings!({ edit: false, cwd: home })).toMatchObject({ permissions: { deny: expect.arrayContaining([claudeRule(path.join(home, 'later', '.qwen/oauth_creds.json'))]) } });
  writeConfig(['codex', 'claude-code', 'gemini-cli', 'qwen-code', 'opencode'].map(cli));
  // a config that is damaged while the server runs stops no worker and lifts no rule
  fs.writeFileSync(files.config(), '{"accounts": [');
  expect(CLI_TOOLS.claude!.settings!({ edit: false, cwd: home })).toMatchObject({ permissions });
});

it('also with the sign-in of the user\'s own Codex', () => {
  const home = tempHome();
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(home, 'my codex');
  try {
    writeConfig([]);
    const { permissions } = CLI_TOOLS.claude!.settings!({ edit: true, cwd: home }) as { permissions: { deny: string[] } };
    expect(permissions.deny).toContain(claudeRule(path.join(home, 'my codex', 'auth.json')));
  } finally {
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
  }
});

it('a file is named as Claude Code writes its rules', () => {
  expect(claudeRule('C:\\Users\\a [b]\\x.json')).toBe('Read(//c/Users/a ?b?/x.json)');
  expect(claudeRule('/home/a/x.json')).toBe('Read(//home/a/x.json)');
});
