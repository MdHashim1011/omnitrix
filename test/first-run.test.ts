import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const run = (home: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1' }, encoding: 'utf8', timeout: 20_000 });
// "omnitrix init" finds what is installed and says what it would connect; "omnitrix add" alone stops with an error
const START = /omnitrix init/;

describe('a new user with no accounts is pointed to omnitrix init', () => {
  it('by omnitrix list', () => {
    const r = run(tempHome(), 'list');
    expect(r.stdout).toMatch(START);
    expect(r.stdout).toContain('omnitrix providers');
  });

  it('by omnitrix doctor, which also says what is wrong', () => {
    const r = run(tempHome(), 'doctor');
    expect(r.stdout).toMatch(/FAIL\s+0 accounts: run "omnitrix init"/);
  });

  it('by the error of a task that no account can take', async () => {
    tempHome();
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'Say hi.' }]);
    const [done] = await engine.wait([job!.id], 10);
    expect(done!.status).toBe('failed');
    expect(done!.error).toMatch(START);
    expect(done!.error).not.toMatch(/"omnitrix add"/);
  });

  it('while doctor counts one account in the singular', () => {
    const home = tempHome();
    writeConfig([account({ id: 'a', enabled: false })]);
    expect(run(home, 'doctor').stdout).toMatch(/ ok \s+1 account\b(?!s)/);
  });
});
