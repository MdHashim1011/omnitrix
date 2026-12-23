import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { gitAsync } from '../src/programs.js';

// Git sets these variables for its hooks, and omnitrix may be started by one. gitAsync reads the checkouts that
// get_results names, so with them it would answer for another repository.

const made: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function repo(file: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-async-'));
  made.push(dir);
  spawnSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, file), 'x');
  spawnSync('git', ['add', '.'], { cwd: dir });
  return dir;
}

it('gitAsync reads the repository it is asked about, whatever GIT_DIR and its like say', async () => {
  const other = repo('other.txt');
  const mine = repo('mine.txt');
  vi.stubEnv('GIT_DIR', path.join(other, '.git'));
  vi.stubEnv('GIT_WORK_TREE', other);
  vi.stubEnv('GIT_INDEX_FILE', path.join(other, '.git', 'index'));
  const files = await gitAsync(['ls-files'], { cwd: mine, timeout: 60_000, maxBuffer: 1024 * 1024 });
  expect(files?.trim()).toBe('mine.txt');
});
