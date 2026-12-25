// Use the Codex sign-in that is already on this computer, without letting the user's own Codex settings into a task.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withoutUserSkills } from './home-skills.js';
import type { Account } from './types.js';

/** The folder Codex uses for this account: the user's own one when they chose their existing sign-in, else its profile. */
export function codexFolder(account: Account): string | undefined {
  return account.existingSignIn ?? account.profileDir;
}

/** Where the user's own Codex keeps its sign-in and settings. */
export function userCodexFolder(env: Record<string, string | undefined> = process.env): string {
  return path.resolve(env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex'));
}

/**
 * What would reach a task from this folder although omnitrix starts Codex without the user's settings: Codex 0.167.1 has
 * no switch for the first three. Its hooks do have one, but that also turns off hooks a company requires. Skills are
 * turned off for the task, unless they are too many, or Codex starts through cmd.exe (`shell`), see withoutUserSkills.
 * On Windows managed_config.toml has its place here too; 0.167.1 skips it, an older version may not.
 * What cannot be looked at counts as there.
 */
export function settingsInTheWay(folder: string, shell = false): string | undefined {
  for (const name of ['AGENTS.md', 'AGENTS.override.md', '.env', 'hooks.json', 'managed_config.toml']) {
    try {
      const stat = fs.statSync(path.join(folder, name));
      if (!stat.isFile() || stat.size > 0) return name;
    } catch (err) {
      if (!isMissing(err)) return name;
    }
  }
  return withoutUserSkills(shell, folder).open ? 'skills' : undefined;
}

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Why such an account may not work now, or undefined. */
export function existingSignInBlocked(account: Account, shell = false): string | undefined {
  const name = account.existingSignIn && settingsInTheWay(account.existingSignIn, shell);
  return name ? `${account.id} uses your own Codex sign-in, and your Codex folder now holds ${inTheWay(name)}. To go on, move ${name === 'skills' ? 'them' : 'it'} out of that folder, or sign in for omnitrix alone: omnitrix login ${account.id}` : undefined;
}

export const inTheWay = (name: string) => `${name === 'skills' ? 'skills of your own' : name}, which omnitrix cannot keep out of a task`;

/** The command that signs an account in. "omnitrix login" would give up the sign-in of the user's own Codex. */
export const signInCommand = (account: Account) => (account.existingSignIn ? 'codex login' : `omnitrix login ${account.id}`);

/** The answer to a question where only a written yes is one. */
export const saysYes = (answer: string) => /^(y|yes)$/i.test(answer.trim());
