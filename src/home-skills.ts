// Codex offers the skills in ~/.agents/skills to every task, whatever its own folder is. Keep the user's out of a task.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** How deep Codex 0.167.1 looks below a skills folder. */
const DEPTH = 6;
/** The longest list, in characters: Windows takes a command line of 32,767. */
const LONGEST = 20_000;
/** No more folders than this are looked at, as in Codex. */
const FOLDERS = 2000;

/** The SKILL.md files under a folder, through links too, or undefined when it cannot all be looked at. */
function skillFiles(root: string): string[] | undefined {
  const found: string[] = [];
  const seen = new Set<string>();
  let folders = [root];
  for (let depth = 0; depth <= DEPTH && folders.length; depth++) {
    const next: string[] = [];
    for (const dir of folders) {
      try {
        const real = fs.realpathSync(dir);
        if (seen.has(real)) continue;
        if (seen.size >= FOLDERS) return undefined;
        seen.add(real);
        for (const e of fs.readdirSync(real, { withFileTypes: true })) {
          const at = path.join(real, e.name);
          if (e.name.toLowerCase() === 'skill.md') found.push(at);
          else if (e.isDirectory() || (e.isSymbolicLink() && fs.statSync(at, { throwIfNoEntry: false })?.isDirectory())) next.push(at);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return undefined;
      }
    }
    folders = next;
  }
  return found;
}

/**
 * The Codex setting that turns the user's skills in ~/.agents/skills off, one by one, so that Codex's own
 * stay; those of the repository are not in the worker's copy (see AGENT_CONFIG). When they are too many for a command line, or a name cannot be written there, the list of all skills is left
 * out instead; a prompt that holds the name of a skill after a dollar sign then still loads it. The same when Codex
 * starts through cmd.exe: a batch file given 24 such paths took more than 100 seconds to start on Windows 11.
 */
export function withoutHomeSkills(shell = false, home = os.homedir()): string[] {
  const skills = skillFiles(path.join(home, '.agents', 'skills'));
  if (skills && !skills.length) return [];
  // three quotation marks, because a folder name may hold one
  const list = skills?.map((file) => `{path='''${file}''',enabled=false}`).join(',');
  if (shell || !list || list.length > LONGEST || skills!.some((file) => /'''|[\r\n]/.test(file))) return ['-c', 'skills.include_instructions=false'];
  return ['-c', `skills.config=[${list}]`];
}
