// Keep the user's skills out of a Codex task: those in ~/.agents/skills, which Codex offers whatever its own folder is,
// and, on the user's existing sign-in, those in their Codex folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** How deep Codex 0.167.1 looks below a skills folder. */
const DEPTH = 6;
/** The longest list, in characters: Windows takes a command line of 32,767. */
const LONGEST = 20_000;
/** No more folders than this are looked at, as in Codex. */
const FOLDERS = 2000;

/** The SKILL.md files under a folder, through links too, or undefined when it cannot all be looked at. `skip` names a folder right below it. */
function skillFiles(root: string, skip?: string): string[] | undefined {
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
          if (depth === 0 && e.name === skip) continue;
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
 * The Codex setting that turns the user's skills off, one by one, so that those of the repository stay. When they are
 * too many for a command line, or a name cannot be written there, the list of all skills is left out instead; a prompt
 * that holds the name of a skill after a dollar sign then still loads it. The same when Codex starts through cmd.exe: a
 * batch file given 24 such paths took more than 100 seconds to start on Windows 11.
 * `codexHome` is the user's own Codex folder, when the task runs there. `open` says that one of its skills could still
 * be loaded by name. The skills in ".system" are Codex's own.
 */
export function withoutUserSkills(shell = false, codexHome?: string, home = os.homedir()): { args: string[]; open: boolean } {
  const own = codexHome ? skillFiles(path.join(codexHome, 'skills'), '.system') : [];
  const shared = skillFiles(path.join(home, '.agents', 'skills'));
  const skills = own && shared && [...new Set([...own, ...shared])];
  if (skills && !skills.length) return { args: [], open: false };
  // three quotation marks, because a folder name may hold one
  const list = skills?.map((file) => `{path='''${file}''',enabled=false}`).join(',');
  if (shell || !list || list.length > LONGEST || skills!.some((file) => /'''|[\r\n]/.test(file))) return { args: ['-c', 'skills.include_instructions=false'], open: !own || own.length > 0 };
  return { args: ['-c', `skills.config=[${list}]`], open: false };
}
