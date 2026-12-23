import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeModel } from '../src/models.js';
import { loadConfig, resolveKey } from '../src/store.js';
import type { Config } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');

function setup(settings: Partial<Config['settings']> = {}) {
  const home = tempHome();
  writeConfig([account({ id: 'a', apiKey: 'env:OLD_KEY', models: [makeModel('m')] })], settings);
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1' }, encoding: 'utf8', timeout: 20_000 });
  /** The command must fail, say why, and leave the whole config as it was. */
  const refused = (why: RegExp, ...args: string[]) => {
    const before = loadConfig();
    const r = run(...args);
    expect(r.stderr, args.join(' ')).toMatch(why);
    expect(r.status, args.join(' ')).toBe(1);
    expect(loadConfig()).toEqual(before);
  };
  return { run, refused };
}

describe('omnitrix settings refuses a value it would otherwise ignore', () => {
  it('a job timeout or a preview length that is too small', () => {
    const { run, refused } = setup();
    refused(/--timeout.* 1 second/, 'settings', '--timeout', '0');
    refused(/--preview-chars.* 100/, 'settings', '--preview-chars', '0');
    refused(/--preview-chars.* 100/, 'settings', '--preview-chars', '99');
    expect(run('settings', '--timeout', '1', '--preview-chars', '100').status).toBe(0);
    expect(loadConfig().settings).toMatchObject({ jobTimeoutSec: 1, resultPreviewChars: 100 });
  });

  it('a ban of a provider that does not exist', () => {
    const { run, refused } = setup();
    refused(/unknown provider "openrouterr"/, 'settings', '--ban', 'openrouterr');
    refused(/unknown provider "openrouterr"/, 'settings', '--unban', 'openrouterr');
    expect(run('settings', '--ban', 'openrouter').status).toBe(0);
    expect(loadConfig().settings.bannedProviders).toEqual(['openrouter']);
    expect(run('settings', '--unban', 'openrouter').status).toBe(0);
    expect(loadConfig().settings.bannedProviders).toEqual([]);
  });

  it('but still removes a wrong name that an earlier version saved', () => {
    const { run } = setup({ bannedProviders: ['openrouterr'], pins: { codee: ['a'] } as never });
    expect(run('settings', '--unban', 'openrouterr', '--unpin', 'codee').status).toBe(0);
    expect(loadConfig().settings).toMatchObject({ bannedProviders: [], pins: {} });
  });

  it('a pin to an account or model that does not exist, or to nothing', () => {
    const { run, refused } = setup();
    refused(/no account "nosuch"/, 'settings', '--pin', 'code=a,nosuch');
    refused(/account "a" has no model "other"/, 'settings', '--pin', 'code=a/other');
    refused(/--pin type=account/, 'settings', '--pin', 'code=,');
    refused(/unknown task type "codee"/, 'settings', '--unpin', 'codee');
    expect(run('settings', '--pin', 'code=a/m').status).toBe(0);
    expect(loadConfig().settings.pins).toEqual({ code: ['a/m'] });
    expect(run('settings', '--unpin', 'code').status).toBe(0);
    expect(run('settings', '--unpin', 'code').status).toBe(0);
    expect(loadConfig().settings.pins).toEqual({});
  });
});

describe('omnitrix set', () => {
  it('refuses --key together with --key-env, as add does', () => {
    const { refused } = setup();
    refused(/use either --key or --key-env, not both/, 'set', 'a', '--key', 'demo-key-0123456789', '--key-env', 'NEW_KEY');
    expect(resolveKey({ ...loadConfig().accounts[0]!, apiKey: 'secret' })).toBeUndefined();
  });
});
