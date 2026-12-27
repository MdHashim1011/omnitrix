import type { FileChange } from './change.js';
import { emptyHooks, filtersOff, heldSettings, isGitFolder, notRead, realPath, sameName, sharedFolder } from './git-guard.js';
import { CHECKOUT, MOVED } from './git-settings.js';
import { compareRunning, moduleFolders } from './git-watch.js';
import { networkPath } from './netpath.js';
import { oddFile, readStart } from './plain-file.js';
import { gitAsync, gitProgram, gitSync } from './programs.js';
import fs from 'node:fs';
import path from 'node:path';
import { files, redact, sayName, sayNames } from './store.js';

// a worker can change tens of thousands of files; a list cut short by the default 1 MiB buffer would read as no list
const MAX_GIT_OUTPUT = 256 * 1024 * 1024;

/**
 * What git printed, on one line and without keys: it repeats file names and filter output the worker chose. Of a
 * long text the end is kept, where git names the reason, after its warnings and without its advice.
 */
function quoted(said: string): string {
  const s = redact(said.replace(/^hint:.*(\r?\n|$)/gm, '').trim());
  return sayName(s.length > 300 ? `...${s.slice(-290)}` : s);
}

function git(cwd: string, args: string[]) {
  const r = gitSync(args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_GIT_OUTPUT });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${quoted(r.stderr || r.stdout || '')}`);
  return r.stdout.trim();
}

/** Files need a filter that omnitrix does not run now, so git would store or write them as they must not be. */
export class FilterHeld extends Error {}

/**
 * Why no change can go into git from this checkout, or be written into it, or undefined: a filter that its files ask for
 * is held, as Git LFS is after a setting that names a program changed. Raw content would then take the place of the
 * filtered one, also in files that nobody touched. A filter that no setting names is not looked at, as git does.
 */
export function heldFilter(dir: string, gitDir?: string): string | undefined {
  const where = gitDir ? ['--git-dir', gitDir, '--work-tree', dir] : [];
  compareRunning(where, dir);
  const common = sharedFolder(dir, gitDir);
  const held = common && heldSettings(common);
  const why = notRead(dir, gitDir);
  if (why || !held) return why;
  const ask = (args: string[], input?: Buffer) => {
    const r = gitSync(args, { cwd: dir, input, encoding: 'latin1', windowsHide: true, maxBuffer: MAX_GIT_OUTPUT });
    // 1 is git's answer for a setting that is not there
    if (r.error || (r.status !== 0 && !(args[0] === 'config' && r.status === 1))) throw gitFailed('look up the filters of the files', r);
    return r.stdout;
  };
  const off = filtersOff(held, (key) => ask(['config', '--get', key]).trim() || undefined);
  if (!off.length) return undefined;
  const safe = workerGit(dir, gitDir);
  const names = ask([...safe, 'ls-files', '-z', '-c', '-o', '--exclude-standard']);
  // name, "filter" and its value, in turn
  const found = ask([...safe, 'check-attr', '-z', '--stdin', 'filter'], Buffer.from(names, 'latin1')).split('\0');
  const files = new Set<string>();
  for (let i = 0; i + 2 < found.length; i += 3) if (off.includes(Buffer.from(found[i + 2]!, 'latin1').toString())) files.add(Buffer.from(found[i]!, 'latin1').toString());
  if (!files.size) return undefined;
  return `git settings of the repository changed while a job ran, so omnitrix does not run the filter ${sayNames(off, 3)}, and ${files.size === 1 ? 'a file needs' : `${files.size} files need`} it (${sayNames([...files], 2)}). Without it, git would store or write their raw content. "omnitrix git-settings" in the repository lists the settings. If they are yours, run "omnitrix git-settings --allow" there and try again; if not, take them out of .git/config first`;
}

function mustHaveFilters(dir: string, gitDir?: string): void {
  const why = heldFilter(dir, gitDir);
  if (why) throw new FilterHeld(why);
}

/** The top folder of a repository's checkout and the commit it is at, which a repository without commits has not. */
export type Repo = { root: string; head?: string };

/** One git process for both answers, or undefined when the folder is not in a checkout. */
export function openRepo(dir: string): Repo | undefined {
  const ask = (...names: string[]) => gitSync(['rev-parse', '--show-toplevel', ...names], { cwd: dir, encoding: 'utf8', windowsHide: true });
  const both = ask('HEAD');
  // the last line, since the name of a folder can hold a line break
  const m = both.status === 0 ? /^([^]+?)\r?\n([0-9a-f]{40,64})\s*$/.exec(both.stdout) : null;
  if (m) return { root: m[1]!, head: m[2]! };
  const top = ask();
  return top.status === 0 && top.stdout.trim() ? { root: top.stdout.trim() } : undefined;
}

export const isGitRepo = (dir: string): boolean => openRepo(dir) !== undefined;

/** Why no task can use this folder as its repo, or undefined when one can. Without Git, no folder looks like one. */
export function repoProblem(dir: string, repo = openRepo(dir)): string | undefined {
  if (repo) return undefined;
  if (!gitProgram()) return 'Git was not found, and a task with "repo" needs it. Install it from https://git-scm.com, then restart Claude Code or the terminal so that omnitrix finds it on PATH';
  return notRead(dir) ?? `"repo" is not a git repository: ${dir}`;
}

function mustOpen(repo: string): Repo {
  const found = openRepo(repo);
  if (!found) throw new (notRead(repo) ? FilterHeld : Error)(repoProblem(repo, found));
  return found;
}

/** The git folder of a checkout that was made just now, as git wrote it in the checkout's .git file. */
function newGitDir(dir: string): string | undefined {
  const named = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(fs.readFileSync(path.join(dir, '.git'), 'utf8'))?.[1];
  if (!named) return undefined;
  // git can be set to write it relative to the checkout
  const full = path.isAbsolute(named) ? named : path.resolve(dir, named);
  return path.basename(path.dirname(full)) === 'worktrees' && fs.existsSync(path.join(full, 'HEAD')) ? full : undefined;
}

/**
 * Give a job its own copy of the repo on a new branch, so parallel workers never touch each other's files.
 * The branch starts from the repo's current HEAD, as `opened` found it a moment ago.
 */
export function createWorktree(repo: string, jobId: string, opened = mustOpen(repo)): { path: string; branch: string; root: string; gitDir: string; base: string } {
  const { root, head } = opened;
  const branch = `omnitrix/${jobId}`;
  const dir = path.join(files.worktrees(), jobId);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(root, [...workerGit(root, undefined), 'worktree', 'add', '-b', branch, dir, head ?? 'HEAD']);
  try {
    // read before any worker runs: afterwards the worker could point .git anywhere
    const gitDir = gitDirOf(dir);
    // the branch was made from this very commit
    const base = head ?? git(dir, ['rev-parse', 'HEAD']);
    // a job whose work could not be stored in the end is not started
    mustHaveFilters(dir, gitDir);
    stripAgentConfig(dir);
    return { path: dir, branch, root, gitDir, base };
  } catch (err) {
    discardWorktree(root, dir, branch);
    throw err;
  }
}

/** What the git folder that all checkouts of a repository share holds of the things below: each name with its content. */
type SharedState = Map<string, string>;

/**
 * Reads what makes git show something else than is there, or pass over it: replaced objects, grafts, a cut history,
 * attributes, ignored names and the files of a sparse checkout. A worker can write all of them, and they stay in the
 * user's repository. `gitDir` is the git folder of a job's checkout. No git is started; a repository that keeps its
 * references in reftables does not show replaced objects here.
 */
export function sharedState(gitDir: string): SharedState {
  const common = path.dirname(path.dirname(path.resolve(gitDir)));
  const found: SharedState = new Map();
  const read = (name: string): string | undefined => {
    const file = path.join(common, name);
    try {
      const s = fs.lstatSync(file, { throwIfNoEntry: false });
      return s && (s.isFile() ? fs.readFileSync(file, 'latin1') : 'not a file');
    } catch {
      return 'not readable';
    }
  };
  for (const name of ['info/attributes', 'info/exclude', 'info/grafts', 'info/sparse-checkout', 'shallow']) {
    const text = read(name);
    if (text !== undefined) found.set(name, text);
  }
  // a reference in a file of its own counts before the same one in the packed list
  for (const [, id, name] of (read('packed-refs') ?? '').matchAll(/^([0-9a-f]{40,64}) (refs\/replace\/[0-9a-f]{40,64})$/gm)) found.set(name!, id!);
  let own: string[] = [];
  try {
    own = fs.readdirSync(path.join(common, 'refs', 'replace'));
  } catch {
    // most repositories have none
  }
  for (const id of own) if (/^[0-9a-f]{40,64}$/.test(id)) found.set(`refs/replace/${id}`, (read(`refs/replace/${id}`) ?? '').trim());
  return found;
}

/** The names of what came, went or changed there since `before`, at most a hundred. */
export function sharedChanges(before: SharedState, gitDir: string): string[] {
  const now = sharedState(gitDir);
  return [...new Set([...before.keys(), ...now.keys()])].filter((name) => before.get(name) !== now.get(name)).sort().slice(0, 100);
}

// Options for every git command in a worker's folder. The worker may have edited anything there, so git
// uses the git folder recorded when the worktree was made, and runs no hooks and no file monitor. A commit or
// rebase would also start git's automatic maintenance, one more git process (about 0.2 s on Windows) per job;
// the user's own next commit runs it instead.
export function workerGit(dir: string, gitDir: string | undefined): string[] {
  const noHooks = emptyHooks();
  const where = gitDir ? ['--git-dir', gitDir, '--work-tree', dir] : [];
  return [...where, '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${noHooks}`, '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];
}

/**
 * A throwaway copy of the repo at its HEAD, on no branch, with agent settings removed. Read-only tasks for
 * agent CLIs run here, so a worker can neither change the real repo nor load the repo's own hooks. A job's test
 * runs in one at the commit the job started from; fetchNothing makes it as rebaseBranch makes its checkouts.
 */
export function createScratch(repo: string, jobId: string, { root } = mustOpen(repo), commit = 'HEAD', fetchNothing = false): { path: string; root: string; gitDir?: string } {
  // a new name for each attempt, so a copy that Windows would not let go of never blocks the next one
  const dir = path.join(files.worktrees(), `${jobId}-ro-${Date.now().toString(36)}`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const add = gitSync([...(fetchNothing ? NO_FETCH : []), ...workerGit(root, undefined), 'worktree', 'add', '--detach', dir, commit], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_GIT_OUTPUT, ...(fetchNothing ? { env: noFetchEnv() } : {}) });
  try {
    if (add.status !== 0) throw gitFailed('make a copy of the repository', add);
    const gitDir = newGitDir(dir);
    stripAgentConfig(dir);
    return { path: dir, root, gitDir };
  } catch (err) {
    removeScratch(root, dir);
    throw err;
  }
}

// Git LFS downloads nothing, and no submodule is fetched
const NO_FETCH = ['-c', 'filter.lfs.process=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.required=false', '-c', 'submodule.recurse=false'];
const noFetchEnv = () => ({ ...process.env, GIT_LFS_SKIP_SMUDGE: '1' });

/** The git folder of a checkout omnitrix has just made. Afterwards, what runs there could point its .git anywhere. */
export function gitDirOf(dir: string): string {
  return newGitDir(dir) ?? git(dir, ['rev-parse', '--absolute-git-dir']);
}

/** Remove a throwaway copy made by createScratch. */
export function removeScratch(root: string, dir: string): void {
  removeCheckout(root, dir);
}

/** Folders whose names Antigravity reads its settings from, the last three for older projects. They can also hold skills or ordinary source files. */
export const AGENT_FOLDERS = ['.agents', '.agent', '_agents', '_agent'];
/** What starts programs or changes permissions in such a folder. Antigravity's headless mode runs it without asking. */
export const AGENT_FOLDER_SETTINGS = ['hooks.json', 'mcp_config.json', 'mcp.json', 'settings.json', 'plugins'];

/** Files and folders that hold nothing but agent settings a repository can carry: hooks, MCP servers, plugins and permission overrides. */
export const AGENT_SETTINGS = ['.claude', '.mcp.json', '.codex', '.gemini', '.qwen', '.opencode', 'opencode.json', 'opencode.jsonc', '.agy', '.antigravity'];

/** Everything that is kept out of a worker's copy and out of its commit. */
export const AGENT_CONFIG = [...AGENT_SETTINGS, ...AGENT_FOLDERS.flatMap((f) => AGENT_FOLDER_SETTINGS.map((name) => `${f}/${name}`))];

// Where the disk does not tell upper from lower case, ".Claude" is removed as well, so git must be asked in the same way
const ANY_CASE = process.platform === 'win32' || process.platform === 'darwin';
const asOnDisk = (name: string) => (ANY_CASE ? name.toLowerCase() : name);

/** Whether git's name for a file or folder is one of AGENT_CONFIG or lies in it. */
function isAgentConfig(file: string): boolean {
  const f = asOnDisk(file);
  return AGENT_CONFIG.some((name) => f === name || f.startsWith(`${name}/`));
}

/**
 * A repo can carry its own agent settings (hooks, MCP servers) that a worker CLI would run.
 * Remove them from the worker's copy so a task can never execute repo-provided hooks.
 */
export function stripAgentConfig(dir: string): void {
  for (const folder of AGENT_FOLDERS) {
    const at = path.join(dir, folder);
    // Behind a link, the settings are files of another folder, perhaps outside the copy, so the link goes and they stay.
    // Git then leaves out the link as it does a file of a sparse checkout, and does not see it as deleted.
    if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() || !AGENT_FOLDER_SETTINGS.some((name) => fs.existsSync(path.join(at, name)))) continue;
    const tracked = git(dir, ['ls-files', '-z', '--', `${ANY_CASE ? ':(icase)' : ''}${folder}`]).split('\0').filter(Boolean);
    if (tracked.length) git(dir, ['update-index', '--skip-worktree', '--', ...tracked]);
    fs.rmSync(at, { force: true });
  }
  for (const name of AGENT_CONFIG) {
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

interface Submodule {
  /** one character per byte, since git's names need not be UTF-8 */
  name: string;
  id: string;
  /** left out of the checkout by a sparse checkout */
  sparse: boolean;
  /** a merge that stopped left more than one commit for it */
  conflict: boolean;
}

/**
 * What the index of a worker's checkout holds: "<tag> <mode> <id> <stage>", a tab and the name, one character per byte.
 * A lower-case tag is assume-unchanged, S or s skip-worktree.
 */
function indexEntries(dir: string, gitDir: string): string[] {
  const r = gitSync([...workerGit(dir, gitDir), 'ls-files', '-v', '--stage', '-z'], { cwd: dir, encoding: 'latin1', windowsHide: true, maxBuffer: MAX_GIT_OUTPUT, timeout: GIT_TIMEOUT_MS });
  if (r.status !== 0 || r.error) throw new Error('git could not list the files and submodules in the checkout');
  return r.stdout.split('\0').filter(Boolean);
}

/** The submodules git records in a worker's checkout. */
function submodules(entries: string[]): Submodule[] {
  const found = new Map<string, Submodule>();
  for (const line of entries) {
    const m = /^(\S) 160000 ([0-9a-f]+) (\d)\t([^]*)$/.exec(line);
    if (m) found.set(m[4]!, { name: m[4]!, id: m[2]!, sparse: /s/i.test(m[1]!), conflict: m[3] !== '0' });
  }
  return [...found.values()];
}

/** A name in the checkout as a path, with the very bytes git holds, since its names need not be UTF-8. */
const bytePath = (dir: string, name: string) => Buffer.concat([Buffer.from(dir + path.sep), Buffer.from(name, 'latin1')]);

/** Whether git can look at the repository in a folder without waiting for a pipe or going to a network folder. */
function gitCanOpen(sub: string): boolean {
  try {
    sharedFolder(sub);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stages everything in a worker's checkout, as `git add -A` does, without looking inside submodules. For one that
 * git already knows, `add` looks for edits inside it, and that runs the commands its own settings name, which the
 * worker wrote. So `add` passes over them, and then only the commit each is at is taken. Gives their names.
 */
function stageAll(dir: string, gitDir: string, safe: string[], entries = indexEntries(dir, gitDir)): string[] {
  const links = submodules(entries).filter((l) => !l.sparse);
  if (!links.length) {
    git(dir, [...safe, 'add', '-A']);
    return [];
  }
  const index = (args: string[], lines: string[]) => {
    if (!lines.length) return undefined;
    const r = gitSync([...safe, 'update-index', '-z', ...args], { cwd: dir, encoding: 'latin1', windowsHide: true, input: Buffer.from(lines.join('\0') + '\0', 'latin1') });
    return r.status === 0 && !r.error ? undefined : new Error(`git update-index ${args.join(' ')} failed: ${quoted(r.stderr || '')}`);
  };
  const must = (failed: Error | undefined) => {
    if (failed) throw failed;
  };
  // the mark below needs one entry for each
  must(index(['--index-info'], links.filter((l) => l.conflict).map((l) => `160000 ${l.id} 0\t${l.name}`)));
  must(index(['--skip-worktree', '--stdin'], links.map((l) => l.name)));
  // without the setting, git takes the mark off again in a sparse checkout, because the folder is there
  git(dir, [...safe, '-c', 'sparse.expectFilesOutsideOfPatterns=true', 'add', '-A']);
  // one whose parent folder became a file is gone from the index now
  const passed = new Set(links.map((l) => l.name));
  const there = submodules(indexEntries(dir, gitDir)).map((l) => l.name).filter((n) => passed.has(n));
  // git also looks up the commit of a submodule in the commit below and in every later status, unless it has the mark
  const left = there.filter((n) => gitCanOpen(path.join(dir, Buffer.from(n, 'latin1').toString())));
  must(index(['--no-skip-worktree', '--stdin'], left));
  // one that cannot be read keeps the commit it had, and must not keep the others from being taken
  if (index(['--remove', '--stdin'], left)) for (const n of left) index(['--remove', '--stdin'], [n]);
  return there.map((n) => Buffer.from(n, 'latin1').toString());
}

/**
 * The submodules whose folder in the checkout holds anything, such as a repository the worker made or fetched
 * there. An unfetched one is an empty folder. Git lists nothing inside them, and what they hold may be nowhere else.
 */
export function filledSubmodules(dir: string, gitDir: string): string[] {
  return submodules(indexEntries(dir, gitDir)).map((l) => l.name).filter((f) => {
    try {
      return fs.readdirSync(bytePath(dir, f)).length > 0;
    } catch (err) {
      // gone, or a file in its place, which git reports like any other change
      if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return false;
      throw new Error('the folder of a submodule in the checkout could not be read');
    }
  }).map((f) => Buffer.from(f, 'latin1').toString());
}

/**
 * The folders among `names` with work that is in no commit of the job: edits inside a submodule, or a commit made there,
 * which nothing else holds. Git looks for edits only in a submodule that it fetched into this checkout, since omnitrix
 * holds the settings of those. Any other folder with something in it counts.
 */
export function workInside(dir: string, gitDir: string, names: string[]): string[] {
  const fetched = realPath(gitDir) + path.sep + 'modules' + path.sep;
  return [...new Set(names)].map((name) => path.join(dir, name)).filter((sub) => {
    // the file of a commit can be a link to a network folder
    if (fs.lstatSync(sub, { throwIfNoEntry: false })?.isSymbolicLink() && networkPath(sub)) return false;
    if (!fs.statSync(sub, { throwIfNoEntry: false })?.isDirectory() || !fs.readdirSync(sub).length) return false;
    let own: string | undefined;
    try {
      own = sharedFolder(sub);
    } catch {
      // git cannot look there without waiting for a pipe or logging in somewhere
      return true;
    }
    if (!own?.startsWith(fetched)) return true;
    const ask = (...args: string[]) => tryGit(sub, [...workerGit(sub, own), ...args]);
    const edits = ask('status', '--porcelain', '-z');
    const commits = ask('rev-list', '--max-count=1', 'HEAD', '--not', '--remotes');
    if (!edits.ok || edits.out || !commits.ok || commits.out) return true;
    return workInside(sub, own, submodules(indexEntries(sub, own)).map((l) => l.name)).length > 0;
  }).map((sub) => sub.split(path.sep).join('/'));
}

/** The folder that a `.git` file or link names, or undefined when there is none or the folder is a repository of its own. */
function namedGitFolder(sub: string): string | undefined {
  const dot = path.join(sub, '.git');
  if (networkPath(dot)) return dot;
  const s = fs.lstatSync(dot, { throwIfNoEntry: false });
  if (!s || s.isDirectory()) return undefined;
  if (fs.statSync(dot).isDirectory()) return realPath(dot);
  const named = /^gitdir: ([^\r\n]+)/.exec(readStart(dot).toString('utf8'))?.[1];
  return named && path.resolve(sub, named);
}

/**
 * The submodules among `names`, and those in them, whose `.git` leads to a repository in a folder that git does not use
 * for one. The look at the settings passes over such a folder, and a `git status` of the user in the checkout starts the
 * programs that its settings name. Each comes as verify.shared names it. Git is started only for submodules.
 */
export function movedGitFolders(dir: string, gitDir: string, names: string[]): string[] {
  const common = realPath(path.dirname(path.dirname(gitDir)));
  const moved: string[] = [];
  let usual: Set<string> | undefined;
  const look = (top: string, inTop: string[], before: string) => {
    for (const name of new Set(inTop)) {
      const sub = path.join(top, name);
      try {
        if (!fs.lstatSync(sub, { throwIfNoEntry: false })?.isDirectory()) continue;
        const at = namedGitFolder(sub);
        if (!at) continue;
        usual ??= new Set([gitDir, common].flatMap((d) => moduleFolders(path.join(d, 'modules'))).map(([, folder]) => sameName(folder)));
        const far = networkPath(at);
        const link = path.join(at, 'commondir');
        // with this file, which git does not make for a submodule, the settings are those of another repository
        const linked = far || !fs.existsSync(link) ? undefined : oddFile(link) ? at : path.resolve(at, readStart(link).toString('utf8').trim());
        if (!far && !linked && usual.has(sameName(at))) {
          look(sub, submodules(indexEntries(sub, at)).map((l) => Buffer.from(l.name, 'latin1').toString()), `${before}${name}/`);
        } else if (far || isGitFolder(at)) {
          const named = linked ?? at;
          const full = networkPath(named) ? named : realPath(named);
          const shown = full.startsWith(common + path.sep) ? path.join('.git', path.relative(common, full)) : full;
          moved.push(`${MOVED}${before}${name} (its git folder is ${shown.split(path.sep).join('/')}, where git does not keep one)`);
        }
      } catch {
        // git cannot read it either
      }
    }
  };
  look(dir, names, '');
  return moved;
}

/**
 * The checkout itself, as verify.shared names it, when its `.git` does not lead to the git folder that git made for it:
 * a `git status` of the user there starts the programs that the settings of the other folder name. omnitrix itself never
 * uses that file. Nothing thrown gets out, and what cannot be read counts.
 */
export function movedCheckout(dir: string, gitDir: string): string[] {
  const dot = path.join(dir, '.git');
  let at = dot;
  try {
    at = namedGitFolder(dir) ?? dot;
    if (!networkPath(at) && sameName(at) === sameName(gitDir)) return [];
    if (!networkPath(dot) && !fs.lstatSync(dot, { throwIfNoEntry: false })) return [`${CHECKOUT}its .git is gone)`];
  } catch {
    // such as a pipe in its place
  }
  return [`${CHECKOUT}its .git leads to ${(networkPath(at) ? at : realPath(at)).split(path.sep).join('/')}, not to the folder that git made for it)`];
}

/** The files a commit changed, and the summary of the change. */
type Made = { commit: string; files: string[]; diffStat: string };

/**
 * The files in what `git diff --raw --stat -z` prints, each with git's letter for its change, and the summary after
 * them. A file that moved counts as one deleted and one added, so a move cannot hide a change to a file.
 */
export function rawAndStat(out: string): { changed: Map<string, string>; diffStat: string } {
  const { entries, rest } = rawEntries(out);
  const found = entries.flatMap(({ letter, names: [name, to] }): [string, string][] =>
    to === undefined ? [[name!, letter]] : [...(letter === 'R' ? [[name!, 'D'] as [string, string]] : []), [to, 'A']]);
  // in git's own order, that of the bytes
  found.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return { changed: new Map(found), diffStat: rest.trim() };
}

/** The entries of git's raw list in its order, with two names for a file that moved or was copied, and what follows the list. */
function rawEntries(out: string): { entries: { letter: string; names: string[] }[]; rest: string } {
  const entries: { letter: string; names: string[] }[] = [];
  let at = 0;
  const next = () => {
    const end = out.indexOf('\0', at);
    if (end < 0) throw new Error('git gave an unexpected list of the changed files');
    const field = out.slice(at, end);
    at = end + 1;
    return field;
  };
  // ":old-mode new-mode old-id new-id letter" and the name; two names for a file that moved or was copied
  while (out[at] === ':') {
    const letter = next().split(' ')[4]?.[0] ?? '';
    entries.push({ letter, names: letter === 'R' || letter === 'C' ? [next(), next()] : [next()] });
  }
  return { entries, rest: out.slice(at) };
}

/**
 * What one commit changed against its parent, file by file, read from the commit alone and without holding up this
 * process. Of a deleted file git gives only that it is gone. Undefined when git cannot say, or not within `timeout`.
 */
export async function readChange(repo: string, commit: string, timeout: number): Promise<FileChange[] | undefined> {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return undefined;
  const args = ['diff-tree', '-r', '--raw', '--no-abbrev', '-p', '-z', '-M', '--irreversible-delete', '-U2', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none'];
  const out = await gitAsync(['--no-optional-locks', ...workerGit(repo, undefined), '-c', 'core.quotePath=false', ...args, `${commit}~1`, commit, '--'], { cwd: repo, timeout, maxBuffer: 64 * 1024 * 1024 });
  if (!out) return undefined;
  const { entries, rest } = rawEntries(out);
  // a line of a file starts with a sign or a space, and git quotes a name with a line break, so only git starts a line so
  const parts = rest.replace(/^\0/, '').replace(/\n$/, '').split(/\n(?=diff --git )/);
  const list = entries.map(({ letter, names }) => ({ name: names.at(-1)!, patch: parts.splice(0, letter === 'T' ? 2 : 1).join('\n') }));
  // names beside the wrong text would be worse than none
  return !parts.length && list.every((f) => f.patch.startsWith('diff --git ')) ? list : undefined;
}

/**
 * The commit a job's branch points at with what it changed, read in the repository itself in one git call. Undefined
 * when it is not one commit on top of `base`, or git cannot say; then nothing here is about the job's own work.
 */
function madeOn(root: string, branch: string, base: string): Made | undefined {
  // a signature check would start the program that the settings name
  const args = ['show', '--no-color', '--no-show-signature', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--raw', '--no-abbrev', '--stat', '-z', '--format=%H %P'];
  const r = gitSync([...workerGit(root, undefined), ...args, `refs/heads/${branch}`, '--'], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_GIT_OUTPUT, timeout: GIT_TIMEOUT_MS });
  const m = r.status === 0 && !r.error ? /^([0-9a-f]{40,64}) ([0-9a-f]{40,64})\0\n(?=:)/.exec(r.stdout) : null;
  if (!m || m[2] !== base) return undefined;
  const { changed, diffStat } = rawAndStat(r.stdout.slice(m[0].length));
  return { commit: m[1]!, files: [...changed.keys()], diffStat };
}

/**
 * Whether HEAD of a checkout names this branch itself. Git also follows a branch that stands for another one, and that
 * one can be pointed elsewhere later. Git's own file is read, which starts no process; "no" when it cannot tell.
 */
function headNames(gitDir: string, branch: string): boolean {
  const file = path.join(gitDir, 'HEAD');
  try {
    return fs.lstatSync(file).isFile() && fs.readFileSync(file, 'utf8').trimEnd() === `ref: refs/heads/${branch}`;
  } catch {
    return false;
  }
}

/** Whether a branch is an ordinary one at `commit`, and the one that HEAD of the checkout names. */
function onBranchAt(dir: string, gitDir: string, safe: string[], branch: string, commit: string): boolean {
  if (!headNames(gitDir, branch)) return false;
  const ref = `refs/heads/${branch}`;
  const r = gitSync([...safe, 'for-each-ref', '--format=%(refname) %(objectname) %(symref)', ref], { cwd: dir, encoding: 'utf8', windowsHide: true });
  return r.status === 0 && r.stdout.trimEnd() === `${ref} ${commit}`;
}

/** Commit whatever the worker changed and report a short diff summary. `made` is left out when git could not give it in one call. */
export function finishWorktree(dir: string, message: string, gitDir?: string, start?: { base: string; branch: string; root?: string }): { diffStat: string; changed: boolean; made?: Made; links?: string[] } {
  const safe = workerGit(dir, gitDir);
  let entries: string[] | undefined;
  if (start && gitDir) {
    // The worker may have committed, switched branches, detached HEAD, deleted its branch or left a merge
    // half done. Whatever it did, the job's result is the folder as it is now, as one commit on the job
    // branch on top of the point the job started from: no other branch is moved, nothing is reported as
    // unchanged, and HEAD~1 stays the start, which the scope and lockfile checks compare against.
    for (const name of ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'AUTO_MERGE', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
      fs.rmSync(path.join(gitDir, name), { recursive: true, force: true });
    }
    // most workers touch none of this, and one question is less than two commands
    if (!onBranchAt(dir, gitDir, safe, start.branch, start.base)) {
      // --no-deref: a job branch the worker made symbolic would otherwise move the branch it points to
      git(dir, [...safe, 'update-ref', '--no-deref', `refs/heads/${start.branch}`, start.base]);
      git(dir, [...safe, 'symbolic-ref', 'HEAD', `refs/heads/${start.branch}`]);
    }
    // the index is the worker's too: assume-unchanged or skip-worktree marks would leave edits out of the
    // commit. A skip-worktree file absent from the folder is how sparse checkout leaves it out, so it keeps
    // its mark; clearing that would commit it as deleted.
    entries = indexEntries(dir, gitDir);
    const nameOf = (e: string) => e.slice(e.indexOf('\t') + 1);
    // git applies only one of these flags per call: a lower-case tag is assume-unchanged, S or s skip-worktree
    const marks: [string, string[]][] = [
      ['--no-assume-unchanged', entries.filter((e) => /^[a-z] /.test(e)).map(nameOf)],
      ['--no-skip-worktree', entries.filter((e) => /^[Ss] /.test(e)).map(nameOf).filter((f) => fs.existsSync(bytePath(dir, f)))],
    ];
    for (const [flag, files] of marks) {
      if (!files.length) continue;
      const r = gitSync([...safe, 'update-index', flag, '-z', '--stdin'], { cwd: dir, encoding: 'utf8', windowsHide: true, input: Buffer.from(files.join('\0') + '\0', 'latin1') });
      if (r.status !== 0) throw new Error(`git update-index ${flag} failed: ${quoted(r.stderr || '')}`);
      // the list above shows the marks as they were
      entries = undefined;
    }
  }
  mustHaveFilters(dir, gitDir);
  let links: string[] = [];
  if (gitDir) links = stageAll(dir, gitDir, safe, entries);
  else git(dir, [...safe, 'add', '-A']);
  const inside = links.length ? { links } : {};
  try {
    // another job may have changed a setting since the look above
    mustHaveFilters(dir, gitDir);
  } catch (err) {
    // without the times of the files in it, a later "git add" reads them all again, through the filter
    git(dir, [...safe, 'read-tree', '--empty']);
    git(dir, [...safe, 'read-tree', 'HEAD']);
    throw err;
  }
  // no rename detection, so a file moved out of an agent's folder shows there as deleted
  const staged = gitSync([...safe, 'diff', '--cached', '--name-only', '--no-renames', '--ignore-submodules=none', '-z'], { cwd: dir, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_GIT_OUTPUT });
  if (staged.status !== 0 || staged.error) throw gitFailed('list what is to be committed', staged);
  const names = staged.stdout.split('\0').filter(Boolean);
  // the files removed by stripAgentConfig must not show up as deletions; one call for all of them, since each
  // git process costs a fifth of a second on Windows, and names that do not exist are no error
  if (names.some(isAgentConfig)) gitSync([...safe, 'reset', '-q', 'HEAD', '--', ...AGENT_CONFIG.map((name) => (ANY_CASE ? `:(icase)${name}` : name))], { cwd: dir, windowsHide: true });
  if (names.every(isAgentConfig)) return { diffStat: 'no changes', changed: false, ...inside };
  // the hooks folder is checked again right before the commit, which runs post-commit: another worker may still
  // be running since the check above
  const commit = (...identity: string[]) => git(dir, [...workerGit(dir, gitDir), ...identity, 'commit', '-q', '--no-verify', '-m', message]);
  try {
    // use the repo owner's git identity; git fails here, before it writes anything, rather than guess one
    commit('-c', 'user.useConfigOnly=true');
  } catch (err) {
    const known = gitSync([...safe, 'config', '--get-regexp', '^user\\.(name|email)$'], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout ?? '';
    const has = (what: string) => new RegExp(`^user\\.${what} .*\\S`, 'm').test(known);
    if (has('name') && has('email')) throw err;
    // only fall back when no address is set
    if (has('email')) commit();
    else commit('-c', 'user.name=omnitrix', '-c', 'user.email=omnitrix@localhost');
  }
  const made = start?.root ? madeOn(start.root, start.branch, start.base) : undefined;
  if (made) return { diffStat: made.diffStat, changed: true, made, ...inside };
  const stat = git(dir, [...safe, 'diff', '--stat', '--ignore-submodules=none', 'HEAD~1', 'HEAD', '--']);
  return { diffStat: stat, changed: true, ...inside };
}

/** The files changed by the last commit on the worker's branch, read with the recorded git folder. */
export function changedFiles(dir: string, gitDir?: string): string[] {
  // without rename detection a moved file shows both its old and its new path, so a move cannot hide a
  // change to a file the task did not name; -z keeps unusual names exactly as they are
  // a submodule set to be ignored still counts: its pointer is a change like any other
  const out = gitSync([...workerGit(dir, gitDir), 'diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', 'HEAD~1', 'HEAD', '--'], { cwd: dir, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_GIT_OUTPUT });
  // an empty list would read as "changed nothing outside the task", so a list that cannot be made is an error
  if (out.status !== 0 || out.error) throw new Error(`the changed files could not be listed: ${quoted(out.error?.message ?? out.stderr ?? '')}`);
  return out.stdout.split('\0').filter(Boolean);
}

/**
 * Delete a checkout omnitrix made and have git forget it. "git worktree prune" is never used for that: it also
 * forgets every worktree of the user whose folder is out of reach just now, for example on an unplugged drive.
 */
function removeCheckout(root: string, dir: string): void {
  // from the repository, never from inside the checkout, whose .git the worker could have changed
  const remove = () => gitSync(['worktree', 'remove', '--force', dir], { cwd: root, windowsHide: true, timeout: GIT_TIMEOUT_MS }).status === 0;
  const removed = remove();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  // git refuses a checkout whose .git file is damaged, but forgets one that is not there
  if (!removed) remove();
}

const pause = new Int32Array(new SharedArrayBuffer(4));

function move(from: string, to: string, tries: number): boolean {
  for (let i = 0; i < tries; i++) {
    if (i) Atomics.wait(pause, 0, 0, 100);
    try {
      fs.renameSync(from, to);
      return true;
    } catch {
      // a virus scanner or an indexer lets go after a moment
    }
  }
  return false;
}

/**
 * Throws, before anything is deleted, when a program uses a checkout. Windows deletes the files of a folder that is
 * the current folder of a program and only then refuses the folder itself, which would leave it empty. Such a folder
 * cannot be renamed either, so it is moved aside and back first. Other systems delete it all the same.
 */
function mustBeFree(dir: string): void {
  if (process.platform !== 'win32' || !fs.existsSync(dir)) return;
  const aside = `${dir}.moving-${Date.now().toString(36)}`;
  if (!move(dir, aside, 5)) throw new Error('a program uses this folder, for example a terminal that is open in it; close the program first');
  if (!move(aside, dir, 100)) throw new Error(`the folder is now at ${aside} and could not be moved back to ${dir}; move it back by hand`);
}

/** Throw away a worker's copy and its branch (used before retrying a job on another account). */
export function discardWorktree(repoRoot: string, dir: string, branch: string): void {
  try {
    removeCheckout(repoRoot, dir);
  } catch {
    // a process the worker left behind can still hold a file on Windows; `omnitrix clean` removes it later
  }
  gitSync(['branch', '-D', branch], { cwd: repoRoot, windowsHide: true });
}

/** A file's text at a revision of the worker's branch, undefined when it does not exist there, null when it is larger than max bytes or git could not read it. */
export function fileText(dir: string, rev: string, file: string, gitDir: string | undefined, max: number): string | undefined | null {
  const ask = (...args: string[]) => gitSync([...workerGit(dir, gitDir), ...args], { cwd: dir, encoding: 'utf8', windowsHide: true, maxBuffer: max });
  const out = ask('cat-file', 'blob', `${rev}:${file}`);
  if (out.status === 0 && !out.error) return out.stdout;
  if (out.error) return null;
  // cat-file fails in the same way for a file that is not there and for one it cannot read; the list of files tells
  const listed = ask('ls-tree', '-z', '--full-tree', rev, file);
  return listed.status === 0 && !listed.error && !listed.stdout ? undefined : null;
}


/**
 * The object ids of many names at once, each a revision or "revision:path", and '' for one that does not exist.
 * One git call instead of one per name: on Windows, starting git takes a large part of a second, and comparing a
 * code job with the others that changed its files needs several names per file.
 */
export function objectIds(repo: string, names: string[]): Map<string, string> {
  const ids = new Map<string, string>();
  const batch = [...new Set(names)];
  if (!batch.length) return ids;
  // Git reads one name per line, so a name holding a line break would shift every answer after it. Such a name is
  // rare and needs -Z, which git has only since 2.42; an older one fails the call, which the caller then reports.
  const nul = batch.some((n) => /[\r\n]/.test(n));
  const end = nul ? '\0' : '\n';
  const out = gitSync(['-c', 'core.fsmonitor=false', 'cat-file', ...(nul ? ['-Z'] : []), '--batch-check=%(objectname)'], { cwd: repo, encoding: 'utf8', input: batch.join(end) + end, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS });
  const lines = (out.stdout ?? '').split(end);
  // A failed call prints nothing, which would read as every name missing: no branch, so nothing to compare and nothing
  // to keep. It is an error instead, and the caller says the check could not be made.
  if (out.status !== 0 || out.error) throw gitFailed('look up object ids', out);
  // a name git cannot find comes back as "<name> missing", which is not an object id; the commit of a submodule,
  // which this repository does not hold, as "<id> submodule"
  batch.forEach((n, i) => ids.set(n, /^([0-9a-f]{40,64})(?: submodule)?$/.exec(lines[i] ?? '')?.[1] ?? ''));
  return ids;
}

/** True when everything on the branch is already in the repo's current HEAD. */
export function branchMerged(repo: string, branch: string): boolean {
  return gitSync(['merge-base', '--is-ancestor', `refs/heads/${branch}`, 'HEAD'], { cwd: repo, windowsHide: true, timeout: GIT_TIMEOUT_MS }).status === 0;
}

export function branchExists(repo: string, branch: string): boolean {
  return gitSync(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo, windowsHide: true, timeout: GIT_TIMEOUT_MS }).status === 0;
}

/** Whether a branch, tag or other ref holds a commit; `except` names a branch that does not count. Throws when git cannot answer. */
export function heldByRef(repo: string, commit: string, except?: string): boolean {
  const names = git(repo, ['for-each-ref', '--count=2', '--format=%(refname)', '--contains', commit]).split(/\r?\n/);
  return names.some((n) => n && n !== `refs/heads/${except}`);
}

/**
 * The commit that a job's checkout is at, as the repository itself lists it, for a checkout whose git folder is not on
 * record. Undefined when git does not know the checkout. Throws when git cannot answer.
 */
export function listedHead(repo: string, dir: string): string | undefined {
  // by folder name, which is unique to the job, since git may write the path in another form
  const entry = git(repo, ['worktree', 'list', '--porcelain']).split(/\r?\n\r?\n/).find((e) => path.basename(/^worktree (.+)$/m.exec(e)?.[1] ?? '') === path.basename(dir));
  return entry && /^HEAD ([0-9a-f]{40,64})$/m.exec(entry)?.[1];
}

/** Whether a checkout other than `dir` has the branch, so that git does not delete it. False when git cannot answer. */
export function checkedOutElsewhere(repo: string, branch: string, dir: string | undefined): boolean {
  const r = gitSync(['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: GIT_TIMEOUT_MS });
  return (r.stdout ?? '').split(/\r?\n\r?\n/).some((e) => e.split(/\r?\n/).includes(`branch refs/heads/${branch}`)
    && !(dir && path.basename(/^worktree (.+)$/m.exec(e)?.[1] ?? '') === path.basename(dir)));
}

export function deleteBranch(repo: string, branch: string): boolean {
  return gitSync(['branch', '-D', branch], { cwd: repo, windowsHide: true, timeout: GIT_TIMEOUT_MS }).status === 0;
}

/**
 * Remove a finished job's checkout but keep its branch, so accepted work can still be merged later. git is asked
 * in the repository the job record names, never through the checkout's own .git file: the worker could have
 * pointed that at any other repository. Without a repository the folder is only deleted, and git's own
 * maintenance forgets it later. A checkout deleted by hand is forgotten here, so that its branch can be deleted.
 */
export function pruneWorktree(dir: string, repo?: string): boolean {
  const there = fs.existsSync(dir);
  mustBeFree(dir);
  if (repo && fs.existsSync(repo)) removeCheckout(repo, dir);
  else fs.rmSync(dir, { recursive: true, force: true });
  return there;
}

// a git call that hangs (a lock, a network file system) must not hold up get_results or a rebase for ever
const GIT_TIMEOUT_MS = 60_000;

export function gitFailed(what: string, r: { error?: Error; stderr?: string | Buffer; stdout?: string | Buffer }): Error {
  const said = (r.error?.message ?? String(r.stderr || r.stdout || '')).trim();
  return new Error(`git could not ${what}${said ? ` (git said ${quoted(said)})` : ''}`);
}

function tryGit(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): { ok: boolean; out: string } {
  const r = gitSync(['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout });
  // only the end: the first name of a NUL-separated list may start with a space
  return { ok: r.status === 0, out: (r.stdout ?? '').trimEnd() };
}

type Moved = { commits: number; files: string[] };

/** The files with changes that the last commit does not have, new ones included; none when git cannot answer. */
export function notCommitted(root: string): string[] {
  const { ok, out } = tryGit(root, ['--no-optional-locks', ...workerGit(root, undefined), 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=normal']);
  return ok ? out.split('\0').filter(Boolean).map((line) => line.slice(3)).filter((f) => !isAgentConfig(f)) : [];
}

/**
 * What git answered about one repository, kept for one look at a group of jobs. The finished code jobs of one
 * get_results call mostly ask the same questions: where their branches point, which are merged, and what changed
 * since the commit they all started from. On Windows, starting git takes a large part of a second, so each
 * question goes to git once, not once a job.
 */
export class GitFacts {
  private readonly ids = new Map<string, string>();
  private merged?: Set<string>;
  private readonly moved = new Map<string, Moved | undefined>();
  /** the changes `git status` lists in checkouts, some read ahead by readCheckouts; undefined for one git could not read */
  readonly checkouts = new Map<string, string | undefined>();
  /** the commit each of those was at in the same reading, '' for none */
  readonly heads = new Map<string, string>();
  /** the job record each of those was read for, as recordOf in engine.ts writes it */
  readonly readFor = new Map<string, string>();
  // A git that failed once in this look is not asked again: each call can wait the whole time limit, and a
  // get_results for many jobs asks many questions.
  private failed?: Error;

  private once<T>(read: () => T): T {
    if (this.failed) throw this.failed;
    try {
      return read();
    } catch (err) {
      this.failed = err instanceof Error ? err : new Error(String(err));
      throw this.failed;
    }
  }

  constructor(readonly repo: string) {}

  /** The object id of each name ('' for one that does not exist); names not asked before go to git in one call. */
  idsOf(names: string[]): (name: string) => string {
    const asked = names.filter((n) => !this.ids.has(n));
    if (asked.length) for (const [n, v] of this.once(() => objectIds(this.repo, asked))) this.ids.set(n, v);
    return (name) => this.ids.get(name) ?? '';
  }

  /** Keeps one answer of `git status`, or that there was none. */
  readCheckout(dir: string, out: string | undefined): void {
    const lines = out?.split('\0').filter(Boolean);
    this.checkouts.set(dir, lines?.filter((l) => !l.startsWith('# ')).join('\0'));
    this.heads.set(dir, lines?.map((l) => /^# branch\.oid ([0-9a-f]{40,64})$/.exec(l)?.[1]).find(Boolean) ?? '');
  }

  /** True when everything on the branch is already in HEAD. Every job branch is answered by one listing. */
  isMerged(branch: string): boolean {
    if (!branch.startsWith('omnitrix/')) return branchMerged(this.repo, branch);
    if (!this.merged) {
      const list = tryGit(this.repo, ['for-each-ref', '--merged=HEAD', '--format=%(refname)', 'refs/heads/omnitrix/']);
      this.merged = new Set(list.ok ? list.out.split('\n') : []);
    }
    return this.merged.has(`refs/heads/${branch}`);
  }

  /** How many commits HEAD is past `base`, an object id, and which files those commits changed. The answer is shared: read it, never change it. */
  movedSince(base: string): { readonly commits: number; readonly files: readonly string[] } | undefined {
    if (!this.moved.has(base)) this.moved.set(base, this.once(() => movedSince(this.repo, base)));
    return this.moved.get(base);
  }
}

/** One GitFacts per repository, for one look at a group of jobs. */
export type GitCache = Map<string, GitFacts>;

/** The answers already found for a repository, or a fresh set when there is no cache. */
export function factsFor(cache: GitCache | undefined, repo: string): GitFacts {
  let facts = cache?.get(repo);
  if (!facts) {
    facts = new GitFacts(repo);
    cache?.set(repo, facts);
  }
  return facts;
}

// base is an object id that exists, so a call that fails here is git failing, not a missing commit
function movedSince(repo: string, base: string): Moved {
  const count = tryGit(repo, ['rev-list', '--count', `${base}..HEAD`]);
  if (!count.ok) throw new Error('git could not count the commits since the job started');
  const commits = Number(count.out) || 0;
  if (!commits) return { commits: 0, files: [] };
  const diff = tryGit(repo, ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD', '--']);
  if (!diff.ok) throw new Error('git could not list the files changed since the job started');
  return { commits, files: diff.out.split('\0').filter(Boolean) };
}

/**
 * How far the repository's HEAD has moved past the commit a job's branch started from, and which files
 * changed there. Undefined when the branch is gone or already merged.
 */
export function behind(repo: string, branch: string, facts = new GitFacts(repo)): { readonly commits: number; readonly files: readonly string[] } | undefined {
  const start = `refs/heads/${branch}~1`;
  const id = facts.idsOf([start, 'HEAD']);
  const base = id(start);
  if (!base) return undefined;
  // HEAD is still where the job started, so it holds nothing newer and cannot hold the branch either
  if (base === id('HEAD')) return { commits: 0, files: [] };
  if (facts.isMerged(branch)) return undefined;
  return facts.movedSince(base);
}

/**
 * Whether the commit that a job's checkout is at is on its branch or under another name. One made on a detached HEAD
 * is known only to the checkout's own git folder, which goes with it. An answer git cannot give counts as no.
 */
export function headKept(repo: string, branch: string, dir: string, gitDir: string, facts?: GitFacts): boolean {
  // sinceCheck in the same look has read both already. That holds only while HEAD names the branch: a commit made on a
  // detached HEAD since then is on no branch
  const seen = headNames(gitDir, branch) ? facts?.heads.get(dir) : undefined;
  const head = seen ?? tryGit(dir, [...workerGit(dir, gitDir), 'rev-parse', '--verify', '--quiet', 'HEAD']).out;
  if (!/^[0-9a-f]{40,64}$/.test(head)) return false;
  const ref = `refs/heads/${branch}`;
  if (head === (seen === undefined ? branchTip(repo, branch) : facts!.idsOf([ref])(ref))) return true;
  const names = tryGit(repo, ['for-each-ref', '--count=1', '--format=%(refname)', '--contains', head]);
  return names.ok && names.out !== '';
}

/** Whether a branch has just one commit that HEAD lacks, which is all that a rebase onto HEAD carries over. */
export function oneCommit(repo: string, branch: string): boolean {
  const n = tryGit(repo, ['rev-list', '--count', `HEAD..refs/heads/${branch}`]);
  return n.ok && n.out === '1';
}

/** Whether a branch is still one commit on top of the commit that the job's own `commit` was made on, as after an amend. */
export function sameStart(repo: string, branch: string, commit: string | undefined): boolean {
  if (!commit || !/^[0-9a-f]{40,64}$/.test(commit)) return false;
  const [now, then] = [`refs/heads/${branch}~1`, `${commit}~1`].map((rev) => tryGit(repo, ['rev-parse', '--verify', '--quiet', rev]));
  return now!.ok && then!.ok && !!now!.out && now!.out === then!.out;
}

/** The commit that a job's one commit was made on; undefined when git does not know it. */
export function startOf(repo: string, commit: string): string | undefined {
  const start = tryGit(repo, ['rev-parse', '--verify', '--quiet', `${commit}~1`]);
  return start.ok && start.out ? start.out : undefined;
}

/** The commit a branch points at, read in the repository itself; undefined when the branch is gone. */
export function branchTip(repo: string, branch: string): string | undefined {
  const tip = tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  return tip.ok && tip.out ? tip.out : undefined;
}

/**
 * What changed after omnitrix checked a job at `commit`: whether the branch now points elsewhere, and which
 * tracked files in the job's checkout differ from its commit. A merge takes only the commit, while the test ran
 * in the checkout. Untracked files are left out, because a test's build output is untracked too, and so are edits
 * inside a repository nested in the checkout: looking for those would run commands its own settings name, which
 * the worker wrote. A new commit there still shows. Undefined when the branch is gone.
 */
export function sinceCheck(repo: string, branch: string, commit: string, dir: string, gitDir: string | undefined, facts = new GitFacts(repo)): { branchMoved: boolean; uncommitted: string[] } | undefined {
  const ref = `refs/heads/${branch}`;
  const tip = facts.idsOf([ref])(ref);
  if (!tip) return undefined;
  let uncommitted: string[] = [];
  // only with the git folder recorded when the checkout was made, never through the worker's own .git file
  if (gitDir && fs.existsSync(dir)) {
    if (!facts.checkouts.has(dir)) {
      const r = gitSync(statusArgs(dir, gitDir), { cwd: dir, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS });
      facts.readCheckout(dir, r.status === 0 && !r.error ? r.stdout : undefined);
    }
    const out = facts.checkouts.get(dir);
    // no answer is not "no edits": a rebase would replace the checkout and lose them
    // what git prints there comes from the worker's checkout, so it is left out
    if (out === undefined) throw new Error('git could not read the state of the checkout');
    uncommitted = out.split('\0').filter(Boolean).map(changedName)
      // omnitrix removed these before the worker ran; their absence is not a change
      .filter((f) => !isAgentConfig(f));
  }
  return { branchMoved: tip !== commit, uncommitted };
}

/** The name in a line of `git status --porcelain=v2`: after 8 fields for a changed file, 10 for one with a conflict. */
function changedName(line: string): string {
  const name = /^(?:1(?: [^ ]+){7}|u(?: [^ ]+){9}) ([^]+)$/.exec(line)?.[1];
  if (!name) throw new Error('git gave the state of the checkout in a form that omnitrix does not know');
  return name;
}

// This format can name the commit the checkout is at too. Without --no-ahead-behind it would also count the commits
// between the branch and its upstream, which takes seconds when there are many.
const statusArgs = (dir: string, gitDir: string) => ['--no-optional-locks', ...workerGit(dir, gitDir), 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z', '--untracked-files=no', '--no-renames', '--ignore-submodules=dirty'];

/**
 * Reads the state of several checkouts for sinceCheck, a few at a time and without holding up this process:
 * each `git status` reads a whole checkout, and get_results may name fifty jobs.
 */
export async function readCheckouts(list: { dir: string; gitDir: string; facts: GitFacts }[], atOnce = 4): Promise<void> {
  const left = list.filter((c) => fs.existsSync(c.dir));
  const next = async (): Promise<void> => {
    for (let c = left.shift(); c; c = left.shift()) {
      let out: string | undefined;
      try {
        out = await gitAsync(statusArgs(c.dir, c.gitDir), { cwd: c.dir, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
      } catch {
        // kept as unread, which sinceCheck reports
      }
      c.facts.readCheckout(c.dir, out);
    }
  };
  await Promise.all(Array.from({ length: atOnce }, next));
}

/** At most this many names are kept of what a test left; a rebase refuses over any further ones. */
export const MAX_LEFT = 10_000;

/**
 * The files in a job's checkout that git does not track and does not ignore, through the git folder omnitrix
 * made for it. The agent settings omnitrix keeps out of the commit are left out. Throws when git cannot answer,
 * since an empty list would let a rebase remove files nobody looked at.
 */
export function untrackedFiles(dir: string, gitDir: string): string[] {
  const r = gitSync(['--no-optional-locks', ...workerGit(dir, gitDir), 'ls-files', '--others', '--exclude-standard', '-z'], { cwd: dir, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_GIT_OUTPUT, timeout: GIT_TIMEOUT_MS });
  if (r.status !== 0 || r.error) throw new Error('git could not list the files it does not track in the checkout');
  return r.stdout.split('\0').filter(Boolean).filter((f) => !isAgentConfig(f));
}

/**
 * The files and folders in a checkout that git does not track, ignored ones included, without agent settings. A folder
 * in which git tracks nothing is named once, with a slash at its end. Throws when git cannot answer.
 */
export function untrackedEntries(dir: string, gitDir: string): string[] {
  const r = gitSync(['--no-optional-locks', ...workerGit(dir, gitDir), 'ls-files', '--others', '--directory', '-z'], { cwd: dir, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_GIT_OUTPUT, timeout: GIT_TIMEOUT_MS });
  if (r.status !== 0 || r.error) throw new Error('git could not list the files it does not track in the checkout');
  return r.stdout.split('\0').filter(Boolean).filter((f) => !isAgentConfig(f));
}

/**
 * The first file in a folder git does not track, at any depth, that came or changed after `since`; without one, the
 * first such folder, since a folder moved in keeps the times of its files.
 */
export function newerInside(dir: string, folder: string, since: number): string | undefined {
  const folders = [folder];
  let newer: string | undefined;
  while (folders.length) {
    const at = folders.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(dir, at), { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err; // a folder that cannot be read may hold the user's files
    }
    for (const e of entries) {
      const f = `${at}${e.name}`;
      const changed = changedAfter(path.join(dir, f), since);
      // a link is not followed: what it leads to stays when the checkout goes
      if (e.isDirectory()) {
        folders.push(`${f}/`);
        if (changed) newer ??= f;
      } else if (changed) return f;
    }
  }
  return newer;
}

function changedAfter(file: string, since: number): boolean {
  const s = fs.lstatSync(file, { throwIfNoEntry: false });
  // a copied file keeps its old modification time, but not its creation or change time
  return !!s && Math.floor(Math.max(s.mtimeMs, s.ctimeMs, s.birthtimeMs)) > since;
}

/**
 * The files and folders in a job's checkout that git does not track, ignored ones included, that were made or
 * changed after `since`. Of a folder in which git tracks nothing, only the first such file or folder at any depth
 * is given. Throws when git cannot answer or such a folder cannot be read.
 */
export function newerThan(dir: string, gitDir: string, since: number): string[] {
  // no --exclude-standard: the worker wrote the .gitignore files, and a file the user keeps out of git, such as
  // a .env, is lost with the checkout all the same
  const r = gitSync(['--no-optional-locks', ...workerGit(dir, gitDir), 'ls-files', '--others', '--directory', '-z'], { cwd: dir, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_GIT_OUTPUT, timeout: GIT_TIMEOUT_MS });
  if (r.status !== 0 || r.error) throw new Error('git could not list the files it does not track in the checkout');
  // agent settings that the repository tracks are named by neither this list nor sinceCheck
  const settings = AGENT_CONFIG.filter((name) => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }));
  // git names a folder it tracks nothing in once, and that folder's own time says nothing about what is deeper
  const found = [...r.stdout.split('\0').filter(Boolean), ...settings].flatMap((f) => {
    const file = path.join(dir, f.replace(/\/$/, ''));
    // a link is not followed, also when git names it as a folder
    const inside = fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory() ? newerInside(dir, f.endsWith('/') ? f : `${f}/`, since) : undefined;
    return inside ?? (changedAfter(file, since) ? f : []);
  });
  return [...new Set(found)];
}

export type RebaseOutcome =
  | { status: 'rebased'; path: string; gitDir: string; root: string; onto: string; diffStat: string; made?: Made; detached?: boolean }
  | { status: 'up_to_date' }
  | { status: 'conflict'; files: string[] }
  | { status: 'not_possible'; reason: string };

function dropCheckout(root: string, dir: string): boolean {
  try {
    removeCheckout(root, dir);
  } catch {
    // reported below
  }
  return !fs.existsSync(dir);
}

/**
 * Moves a job's one commit onto the repository's current HEAD. The rebase runs in a new checkout made for
 * it, without hooks, because the job's own checkout was in the worker's hands. On a conflict it is undone
 * and nothing changes; on success the branch moves and the new checkout takes the old one's place.
 * `keep` is asked right before the old checkout is removed, and answers why it must stay, if it must.
 */
export function rebaseBranch(repo: string, jobId: string, branch: string, oldPath: string, keep?: () => string | undefined): RebaseOutcome {
  // one git process for all four answers, one line each, in the order asked
  const [root, onto, tip, base, extra] = git(repo, ['rev-parse', '--show-toplevel', 'HEAD', `refs/heads/${branch}`, `refs/heads/${branch}~1`]).split(/\r?\n/);
  if (!root || !onto || !tip || !base || extra !== undefined) throw new Error(`git rev-parse gave an unexpected answer for ${branch}`);
  if (base === onto) return { status: 'up_to_date' };
  const missing = heldFilter(root);
  if (missing) return { status: 'not_possible', reason: missing };
  // a new name for each run, so two runs never share a checkout and a checkout that could not be moved
  // back (and so became the job's own) is never removed by the next run as if it were left over
  const tmp = path.join(files.worktrees(), `${jobId}.rebase-${Date.now().toString(36)}`);
  // The checkout and the rebase write the worker's files, so its .gitattributes and .lfsconfig apply: Git LFS
  // must not download from an address the worker chose, and no submodule it names is fetched.
  // rebase.updateRefs would also move any other branch that points at the job's commit
  const env = noFetchEnv();
  const run = (cwd: string, args: string[]) => gitSync([...NO_FETCH, '-c', 'rebase.updateRefs=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, env });
  const add = run(root, [...workerGit(root, undefined), 'worktree', 'add', '--detach', tmp, tip]);
  if (add.status !== 0) {
    dropCheckout(root, tmp);
    return { status: 'not_possible', reason: gitFailed('make a checkout for the rebase', add).message };
  }
  const safe = workerGit(tmp, undefined);
  const hasIdentity = tryGit(tmp, ['config', 'user.email']).out !== '';
  const identity = hasIdentity ? [] : ['-c', 'user.name=omnitrix', '-c', 'user.email=omnitrix@localhost'];
  // only the job's own commit moves: with HEAD now on another branch, a plain rebase would also carry the commits
  // of the branch the job started from
  const r = run(tmp, [...safe, ...identity, 'rebase', '--quiet', '--onto', onto, base]);
  if (r.status !== 0) {
    const conflicts = tryGit(tmp, ['diff', '--name-only', '--diff-filter=U', '-z']).out.split('\0').filter(Boolean);
    // removing the temporary checkout also drops the stopped rebase, which lives in that checkout's own git folder
    dropCheckout(root, tmp);
    if (!conflicts.length) return { status: 'not_possible', reason: gitFailed('rebase the branch', r).message };
    return { status: 'conflict', files: conflicts };
  }
  // the git folder keeps its name and place when the checkout is moved below
  const [newTip, gitDir, more] = tryGit(tmp, ['rev-parse', 'HEAD', '--absolute-git-dir']).out.split(/\r?\n/);
  if (!newTip || !gitDir || more !== undefined) {
    dropCheckout(root, tmp);
    throw new Error(`git rev-parse gave an unexpected answer in ${tmp}`);
  }
  // git skips a commit whose change HEAD already holds; the branch would then show HEAD's own last commit as the job's
  if (newTip === onto) {
    dropCheckout(root, tmp);
    return { status: 'not_possible', reason: "its change is already in the repository's HEAD" };
  }
  // asked again, since the rebase takes a while in which another job can change a setting
  const reason = heldFilter(tmp) ?? keep?.();
  if (reason) {
    dropCheckout(root, tmp);
    return { status: 'not_possible', reason };
  }
  try {
    mustBeFree(oldPath);
  } catch (err) {
    dropCheckout(root, tmp);
    return { status: 'not_possible', reason: `the job's checkout ${oldPath} could not be removed: ${err instanceof Error ? err.message : err}` };
  }
  if (!dropCheckout(root, oldPath)) {
    dropCheckout(root, tmp);
    return { status: 'not_possible', reason: `the job's checkout ${oldPath} could not be removed; a program may still have files open in it` };
  }
  // moves the branch only if nothing else moved it meanwhile, for example a second rebase of the same job
  // no time limit: stopped half way, it would leave the branch locked, or moved while this reports that it was not
  if (tryGit(root, ['update-ref', `refs/heads/${branch}`, newTip, tip], 0).ok === false) {
    dropCheckout(root, tmp);
    run(root, [...workerGit(root, undefined), 'worktree', 'add', oldPath, branch]);
    return { status: 'not_possible', reason: `the branch ${branch} changed while it was being rebased; it was left as it is` };
  }
  // From here on the branch holds the rebased commit, so the result is reported even if a step below fails:
  // the checkout may then stay detached or under its temporary name.
  // git leaves it detached when the branch is checked out elsewhere too, which the caller passes on
  const detached = run(tmp, [...safe, 'switch', '-q', branch]).status !== 0;
  let where = tmp;
  if (gitSync(['worktree', 'move', tmp, oldPath], { cwd: root, windowsHide: true }).status === 0) where = oldPath;
  const made = madeOn(root, branch, onto);
  const diffStat = made ? made.diffStat : tryGit(where, ['diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD~1', 'HEAD', '--']).out;
  return { status: 'rebased', path: where, gitDir, root, onto, diffStat, ...(made ? { made } : {}), ...(detached ? { detached } : {}) };
}
