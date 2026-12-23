import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempHome } from './helpers.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');

describe('omnitrix dashboard --port', () => {
  it('refuses a number that is not a port, instead of waiting for a dashboard that cannot answer', () => {
    const env = { ...process.env, OMNITRIX_HOME: tempHome(), OMNITRIX_NO_BROWSER: '1' };
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'dashboard', ...args], { env, encoding: 'utf8', timeout: 20_000 });
    for (const port of ['0', '65536', '70000', '45900x']) {
      const r = run('--port', port, '--no-open');
      expect(r.status, port).toBe(1);
      expect(r.stderr, port).toMatch(/not a (port from 1 to 65535|whole number)/);
    }
    // the highest port is one; nothing runs there, so there is nothing to stop
    const r = run('--port', '65535', '--stop');
    expect(r.stdout).toMatch(/no dashboard of this data folder was stopped/);
    expect(r.status).toBe(0);
  });
});
