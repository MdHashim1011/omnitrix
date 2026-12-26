// `omnitrix apply`: puts the changes of checked code jobs into the repository's checkout as one staged change, or
// changes nothing. The combination is worked out in git's object store first, so a conflict never reaches the files.
import type { SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { networkPath } from './netpath.js';
import { gitSync } from './programs.js';
import { inside, processAlive, sayName, sayNames } from './store.js';
import { describeBefore, failedBefore } from './test-failures.js';
import type { Job } from './types.js';
import { AGENT_FOLDERS, AGENT_FOLDER_SETTINGS, AGENT_SETTINGS, gitFailed, heldFilter, objectIds, rawAndStat, workerGit } from './worktree.js';

export type ApplyOutcome =
  | { status: 'applied' | 'would_apply'; root: string; files: string[]; diffStat: string; notes: string[]; undo?: string }
  | { status: 'nothing'; root: string }
  | { status: 'conflict'; job: string; files: string[] }
  | { status: 'not_possible'; reason: string };

/** What changed in a job after omnitrix checked it, as Engine.changedSinceCheck reports it. */
type Since = (job: Job) => { branchMoved: boolean; uncommitted: string[] } | undefined;

// Git and coding agents act on these as soon as they are in the checkout: hooks and MCP servers start programs, and
// attributes choose the filters that git runs.
// Tools that run from git hooks which are already installed read their settings at the next commit.
const HOOK_TOOLS = ['.husky', '.pre-commit-config.yaml', ...['lefthook', '.lefthook', 'lefthook-local', '.lefthook-local'].flatMap((n) => ['yml', 'yaml', 'toml', 'json'].map((end) => `${n}.${end}`))];
const ACTS = new Set([...AGENT_SETTINGS, ...HOOK_TOOLS, '.cursor', '.git', '.gitattributes', '.gitmodules', '.lfsconfig'].map((n) => n.toLowerCase()));
// Ordinary work changes these, so they are only named: agents take them as instructions, or programs run what they say.
const WORTH_A_LOOK = new Set(['.agents', '.agent', 'claude.md', 'claude.local.md', 'agents.md', 'gemini.md', '.vscode', '.devcontainer', '.devcontainer.json', '.envrc', '.npmrc', 'package.json']);
const worthALook = (file: string) => {
  const parts = file.split('/').map(plainName);
  return parts.some((part, n) => WORTH_A_LOOK.has(part) || (part === '.github' && parts[n + 1] === 'workflows'));
};
// a short name of Windows, such as CLAUDE~1 for .claude, which leads to the folder of the long name
const SHORT_NAME = /~\d+(\.|$)/;
/** A name as the disk may read it: Windows drops the end from a colon on, and dots and spaces there; macOS drops characters that do not show. */
const plainName = (part: string) => part.replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/:.*$/s, '').replace(/[. ]+$/, '').toLowerCase();
const actsAlone = (file: string) => {
  const parts = file.split('/').map(plainName);
  return parts.some((part, n) => ACTS.has(part) || (AGENT_FOLDERS.includes(part) && AGENT_FOLDER_SETTINGS.includes(parts[n + 1] ?? '')));
};

/** The folder that the user's own settings name for git hooks. Asked without workerGit, which sets another one. */
function hooksFolder(root: string): string | undefined {
  const r = gitSync(['config', '--type=path', '--get', 'core.hooksPath'], { cwd: root, encoding: 'utf8', windowsHide: true });
  // 1 is git's answer for a setting that is not there
  if (r.error || (r.status !== 0 && r.status !== 1)) throw gitFailed('read core.hooksPath', r);
  const set = r.stdout.replace(/\r?\n$/, '');
  return set ? path.resolve(root, set) : undefined;
}

/** Why a job's work must not be applied, or undefined. */
function refusal(job: Job, since: Since, root: string, hooks: string | undefined): string | undefined {
  if (job.status !== 'done' || !job.worktree || !job.verify || !job.task.repo) return 'it is not a finished code job';
  if (job.verdict === 'rejected') return 'it was rejected';
  if (!job.verify.files.length) return 'it changed no files';
  if (job.verify.signIn === 'found') return 'its files hold a value from a sign-in file';
  const test = job.verify.test;
  if (test?.status === 'running') return 'its test is still running';
  // one that failed in the same way before the job says as little about the work as no test, and that is accepted too
  if (test && test.status !== 'passed' && !failedBefore(test)) return `its test did not pass (${test.status})${test.before ? `; ${describeBefore(test.before)}` : ''}`;
  if (!job.verify.commit) return 'omnitrix has no record of which commit it checked';
  const now = since(job);
  if (!now) return 'its branch is gone';
  if (now.branchMoved) return `its branch changed after omnitrix checked it; review it and merge it yourself (git merge ${job.worktree.branch})`;
  if (now.uncommitted.length) return `its checkout holds edits that are on no commit (${sayNames(now.uncommitted)})`;
  const short = job.verify.files.filter((f) => f.split('/').some((part) => SHORT_NAME.test(plainName(part))));
  if (short.length) return `Windows can read a name with ~ and a number as the short name of another file (${sayNames(short)}); if the name is right, merge the branch yourself (git merge ${job.worktree.branch})`;
  const acts = job.verify.files.filter((f) => actsAlone(f) || (hooks !== undefined && inside(path.join(root, f), hooks)));
  if (acts.length) return `it changes files that git or a coding agent acts on by itself, or names that can stand for such a file (${sayNames(acts)}); read them and merge the branch yourself (git merge ${job.worktree.branch})`;
  return undefined;
}

/**
 * Combines the jobs in the order given, on top of what is staged, and brings the result into the checkout and the
 * index. Nothing is committed. Files with edits that are not staged stay: git refuses, as it does
 * for a checkout, and then no file has changed.
 */
export function applyJobs(jobs: Job[], since: Since, dryRun = false): ApplyOutcome {
  try {
    return combine(jobs, since, dryRun);
  } catch (err) {
    // every step that throws comes before the write
    return { status: 'not_possible', reason: `${err instanceof Error ? err.message : err}. Nothing was changed` };
  }
}

/** Runs git in the checkout, on the held copy of the index unless another one is named. */
type Run = (args: string[], cwd?: string, input?: string, index?: string) => SpawnSyncReturns<string>;
/** A locked index: the copy to work on, and a second file for comparisons. */
type Held = { file: string; check: string; reset: () => boolean; publish: () => boolean; release: () => void };

function combine(jobs: Job[], since: Since, dryRun: boolean): ApplyOutcome {
  const no = (reason: string): ApplyOutcome => ({ status: 'not_possible', reason });
  let root = '';
  // the copy of the index to work on, once it is held
  let index: string | undefined;
  const run: Run = (args, cwd = root, input, at = index) => gitSync([...workerGit(cwd, undefined), '-c', 'submodule.recurse=false', ...args], { cwd, input, index: at, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  const git = (what: string, args: string[], cwd = root) => {
    const r = run(args, cwd);
    if (r.status !== 0 || r.error) throw gitFailed(what, r);
    return r.stdout.replace(/\r?\n$/, '');
  };
  // The top folder of each repository, the user's own folder for hooks, and where git keeps the index and, under these
  // names, what is under way there. A commit made during one of those would become part of it.
  const states = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];
  const look = (repo: string) => {
    // the git folder of this very checkout, which holds all of them, then the top folder
    const out = git('find the repository', ['rev-parse', '--absolute-git-dir', '--show-toplevel'], repo);
    // either name can hold a line break, so the first one ends where it names a git folder
    let end = out.indexOf('\n');
    while (end >= 0 && !fs.existsSync(path.join(out.slice(0, end), 'HEAD'))) end = out.indexOf('\n', end + 1);
    if (end < 0) throw new Error('git gave an unexpected answer for the folder of the repository');
    const [gitDir, top] = [path.resolve(out.slice(0, end)), path.resolve(out.slice(end + 1))];
    return { top, hooks: hooksFolder(top), index: path.join(gitDir, 'index'), busy: states.map((s) => path.join(gitDir, s)) };
  };
  const repos = new Map<string, ReturnType<typeof look>>();
  let found: ReturnType<typeof look> | undefined;
  for (const job of jobs) {
    const repo = job.task.repo;
    if (repo && networkPath(repo)) return no(`job ${job.id}: its repository is in a network folder`);
    if (!repo) return no(`job ${job.id}: it is not a finished code job`);
    const at = path.resolve(repo);
    found = repos.get(at) ?? look(at);
    repos.set(at, found);
    const { top } = found;
    const why = refusal(job, since, top, found.hooks);
    if (why) return no(`job ${job.id}: ${why}`);
    if (root && top !== root) return no(`jobs ${jobs[0]!.id} and ${job.id} belong to different checkouts; apply them one at a time`);
    root = top;
  }
  if (!found) return no('no job was named');
  if (found.busy.some((p) => fs.existsSync(p))) return no(`a merge, rebase, cherry-pick or revert is under way in ${sayName(root)}; finish it first`);

  const missing = heldFilter(root);
  if (missing) return no(`${missing}. Nothing was changed`);

  // From here to the end no other git command, nor a second apply, may write here: a file put back after a failure
  // could otherwise be one that the other has just written.
  const real = found.index;
  const held = holdIndex(real);
  if (!held) return no(`another git command is at work in ${sayName(root)}, or one that was stopped left its lock. Nothing was changed by this call. If no git program is running, delete "${real}.lock" and look at git status first: a command that was stopped may have left files with half of a change`);
  try {
    index = held.file;
    // identity for commits that only git's three-way merge sees; no branch ever points at them
    const commit = (tree: string, parent: string) => git('prepare the combination', ['-c', 'user.name=omnitrix', '-c', 'user.email=omnitrix@localhost', 'commit-tree', tree, '-p', parent, '-m', 'omnitrix apply']);
    const head = git('read HEAD', ['rev-parse', 'HEAD']);
    const before = git('read what is staged', ['write-tree']);
    let tree = before;
    for (const job of jobs) {
      // the job's own commit alone: with HEAD on another branch, a merge would also bring that branch's commits
      const r = run(['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', `--merge-base=${job.verify!.commit}~1`, commit(tree, head), job.verify!.commit!]);
      if (r.error || (r.status !== 0 && r.status !== 1)) return no(`${gitFailed('combine the changes', r).message} (this needs Git 2.40 or later)`);
      const [merged, ...conflicts] = r.stdout.split('\0').filter(Boolean);
      if (r.status === 1) return { status: 'conflict', job: job.id, files: [...new Set(conflicts)] };
      tree = merged!;
    }
    if (tree === before) return { status: 'nothing', root };

    const { changed, diffStat } = rawAndStat(git('list the changes', ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--raw', '--no-abbrev', '--stat', '-z', before, tree, '--']));
    const list = [...changed.keys()];
    const notes = jobs.length > 1 ? ['no test has run on the combination: each job was tested on its own branch'] : [];
    if (jobs.some((j) => !j.verify!.test)) notes.push(`no test ran for ${jobs.filter((j) => !j.verify!.test).map((j) => j.id).join(', ')}`);
    for (const j of jobs) if (failedBefore(j.verify!.test)) notes.push(`the test of ${j.id} fails (${j.verify!.test!.command}); ${describeBefore(j.verify!.test!.before!)}. So the test does not show whether this work is right; read the change`);
    if (jobs.some((j) => j.verify!.lockfiles?.length)) notes.push('a lockfile changed; run the package manager, then omnitrix lockcheck');

    const read = list.filter(worthALook);
    if (read.length) notes.push(`read before you go on, since agents take them as instructions or programs run what they say: ${sayNames(read, 20)}`);

    // two names for one file on such a disk: the second write would replace the first
    if (run(['config', '--type=bool', '--get', 'core.ignorecase']).stdout.trim() === 'true') {
      const names = git('list the files', ['ls-tree', '-r', '--name-only', '-z', tree]).split('\0').filter(Boolean);
      const { renamed, twice } = caseClash(changed, names);
      if (renamed.length) return no(`the change changes only the letter case of ${sayNames(renamed)}, which this disk does not tell apart; make that change by hand. Nothing was changed`);
      if (twice.length) return no(`there would be names that differ only in letter case, which this disk does not tell apart (${sayNames(twice)}). Nothing was changed`);
    }
    const links = throughLinks(root, changed);
    if (links.length) return no(`${sayNames(links)} is a link in the folder, and the change would be written where it leads. Nothing was changed`);
    const mine = inTheWay(root, changed);
    const folders = mine.filter((at) => fs.lstatSync(path.join(root, at)).isDirectory());
    if (folders.length) return no(`${sayNames(folders)} is a folder now, and the change puts a file in its place; make that change by hand. Nothing was changed`);
    if (mine.length) return no(`${sayNames(mine)} would be replaced, and git does not track what is there now. Nothing was changed`);
    // a file whose time alone changed would otherwise count as edited
    run(['update-index', '-q', '--refresh']);
    // git would bring back a tracked file that the user deleted
    const missing = git('look for deleted files', ['diff-files', '--name-only', '--diff-filter=D', '-z']).split('\0').filter((f) => changed.has(f) && changed.get(f) !== 'D');
    if (missing.length) return no(`the change needs ${sayNames(missing)}, which was deleted in the folder and not in git. Nothing was changed`);
    const move = ['read-tree', '-m', '-u'];
    const trial = run([...move, '--dry-run', before, tree]);
    if (trial.status !== 0 || trial.error) return no(`${gitFailed('put the changes into the checkout', trial).message}. Nothing was changed`);
    if (dryRun) return { status: 'would_apply', root, files: list, diffStat, notes };
    // The branches are read again right before the write; a job checked above may have been rebased since
    const refOf = (job: Job) => `refs/heads/${job.worktree!.branch}`;
    const tips = objectIds(root, jobs.map(refOf));
    for (const job of jobs) if (tips.get(refOf(job)) !== job.verify!.commit) return no(`job ${job.id}: its branch changed just now. Nothing was changed`);
    const late = heldFilter(root);
    if (late) return no(`${late}. Nothing was changed`);
    const putBack = keep(root, changed, before, tree, held, run);
    const done = run([...move, before, tree]);
    if (done.status !== 0 || done.error || !held.publish()) {
      // the copy may hold the new state already, when only its last step failed
      const { left, theirs } = held.reset() ? putBack() : { left: list, theirs: [] };
      // the new times and sizes of the files put back; without them git would call those files changed
      held.publish();
      const rest = [
        left.length ? `Part of the change was written, and these files could not be put back: ${sayNames(left, 20)}. Close the programs that use them, then look at git status` : `What ${theirs.length ? 'else ' : ''}had been written was put back`,
        ...(theirs.length ? [`Git finds neither the earlier content nor the change in some files, so they were left as they are: ${sayNames(theirs, 20)}. You may have saved an edit meanwhile, or a git filter changes the content each time, and then a file may still hold the change. Look at them, then run the command again`] : []),
        ...(left.length || theirs.length ? [] : ['Nothing was changed']),
      ].join('. ');
      return no(`${done.status === 0 ? 'the index of the repository could not be replaced' : gitFailed('put the changes into the checkout', done).message}. ${rest}`);
    }
    return { status: 'applied', root, files: list, diffStat, notes, undo: `git read-tree -m -u ${tree} ${before}` };
  } finally {
    held.release();
  }
}

/**
 * Takes git's own lock on an index and gives a copy to work on, or nothing when another program has the lock.
 * `publish` puts the copy in the place of the index, as git does at the end of a command.
 */
function holdIndex(index: string): Held | undefined {
  const lock = `${index}.lock`;
  try {
    fs.closeSync(fs.openSync(lock, 'wx'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw err;
  }
  removeLeftovers(index);
  const file = `${index}.omnitrix-${process.pid}`;
  const check = `${file}.check`;
  const release = () => {
    for (const f of [file, check, lock]) {
      try {
        fs.rmSync(f, { force: true, maxRetries: 5 });
      } catch {
        // the outcome of the write must still be told; a lock that stays is named by the next call
      }
    }
  };
  let code: string | undefined;
  const reset = () => {
    try {
      fs.copyFileSync(index, file);
      return true;
    } catch (err) {
      code = (err as NodeJS.ErrnoException).code;
      return false;
    }
  };
  if (!reset()) {
    release();
    throw new Error(`the index of the repository could not be copied (${code ?? 'no reason given'}) from ${sayName(index)} to the same folder`);
  }
  const publish = () => {
    // on Windows a program that reads the index at this moment stops the rename
    for (let tries = 0; tries < 20; tries++) {
      try {
        fs.renameSync(file, index);
        return true;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
    return false;
  };
  return { file, check, reset, publish, release };
}

/**
 * Removes the copies of the index, and git's locks on them, that a killed call left. Called with the index locked, so no
 * other call has copies in use; one whose process still runs is left alone all the same. The own process id can only
 * be a used one that came back, and its old lock would stop this call.
 */
function removeLeftovers(index: string): void {
  try {
    const folder = path.dirname(index);
    for (const name of fs.readdirSync(folder)) {
      if (!name.startsWith(`${path.basename(index)}.omnitrix-`)) continue;
      const pid = Number(/\.omnitrix-(\d+)(\.check)?(\.lock)?$/.exec(name)?.[1]);
      if (pid && (pid === process.pid || !processAlive(pid))) fs.rmSync(path.join(folder, name), { force: true });
    }
  } catch {
    // they do no harm; the next call tries again
  }
}

/** New names that the disk cannot tell from another one in the result: of a file that goes away, and of one that stays. */
function caseClash(changed: Map<string, string>, names: string[]): { renamed: string[]; twice: string[] } {
  const key = (name: string) => name.normalize('NFC').toLowerCase();
  const withFolders = (file: string) => file.split('/').map((_, n, parts) => parts.slice(0, n + 1).join('/'));
  const added = [...changed].filter(([, letter]) => letter === 'A').map(([file]) => file);
  const gone = new Set([...changed].filter(([, letter]) => letter === 'D').map(([file]) => key(file)));
  // what git already held under two spellings is not for this change to refuse
  const known = new Set([...names.filter((file) => changed.get(file) !== 'A'), ...[...changed].filter(([, letter]) => letter === 'D').map(([file]) => file)].flatMap(withFolders));
  const spellings = new Map<string, Set<string>>();
  for (const file of names) for (const name of withFolders(file)) spellings.set(key(name), (spellings.get(key(name)) ?? new Set()).add(name));
  return {
    renamed: added.filter((file) => gone.has(key(file))),
    twice: [...new Set(added.flatMap(withFolders).filter((name) => !known.has(name) && spellings.get(key(name))!.size > 1).flatMap((name) => [...spellings.get(key(name))!]))],
  };
}

/**
 * What stands at a path itself, or undefined when nothing does. That is also so below a file: Windows calls such a path
 * missing, but on Linux and macOS lstat fails with ENOTDIR there, which throwIfNoEntry does not cover.
 */
function look(file: string): fs.BigIntStats | undefined {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw err;
  }
}

/** Links, junctions included, that stand where git has a folder with changed files. git writes changed files through them. */
function throughLinks(root: string, changed: Map<string, string>): string[] {
  const found = new Set<string>();
  for (const file of changed.keys()) {
    const parts = file.split('/');
    for (let n = 1; n < parts.length; n++) {
      const at = parts.slice(0, n).join('/');
      // a link that git itself tracks and that the change removes is no way out
      if (changed.get(at) !== 'D' && look(path.join(root, at))?.isSymbolicLink()) found.add(at);
    }
  }
  return [...found];
}

/**
 * What stands where a new file would go. git refuses for an untracked file but replaces one that it ignores, such as
 * a `.env`, without a word.
 */
function inTheWay(root: string, status: Map<string, string>): string[] {
  const found = new Set<string>();
  for (const [file, letter] of status) {
    if (letter !== 'A') continue;
    const parts = file.split('/');
    for (let n = 1; n <= parts.length; n++) {
      const at = parts.slice(0, n).join('/');
      const there = look(path.join(root, at));
      if (!there) break;
      // a folder on the way is fine, and so is a tracked file there that the same change deletes
      if (n < parts.length && (there.isDirectory() || status.get(at) === 'D')) continue;
      found.add(at);
      break;
    }
  }
  return [...found];
}

/**
 * Notes which of the changed files and folders are there now. The function it returns puts them back after git stopped
 * half way, as it does at a file that another program holds open on Windows, or at one that the user saved just now.
 * Only a file that is missing or holds exactly what the change brings is put back, and git compares, since filters and
 * line endings count. Any other content is taken for somebody's work: it stays, and `theirs` names it. That can also be
 * the change itself, when a filter does not give the same content back. `left` names the files
 * that should have been put back and were not. Nothing in here throws: the answer matters most then.
 */
function keep(root: string, changed: Map<string, string>, before: string, tree: string, held: Held, run: Run): () => { left: string[]; theirs: string[] } {
  const all = [...changed.keys()];
  const stat = (file: string) => {
    try {
      const s = look(path.join(root, file));
      return s && `${s.ino} ${s.size} ${s.mtimeNs} ${s.ctimeNs}`;
    } catch {
      return 'not readable';
    }
  };
  const there = (file: string) => stat(file) !== undefined;
  const added = [...changed].filter(([, letter]) => letter === 'A').map(([file]) => file);
  // a file that is not there now, as in a sparse checkout, must not appear
  const old = [...changed].filter(([file, letter]) => letter !== 'A' && there(file)).map(([file]) => file);
  const folders = new Set<string>();
  for (const file of added) for (let at = path.posix.dirname(file); at !== '.'; at = path.posix.dirname(at)) if (!there(at) || changed.get(at) === 'D') folders.add(at);

  /** The changed files that do not hold what `from` has for them, or undefined when git cannot say. An index of its own, because the real one may tell git to ignore changes in a file. */
  const differ = (from: string, other: string): Set<string> | undefined => {
    const git = (args: string[], input?: string) => run(['-c', 'core.ignoreStat=false', ...args], root, input, held.check);
    const raw = git(['diff', '--raw', '--no-abbrev', '--no-renames', '-z', other, from, '--']);
    if (raw.status !== 0) return undefined;
    // ":old-mode new-mode old-id new-id letter" and the name, in turn
    const parts = raw.stdout.split('\0');
    const names = new Set(all);
    let entries = '';
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [, mode, , id, letter] = parts[i]!.split(' ');
      if (letter === 'D') continue;
      entries += `${mode} ${id}\t${parts[i + 1]}\0`;
      names.delete(parts[i + 1]!);
    }
    if (git(['read-tree', '--empty']).status !== 0 || git(['update-index', '-z', '--index-info'], entries).status !== 0) return undefined;
    git(['update-index', '-q', '--refresh']);
    const out = git(['diff-files', '--name-only', '-z']);
    if (out.status !== 0) return undefined;
    // what `from` does not have differs when it is there
    return new Set([...out.stdout.split('\0').filter(Boolean), ...[...names].filter(there)]);
  };

  const wasThere = new Set(old);
  return () => {
    const attempt = (what: () => void) => {
      try {
        what();
        return true;
      } catch {
        return false;
      }
    };
    const seen = new Map(all.map((file) => [file, stat(file)]));
    const others = differ(tree, before);
    const stuck = new Set<string>();
    for (const file of all) {
      // a file saved since the comparison is the user's again
      if (!others || others.has(file) || !there(file) || stat(file) !== seen.get(file)) continue;
      if (!attempt(() => fs.rmSync(path.join(root, file), { force: true }))) stuck.add(file);
    }
    // the deepest first; a folder that is not empty stays
    for (const folder of [...folders].sort((a, b) => b.length - a.length)) attempt(() => fs.rmdirSync(path.join(root, folder)));
    const gone = new Set(old.filter((file) => !there(file)));
    // without force git writes only what is missing
    if (gone.size) run(['checkout-index', '-u', '-q', '-z', '--stdin'], root, `${[...gone].join('\0')}\0`);
    run(['update-index', '-q', '--refresh']);
    const wrong = differ(before, tree);
    const left: string[] = [];
    const theirs: string[] = [];
    for (const file of all) {
      const missing = !there(file);
      // not there before and not now, or as it was
      if (missing ? !wasThere.has(file) : wrong && !wrong.has(file)) continue;
      // what git could not compare cannot be called somebody's edit
      (missing || !others || !wrong || stuck.has(file) || gone.has(file) ? left : theirs).push(file);
    }
    return { left, theirs };
  };
}

/** The outcome as the command prints it. */
export function describeApply(out: ApplyOutcome): string {
  if (out.status === 'not_possible') return `cannot apply: ${out.reason}`;
  if (out.status === 'conflict') return `conflict: job ${out.job} does not fit with what is there in ${sayNames(out.files)}; nothing was changed. Leave that job out, or combine it by hand.`;
  if (out.status === 'nothing') return `nothing to do: ${out.root} already holds these changes`;
  const n = `${out.files.length} file${out.files.length === 1 ? '' : 's'}`;
  return [
    out.status === 'applied' ? `applied to ${out.root}: ${n}, staged and not committed` : `would change ${n} in ${out.root}; nothing was changed`,
    out.diffStat,
    ...out.notes.map((note) => `note  ${note}`),
    ...(out.undo ? [`undo in that folder, before you commit, edit or create any file:  ${out.undo}`] : []),
  ].join('\n');
}
