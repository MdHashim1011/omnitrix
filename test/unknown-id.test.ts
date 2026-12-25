import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, it } from 'vitest';
import { laneProblem } from '../src/bench.js';
import { account, tempHome, writeConfig } from './helpers.js';

it('repeats an unknown account id cleaned and cut', () => {
  const home = tempHome();
  const cfg = writeConfig([account({ id: 'mine' })]);
  const odd = `x\u001b[2J\u202e${'y'.repeat(5000)}`;
  const run = (...args: string[]) => spawnSync(process.execPath, [path.resolve('dist/cli.js'), ...args], { env: { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1' }, encoding: 'utf8', timeout: 30_000 });
  for (const command of ['enable', 'login', 'models']) {
    const { stderr, status } = run(command, odd);
    expect(status).toBe(1);
    expect(stderr).toMatch(/^error: no account "x\?\[2J\?y+\.\.\."; the accounts are: mine\n$/);
    expect(stderr.length).toBeLessThan(400);
  }
  expect(run('enable', 'yours').stderr).toBe('error: no account "yours"; the accounts are: mine\n');
  const lane = laneProblem([`use ${odd}`], cfg)!;
  expect(lane).toMatch(/^no account named x\?\[2J\?y+\.\.\.$/);
  expect(lane.length).toBeLessThan(400);
});
