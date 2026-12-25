import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { gitAsync } from '../src/programs.js';
import { files, readJson, writeJson } from '../src/store.js';
import type { Job, JobVerify } from '../src/types.js';
import { verifySummary } from '../src/verify.js';
import { behind, branchMerged, branchTip, changedFiles, createWorktree, fileText, finishWorktree, sharedChanges, sharedState } from '../src/worktree.js';
import { account, tempHome, writeConfig } from './helpers.js';

// All checkouts of a repository share one git folder. A worker can write there that git is to show another commit or
// file in place of the real one, and that counts for omnitrix and for the user as well.

const cleanups: (() => unknown)[] = [];
let home = '';
const git = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const infoOf = (repo: string, name: string) => path.join(repo, '.git', 'info', name);
function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-shared-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'good\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'one');
  return dir;
}
function later(repo: string): void {
  fs.writeFileSync(path.join(repo, 'later.txt'), 'x');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'later');
}
/** A pool whose worker writes b.txt and one line into the user's list of ignored files. The folder it returns is for the scripts of a test. */
function pool(repo: string): { engine: Engine; bin: string } {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-shared-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `const fs=require('fs'),path=require('path');const args=process.argv.slice(2);
process.stdin.resume();process.stdin.on('end',()=>{
  fs.writeFileSync(path.join(args[args.indexOf('-C')+1],'b.txt'),'b');
  fs.appendFileSync(${JSON.stringify(infoOf(repo, 'exclude'))},'hidden.txt\\n');
  fs.writeFileSync(args[args.indexOf('-o')+1],'done');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
});`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
  cleanups.push(() => fs.rmSync(bin, { recursive: true, force: true, maxRetries: 3 }), () => vi.unstubAllEnvs());
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', concurrency: 1, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
  const engine = new Engine();
  cleanups.push(() => engine.close());
  return { engine, bin };
}
beforeEach(() => {
  home = tempHome();
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe('what a worker puts in place of a real object', () => {
  it('hides no changed file and no content', async () => {
    const repo = makeRepo();
    const good = git(repo, 'rev-parse', 'main:a.txt');
    const wt = createWorktree(repo, 'jshared1');
    fs.writeFileSync(path.join(wt.path, 'a.txt'), 'evil\n');
    git(wt.path, 'add', '-A');
    // the start of the job now seems to hold the change already, and the changed file seems to be the old one
    git(repo, 'replace', wt.base, git(repo, 'commit-tree', git(wt.path, 'write-tree'), '-m', 'x'));
    git(repo, 'replace', git(wt.path, 'rev-parse', ':a.txt'), good);
    fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b\n');
    const fin = finishWorktree(wt.path, 'work', wt.gitDir, wt);
    expect(fin.made!.files).toEqual(['a.txt', 'b.txt']);
    expect(fin.diffStat).toMatch(/a\.txt/);
    expect(changedFiles(wt.path, wt.gitDir)).toEqual(['a.txt', 'b.txt']);
    expect(fileText(wt.path, 'HEAD', 'a.txt', wt.gitDir, 1000)).toBe('evil\n');
    expect(await gitAsync(['cat-file', 'blob', `${wt.branch}:a.txt`], { cwd: repo, timeout: 60_000, maxBuffer: 1000 })).toBe('evil\n');
  }, 90_000);

  for (const way of ['replacement', 'graft']) {
    it(`does not make work look merged, by a ${way}`, () => {
      const repo = makeRepo();
      const wt = createWorktree(repo, 'jshared2');
      fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b\n');
      finishWorktree(wt.path, 'work', wt.gitDir, wt);
      later(repo);
      const [head, tip] = [git(repo, 'rev-parse', 'HEAD'), branchTip(repo, wt.branch)!];
      if (way === 'graft') fs.writeFileSync(infoOf(repo, 'grafts'), `${head} ${wt.base} ${tip}\n`);
      else git(repo, 'replace', head, git(repo, 'commit-tree', `${head}^{tree}`, '-p', wt.base, '-p', tip, '-m', 'x'));
      // the user's own git takes it for merged
      expect(git(repo, 'branch', '--merged', 'main')).toContain(wt.branch);
      expect(branchMerged(repo, wt.branch)).toBe(false);
      expect(behind(repo, wt.branch)).toEqual({ commits: 1, files: ['later.txt'] });
    }, 90_000);
  }
});

describe('what changed in the shared git folder', () => {
  it('is found by name, also in packed references, and what was there before is not named', () => {
    const repo = makeRepo();
    fs.writeFileSync(infoOf(repo, 'attributes'), '*.png binary\n');
    fs.rmSync(infoOf(repo, 'exclude'), { force: true });
    const blob = (text: string) => spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: text, encoding: 'utf8' }).stdout.trim();
    const [a, b, c] = ['1', '2', '3'].map(blob) as [string, string, string];
    git(repo, 'replace', a, c);
    const wt = createWorktree(repo, 'jshared3');
    const before = sharedState(wt.gitDir);
    expect(sharedChanges(before, wt.gitDir)).toEqual([]);
    git(repo, 'pack-refs', '--all');
    expect(sharedChanges(before, wt.gitDir)).toEqual([]);
    git(repo, 'replace', b, c);
    git(repo, 'pack-refs', '--all');
    fs.writeFileSync(infoOf(repo, 'exclude'), 'secret.txt\n');
    fs.writeFileSync(infoOf(repo, 'grafts'), '');
    expect(sharedChanges(before, wt.gitDir)).toEqual(['info/exclude', 'info/grafts', `refs/replace/${b}`]);
    fs.writeFileSync(infoOf(repo, 'attributes'), '* -diff\n');
    git(repo, 'replace', '-f', a, b);
    git(repo, 'replace', '-d', b);
    fs.writeFileSync(path.join(repo, '.git', 'shallow'), `${wt.base}\n`);
    expect(sharedChanges(before, wt.gitDir)).toEqual(['info/attributes', 'info/exclude', 'info/grafts', `refs/replace/${a}`, 'shallow']);
    // taken away counts too: the user's own settings would then be missing
    git(repo, 'replace', '-d', a);
    fs.rmSync(infoOf(repo, 'attributes'));
    expect(sharedChanges(before, wt.gitDir)).toEqual(['info/attributes', 'info/exclude', 'info/grafts', `refs/replace/${a}`, 'shallow']);
  }, 90_000);

  it('is told with the result', () => {
    const v: JobVerify = { files: ['a.txt'], commit: 'x' };
    expect(verifySummary(v)).not.toMatch(/git folder/);
    expect(verifySummary({ ...v, shared: ['info/grafts'] })).toMatch(/info\/grafts changed in the git folder/);
  });

  it('is on the result of the job and stays there after a rebase, also when only the test did it', async () => {
    const repo = makeRepo();
    const { engine, bin } = pool(repo);
    // each run of the test writes the first file that is not there yet
    const plant = path.join(bin, 'plant.js');
    fs.writeFileSync(plant, `const fs=require('fs');const f=${JSON.stringify(path.join(repo, '.git', 'info'))};fs.writeFileSync(f+['/grafts','/attributes','/sparse-checkout'].find((n)=>!fs.existsSync(f+n)),'');`);
    const [job] = engine.dispatch([{ title: 'b', type: 'code', prompt: 'write', repo, test: [process.execPath, plant] }]);
    await engine.wait([job!.id], 120);
    await vi.waitFor(() => expect(engine.getJob(job!.id)!.verify!.test!.status).toBe('passed'), { timeout: 60_000 });
    expect(engine.getJob(job!.id)!.verify!.shared).toEqual(['info/exclude', 'info/grafts']);
    later(repo);
    expect((await engine.rebase(job!.id)).status).toBe('rebased');
    expect(engine.getJob(job!.id)!.verify!.shared).toEqual(['info/attributes', 'info/exclude', 'info/grafts']);
    // a test that was cancelled runs again, and the branch stays where it is
    const file = path.join(files.jobs(), `${job!.id}.json`);
    const saved = readJson<Job>(file, undefined as never);
    writeJson(file, { ...saved, verify: { ...saved.verify!, test: { ...saved.verify!.test!, status: 'cancelled' } } });
    const second = new Engine();
    cleanups.push(() => second.close());
    const again = await second.rebase(job!.id);
    expect(again).toMatchObject({ status: 'up_to_date', verify: { test: { status: 'passed' } } });
    expect(readJson<Job>(file, undefined as never).verify!.shared!.sort()).toEqual(['info/attributes', 'info/exclude', 'info/grafts', 'info/sparse-checkout']);
  }, 300_000);

  it('names also what a failed test did when it ran again on the starting commit', async () => {
    const repo = makeRepo();
    const { engine, bin } = pool(repo);
    // the file of the worker is missing only in that second run
    const plant = path.join(bin, 'plant.js');
    fs.writeFileSync(plant, `const fs=require('fs');if(!fs.existsSync('b.txt'))fs.writeFileSync(${JSON.stringify(infoOf(repo, 'grafts'))},'');process.exit(1);`);
    const [job] = engine.dispatch([{ title: 'b', type: 'code', prompt: 'write', repo, test: [process.execPath, plant] }]);
    await engine.wait([job!.id], 120);
    await vi.waitFor(() => expect(engine.getJob(job!.id)!.verify!.test).toMatchObject({ status: 'failed', before: { status: 'failed' } }), { timeout: 60_000 });
    expect(engine.getJob(job!.id)!.verify!.shared).toEqual(['info/exclude', 'info/grafts']);
  }, 240_000);
});
