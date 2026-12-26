import { NOT_READ, WHY_NOT_READ } from './git-guard.js';
import { gitSettings, settingsChanges, type GitSettings } from './git-settings.js';
import { watch } from './git-watch.js';
import { redact } from './store.js';
import { FilterHeld, sharedChanges, sharedState } from './worktree.js';

/**
 * What the git folder that all checkouts of a repository share holds before a worker has its turn. From then on every
 * git command of omnitrix looks at the settings there first, until `stop` is called.
 */
export type GitBefore = { settings: GitSettings; state: ReturnType<typeof sharedState>; gitDir: string; stop: () => void };
export function gitBefore(gitDir: string, first?: GitBefore): GitBefore {
  const settings = gitSettings(gitDir);
  // what a worker adds to settings that nobody read would not be seen
  if (settings.files.has(NOT_READ)) throw new FilterHeld(WHY_NOT_READ);
  if (!first) return { settings, state: sharedState(gitDir), gitDir, stop: watch(settings.noted) };
  // the checkout is a new one for each attempt, and everything else counts from the first
  first.stop();
  const noted = { ...first.settings.noted, gitDir: settings.noted.gitDir, commonDir: settings.noted.commonDir };
  return { ...first, gitDir, settings: { ...first.settings, noted }, stop: watch(noted) };
}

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
