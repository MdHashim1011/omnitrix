// `omnitrix clean`: removes old job records, outputs, worktrees and, when asked, the branches no longer needed.
import fs from 'node:fs';
import path from 'node:path';
import { claimFile, claimMaybeHeld, releaseClaim } from './claim.js';
import { ownerMaybeAlive } from './owner.js';
import { files, homeDir, inside, JOB_ID, networkPath, readJson, withLock } from './store.js';
import type { Job } from './types.js';
import { branchExists, branchMerged, deleteBranch, pruneWorktree } from './worktree.js';

export type Branch = { repo: string; name: string };
export type CleanResult = { jobs: number; trees: number; deleted: Branch[]; kept: Branch[]; stuck: number; temps: number };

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
  const out: CleanResult = { jobs: 0, trees: 0, deleted: [], kept: [], stuck: 0, temps: 0 };
  for (const name of fs.existsSync(files.jobs()) ? fs.readdirSync(files.jobs()) : []) {
    const file = path.join(files.jobs(), name);
    // cancel notes are empty files; one left from a cancel that raced a finishing job is just litter
    if (name.endsWith('.cancel')) {
      if (!o.dryRun && changedAt(file) < cutoff) fs.rmSync(file, { force: true });
      continue;
    }
    // A rebase claim left by a process that is gone is litter too; a live one is handled with its job. It is
    // taken over and then released, never removed directly: a rebase may take it over at the same moment.
    if (name.endsWith('.rebasing')) {
      if (!o.dryRun && changedAt(file) < cutoff && !claimMaybeHeld(file) && claimFile(file)) releaseClaim(file);
      continue;
    }
    const seen = readJson<Job | null>(file, null);
    // a record that is not omnitrix's own for this file name could point anywhere, so it is left alone
    if (!seen || `${seen.id}.json` !== name || !JOB_ID.test(seen.id) || !removable(seen, cutoff)) continue;
    // A rebase runs for up to an hour on a job last changed long ago, replaces its checkout and saves the job
    // again. Clean holds the job's rebase claim while it removes the job, so no rebase starts in between, and
    // reads the job again once it holds it: a rebase that ended a moment ago may have saved it anew.
    const claim = path.join(files.jobs(), `${seen.id}.rebasing`);
    // A claim whose process still runs is left alone even when its heartbeat is old: a rebase blocked in a long
    // git call, or one on a computer that just woke, would otherwise lose its checkout.
    if (claimMaybeHeld(claim) || (!o.dryRun && !claimFile(claim))) continue;
    try {
      const job = o.dryRun ? seen : readJson<Job | null>(file, null);
      if (!job || job.id !== seen.id || !removable(job, cutoff)) continue;
      removeJob(job, file, o, out);
    } finally {
      if (!o.dryRun) releaseClaim(claim);
    }
  }
  // read-only copies are not on any job record; one left by a process that died is removed once it is old
  for (const name of fs.existsSync(files.worktrees()) ? fs.readdirSync(files.worktrees()) : []) {
    const dir = path.join(files.worktrees(), name);
    if (!/^j[0-9a-z]{4,40}-ro(-[0-9a-z]+)?$/.test(name) || changedAt(dir) >= cutoff) continue;
    out.trees++;
    if (!o.dryRun) pruneWorktree(dir);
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

function removeJob(job: Job, file: string, o: { branches?: boolean; dryRun?: boolean }, out: CleanResult): void {
  // a repository on a network share is never looked at: even a look sends the user's login hash there
  const repo = job.task.repo && path.isAbsolute(job.task.repo) && !networkPath(job.task.repo) ? job.task.repo : undefined;
  // only a worktree inside omnitrix's own folder is ever deleted
  const tree = job.worktree && !networkPath(job.worktree.path) && path.resolve(job.worktree.path) !== path.resolve(files.worktrees()) && inside(job.worktree.path, files.worktrees()) ? job.worktree.path : undefined;
  if (o.dryRun) {
    if (tree) out.trees++;
  } else {
    if (tree && pruneWorktree(tree, repo)) out.trees++;
  }
  // only the branch omnitrix made for this job, in a repository given by absolute path, is ever touched
  const branch = job.worktree?.branch === `omnitrix/${job.id}` ? job.worktree.branch : undefined;
  let keepRecord = false;
  if (o.branches && repo && branch && fs.existsSync(repo) && branchExists(repo, branch)) {
    // rejected or broken work is not wanted; anything else goes only once it is in the repo's history
    const unwanted = job.verdict === 'rejected' || job.status === 'failed' || job.status === 'cancelled';
    if (!unwanted && !branchMerged(repo, branch)) {
      out.kept.push({ repo, name: branch });
      keepRecord = true;
    } else if (o.dryRun || deleteBranch(repo, branch)) {
      out.deleted.push({ repo, name: branch });
    } else {
      // for example, the branch is checked out somewhere
      out.stuck++;
      keepRecord = true;
    }
  }
  // a kept branch keeps its record, so a later clean can still decide about it once it is merged or rejected
  if (keepRecord) return;
  if (o.dryRun) {
    out.jobs++;
    return;
  }
  // under the job's own lock, and only as read: a verdict or a note saved since is kept with its record
  withLock(file, () => {
    if (readJson<Job | null>(file, null)?.updatedAt !== job.updatedAt) return;
    fs.rmSync(path.join(files.outputs(), `${job.id}.md`), { force: true });
    fs.rmSync(file, { force: true });
    out.jobs++;
  });
}
