import os from 'node:os';
import { configDefaults, defineConfig } from 'vitest/config';

// Files that spend their time starting git or omnitrix, one start after the other, and hold no short time limit. Each
// file runs in a process of its own, with its own temp folder (test/setup.ts) and data folder, so they can run side by
// side. Any other file runs alone: many of them check how long something takes, which other work on the computer changes.
// Tests take longer here than alone, so a time limit of a test in these files should be 60 seconds or more.
const sideBySide = [
  'add-refused', 'apply', 'apply-guards', 'audit-review', 'base-url', 'bench', 'busy-checkout', 'clean-count',
  'clean-keeps-work', 'clean-rebasing', 'cli-input', 'cli-worker-output', 'damaged-jobs', 'doctor-exit', 'free-only',
  'git-lookup-fail', 'handover-cli', 'init', 'late-changes', 'list-running', 'lockfile', 'lockfile-size',
  'nested-repo', 'overlaps-batch', 'rebase-limit', 'rebase-running', 'rebase-untracked', 'rebase-words',
  'results-not-blocking', 'settings-values', 'small-messages', 'upkeep', 'users-worktrees', 'verify',
  'worktree-audit', 'worktree-hooks', 'worktree-planted-hooks',
].map((name) => `test/${name}.test.ts`);

export default defineConfig({
  test: {
    // most tests start git or omnitrix several times, which takes long on a busy computer
    testTimeout: 60_000,
    // closes the engines each test made, so none of them acts on a later test's data folder
    setupFiles: ['test/setup.ts'],
    projects: [
      {
        extends: true,
        // three at most: measured on Windows, the computer starts no more programs per second with a fourth
        test: { name: 'programs', include: sideBySide, maxWorkers: Math.max(1, Math.min(3, Math.floor(os.availableParallelism() / 2))) },
      },
      {
        extends: true,
        // starts when the files above are done
        test: { name: 'alone', include: ['test/**/*.test.ts'], exclude: [...configDefaults.exclude, ...sideBySide], fileParallelism: false },
      },
    ],
  },
});
