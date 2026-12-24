import fs from 'node:fs';
import path from 'node:path';

/** The reminder hook runs after every tool call: reading steps count, and any other step ends a run of them. */
export const NUDGE_MATCHER = '*';

/** omnitrix's own hook script, at the end of a command or as an argument, quoted or not, in any install folder. */
const OUR_SCRIPT = /omnitrix[\\/]hooks[\\/]nudge\.mjs["']?\s*$/i;

/**
 * Starts the hook script given as the next argument, and ends quietly when it is gone. Claude Code shows an error after
 * every tool call when a hook fails, which is what people saw who removed omnitrix but not the hook.
 */
const STARTER = "import('node:url').then((u) => import(u.pathToFileURL(process.argv[1]).href)).catch(() => {})";

/** Whether a hook runs omnitrix's own script, in any form a version of omnitrix has written; `script` is where it is now. */
function runsNudge(h: any, script: string): boolean {
  const ours = (s: unknown) => typeof s === 'string' && (OUR_SCRIPT.test(s) || s === script);
  if (Array.isArray(h?.args) && h.args.length) return ours(h.args.at(-1)) && (h.args.length === 1 || (h.args.length === 3 && h.args[0] === '-e' && h.args[1] === STARTER));
  return ours(h?.command);
}

/** The PostToolUse groups without omnitrix's hook, and how many entries that took out. Every other hook stays as it is. */
function withoutNudge(groups: unknown, script: string): { kept: any[]; removed: number } {
  let removed = 0;
  const kept = (Array.isArray(groups) ? groups : []).flatMap((group: any) => {
    if (!Array.isArray(group?.hooks)) return [group];
    const rest = group.hooks.filter((h: any) => !runsNudge(h, script));
    if (rest.length === group.hooks.length) return [group];
    removed += group.hooks.length - rest.length;
    return rest.length ? [{ ...group, hooks: rest }] : [];
  });
  return { kept, removed };
}

const isRecord = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Whether omnitrix's hook is in these settings. */
export const hasNudgeHook = (settings: Record<string, any>, script: string) => removeNudgeHook(settings, script) !== undefined;

/** The settings without omnitrix's hook, or undefined when it is not in them. */
export function removeNudgeHook(settings: Record<string, any>, script: string): Record<string, any> | undefined {
  if (!isRecord(settings.hooks)) return undefined;
  const { kept, removed } = withoutNudge(settings.hooks.PostToolUse, script);
  if (!removed) return undefined;
  const { PostToolUse: _old, ...others } = settings.hooks;
  const hooks = { ...others, ...(kept.length ? { PostToolUse: kept } : {}) };
  const { hooks: _hooks, ...rest } = settings;
  return Object.keys(hooks).length ? { ...settings, hooks } : rest;
}

/** Whether setup-claude wrote this status line: its own form, with a cli.js that is this one or in a folder of omnitrix. */
export function isOurStatusLine(statusLine: unknown, cli: string): boolean {
  const command = isRecord(statusLine) && typeof statusLine.command === 'string' ? statusLine.command.trim() : '';
  const file = /^"[^"]+" "([^"]+[\\/]cli\.js)" statusline$/.exec(command)?.[1];
  return !!file && (file === cli || /omnitrix/i.test(file));
}

/**
 * Adds the hook that reminds Claude to hand reading to omnitrix to Claude Code settings, for users who installed
 * omnitrix from npm (the plugin brings its own copy in hooks/hooks.json). It is written in exec form, node and its
 * arguments as separate words, so no shell has to parse a quoted path: PowerShell, which Claude Code uses for hooks
 * when Git Bash is missing, cannot run a command that starts with a quoted path. An entry from an earlier run,
 * which may point at an older install, is replaced rather than added again; every other hook is kept as it is.
 */
export function addNudgeHook(settings: Record<string, any>, node: string, script: string): Record<string, any> {
  const hooks = isRecord(settings.hooks) ? settings.hooks : {};
  const { kept } = withoutNudge(hooks.PostToolUse, script);
  kept.push({ matcher: NUDGE_MATCHER, hooks: [{ type: 'command', command: node, args: ['-e', STARTER, script], timeout: 10 }] });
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

/**
 * Deletes the skill that installSkill copied: the files omnitrix wrote, and the folder once it is empty. Files that the
 * user put beside them stay and are returned. Undefined when there is no skill of omnitrix there.
 */
export function removeSkill(configDir: string, source: string, dryRun: boolean): { dir: string; kept: string[] } | undefined {
  const dir = path.join(configDir, 'skills', 'omnitrix-delegation');
  try {
    // a link leads to a folder of the user's own
    if (fs.lstatSync(dir).isSymbolicLink() || !/^name: omnitrix-delegation\s*$/m.test(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'))) return undefined;
  } catch {
    return undefined;
  }
  const ours = new Set(['SKILL.md', ...fs.readdirSync(source)]);
  const kept = fs.readdirSync(dir).filter((name) => !ours.has(name));
  if (dryRun) return { dir, kept };
  for (const name of ours) fs.rmSync(path.join(dir, name), { force: true });
  if (!kept.length) fs.rmdirSync(dir);
  return { dir, kept };
}
