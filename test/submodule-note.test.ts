import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanOld } from '../src/clean.js';
import { Engine } from '../src/engine.js';
import { heldSettings } from '../src/git-guard.js';
import { jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import type { Job } from '../src/types.js';
import { settingsWarning } from '../src/verify.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A job's checkout starts with empty submodule folders. A worker that needs one fetches it there, and what it then
// changes inside is in no commit of the job.

const cleanups: (() => unknown)[] = [];
let home = '';
let box = '';
/** what get_results says about the last job */
let summary = '';
const git = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', '-c', 'protocol.file.allow=always', ...a], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
function makeRepo(name: string, ...modules: string[]): string {
  const dir = path.join(box, name);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'one\n');
  git(dir, 'add', '-A');
  for (const m of modules) git(dir, 'submodule', '--quiet', 'add', path.join(box, m), m);
  git(dir, 'commit', '-q', '-m', 'one');
  return dir;
}

/** Runs one code job whose worker runs `script` in its checkout, with a function `git` for commands there. */
async function work(repo: string, script: string, test?: string): Promise<Job> {
  const bin = fs.mkdtempSync(path.join(box, 'bin-'));
  const file = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(file, `const fs=require('fs');const args=process.argv.slice(2);process.chdir(args[args.indexOf('-C')+1]);
const git=(...a)=>{const r=require('child_process').spawnSync('git',['-c','user.name=t','-c','user.email=t@t','-c','protocol.file.allow=always',...a],{encoding:'utf8'});if(r.status)throw Error(r.stderr)};
process.stdin.resume();process.stdin.on('end',()=>{${script};
  fs.writeFileSync(args[args.indexOf('-o')+1],'done');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
});`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${file}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(file)})\n`, { mode: 0o755 });
  vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
  writeConfig([account({ id: 'cx', provider: 'codex', driver: 'cli', concurrency: 1, models: [makeModel('default')], profileDir: path.join(home, 'profiles', 'cx') })]);
  if (test) fs.writeFileSync(path.join(bin, 'test.js'), `const fs=require('fs');${test}`);
  const engine = new Engine();
  cleanups.push(() => engine.close());
  const [job] = engine.dispatch([{ title: 't', type: 'code', prompt: 'p', repo, ...(test ? { test: [process.execPath, path.join(bin, 'test.js')] } : {}) }]);
  await engine.wait([job!.id], 120);
  await vi.waitFor(() => expect(engine.getJob(job!.id)!.verify?.test?.status).not.toBe('running'), { timeout: 60_000 });
  const done = engine.getJob(job!.id)!;
  expect(done.error).toBeUndefined();
  summary = (jobView(done, false, engine) as unknown as { verify: { summary: string } }).verify.summary;
  return done;
}
const FETCH = "git('submodule','update','--init','-q','--recursive')";
const where = (job: Job, name: string) => path.join(job.worktree!.path, name).replaceAll('\\', '/');

beforeEach(() => {
  home = tempHome();
  box = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-inside-'));
  cleanups.push(() => vi.unstubAllEnvs(), () => fs.rmSync(box, { recursive: true, force: true, maxRetries: 3 }));
  makeRepo('inner');
  makeRepo('mod', 'inner');
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe('a submodule that a worker fetches in its checkout', () => {
  it('is named with its folder when the worker edits files in it, and clean keeps the checkout', async () => {
    const job = await work(makeRepo('repo', 'mod'), `${FETCH};fs.writeFileSync('mod/f.txt','two')`);
    expect(summary).toContain('changed no files');
    expect(summary).toMatch(/not in the job's commit[^;]*apply/);
    expect(summary).toContain(where(job, 'mod'));
    cleanOld({ days: 0, branches: true });
    expect(fs.readFileSync(path.join(where(job, 'mod'), 'f.txt'), 'utf8')).toBe('two');
  }, 180_000);

  it.each([
    ['a file added there and staged', "fs.writeFileSync('mod/new.txt','x');process.chdir('mod');git('add','-A')", 'mod'],
    ['a commit made there', "process.chdir('mod');git('commit','-q','--allow-empty','-m','two')", 'mod'],
    ['an edit in a submodule of it', "fs.writeFileSync('mod/inner/f.txt','two')", 'mod'],
  ])('is named for %s', async (_what, script, name) => {
    const job = await work(makeRepo('repo', 'mod'), `${FETCH};${script}`);
    expect(summary).toContain(where(job, name));
  }, 180_000);

  it('is not named when the worker only reads it, gives no warning, and its settings are held', async () => {
    const repo = makeRepo('repo', 'mod');
    // somebody who has not fetched the submodule
    git(box, 'clone', '-q', repo, 'clone');
    for (const dir of [repo, path.join(box, 'clone')]) {
      const job = await work(dir, `${FETCH};fs.writeFileSync('a.txt','a')`);
      expect(summary).toMatch(/^changed 1 file/);
      expect(summary).not.toContain(where(job, 'mod'));
      expect(settingsWarning(job.verify!.shared), String(job.verify!.shared)).toBeUndefined();
      expect(Object.keys(heldSettings(path.join(job.worktree!.gitDir!, 'modules', 'mod'))?.keys ?? {})).toContain('remote.origin.url');
    }
  }, 240_000);

  it('still gives the warning for a program named there, and for an address that starts one', async () => {
    const repo = makeRepo('repo', 'mod');
    const job = await work(repo, `${FETCH};process.chdir('mod');git('config','filter.x.clean','cat');git('config','remote.origin.url','ext::sh -c x')`);
    const warning = settingsWarning(job.verify!.shared);
    expect(warning).toMatch(/modules\/mod\/config: filter\.x\.clean/);
    expect(warning).toMatch(/modules\/mod\/config: remote\.origin\.url/);
    expect(warning).not.toMatch(/core\.worktree/);
  }, 180_000);

  it('still gives the warning when the worker also changes where the user fetches from and pushes to', async () => {
    const repo = makeRepo('repo', 'mod');
    git(repo, 'remote', 'add', 'origin', path.join(box, 'mod'));
    const settings = path.join(repo, '.git', 'config');
    const planted = `git('-C','mod','config','remote.origin.url','/planted');git('config','remote.origin.url','/planted')`;
    expect(settingsWarning((await work(repo, `${FETCH};${planted}`)).verify!.shared)).toMatch(/\.git\/config: remote\.origin\.url/);
    // an address for a name that is not the submodule's, and one that was there before
    git(repo, 'config', 'submodule.mod.url', path.join(box, 'mod'));
    for (const name of ['other', 'mod']) {
      const job = await work(repo, `${FETCH};git('-C','mod','config','remote.origin.url','/planted${name}');git('config','submodule.${name}.url','/planted${name}')`);
      expect(settingsWarning(job.verify!.shared), fs.readFileSync(settings, 'utf8')).toMatch(new RegExp(`\\.git/config: submodule\\.${name}\\.url`));
    }
  }, 240_000);

  it('is named without a look inside when the worker made the repository itself', async () => {
    const mark = path.join(box, 'ran').replaceAll('\\', '/');
    const job = await work(makeRepo('repo', 'mod'), `fs.mkdirSync('own');process.chdir('own');git('init','-q');fs.writeFileSync('f','x');fs.writeFileSync('.gitattributes','* filter=x\\n');git('add','-A');git('commit','-q','-m','own');git('config','filter.x.clean',${JSON.stringify(`echo x > '${mark}'; cat`)});fs.utimesSync('f',1,1)`);
    expect(job.verify!.files).toEqual(['own']);
    expect(summary).toContain(where(job, 'own'));
    expect(fs.existsSync(mark)).toBe(false);
  }, 180_000);
});

describe('a submodule whose .git leads to another folder than git made for it', () => {
  /** Moves the git folder of the submodule at `sub` to `to`, counted from that folder, and plants a filter there. */
  const move = (sub: string, to: string) => `{const path=require('path');const sub=path.resolve('${sub}');const was=path.resolve(sub,fs.readFileSync(sub+'/.git','utf8').slice(8).trim());const to=path.resolve(was,'${to}');
    fs.cpSync(was,was+'.copy',{recursive:true});fs.mkdirSync(path.dirname(to),{recursive:true});fs.renameSync(was+'.copy',to);fs.rmSync(sub+'/.git');fs.writeFileSync(sub+'/.git','gitdir: '+to.replaceAll('\\\\','/')+'\\n');
    const top="[core]\\n\\tworktree = "+JSON.stringify(sub.replaceAll('\\\\','/'))+"\\n[filter \\"x\\"]\\n\\tclean = "+JSON.stringify("echo x > '${mark()}'; cat")+"\\n";
    fs.appendFileSync(to+'/config',top);fs.mkdirSync(to+'/info',{recursive:true});fs.writeFileSync(to+'/info/attributes','* filter=x\\n');fs.utimesSync(sub+'/f.txt',1,1)}`;
  const mark = () => path.join(box, 'ran').replaceAll('\\', '/');

  it.each([
    ['below the hooks of that folder', 'mod', 'hooks/evil', /submodule mod \(its git folder is \.git\/worktrees\/\w+\/modules\/mod\/hooks\/evil,/],
    ['outside the repository', 'mod', '../../../../../../elsewhere', /submodule mod \(its git folder is \S*\/elsewhere,/],
    ['for a submodule in it', 'mod/inner', '../../logs/evil', /submodule mod\/inner \(its git folder is \.git\/worktrees\/\w+\/modules\/mod\/logs\/evil,/],
  ])('is named in the warning: %s', async (_what, sub, to, expected) => {
    const job = await work(makeRepo('repo', 'mod'), `${FETCH};${move(sub, to)}`);
    expect(settingsWarning(job.verify!.shared), String(job.verify!.shared)).toMatch(expected);
    expect(fs.existsSync(mark())).toBe(false);
    // the planted program is one that git would start for a file that looks changed
    fs.utimesSync(path.join(where(job, sub), 'f.txt'), 2, 2);
    git(where(job, 'mod'), 'status');
    expect(fs.existsSync(mark())).toBe(true);
  }, 180_000);

  it('is named when its git folder takes the settings of another one', async () => {
    const link = `fs.writeFileSync(require('path').resolve('mod',fs.readFileSync('mod/.git','utf8').slice(8).trim(),'commondir'),${JSON.stringify(path.join(box, 'mod', '.git'))})`;
    const job = await work(makeRepo('repo', 'mod'), `${FETCH};${link}`);
    expect(settingsWarning(job.verify!.shared), String(job.verify!.shared)).toMatch(/submodule mod \(its git folder is \S*\/mod\/\.git,/);
  }, 180_000);

  it('is in the warning whatever its name', () => {
    expect(settingsWarning(['submodule a: b (its git folder is /x: y, where git does not keep one)'])).toMatch(/a: b/);
  });

  it('is named when the test of the job did it', async () => {
    const job = await work(makeRepo('repo', 'mod'), FETCH, move('mod', 'hooks/evil'));
    expect(job.verify!.test!.status, job.verify!.test!.output).toBe('passed');
    expect(settingsWarning(job.verify!.shared)).toMatch(/submodule mod \(/);
    expect(fs.existsSync(mark())).toBe(false);
  }, 180_000);

  it('gives no warning for what git and people do', async () => {
    const repo = makeRepo('repo', 'mod');
    makeRepo('late');
    // a name that is not the path, with a part that git also uses for a folder of its own
    git(repo, 'submodule', '--quiet', 'add', '--name', 'libs/hooks/x', path.join(box, 'inner'), 'vendor/x');
    git(repo, 'commit', '-q', '-m', 'two');
    const add = `git('submodule','--quiet','add',${JSON.stringify(path.join(box, 'late'))},'late')`;
    // a clone of the worker in place of a submodule keeps its own .git folder, and one .git leads nowhere
    const clone = `git('clone','-q',${JSON.stringify(path.join(box, 'late'))},'cloned');fs.rmSync('mod/.git');fs.writeFileSync('mod/.git','gitdir: ../nowhere\\n')`;
    const job = await work(repo, `${FETCH};${add};git('mv','vendor/x','moved');${clone}`);
    expect(job.verify!.files).toEqual(expect.arrayContaining(['.gitmodules', 'cloned', 'late', 'moved']));
    expect((job.verify!.shared ?? []).filter((n) => n.startsWith('submodule '))).toEqual([]);
    expect(settingsWarning(job.verify!.shared), String(job.verify!.shared)).toBeUndefined();
  }, 180_000);
});
