// `omnitrix clean`: removes old job records, outputs, worktrees and, when asked, the branches no longer needed.
import fs from 'node:fs';
import path from 'node:path';
import { claimFile, claimMaybeHeld, releaseClaim } from './claim.js';
import { learnSignIns } from './drivers/cli.js';
import { ownerMaybeAlive } from './owner.js';
import { loadJob } from './job-file.js';
import { removeSteps } from './live.js';
import { hideInNames, hideSignIns } from './sign-in-values.js';
import { files, homeDir, inside, JOB_ID, networkPath, sayNames, withLock } from './store.js';
import type { Job } from './types.js';
import { branchMerged, branchTip, checkedOutElsewhere, deleteBranch, filledSubmodules, GitFacts, headKept, heldByRef, listedHead, newerInside, newerThan, oneCommit, pruneWorktree, sinceCheck, untrackedFiles } from './worktree.js';

/** `added` marks the branch of unwanted work that is kept because it holds a commit omnitrix did not make. */
export type Branch = { repo: string; name: string; added?: boolean };
/** `held` are old checkouts left in place because the user has worked in them, or, when `busy`, because they could not be deleted. */
export type CleanResult = { jobs: number; trees: number; held: { path: string; reason: string; busy?: boolean }[]; deleted: Branch[]; kept: Branch[]; stuck: number; temps: number; damaged: { path: string; parts: string[] }[] };

/** Whether a finished job is old enough and no longer in use, so that clean may remove it. */
function removable(job: Job, cutoff: number): boolean {
  if (job.updatedAt > cutoff || job.status === 'queued' || job.status === 'running') return false;
  // a finished job whose test or check is still running is in use: its process saves the record again later.
  // A rebase runs the test in its own process, named as the test's runner. Clean has no beat of its own to tell
  // a wake from a crash, so a process whose pid still runs counts even when its heartbeat is old.
  const test = job.verify?.test;
  if (test?.status === 'running' && ownerMaybeAlive(test.runner ?? job.owner, test.runner ? undefined : job.pid)) return false;
  if (job.check?.status === 'pending' && ownerMaybeAlive(job.owner, job.pid)) return false;
  return true;
}

/** Whether the job is waiting, running, tested or checked in a process that may still be there. */
function busy(job: Job | undefined): boolean {
  if (!job || removable(job, Infinity)) return false;
  const test = job.verify?.test;
  // the test of a rebase runs in a process of its own
  return ownerMaybeAlive(job.owner, job.pid) || (test?.status === 'running' && !!test.runner && ownerMaybeAlive(test.runner, undefined));
}

/** Whether a folder itself is there, not a link to one. */
function isFolder(dir: string): boolean {
  try {
    return fs.lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** When a file last changed; one already gone (clean releases a job's claim with the job) counts as new. */
function changedAt(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return Infinity;
  }
}

export function cleanOld(o: { days: number; branches?: boolean; dryRun?: boolean }): CleanResult {
  const cutoff = Date.now() - o.days * 24 * 3600_000;
  const out: CleanResult = { jobs: 0, trees: 0, held: [], deleted: [], kept: [], stuck: 0, temps: 0, damaged: [] };
  // Read-only copies are not on any job record; one left by a process that died is removed once it is old. They go
  // before the records, which name the repository whose git must forget them.
  const stay = new Set<string>();
  for (const name of fs.existsSync(files.worktrees()) ? fs.readdirSync(files.worktrees()) : []) {
    const dir = path.join(files.worktrees(), name);
    const id = /^(j[0-9a-z]{4,40})-ro(-[0-9a-z]+)?$/.exec(name)?.[1];
    // a link of that name is none of omnitrix's copies, and following one can lead to a network share
    if (!id || !isFolder(dir) || changedAt(dir) >= cutoff) continue;
    const job = loadJob(id);
    if (busy(job)) continue; // with a small --days, the worker may still be reading it
    if (!o.dryRun && !prune(dir, repoOf(job), out)) stay.add(id);
    else out.trees++;
  }
  for (const name of fs.existsSync(files.jobs()) ? fs.readdirSync(files.jobs()) : []) {
    const file = path.join(files.jobs(), name);
    // Cancel notes are empty files; one left from a cancel that raced a finishing job is just litter. One for a job
    // that has not ended is still to be read, by its process or by the one that finds it crashed.
    if (name.endsWith('.cancel')) {
      if (o.dryRun || changedAt(file) >= cutoff) continue;
      const job = loadJob(name.slice(0, -'.cancel'.length));
      if (!job || removable(job, Infinity)) fs.rmSync(file, { force: true });
      continue;
    }
    // A rebase claim left by a process that is gone is litter too; a live one is handled with its job. It is
    // taken over and then released, never removed directly: a rebase may take it over at the same moment.
    if (name.endsWith('.rebasing')) {
      if (!o.dryRun && changedAt(file) < cutoff && !claimMaybeHeld(file) && claimFile(file)) releaseClaim(file);
      continue;
    }
    // a record that is not omnitrix's own for this file name could point anywhere, so it is left alone
    const seen = name.endsWith('.json') ? loadJob(name.slice(0, -5)) : undefined;
    if (!seen || !JOB_ID.test(seen.id) || stay.has(seen.id) || !removable(seen, cutoff)) continue;
    // nobody can tell from a damaged one what its checkout and branch still hold
    if (seen.damaged) {
      out.damaged.push({ path: file, parts: seen.damaged });
      continue;
    }
    // A rebase runs for up to an hour on a job last changed long ago, replaces its checkout and saves the job
    // again. Clean holds the job's rebase claim while it removes the job, so no rebase starts in between, and
    // reads the job again once it holds it: a rebase that ended a moment ago may have saved it anew.
    const claim = path.join(files.jobs(), `${seen.id}.rebasing`);
    // A claim whose process still runs is left alone even when its heartbeat is old: a rebase blocked in a long
    // git call, or one on a computer that just woke, would otherwise lose its checkout.
    if (claimMaybeHeld(claim) || (!o.dryRun && !claimFile(claim))) continue;
    try {
      const job = o.dryRun ? seen : loadJob(seen.id);
      if (!job || job.damaged || !removable(job, cutoff)) continue;
      removeJob(job, file, o, out);
    } finally {
      if (!o.dryRun) releaseClaim(claim);
    }
  }
  // temp files of a save that a crash interrupted; a young one may belong to a save happening right now
  const tempCutoff = Math.min(cutoff, Date.now() - 10 * 60_000);
  for (const dir of [homeDir(), files.jobs()]) {
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (!/\.\d+\.\d+\.tmp$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        if (!fs.statSync(file).isFile() || fs.statSync(file).mtimeMs >= tempCutoff) continue;
        if (!o.dryRun) fs.rmSync(file);
        out.temps++;
      } catch {
        // gone already, or held open by another program
      }
    }
  }
  return out;
}

/**
 * What the user would lose with a job's checkout, if anything. The branch stays, so what counts is what is in the
 * checkout alone: edits, files that neither the worker nor the test left, and a commit that is on no branch.
 */
function userWork(job: Job, tree: string, repo: string | undefined): string | undefined {
  const test = job.verify?.test;
  const ended = Math.max(job.rebased?.at ?? 0, job.attempts?.at(-1)?.endedAt ?? 0);
  // Without a note of when the test ended, its files cannot be told from the user's, so all that came after the
  // worker counts. That keeps a few checkouts too many rather than losing a file.
  const from = test?.leftAt ?? (ended || job.updatedAt);
  const gitDir = job.worktree?.gitDir;
  try {
    // only through the git folder omnitrix made for the checkout, as for a rebase
    if (repo && fs.existsSync(repo) && gitDir && !networkPath(gitDir) && path.basename(path.dirname(path.resolve(gitDir))) === 'worktrees' && fs.existsSync(gitDir)) {
      const facts = new GitFacts(repo);
      const since = sinceCheck(repo, job.worktree!.branch, job.verify?.commit ?? '', tree, gitDir, facts);
      if (since) {
        if (since.uncommitted.length) return `changes that are not committed (${sayNames(since.uncommitted)})`;
        // a name with a sign-in value in it is hidden in the record, and this process may have run no task
        if (test?.left?.some((f) => f.includes('***'))) learnSignIns();
        const left = new Set(hideInNames(test?.left ?? []));
        const strays = [...new Set([...untrackedFiles(tree, gitDir).filter((f) => !left.has(hideSignIns(f))), ...newerThan(tree, gitDir, from)])];
        if (strays.length) return `files git does not track (${sayNames(strays)})`;
        const filled = filledSubmodules(tree, gitDir);
        if (filled.length) return `files in the folder of a submodule (${sayNames(filled)})`;
        return headKept(repo, job.worktree!.branch, tree, gitDir, facts) ? undefined : 'a commit that is on no branch';
      }
    }
    // The git folder is not on record, as for a job that failed or was cancelled, or the repository is gone. Then the
    // times of the files decide, which also tells the worker's half-done edits from the user's.
    const newer = newerInside(tree, '', from);
    if (newer !== undefined) return `files that are newer than the job (${sayNames([newer])})`;
    const head = repo && fs.existsSync(repo) ? listedHead(repo, tree) : undefined;
    return head && !heldByRef(repo!, head) ? 'a commit that is on no branch' : undefined;
  } catch (err) {
    return `something that could not be checked (${err instanceof Error ? err.message : err})`;
  }
}

/** Whether deleting the branch of unwanted work would lose a commit that omnitrix did not make. */
function usersCommit(job: Job, repo: string, branch: string, tip: string): boolean {
  if (tip === job.verify?.commit) return false;
  // a finished job without a commit on record is from before omnitrix noted it, and its work is always one commit
  if (!job.verify?.commit && job.status === 'done' && oneCommit(repo, branch)) return false;
  // omnitrix commits nothing for a job that failed or was cancelled, so a commit there is somebody's own work
  try {
    return !heldByRef(repo, tip, branch);
  } catch {
    return true;
  }
}

/** The repository a job record names, unless it is on a network share: even a look there sends the user's login hash. */
function repoOf(job: Job | undefined): string | undefined {
  const repo = job?.task?.repo;
  return typeof repo === 'string' && path.isAbsolute(repo) && !networkPath(repo) ? repo : undefined;
}

/** Deletes a checkout. One that cannot be deleted, as while a program uses it, is listed and does not stop the clean. */
function prune(dir: string, repo: string | undefined, out: CleanResult): boolean {
  try {
    pruneWorktree(dir, repo);
    return true;
  } catch (err) {
    out.held.push({ path: dir, reason: err instanceof Error ? err.message : String(err), busy: true });
    return false;
  }
}

function removeJob(job: Job, file: string, o: { branches?: boolean; dryRun?: boolean }, out: CleanResult): void {
  const repo = repoOf(job);
  // only a worktree inside omnitrix's own folder is ever deleted
  const tree = job.worktree && !networkPath(job.worktree.path) && path.resolve(job.worktree.path) !== path.resolve(files.worktrees()) && inside(job.worktree.path, files.worktrees()) ? job.worktree.path : undefined;
  const work = tree && fs.existsSync(tree) ? userWork(job, tree, repo) : undefined;
  if (tree && work) {
    // the record and the branch stay too, so that a later clean can remove all three
    out.held.push({ path: tree, reason: work });
    return;
  }
  if (o.dryRun) {
    if (tree && fs.existsSync(tree)) out.trees++;
  } else {
    const there = !!tree && fs.existsSync(tree);
    // the record and the branch stay too, so that a later clean can remove all three
    if (tree && !prune(tree, repo, out)) return;
    if (there) out.trees++;
  }
  // only the branch omnitrix made for this job, in a repository given by absolute path, is ever touched
  const branch = job.worktree?.branch === `omnitrix/${job.id}` ? job.worktree.branch : undefined;
  let keepRecord = false;
  let drop = false;
  const tip = o.branches && repo && branch && fs.existsSync(repo) ? branchTip(repo, branch) : undefined;
  if (repo && branch && tip) {
    // Removing the checkout takes a while, in which the job can be accepted: its branch is then wanted after all.
    if (loadJob(job.id)?.updatedAt !== job.updatedAt) return;
    // rejected or broken work is not wanted; anything else goes only once it is in the repo's history
    const unwanted = job.verdict === 'rejected' || job.status === 'failed' || job.status === 'cancelled';
    const merged = branchMerged(repo, branch);
    const added = unwanted && !merged && usersCommit(job, repo, branch, tip);
    if (!merged && (!unwanted || added)) {
      out.kept.push({ repo, name: branch, ...(added ? { added } : {}) });
      keepRecord = true;
    } else if (!o.dryRun) drop = true;
    else if (checkedOutElsewhere(repo, branch, tree)) {
      out.stuck++;
      keepRecord = true;
    } else out.deleted.push({ repo, name: branch });
  }
  // a kept branch keeps its record, so a later clean can still decide about it once it is merged or rejected
  if (keepRecord) return;
  if (o.dryRun) {
    out.jobs++;
    return;
  }
  // under the job's own lock, and only as read: a verdict or a note saved since is kept with its record and branch
  withLock(file, () => {
    if (loadJob(job.id)?.updatedAt !== job.updatedAt) return;
    if (drop && repo && branch) {
      // what was found above is about another commit than the branch now holds
      if (branchTip(repo, branch) !== tip) return void out.kept.push({ repo, name: branch });
      // for example, the branch is checked out somewhere
      if (!deleteBranch(repo, branch)) return void out.stuck++;
      out.deleted.push({ repo, name: branch });
    }
    fs.rmSync(path.join(files.outputs(), `${job.id}.md`), { force: true });
    removeSteps(job.id);
    fs.rmSync(file, { force: true });
    out.jobs++;
  });
}
