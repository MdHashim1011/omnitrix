import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromNpx } from './installed.js';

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

/** Claude Code's own settings folder. */
export const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

/** Claude Code's settings, or undefined when the file does not hold any that can be changed. PowerShell can put a mark before the text. */
export function readClaudeSettings(file: string): Record<string, any> | undefined {
  try {
    const all = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return isRecord(all) ? all : undefined;
  } catch {
    return undefined;
  }
}

/** Whether Claude Code has the omnitrix plugin, which brings the server, the skill and the hook itself. */
export const hasPlugin = (settings: Record<string, any>): boolean => Object.entries(settings.enabledPlugins ?? {}).some(([name, on]) => name.startsWith('omnitrix@') && !!on);

const inPackage = (...parts: string[]) => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', ...parts);
const copyDir = (configDir: string) => path.join(configDir, 'skills', 'omnitrix-delegation');
const OUR_COPY = /^name: omnitrix-delegation\s*$/m;

/** Beside the copied files: what omnitrix wrote there, so that a later version can tell an old file from one the user changed. */
const NOTES = '.omnitrix-installed.json';

/** The files of the skill in versions up to 0.9.0, which left no notes: as `git rev-parse v0.9.0:skills/delegation/SKILL.md` gives them. */
const WITHOUT_NOTES = new Set([
  '19a38baef590df3f916d2581313446a9fc481c44', '5c5aa219a02aaf4ed2cce0527b4b06995e8487bd', '863ae2ea987d0f86be94aadb3637c5594384455e',
  'bf9e45f2599e7a78ecfe169437356358ce86e013', 'ccff0d2902c40a77d94b3b2b7771e676b36112b3', 'ceb1788744618c7c654c3f75c1e44ccb0d05702b',
]);

/** Git's name for a text, whatever its line ends, and for SKILL.md the same under both names of the skill. */
function textId(text: string): string {
  const plain = Buffer.from(text.replace(/\r\n/g, '\n').replace(/^name: omnitrix-delegation$/m, 'name: delegation'));
  return createHash('sha1').update(`blob ${plain.length}\0`).update(plain).digest('hex');
}

const readText = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};

/** The files of the installed copy that are not as in the package: old ones of omnitrix, and ones the user changed. */
function compareSkill(configDir: string, source: string): { old: string[]; edited: string[]; current: string[] } {
  const dir = copyDir(configDir);
  const notes = readClaudeSettings(path.join(dir, NOTES)) ?? {};
  const found = { old: [] as string[], edited: [] as string[], current: [] as string[] };
  for (const name of fs.readdirSync(source)) {
    const now = textId(fs.readFileSync(path.join(source, name), 'utf8'));
    const text = readText(path.join(dir, name));
    const have = text === undefined ? undefined : textId(text);
    if (have === now) continue;
    if (have === undefined || have === notes[name] || WITHOUT_NOTES.has(have)) found.old.push(name);
    // the user's changes to this very version are up to date
    else if (notes[name] === now) found.current.push(name);
    else found.edited.push(name);
  }
  return found;
}

/**
 * One line when the skill that setup-claude copied is not the one of this omnitrix, since only setup-claude replaces it.
 * Nothing without such a copy, and nothing with the plugin, which brings its own.
 */
export function oldSkillNote(configDir = claudeDir(), source = inPackage('skills', 'delegation')): string | undefined {
  if (fromNpx()) return undefined;
  try {
    if (!OUR_COPY.test(readText(path.join(copyDir(configDir), 'SKILL.md')) ?? '')) return undefined;
    const settings = readClaudeSettings(path.join(configDir, 'settings.json')) ?? {};
    if (hasPlugin(settings)) return undefined;
    const { old, edited } = compareSkill(configDir, source);
    if (!old.length && !edited.length) return undefined;
    // a part that the user left out or took out does not come back
    const command = `omnitrix setup-claude${settings.statusLine ? '' : ' --no-statusline'}${hasNudgeHook(settings, inPackage('hooks', 'nudge.mjs')) ? '' : ' --no-hook'}`;
    if (!edited.length) return `the delegation skill in Claude Code is from another version of omnitrix; to replace it, run "${command}"`;
    return `the delegation skill in Claude Code is from another version of omnitrix, and ${edited.join(', ')} there ${edited.length === 1 ? 'was' : 'were'} changed by hand; "${command}" installs the skill of this version and keeps the changed text beside it, with ${COPY} in the name`;
  } catch {
    return undefined;
  }
}

const COPY = '.bak-omnitrix';

/** Copies a file to a name beside it that is still free, and gives that name. */
function keepCopy(file: string): string {
  for (let n = 1; ; n++) {
    const copy = `${file}${COPY}${n === 1 ? '' : `-${n}`}`;
    try {
      fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
      return path.basename(copy);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

/**
 * Copies the skill that teaches Claude when and how to delegate into Claude Code's personal skills folder, for
 * users who installed omnitrix from npm rather than as a plugin, which brings the skill with it. The copy is
 * named omnitrix-delegation there, since a personal skill called "delegation" could clash with another one, and
 * it is replaced on every run, so an update to omnitrix updates the skill as well. A file that the user changed is
 * copied first; `kept` names those copies, or on a dry run the files.
 */
export function installSkill(configDir: string, source: string, dryRun: boolean): { dir: string; kept: string[] } {
  const dir = copyDir(configDir);
  if (!fs.existsSync(path.join(source, 'SKILL.md'))) throw new Error(`the skill files are missing from ${source}; reinstall omnitrix`);
  const { edited, current } = compareSkill(configDir, source);
  const changed = [...edited, ...current];
  if (dryRun) return { dir, kept: changed };
  fs.mkdirSync(dir, { recursive: true });
  const kept = changed.map((name) => keepCopy(path.join(dir, name)));
  const notes: Record<string, string> = {};
  for (const name of fs.readdirSync(source)) {
    const text = fs.readFileSync(path.join(source, name), 'utf8');
    fs.writeFileSync(path.join(dir, name), name === 'SKILL.md' ? text.replace(/^name: delegation$/m, 'name: omnitrix-delegation') : text);
    notes[name] = textId(text);
  }
  fs.writeFileSync(path.join(dir, NOTES), JSON.stringify(notes));
  return { dir, kept };
}

/**
 * Deletes the skill that installSkill copied: the files omnitrix wrote, and the folder once it is empty. Files that the
 * user put beside them stay, and so does a copy of each file that the user changed; both are returned. Undefined when there is no skill of omnitrix there.
 */
export function removeSkill(configDir: string, source: string, dryRun: boolean): { dir: string; kept: string[] } | undefined {
  const dir = copyDir(configDir);
  try {
    // a link leads to a folder of the user's own
    if (fs.lstatSync(dir).isSymbolicLink() || !OUR_COPY.test(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'))) return undefined;
  } catch {
    return undefined;
  }
  const ours = new Set(['SKILL.md', NOTES, ...fs.readdirSync(source)]);
  const { edited, current } = compareSkill(configDir, source);
  const changed = [...edited, ...current];
  const others = fs.readdirSync(dir).filter((name) => !ours.has(name));
  const kept = [...others, ...(dryRun ? changed : changed.map((name) => keepCopy(path.join(dir, name))))];
  if (dryRun) return { dir, kept };
  for (const name of ours) fs.rmSync(path.join(dir, name), { force: true });
  if (!kept.length) fs.rmdirSync(dir);
  return { dir, kept };
}
