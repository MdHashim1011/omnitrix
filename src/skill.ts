import fs from 'node:fs';
import path from 'node:path';

/**
 * Copies the skill that teaches Claude when and how to delegate into Claude Code's personal skills folder, for
 * users who installed omnitrix from npm rather than as a plugin, which brings the skill with it. The copy is
 * named omnitrix-delegation there, since a personal skill called "delegation" could clash with another one, and
 * it is replaced on every run, so an update to omnitrix updates the skill as well.
 */
export function installSkill(configDir: string, source: string, dryRun: boolean): string {
  const dir = path.join(configDir, 'skills', 'omnitrix-delegation');
  if (dryRun) return dir;
  if (!fs.existsSync(path.join(source, 'SKILL.md'))) throw new Error(`the skill files are missing from ${source}; reinstall omnitrix`);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(source)) {
    const text = fs.readFileSync(path.join(source, name), 'utf8');
    fs.writeFileSync(path.join(dir, name), name === 'SKILL.md' ? text.replace(/^name: delegation$/m, 'name: omnitrix-delegation') : text);
  }
  return dir;
}
