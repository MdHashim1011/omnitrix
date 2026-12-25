import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLI_TOOLS } from '../src/drivers/cli.js';

// Codex 0.167.1 on Windows refuses every command of a read-only task when it has no sandbox to run it in.

const home = 'folder';
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the sandbox of a Codex task on Windows', () => {
  const args = (edit: boolean, existing?: string) => CLI_TOOLS.codex!.args({ edit, existing, cwd: home, outFile: 'o' }).join(' ');
  const on = (platform: string) => vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));

  it('is asked for in a read-only task, with either sign-in', () => {
    on('win32');
    expect(args(false)).toContain('--sandbox read-only -c features.prefer_mxc=true');
    expect(args(false, home)).toContain('--sandbox read-only -c features.prefer_mxc=true');
  });

  it('stays as it is for a task that edits, and on other systems', () => {
    on('win32');
    expect(args(true)).not.toContain('mxc');
    on('linux');
    expect(args(false)).toContain('--sandbox read-only');
    expect(args(false)).not.toContain('mxc');
  });
});
