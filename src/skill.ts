import fs from 'node:fs';
import path from 'node:path';

/** The tools after which the reminder hook runs: Claude's own reading, and the edits and omnitrix calls that end a run of it. */
export const NUDGE_MATCHER = '^(Read|Grep|Glob|Bash|PowerShell|Edit|Write|NotebookEdit|mcp__.*omnitrix__.*)$';

/**
 * Adds the hook that reminds Claude to hand reading to omnitrix to Claude Code settings, for users who installed
 * omnitrix from npm (the plugin brings its own copy in hooks/hooks.json). An entry from an earlier run, which
 * may point at an older install, is replaced rather than added again; hooks of other tools are kept as they are.
 */
export function addNudgeHook(settings: Record<string, any>, command: string): Record<string, any> {
  const hooks = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks) ? settings.hooks : {};
  const ours = (h: any) => typeof h?.command === 'string' && /omnitrix/i.test(h.command) && h.command.includes('nudge.mjs');
  const kept = (Array.isArray(hooks.PostToolUse) ? hooks.PostToolUse : [])
    .map((group: any) => (Array.isArray(group?.hooks) ? { ...group, hooks: group.hooks.filter((h: any) => !ours(h)) } : group))
    .filter((group: any) => !Array.isArray(group?.hooks) || group.hooks.length);
  kept.push({ matcher: NUDGE_MATCHER, hooks: [{ type: 'command', command, timeout: 10 }] });
  return { ...settings, hooks: { ...hooks, PostToolUse: kept } };
}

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
