// `omnitrix apply`: puts the changes of checked code jobs into the repository's checkout as one staged change, or
// changes nothing. The combination is worked out in git's object store first, so a conflict never reaches the files.
import fs from 'node:fs';
import path from 'node:path';
import { networkPath } from './netpath.js';
import { gitSync } from './programs.js';
import { inside, sayName, sayNames } from './store.js';
import type { Job } from './types.js';
import { AGENT_CONFIG, branchTip, gitFailed, workerGit } from './worktree.js';

export type ApplyOutcome =
  | { status: 'applied' | 'would_apply'; root: string; files: string[]; diffStat: string; notes: string[]; undo?: string }
  | { status: 'nothing'; root: string }
  | { status: 'conflict'; job: string; files: string[] }
  | { status: 'not_possible'; reason: string };

/** What changed in a job after omnitrix checked it, as Engine.changedSinceCheck reports it. */
type Since = (job: Job) => { branchMoved: boolean; uncommitted: string[] } | undefined;

// Git and coding agents act on these as soon as they are in the checkout: hooks and MCP servers start programs, and
// attributes choose the filters that git runs.
const ACTS = new Set([...AGENT_CONFIG, '.git', '.husky', '.gitattributes', '.gitmodules', '.lfsconfig'].map((n) => n.toLowerCase()));
// a short name of Windows, such as CLAUDE~1 for .claude, which leads to the folder of the long name
const SHORT_NAME = /~\d+(\.|$)/;
/** A name as the disk may read it: Windows drops the end from a colon on, and dots and spaces there; macOS drops characters that do not show. */
const plainName = (part: string) => part.replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/:.*$/s, '').replace(/[. ]+$/, '').toLowerCase();
const actsAlone = (file: string) => file.split('/').some((part) => SHORT_NAME.test(plainName(part)) || ACTS.has(plainName(part)));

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
  const test = job.verify.test;
  if (test && test.status !== 'passed') return test.status === 'running' ? 'its test is still running' : `its test did not pass (${test.status})`;
  if (!job.verify.commit) return 'omnitrix has no record of which commit it checked';
  const now = since(job);
  if (!now) return 'its branch is gone';
  if (now.branchMoved) return `its branch changed after omnitrix checked it; review it and merge it yourself (git merge ${job.worktree.branch})`;
  if (now.uncommitted.length) return `its checkout holds edits that are on no commit (${sayNames(now.uncommitted)})`;
  const acts = job.verify.files.filter((f) => actsAlone(f) || (hooks !== undefined && inside(path.join(root, f), hooks)));
  if (acts.length) return `it changes files that git or a coding agent acts on by itself, or names that can stand for such a file (${sayNames(acts)}); read them and merge the branch yourself (git merge ${job.worktree.branch})`;
  return undefined;
}

/**
 * Combines the jobs in the order given, on top of what is staged, and brings the result into the checkout and the
 * index. Nothing is committed. Files with edits that are not staged are never overwritten: git refuses, as it does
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

function combine(jobs: Job[], since: Since, dryRun: boolean): ApplyOutcome {
  const no = (reason: string): ApplyOutcome => ({ status: 'not_possible', reason });
  let root = '';
  const run = (args: string[], cwd = root) => gitSync([...workerGit(cwd, undefined), '-c', 'submodule.recurse=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  const git = (what: string, args: string[], cwd = root) => {
    const r = run(args, cwd);
    if (r.status !== 0 || r.error) throw gitFailed(what, r);
    return r.stdout.replace(/\r?\n$/, '');
  };
  for (const job of jobs) {
    const repo = job.task.repo;
    if (repo && networkPath(repo)) return no(`job ${job.id}: its repository is in a network folder`);
    if (!repo) return no(`job ${job.id}: it is not a finished code job`);
    const top = path.resolve(git('find the repository', ['rev-parse', '--show-toplevel'], path.resolve(repo)));
    const why = refusal(job, since, top, hooksFolder(top));
    if (why) return no(`job ${job.id}: ${why}`);
    if (root && top !== root) return no(`jobs ${jobs[0]!.id} and ${job.id} belong to different checkouts; apply them one at a time`);
    root = top;
  }
  // a commit made now would become part of what is under way there
  const states = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];
  const busy = git('read the state of the repository', ['rev-parse', ...states.flatMap((s) => ['--git-path', s])]).split(/\r?\n/);
  if (busy.some((p) => fs.existsSync(path.resolve(root, p)))) return no(`a merge, rebase, cherry-pick or revert is under way in ${sayName(root)}; finish it first`);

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

  const changed = changes(git('list the changes', ['diff', '--name-status', '--no-renames', '-z', before, tree, '--']));
  const list = [...changed.keys()];
  const diffStat = git('list the changes', ['diff', '--no-ext-diff', '--no-textconv', '--stat', before, tree, '--']);
  const notes = jobs.length > 1 ? ['no test has run on the combination: each job was tested on its own branch'] : [];
  if (jobs.some((j) => !j.verify!.test)) notes.push(`no test ran for ${jobs.filter((j) => !j.verify!.test).map((j) => j.id).join(', ')}`);
  if (jobs.some((j) => j.verify!.lockfiles?.length)) notes.push('a lockfile changed; run the package manager, then omnitrix lockcheck');

  const mine = inTheWay(root, changed);
  if (mine.length) return no(`${sayNames(mine)} would be replaced, and git does not track what is there now. Nothing was changed`);
  // a file whose time alone changed would otherwise count as edited
  run(['update-index', '-q', '--refresh']);
  const move = ['read-tree', '-m', '-u'];
  const trial = run([...move, '--dry-run', before, tree]);
  if (trial.status !== 0 || trial.error) return no(`${gitFailed('put the changes into the checkout', trial).message}. Nothing was changed`);
  if (dryRun) return { status: 'would_apply', root, files: list, diffStat, notes };
  // The branches are read again right before the write; a job checked above may have been rebased since
  for (const job of jobs) if (branchTip(root, job.worktree!.branch) !== job.verify!.commit) return no(`job ${job.id}: its branch changed just now. Nothing was changed`);
  const done = run([...move, before, tree]);
  if (done.status !== 0 || done.error) return no(`${gitFailed('put the changes into the checkout', done).message}. It may have stopped half way; look at git status`);
  return { status: 'applied', root, files: list, diffStat, notes, undo: `git read-tree -m -u ${tree} ${before}` };
}

/** Each changed file with its status letter, from what `git diff --name-status -z` prints: the two in turn. */
function changes(out: string): Map<string, string> {
  const parts = out.split('\0');
  const status = new Map<string, string>();
  for (let i = 0; i + 1 < parts.length; i += 2) status.set(parts[i + 1]!, parts[i]!);
  return status;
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
      const there = fs.lstatSync(path.join(root, at), { throwIfNoEntry: false });
      if (!there) break;
      // a folder on the way is fine, and so is a tracked file there that the same change deletes
      if (n < parts.length && (there.isDirectory() || status.get(at) === 'D')) continue;
      found.add(at);
      break;
    }
  }
  return [...found];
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
    ...(out.undo ? [`undo in that folder, before you commit or edit these files:  ${out.undo}`] : []),
  ].join('\n');
}
