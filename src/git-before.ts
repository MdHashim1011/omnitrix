import { gitSettings, settingsChanges, type GitSettings } from './git-settings.js';
import { redact } from './store.js';
import { sharedChanges, sharedState } from './worktree.js';

/** What the git folder that all checkouts of a repository share holds before a worker has its turn. */
export type GitBefore = { settings: GitSettings; state: ReturnType<typeof sharedState>; gitDir: string };
export const gitBefore = (gitDir: string): GitBefore => ({ settings: gitSettings(gitDir), state: sharedState(gitDir), gitDir });

/** What changed there since. It comes before any other git command, since it also holds settings that would run a program. */
export function gitChanges(before: GitBefore): string[] {
  let settings: string[];
  try {
    settings = settingsChanges(before.settings);
  } catch (err) {
    settings = [`.git/config (omnitrix could not compare it: ${err instanceof Error ? redact(err.message) : 'unknown error'})`];
  }
  return [...settings, ...sharedChanges(before.state, before.gitDir)];
}
