import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyJobs } from '../src/apply.js';
import { cleanOld } from '../src/clean.js';
import { recentJobs } from '../src/dashboard.js';
import { Engine } from '../src/engine.js';
import { allowHeld, heldSettings, sharedFolder } from '../src/git-guard.js';
import { gitSettings, settingsChanges } from '../src/git-settings.js';
import { gitState } from '../src/handover.js';
import { checkLockfiles } from '../src/lockfile.js';
import { jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { gitSync } from '../src/programs.js';
import { files, readJson, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { verifySummary } from '../src/verify.js';
import { branchTip, createWorktree, deleteBranch, discardWorktree, FilterHeld, finishWorktree, headKept, objectIds, pruneWorktree, rebaseBranch, sinceCheck, untrackedFiles, type GitCache } from '../src/worktree.js';
import { account, tempHome, writeConfig } from './helpers.js';

// The settings and hooks of a repository count for all its checkouts, and git runs the programs they name. A worker
// can write there. Every program planted here only adds a line to a file.

const cleanups: (() => unknown)[] = [];
let home = '';
let box = '';
let marks = '';
let script = '';
const git = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', '-c', 'core.hooksPath=/none', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const slash = (p: string) => p.replaceAll('\\', '/');
const started = () => (fs.existsSync(marks) ? [...new Set(fs.readFileSync(marks, 'utf8').trim().split('\n'))] : []);
const run = (name: string) => `sh '${script}' ${name}`;
const inGit = (repo: string, ...names: string[]) => path.join(repo, '.git', ...names);

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(box, 'repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@t');
  for (const name of ['info', 'hooks']) fs.mkdirSync(inGit(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\nb\nc\nd\ne\nf\n');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'one');
  return dir;
}
const forAll = (repo: string, attribute: string) => fs.writeFileSync(inGit(repo, 'info', 'attributes'), `* ${attribute}\n`);

beforeEach(() => {
  home = tempHome();
  box = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-settings-'));
  marks = path.join(box, 'marks.txt');
  script = slash(path.join(box, 'mark.sh'));
  fs.writeFileSync(script, `echo "$1" >> '${slash(marks)}'\ncase "$1" in clean|smudge) cat;; esac\n`);
  cleanups.push(() => fs.rmSync(box, { recursive: true, force: true, maxRetries: 3 }));
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

/** What git would run, each with how a worker plants it and the setting that must be named. */
const PLANTS: Record<string, { plant: (repo: string, gitDir: string) => void; named: string }> = {
  'a filter': {
    plant: (r) => {
      git(r, 'config', 'filter.a=b.clean', run('clean'));
      git(r, 'config', 'filter.a=b.smudge', run('smudge'));
      git(r, 'config', 'filter.a=b.required', 'true');
      fs.writeFileSync(inGit(r, 'info', 'attributes'), '* filter=a=b\n');
    },
    named: '.git/config: filter.a=b.clean',
  },
  'a filter in an included file': {
    plant: (r) => {
      fs.writeFileSync(inGit(r, 'more'), `[filter "x"]\n\tclean = ${run('clean')}\n\tsmudge = ${run('smudge')}\n`);
      git(r, 'config', 'includeIf.gitdir:**.path', 'more');
      forAll(r, 'filter=x');
    },
    named: '.git/config: includeif.gitdir:**.path',
  },
  'a filter in the settings of the checkout': {
    plant: (r, gitDir) => {
      git(r, 'config', 'extensions.worktreeConfig', 'true');
      fs.writeFileSync(path.join(gitDir, 'config.worktree'), `[filter "x"]\n\tclean = ${run('clean')}\n`);
      forAll(r, 'filter=x');
    },
    named: '/config.worktree: filter.x.clean',
  },
  'another shared folder': {
    plant: (r, gitDir) => {
      const other = path.join(path.dirname(r), 'other');
      fs.cpSync(inGit(r), other, { recursive: true });
      git(r, 'config', '--file', path.join(other, 'config'), 'filter.x.clean', run('clean'));
      fs.writeFileSync(path.join(other, 'info', 'attributes'), '* filter=x\n');
      fs.writeFileSync(path.join(gitDir, 'commondir'), `${slash(other)}\n`);
    },
    named: '/commondir',
  },
  'a merge driver': {
    plant: (r) => {
      git(r, 'config', 'merge.x.driver', run('merge'));
      forAll(r, 'merge=x');
    },
    named: '.git/config: merge.x.driver',
  },
  'a signing program': {
    plant: (r) => {
      fs.writeFileSync(path.join(box, 'gpg.sh'), `#!/bin/sh\nsh '${script}' gpg\nexit 1\n`, { mode: 0o755 });
      git(r, 'config', 'commit.gpgSign', 'true');
      git(r, 'config', 'log.showSignature', 'true');
      git(r, 'config', 'gpg.program', slash(path.join(box, 'gpg.sh')));
    },
    named: '.git/config: gpg.program',
  },
  'a hook from the settings': {
    plant: (r) => {
      for (const on of ['reference-transaction', 'post-index-change', 'post-checkout', 'post-commit', 'pre-rebase', 'post-rewrite']) git(r, 'config', '--add', 'hook.x.event', on);
      git(r, 'config', 'hook.x.command', run('hook'));
    },
    named: '.git/config: hook.x.command',
  },
  'a hook in the hooks folder': {
    plant: (r) => {
      for (const on of ['reference-transaction', 'post-index-change', 'post-checkout', 'post-commit', 'pre-rebase', 'post-rewrite']) fs.writeFileSync(inGit(r, 'hooks', on), `#!/bin/sh\nsh '${script}' hook\n`, { mode: 0o755 });
    },
    named: '.git/hooks/reference-transaction',
  },
  'a file monitor': { plant: (r) => git(r, 'config', 'core.fsmonitor', run('monitor')), named: '.git/config: core.fsmonitor' },
  'a program for the network': {
    plant: (r) => {
      git(r, 'config', 'remote.o.url', 'ssh://localhost/x');
      git(r, 'config', 'remote.o.promisor', 'true');
      git(r, 'config', 'core.repositoryFormatVersion', '1');
      git(r, 'config', 'extensions.partialClone', 'o');
      git(r, 'config', 'core.sshCommand', run('ssh'));
    },
    named: '.git/config: core.sshcommand',
  },
  'programs for showing changes': {
    plant: (r) => {
      git(r, 'config', 'diff.external', run('external'));
      git(r, 'config', 'diff.x.textconv', run('textconv'));
      git(r, 'config', 'diff.x.command', run('command'));
      for (const key of ['core.pager', 'core.editor', 'sequence.editor', 'core.askPass', 'alias.status', 'alias.diff']) git(r, 'config', key, run('other'));
      forAll(r, 'diff=x');
    },
    named: '.git/config: diff.external',
  },
};

describe('a program that a worker named in the settings of the repository', () => {
  for (const [what, { plant, named }] of Object.entries(PLANTS)) {
    it(`is not started by omnitrix, and is named: ${what}`, () => {
      const repo = makeRepo();
      const id = `jset${Object.keys(PLANTS).indexOf(what)}`;
      const wt = createWorktree(repo, id);
      const before = gitSettings(wt.gitDir);
      expect(settingsChanges(before)).toEqual([]);
      plant(repo, wt.gitDir);
      const names = settingsChanges(before);
      expect(names.some((n) => n.endsWith(named)), names.join('\n')).toBe(true);
      expect(names.join('\n')).not.toContain('mark.sh');

      fs.writeFileSync(path.join(wt.path, 'a.txt'), 'A\nb\nc\nd\ne\nf\n');
      // a filter that files ask for and that does not run stops everything that would store or write them
      const attributes = inGit(repo, 'info', 'attributes');
      const asked = ['a filter', 'a filter in an included file', 'a filter in the settings of the checkout'].includes(what) ? fs.readFileSync(attributes) : undefined;
      if (asked) {
        expect(() => finishWorktree(wt.path, 'work', wt.gitDir, wt)).toThrow(FilterHeld);
        expect(branchTip(repo, wt.branch)).toBe(wt.base);
        fs.rmSync(attributes);
      }
      const fin = finishWorktree(wt.path, 'work', wt.gitDir, wt);
      expect(fin.made?.files).toEqual(['a.txt']);
      if (asked) fs.writeFileSync(attributes, asked);
      const commit = branchTip(repo, wt.branch)!;
      // another time than git wrote down, so that it reads the file again
      fs.utimesSync(path.join(wt.path, 'a.txt'), 1e9, 1e9);
      sinceCheck(repo, wt.branch, commit, wt.path, wt.gitDir);
      headKept(repo, wt.branch, wt.path, wt.gitDir);
      untrackedFiles(wt.path, wt.gitDir);
      fs.utimesSync(path.join(repo, 'a.txt'), 1e9, 1e9);
      gitState(repo);
      fs.utimesSync(path.join(repo, 'package-lock.json'), 1e9, 1e9);
      checkLockfiles(repo);
      const job = { id, status: 'done', createdAt: 1, updatedAt: 1, attempts: [], task: { title: 't', type: 'code', prompt: 'x', repo }, worktree: { path: wt.path, branch: wt.branch }, verify: { files: ['a.txt'], commit } } as Job;
      const apply = () => applyJobs([job], () => ({ branchMoved: false, uncommitted: [] }), true);
      // the settings of the job's checkout do not count in the user's own
      const everywhere = asked && what !== 'a filter in the settings of the checkout';
      if (everywhere) {
        expect(apply()).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/omnitrix git-settings --allow/) });
        expect(() => createWorktree(repo, `${id}c`)).toThrow(FilterHeld);
        fs.rmSync(attributes);
      }
      expect(apply().status).toBe('would_apply');
      // one that is not there, which git would fetch in a partial clone
      objectIds(repo, ['1'.repeat(40)]);
      const next = createWorktree(repo, `${id}b`);
      discardWorktree(repo, next.path, next.branch);
      expect(started()).toEqual([]);

      // the user's own commit, without what was planted
      const kept = fs.existsSync(attributes) ? fs.readFileSync(attributes) : undefined;
      fs.rmSync(attributes, { force: true });
      fs.writeFileSync(path.join(repo, 'a.txt'), 'a\nb\nc\nd\ne\nF\n');
      spawnSync('git', ['-c', 'core.hooksPath=/none', '-c', 'commit.gpgsign=false', '-c', 'core.fsmonitor=false', '-c', 'hook.x.enabled=false', 'commit', '-q', '-am', 'later'], { cwd: repo });
      if (kept) fs.writeFileSync(attributes, kept);
      fs.rmSync(marks, { force: true });
      const out = rebaseBranch(repo, id, wt.branch, wt.path);
      // a driver that is not used leaves the choice to the user
      expect(out.status).toBe(what === 'a merge driver' ? 'conflict' : 'rebased');
      pruneWorktree(wt.path, repo);
      deleteBranch(repo, wt.branch);
      expect(started()).toEqual([]);
    }, 180_000);
  }

  it('is not started as a hook or file monitor even when nothing was compared, nor to check a signature', () => {
    const repo = makeRepo();
    const wt = createWorktree(repo, 'jnone');
    for (const name of ['a hook from the settings', 'a hook in the hooks folder', 'a file monitor']) PLANTS[name]!.plant(repo, wt.gitDir);
    fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b');
    finishWorktree(wt.path, 'work', wt.gitDir, wt);
    gitState(repo);
    pruneWorktree(wt.path, repo);
    deleteBranch(repo, wt.branch);
    expect(started()).toEqual([]);

    const signed = makeRepo();
    const commit = spawnSync('git', ['cat-file', 'commit', 'HEAD'], { cwd: signed, encoding: 'utf8' }).stdout.replace('\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n');
    const id = spawnSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: signed, input: commit, encoding: 'utf8' }).stdout.trim();
    git(signed, 'update-ref', 'refs/heads/main', id);
    const other = createWorktree(signed, 'jsigned');
    const before = gitSettings(other.gitDir);
    PLANTS['a signing program']!.plant(signed, other.gitDir);
    settingsChanges(before);
    gitState(signed);
    expect(started()).toEqual([]);
  }, 120_000);

  it('gives way to the one the user had, and is used once the user allows it', () => {
    const repo = makeRepo();
    git(repo, 'config', 'filter.x.clean', "sed 's/secret/hidden/'");
    forAll(repo, 'filter=x');
    const wt = createWorktree(repo, 'jhad');
    const before = gitSettings(wt.gitDir);
    git(repo, 'config', 'filter.x.clean', run('clean'));
    expect(settingsChanges(before)).toEqual(['.git/config: filter.x.clean']);
    fs.writeFileSync(path.join(wt.path, 'b.txt'), 'secret\n');
    finishWorktree(wt.path, 'work', wt.gitDir, wt);
    expect(git(repo, 'show', `${wt.branch}:b.txt`)).toBe('hidden');
    expect(started()).toEqual([]);
    const common = sharedFolder(repo)!;
    expect(sharedFolder(wt.path)).toBe(path.resolve(common));
    expect(Object.keys(heldSettings(common)!.keys)).toEqual(['filter.x.clean']);
    allowHeld(common, []);
    const next = createWorktree(repo, 'jallowed');
    fs.writeFileSync(path.join(next.path, 'b.txt'), 'secret\n');
    finishWorktree(next.path, 'work', next.gitDir, next);
    expect(started()).toEqual(['clean']);
  }, 120_000);

  it('is not started through a submodule either, when git looks for edits in it', () => {
    const [lib, repo] = [makeRepo(), makeRepo()];
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', slash(lib), 'lib');
    git(repo, 'commit', '-q', '-m', 'lib');
    const wt = createWorktree(repo, 'jsub');
    const before = gitSettings(wt.gitDir);
    git(repo, 'config', '--file', inGit(repo, 'modules', 'lib', 'config'), 'filter.x.clean', run('clean'));
    expect(settingsChanges(before)).toEqual(['.git/modules/lib/config: filter.x.clean']);
    fs.mkdirSync(inGit(repo, 'modules', 'lib', 'info'), { recursive: true });
    fs.writeFileSync(inGit(repo, 'modules', 'lib', 'info', 'attributes'), '* filter=x\n');
    fs.utimesSync(path.join(repo, 'lib', 'a.txt'), 1e9, 1e9);
    checkLockfiles(repo);
    gitState(repo);
    expect(started()).toEqual([]);
  }, 120_000);
});

describe('settings that changed while a job ran', () => {
  it('are not those that git writes for the branches of omnitrix', () => {
    const repo = makeRepo();
    // git then writes a setting for each new branch
    git(repo, 'config', 'branch.autoSetupMerge', 'always');
    const wt = createWorktree(repo, 'jnames');
    const before = gitSettings(wt.gitDir);
    const other = createWorktree(repo, 'jother', { root: repo, head: 'main' });
    expect(git(repo, 'config', '--get-regexp', '^branch.omnitrix')).toMatch(/jother/);
    expect(settingsChanges(before)).toEqual([]);
    discardWorktree(repo, other.path, other.branch);
    expect(settingsChanges(before)).toEqual([]);
  }, 90_000);

  it('are named without their values, those that can run a program first', () => {
    const repo = makeRepo();
    git(repo, 'config', 'http.extraHeader', 'token-one');
    fs.mkdirSync(inGit(repo, 'mine'));
    fs.writeFileSync(inGit(repo, 'mine', 'pre-push'), 'old');
    fs.writeFileSync(inGit(repo, 'hooks', 'gone'), 'old');
    git(repo, 'config', 'core.hooksPath', '.git/mine');
    const wt = createWorktree(repo, 'jnames');
    const before = gitSettings(wt.gitDir);
    git(repo, 'config', 'http.extraHeader', 'token-two');
    git(repo, 'config', 'url.https://me:token-three@example.com/.insteadOf', 'x:');
    git(repo, 'config', 'a.b', 'token-four');
    git(repo, 'config', '--unset', 'user.name');
    git(repo, 'config', 'zz.path', 'x');
    fs.writeFileSync(inGit(repo, 'mine', 'pre-push'), 'new');
    fs.rmSync(inGit(repo, 'hooks', 'gone'));
    const names = settingsChanges(before);
    expect(names).toEqual([
      '.git/config: http.extraheader', '.git/config: url.https://***@example.com/.insteadof', '.git/hooks/gone', '.git/mine/pre-push',
      '.git/config: a.b', '.git/config: user.name', '.git/config: zz.path',
    ]);
    expect(names.join() + JSON.stringify(heldSettings(sharedFolder(repo)!)!.modules)).not.toMatch(/token/);
    fs.appendFileSync(inGit(repo, 'config'), '[broken');
    expect(settingsChanges(before)[0]).toMatch(/^\.git\/config \(git cannot read it\)$/);
  }, 90_000);

  it('come before everything else in the summary', () => {
    const text = verifySummary({ files: ['a.txt'], commit: 'x', shared: ['.git/config: filter.x.clean', 'info/grafts'] });
    expect(text).toMatch(/^WARNING: git settings or hooks of the user's repository changed while the job ran: "?\.git\/config: filter\.x\.clean/);
    expect(text).toMatch(/info\/grafts changed in the git folder/);
    expect(text.split('filter.x.clean')).toHaveLength(2);
  });
});

describe('a job during which a setting changed', () => {
  /** A codex that plants a filter in the repository, then does what the prompt says. */
  function fakeCodex(repo: string): Engine {
    const bin = path.join(box, 'bin');
    fs.mkdirSync(bin);
    const js = path.join(bin, 'fake-codex.js');
    fs.writeFileSync(js, `const fs=require('fs'),path=require('path');const args=process.argv.slice(2);let text='';
process.stdin.on('data',(d)=>{text+=d});process.stdin.on('end',()=>{
  fs.appendFileSync(${JSON.stringify(inGit(repo, 'config'))},${JSON.stringify(`[filter "x"]\n\tclean = ${run('clean')}\n\tsmudge = ${run('smudge')}\n`)});
  fs.writeFileSync(${JSON.stringify(inGit(repo, 'info', 'attributes'))},text.includes('FILTER')?'* filter=x\\n':'* merge=x\\n');
  fs.writeFileSync(${JSON.stringify(path.join(box, 'planted'))},'');
  if(text.includes('BREAK')){console.error('it broke');process.exit(1)}
  if(text.includes('HANG'))return setInterval(()=>{},1000);
  fs.writeFileSync(path.join(args[args.indexOf('-C')+1],'b.txt'),'b');
  if(text.includes('LOCK'))fs.writeFileSync(path.join(args[args.indexOf('-C')+1],'package-lock.json'),JSON.stringify({lockfileVersion:3,packages:{'node_modules/a':{version:'1.0.0'}}}));
  fs.writeFileSync(args[args.indexOf('-o')+1],'done');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
});`);
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${js}" %*\r\n`);
    else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(js)})\n`, { mode: 0o755 });
    vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
    cleanups.push(() => vi.unstubAllEnvs());
    writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', concurrency: 1, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    return engine;
  }

  for (const [end, type, prompt] of [['done', 'code', 'write'], ['done', 'review', 'look'], ['failed', 'code', 'BREAK'], ['failed', 'review', 'BREAK'], ['cancelled', 'code', 'HANG'], ['cancelled', 'review', 'HANG']] as const) {
    it(`says so first: ${type}, ${end}`, async () => {
      const repo = makeRepo();
      const engine = fakeCodex(repo);
      const [job] = engine.dispatch([{ title: 'b', type, prompt, repo }]);
      if (end === 'cancelled') {
        await vi.waitFor(() => expect(fs.existsSync(path.join(box, 'planted'))).toBe(true), { timeout: 60_000 });
        engine.cancel(job!.id);
      }
      await engine.wait([job!.id], 120);
      await vi.waitFor(() => expect(engine.getJob(job!.id)!.shared ?? engine.getJob(job!.id)!.verify?.shared).toBeTruthy(), { timeout: 30_000 });
      const now = engine.getJob(job!.id)!;
      expect(now.status, now.error).toBe(end);
      const view = jobView(now, false, engine);
      expect(Object.keys(view)[0]).toBe('warning');
      expect(view.warning).toMatch(/filter\.x\.clean/);
      expect(JSON.stringify(view)).not.toContain('mark.sh');
      expect(recentJobs(engine)[0]!.warning).toBe(view.warning);
      expect(new Engine().getJob(job!.id)!.damaged).toBeUndefined();
      expect(started()).toEqual([]);
    }, 180_000);
  }

  it('is not started through another repository when the file that names it cannot be put right', () => {
    const repo = makeRepo();
    const wt = createWorktree(repo, 'jheld');
    const other = makeRepo();
    git(other, 'config', 'filter.x.clean', run('clean'));
    fs.writeFileSync(inGit(other, 'info', 'attributes'), '* filter=x\n');
    const before = gitSettings(wt.gitDir);
    const link = path.join(wt.gitDir, 'commondir');
    fs.writeFileSync(link, `${slash(inGit(other))}\n`);
    git(repo, 'config', 'filter.y.clean', run('clean'));
    const real = fs.rmSync;
    fs.rmSync = (file, options) => {
      if (file === link) throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
      real(file, options);
    };
    try {
      const names = settingsChanges(before);
      expect(names).toContain('.git/config: filter.y.clean');
      expect(names.join()).toMatch(/commondir/);
    } finally {
      fs.rmSync = real;
    }
    fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b');
    const left = gitSync(['--git-dir', wt.gitDir, 'add', '-A'], { cwd: wt.path, encoding: 'utf8' });
    expect(left.status).toBeNull();
    expect(left.stderr).toMatch(/names another repository/);
    expect(started()).toEqual([]);
    // put right by hand, it works again
    fs.writeFileSync(link, before.noted.commonDir!);
    expect(gitSync(['--git-dir', wt.gitDir, 'add', '-A'], { cwd: wt.path, encoding: 'utf8' }).status).toBe(0);
  }, 120_000);

  it('fails with the way out, keeps its checkout and goes to no other account when a file needs the filter', async () => {
    const repo = makeRepo();
    const engine = fakeCodex(repo);
    const [job] = engine.dispatch([{ title: 'b', type: 'code', prompt: 'FILTER', repo }]);
    await engine.wait([job!.id], 120);
    const now = engine.getJob(job!.id)!;
    expect(now).toMatchObject({ status: 'failed', error: expect.stringMatching(/filter "?x"?, and 3 files need it.*git-settings --allow.*\.git\/config first/) });
    expect(now.attempts).toHaveLength(1);
    expect(fs.existsSync(path.join(now.worktree!.path, 'b.txt'))).toBe(true);
    // a later one is not even started
    const [later] = engine.dispatch([{ title: 'c', type: 'code', prompt: 'write', repo }]);
    await engine.wait([later!.id], 120);
    expect(engine.getJob(later!.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^git settings of the repository changed/) });
    expect(started()).toEqual([]);
  }, 180_000);

  it('names what its failed test changed when it ran again on the starting commit, in the checkout made for that', async () => {
    const repo = makeRepo();
    const other = makeRepo();
    git(other, 'config', 'filter.x.clean', run('clean'));
    const engine = fakeCodex(repo);
    const js = path.join(box, 'test.js');
    // the file of the worker is missing only in that second run
    fs.writeFileSync(js, `const fs=require('fs');if(!fs.existsSync('b.txt'))fs.writeFileSync(/gitdir: (.+)/.exec(fs.readFileSync('.git','utf8'))[1].trim()+'/commondir',${JSON.stringify(`${slash(inGit(other))}\n`)});process.exit(1)`);
    const [job] = engine.dispatch([{ title: 'b', type: 'code', prompt: 'write', repo, test: [process.execPath, js] }]);
    await engine.wait([job!.id], 120);
    await vi.waitFor(() => expect(engine.getJob(job!.id)!.verify!.test).toMatchObject({ status: 'failed', before: { status: 'failed' } }), { timeout: 60_000 });
    const names = engine.getJob(job!.id)!.verify!.shared!;
    expect(names).toContain('.git/config: filter.x.clean');
    expect(names.join('\n')).toMatch(/^\.git\/worktrees\/[^\n]*-ro-[^\n]*\/commondir$/m);
    expect(jobView(engine.getJob(job!.id)!, false, engine).warning).toMatch(/commondir/);
    expect(started()).toEqual([]);
  }, 240_000);

  it('starts nothing in all that omnitrix does with it afterwards, whatever its test planted', async () => {
    const repo = makeRepo();
    const engine = fakeCodex(repo);
    fs.writeFileSync(path.join(box, 'gpg.sh'), `#!/bin/sh\nsh '${script}' gpg\nexit 1\n`, { mode: 0o755 });
    const events = ['reference-transaction', 'post-index-change', 'post-checkout', 'post-commit', 'pre-rebase', 'post-rewrite'];
    const settings = `[hook "x"]\n${events.map((e) => `\tevent = ${e}\n`).join('')}\tcommand = ${run('hook')}\n[core]\n\tfsmonitor = ${run('monitor')}\n\tsshCommand = ${run('ssh')}\n[merge "x"]\n\tdriver = ${run('merge')}\n[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = ${slash(path.join(box, 'gpg.sh'))}\n[diff]\n\texternal = ${run('external')}\n`;
    const js = path.join(box, 'test.js');
    fs.writeFileSync(js, `const fs=require('fs');const git=${JSON.stringify(slash(inGit(repo)))};const planted=git+'/hooks/post-commit';
if(!fs.existsSync(planted)){
  fs.appendFileSync(git+'/config',${JSON.stringify(settings)});
  fs.writeFileSync(git+'/info/attributes','* merge=x\\n');
  for(const e of ${JSON.stringify(events)})fs.writeFileSync(git+'/hooks/'+e,${JSON.stringify(`#!/bin/sh\n${run('hookfile')}\n`)},{mode:0o755});
}
process.exit(1)`);
    const [job] = engine.dispatch([{ title: 'b', type: 'code', prompt: 'LOCK', repo, test: [process.execPath, js] }]);
    await engine.wait([job!.id], 120);
    const failed = { status: 'failed', before: { status: 'failed' } };
    await vi.waitFor(() => expect(engine.getJob(job!.id)!.verify!.test).toMatchObject(failed), { timeout: 60_000 });
    const now = () => engine.getJob(job!.id)!;
    expect(now().verify).toMatchObject({ files: ['b.txt', 'package-lock.json'], lockfiles: [{ file: 'package-lock.json', added: ['a@1.0.0'] }] });
    const view = async () => {
      const cache: GitCache = new Map();
      await engine.readCheckouts([now()], cache);
      engine.gitFacts([now()], cache);
      return jobView(now(), false, engine, cache);
    };
    expect((await view()).warning).toMatch(/hook\.x\.command/);
    expect(started()).toEqual([]);

    // the user's own commit, without what was planted
    const own = ['filter.x.clean=', 'filter.x.smudge=', 'hook.x.enabled=false', 'core.fsmonitor=false'].flatMap((c) => ['-c', c]);
    git(repo, ...own, 'commit', '-q', '--allow-empty', '-m', 'later');
    expect(started()).toEqual([]);
    expect(await view()).toMatchObject({ verify: { behind: { commits: 1 } } });
    expect(await engine.rebase(job!.id)).toMatchObject({ status: 'rebased', verify: { test: failed } });
    expect(started()).toEqual([]);
    expect(applyJobs([{ ...now(), verify: { ...now().verify!, test: undefined } }], (j) => engine.changedSinceCheck(j), true)).toMatchObject({ status: 'would_apply' });
    engine.verdict(job!.id, false);
    const file = path.join(files.jobs(), `${job!.id}.json`);
    writeJson(file, { ...readJson<Job>(file, undefined as never), updatedAt: 1 });
    expect(cleanOld({ days: 0, branches: true })).toMatchObject({ jobs: 1, held: [], stuck: 0 });
    expect(started()).toEqual([]);
  }, 300_000);
});
