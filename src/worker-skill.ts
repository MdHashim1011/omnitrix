// The instructions of one of the user's Claude skills, for a worker, which sees none of them by itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { networkPath } from './netpath.js';
import { inside, redact } from './store.js';

/** A skill's folder name; it becomes part of a path, so nothing else is accepted. */
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** The longest skill a worker gets, in characters: about 10,000 tokens. */
export const SKILL_CHARS = 40_000;

/** The text of a skill without its header, from the user's skills or else the project's, or why there is none. */
export function workerSkill(name: string, repo: string | undefined): { text: string; error?: undefined } | { text?: undefined; error: string } {
  if (!SKILL_NAME.test(name)) return { error: `"${name}" is not a skill name` };
  const user = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  // the user's own first: a repository from elsewhere must not put its text in the place of theirs
  for (const base of [user, ...(repo ? [path.join(repo, '.claude')] : [])]) {
    const named = path.join(base, 'skills', name, 'SKILL.md');
    if (networkPath(named)) continue;
    let raw: string;
    try {
      // skill folders are often links, but one from a repository must not lead out of it or to a file of another name
      const file = fs.realpathSync(named);
      const at = fs.statSync(file);
      if (path.basename(file) !== 'SKILL.md' || !at.isFile()) continue;
      if (base !== user && !inside(file, fs.realpathSync(repo!))) continue;
      // four bytes is the longest character
      if (at.size > SKILL_CHARS * 4) return { error: `skill "${name}" is longer than ${SKILL_CHARS.toLocaleString('en-US')} characters` };
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const text = redact(raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\n---[ \t]*(\r?\n|$)/, '')).trim();
    if (!text) return { error: `skill "${name}" is empty` };
    if (text.length > SKILL_CHARS) return { error: `skill "${name}" is longer than ${SKILL_CHARS.toLocaleString('en-US')} characters` };
    return { text };
  }
  return { error: `there is no skill "${name}" in the user's Claude skills folder${repo ? ' or in the project' : ''}` };
}
