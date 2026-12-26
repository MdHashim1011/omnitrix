import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canRun, heldSettings, hold, isAllowed, isGitFolder, keepsValue, markOf, NOT_READ, sameName, sharedFolder, type AsTheyAre, type HeldSettings } from './git-guard.js';
import { OWNER, ownerAlive, ownerMaybeAlive } from './owner.js';
import { gitSync } from './programs.js';
import { oddFile, readStart } from './plain-file.js';
import { homeDir, readJson, writeJson } from './store.js';

/**
 * Watches the git settings of repositories in which jobs run. A worker can name a program there at any moment, and
 * another job, `apply` or a rebase would start it while the worker still runs. So every git command of omnitrix first
 * compares the settings with those from before each running job, and holds what changed (see git-guard.ts). It reads
 * a few small files for that, and starts a git only when one of them changed.
 */

/** A settings file, with the git folders whose repositories read it. A submodule has a git folder of its own. */
export type SettingsFile = { text: Buffer | undefined; file: string; of: Set<string>; module?: string };

/** The settings of a repository before a job, as marks, since values can hold passwords. Filters and merge drivers are kept as they are, to go on with. */
export type Noted = {
  id: string;
  owner: string;
  salt: string;
  common: string;
  /** the one name of that folder, however it is spelled */
  name: string;
  gitDir: string;
  /** what the checkout's git folder says about where the shared one is, and whether that had to be put back */
  commonDir?: string;
  relinked?: boolean;
  files: Record<string, { mark: string; runs: Record<string, string>; values: Record<string, string> }>;
};

const MAX_FILES = 1000;
/** What git keeps in every git folder, next to those of submodules. */
const NO_MODULES = new Set(['objects', 'refs', 'logs', 'hooks', 'info', 'lfs', 'branches', 'worktrees']);
const NONE = Buffer.alloc(0);
const MAX_LIST = 64 * 1024 * 1024;

export const read = (file: string): Buffer | undefined => {
  try {
    return readStart(file, MAX_LIST);
  } catch {
    return undefined;
  }
};
export const slashes = (file: string) => file.split(path.sep).join('/');

/** The settings in a text, as git reads them, or undefined when git cannot. Throws when there are too many. It starts a git, which runs nothing. */
export function settingsIn(text: Buffer | undefined): Map<string, string[]> | undefined {
  if (!text?.length) return new Map();
  // asked before every git command while a job runs, and the text is nearly always the same
  const id = createHash('sha256').update(text).digest('hex');
  let found = parsed.get(id);
  if (!found) {
    found = parse(text);
    if (found && parsed.size >= 50) parsed.clear();
    if (found) parsed.set(id, found);
  }
  return found;
}
const parsed = new Map<string, Map<string, string[]>>();

function parse(text: Buffer): Map<string, string[]> | undefined {
  // away from any repository, whose own settings git would read first and might not be able to
  const cwd = fs.existsSync(homeDir()) ? homeDir() : os.tmpdir();
  const r = gitSync(['config', '--file', '-', '--list', '-z', '--no-includes'], { cwd, input: text, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_LIST });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS') throw new Error('a settings file holds more than omnitrix reads');
  return entriesOf(r);
}

function entriesOf(r: { status: number | null; error?: Error; stdout: string }, found = new Map<string, string[]>()): Map<string, string[]> | undefined {
  if (r.status !== 0 || r.error) return undefined;
  for (const entry of r.stdout.split('\0').filter(Boolean)) {
    const end = entry.indexOf('\n');
    const key = end < 0 ? entry : entry.slice(0, end);
    // a name without a value counts as true
    found.set(key, [...(found.get(key) ?? []), end < 0 ? 'true' : entry.slice(end + 1)]);
  }
  return found;
}

/** The git folders of the submodules, below `modules`, each with the name of the submodule. `tooMany` is called when there is more than omnitrix looks at. */
export function moduleFolders(modules: string, tooMany = () => {}): [string, string][] {
  const found: [string, string][] = [];
  const left: { dir: string; name: string }[] = [{ dir: modules, name: '' }];
  for (let looked = 0; left.length; looked++) {
    if (looked === MAX_FILES) {
      tooMany();
      break;
    }
    const { dir, name } = left.pop()!;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // most repositories have none
    }
    const isGit = !!name && isGitFolder(dir);
    if (isGit) found.push([name, dir]);
    for (const e of entries) {
      // the folder of "libs/a" is in that of "libs", also when that is a submodule too
      if (!e.isDirectory() || (isGit && NO_MODULES.has(e.name))) continue;
      left.push({ dir: path.join(dir, e.name), name: name ? `${name}/${e.name}` : e.name });
    }
  }
  return found;
}

/** Files that a settings file includes, and theirs. Conditions are not looked at, since they hold in some checkout or other. */
function addIncluded(files: Map<string, SettingsFile>, textOf: (file: string) => Buffer | undefined, tooMany: () => void): void {
  const left = [...files.values()];
  let included = 0;
  while (left.length) {
    const { text, file, of } = left.pop()!;
    if (!text || !/\[\s*include/i.test(text.toString('latin1'))) continue;
    for (const [key, values] of settingsIn(text) ?? []) {
      if (!/^include(if\..*)?\.path$/s.test(key)) continue;
      for (const value of values) {
        const full = path.resolve(path.dirname(file), value.replace(/^~(?=[\\/])/, () => os.homedir()));
        const name = `included file ${slashes(full)}`;
        const known = files.get(name) ?? [...files.values()].find((f) => f.file === full);
        if (known && [...of].every((dir) => known.of.has(dir))) continue;
        if (!known && ++included > MAX_FILES) return tooMany();
        const next = known ?? { text: textOf(full), file: full, of: new Set<string>() };
        for (const dir of of) next.of.add(dir);
        if (!known) files.set(name, next);
        left.push(next);
      }
    }
  }
}

const foldersIn = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/**
 * The settings files of a repository, of all its checkouts and of the submodules in them, by the name that a warning
 * gives them. `asked` is the git folder that a command is for, which counts even where no submodule is expected. NOT_READ is
 * among the names when there are more settings than omnitrix reads.
 */
export function settingsFiles(common: string, asked?: string): Map<string, SettingsFile> {
  const files = new Map<string, SettingsFile>();
  const tooMany = () => void files.set(NOT_READ, { text: undefined, file: path.join(common, 'config'), of: new Set() });
  const textOf = (file: string) => {
    // a file that is too long to be read is not an empty one, and neither is a pipe; /dev/null is
    if ((file !== '/dev/null' && oddFile(file)) || (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_LIST) return tooMany();
    const text = read(file);
    try {
      // a long name counts for each setting below it, so only a short file is sure to fit
      if (text && text.length ** 2 > MAX_LIST) settingsIn(text);
    } catch {
      return tooMany();
    }
    return text;
  };
  const add = (file: string, of: string, module?: string) => files.set(`.git/${slashes(path.relative(common, file))}`, { text: textOf(file), file, of: new Set([of]), ...(module ? { module } : {}) });
  const addFolder = (dir: string, module?: string) => {
    add(path.join(dir, 'config'), dir, module);
    for (const at of [dir, ...foldersIn(path.join(dir, 'worktrees')).map((name) => path.join(dir, 'worktrees', name))]) {
      add(path.join(at, 'config.worktree'), dir);
      // those in a submodule of this checkout come with it
      if (at !== dir || dir === common) for (const [name, sub] of moduleFolders(path.join(at, 'modules'), tooMany)) addFolder(sub, at === common ? name : undefined);
    }
  };
  addFolder(common);
  if (asked && !files.has(`.git/${slashes(path.relative(common, path.join(asked, 'config')))}`)) addFolder(asked);
  addIncluded(files, textOf, tooMany);
  return files;
}

/** The value the user's own settings give, outside any repository. */
function usersOwn(): (key: string) => string | undefined {
  let all: Map<string, string[]>[] | undefined;
  return (key) => {
    all ??= ['--global', ...(/^(1|true|yes|on)$/i.test(process.env.GIT_CONFIG_NOSYSTEM ?? '') ? [] : ['--system'])].map((where) => entriesOf(gitSync(['config', where, '--includes', '--list', '-z'], { cwd: homeDir(), encoding: 'utf8', windowsHide: true })) ?? new Map<string, string[]>());
    return all.map((m) => m.get(key)?.at(-1)).find((v) => v !== undefined);
  };
}

/** Notes the settings that a git of omnitrix would act on, as they are now. */
export function noteSettings(common: string, gitDir: string, files: Map<string, SettingsFile>): Noted {
  const salt = randomUUID();
  const noted: Noted = { id: randomUUID(), owner: OWNER, salt, common, name: sameName(common), gitDir, commonDir: read(path.join(gitDir, 'commondir'))?.toString('utf8'), files: {} };
  for (const [name, { text }] of files) {
    const [runs, values]: Record<string, string>[] = [{}, {}];
    for (const [key, all] of settingsIn(text) ?? []) {
      if (!canRun(key)) continue;
      runs![markOf(salt, key)] = markOf(salt, ...all);
      if (keepsValue(key)) values![key] = all.at(-1)!;
    }
    noted.files[name] = { mark: markOf(salt, text ?? NONE), runs: runs!, values: values! };
  }
  return noted;
}

/** Holds the settings that changed since they were noted, apart from those the user allowed as they are now. Each is held for the repositories that read it. */
export function holdChanges(noted: Noted, files = settingsFiles(noted.common)): void {
  const { salt, common } = noted;
  const modules: string[] = [];
  const found = new Map<string, Record<string, string | null>>();
  let own: ReturnType<typeof usersOwn> | undefined;
  // also when it was allowed before: that was about what stood there then
  if (files.has(NOT_READ) && !(NOT_READ in (heldSettings(common)?.keys ?? {}))) hold(common, { [NOT_READ]: null }, []);
  for (const name of new Set([...Object.keys(noted.files), ...files.keys()])) {
    const [was, is] = [noted.files[name], files.get(name)];
    const text = is?.text ?? NONE;
    if ((was?.mark ?? markOf(salt, NONE)) === markOf(salt, text) || isGone(name, is)) continue;
    if (is?.module !== undefined && !heldSettings(common)?.modules.includes(is.module) && !isAllowed(common, name, text)) modules.push(is.module);
    // where git cannot read them, no git command runs
    const fresh = settingsIn(is?.text) ?? new Map<string, string[]>();
    for (const key of new Set([...fresh.keys(), ...Object.keys(was?.values ?? {})])) {
      const mark = fresh.has(key) ? markOf(salt, ...fresh.get(key)!) : undefined;
      if (!canRun(key) || was?.runs[markOf(salt, key)] === mark) continue;
      // git copies the settings of a checkout into a new one
      if (!was && is?.of.has(common) && Object.values(noted.files).some((f) => f.runs[markOf(salt, key)] === mark)) continue;
      for (const dir of is?.of ?? [common]) {
        const keys = found.get(dir) ?? {};
        if (key in keys || key in (heldSettings(dir)?.keys ?? {}) || isAllowed(dir, key, ...(fresh.get(key) ?? []))) continue;
        own ??= usersOwn();
        keys[key] = keepsValue(key) ? was?.values[key] ?? own(key) ?? null : null;
        found.set(dir, keys);
      }
    }
  }
  if (modules.length) hold(common, {}, modules);
  for (const [dir, keys] of found) hold(dir, keys, []);
}

/** Whether a settings file went with its checkout or submodule. */
export const isGone = (name: string, is: SettingsFile | undefined): boolean => !is && /^\.git\/(worktrees|modules)\//.test(name);

/**
 * Puts the link from a checkout's git folder to the shared one back, when it leads elsewhere now. omnitrix made it with
 * the checkout, and through another one git would read other settings.
 */
export function relink(noted: Noted): boolean {
  const link = path.join(noted.gitDir, 'commondir');
  if (noted.commonDir === undefined || read(link)?.toString('utf8') === noted.commonDir || !fs.existsSync(noted.gitDir)) return !!noted.relinked;
  try {
    fs.rmSync(link, { recursive: true, force: true, maxRetries: 3 });
    fs.writeFileSync(link, noted.commonDir);
  } catch {
    // held or locked; no git starts with this folder until it is right (see ownRepository in git-guard.ts)
  }
  return (noted.relinked = true);
}

/** The jobs that run in this process. A worker could change what is on disk, so the notes of the own jobs stay here. */
const mine = new Map<string, Noted>();
const folder = () => path.join(homeDir(), 'git-before');
const noteFile = (id: string) => path.join(folder(), `${id}.json`);

/** Compares before every git command from here on, in every process of omnitrix, until the function it gives is called. */
export function watch(noted: Noted): () => void {
  mine.set(noted.id, noted);
  const file = noteFile(noted.id);
  try {
    writeJson(file, noted, 0o600);
  } catch {
    // the own process still compares
  }
  return () => {
    mine.delete(noted.id);
    fs.rmSync(file, { force: true });
  };
}

const seen = new Map<string, { at: number; noted: Noted | undefined }>();
/** The notes of jobs that other processes run. */
function others(): Noted[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(folder());
  } catch {
    // no job has run yet
  }
  const found: Noted[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || mine.has(name.slice(0, -5))) continue;
    const file = path.join(folder(), name);
    const at = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (at === undefined) continue;
    let kept = seen.get(file);
    if (kept?.at !== at) {
      const noted = readJson<Noted | undefined>(file, undefined);
      kept = { at, noted: noted && typeof noted.common === 'string' && typeof noted.gitDir === 'string' && typeof noted.files === 'object' ? noted : undefined };
      seen.set(file, kept);
    }
    const { noted } = kept;
    // a process that was ended leaves its notes; a job of it has no comparison
    if (!noted || !ownerMaybeAlive(noted.owner, undefined) || (!ownerAlive(noted.owner, undefined) && Date.now() - at > 24 * 3600_000)) {
      fs.rmSync(file, { force: true });
      seen.delete(file);
    } else found.push(noted);
  }
  return found;
}

/** Whether omnitrix had to put the link of a checkout back while its job ran, in this process or in another one. */
export const wasRelinked = (noted: Noted): boolean => !!noted.relinked || !!readJson<Partial<Noted>>(noteFile(noted.id), {}).relinked;

/** Holds what the running jobs changed so far in the repository that a git command in `cwd` is for. */
export function compareRunning(args: string[], cwd: string | undefined): void {
  const theirs = others();
  if (!mine.size && !theirs.length) return;
  for (const noted of [...mine.values(), ...theirs]) {
    const before = noted.relinked;
    if (relink(noted) && !before && !mine.has(noted.id)) writeJson(noteFile(noted.id), noted, 0o600);
  }
  const at = args.indexOf('--git-dir');
  const common = sharedFolder(cwd ?? process.cwd(), at < 0 ? undefined : args[at + 1]);
  if (!common) return;
  const name = sameName(common);
  // one look for all jobs in a repository
  const looks = new Map<string, Map<string, SettingsFile>>();
  for (const noted of [...mine.values(), ...theirs]) {
    // a job in the outer repository can change a submodule too
    if (noted.name !== name && !name.startsWith(noted.name + path.sep)) continue;
    const files = looks.get(noted.name) ?? settingsFiles(noted.common, common);
    looks.set(noted.name, files);
    holdChanges(noted, files);
  }
}

/** Held settings with the values they have now, and the settings files of held submodules. */
export function asTheyAre(common: string, held: HeldSettings): AsTheyAre {
  const out: AsTheyAre = Object.keys(held.keys).map((key) => [key]);
  for (const [name, { text, module, of }] of settingsFiles(common)) {
    if (module !== undefined && held.modules.includes(module)) out.push([name, text ?? NONE]);
    if (!of.has(common)) continue;
    for (const [key, all] of settingsIn(text) ?? []) if (key in held.keys) out.push([key, ...all]);
  }
  return out;
}
