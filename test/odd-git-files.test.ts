import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isGitFolder, NOT_READ, sharedFolder } from '../src/git-guard.js';
import { gitSettings, settingsChanges } from '../src/git-settings.js';
import { settingsFiles } from '../src/git-watch.js';
import { oddFile } from '../src/plain-file.js';
import { createWorktree, finishWorktree, movedGitFolders, workInside } from '../src/worktree.js';
import { tempHome } from './helpers.js';

// A worker can put a pipe, a very large file or the name of a network folder where git keeps its own small files. A read
// of the first would hold up the whole server, and Windows logs in to the computer that the last one names.

// stands for a network folder: no real name of one is in these tests
const links = vi.hoisted(() => new Set<string>());
vi.mock('../src/netpath.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/netpath.js')>();
  return { networkPath: (p: string) => /far-away|far-link/.test(p) || links.has(p) || real.networkPath(p) };
});

let home = '';
let box = '';
let repo = '';
const git = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
/** The parts that make git take a folder for a git folder. */
function gitFolder(dir: string): string {
  for (const name of ['objects', 'refs']) fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n');
  return dir;
}
/** A folder in the box whose .git file names another one. */
function named(name: string, to: string): string {
  const dir = path.join(box, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${to}\n`);
  return dir;
}
/** A checkout of a job in a repository with a submodule "mod" that was not fetched. */
function checkout(id: string) {
  const wt = createWorktree(repo, id);
  fs.mkdirSync(path.join(wt.path, 'mod'), { recursive: true });
  return wt;
}

beforeEach(() => {
  home = tempHome();
  box = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-odd-')));
  repo = path.join(box, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Owner');
  git(repo, 'config', 'user.email', 'owner@example.com');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${git(repo, 'rev-parse', 'HEAD')},mod`);
  git(repo, 'commit', '-q', '-m', 'two');
});
afterEach(() => {
  vi.restoreAllMocks();
  links.clear();
  fs.rmSync(box, { recursive: true, force: true, maxRetries: 3 });
});

it('reads no more than the start of a very large file, and takes it as git does', () => {
  const full = 5 * 1024 * 1024;
  const real = gitFolder(path.join(box, 'real'));
  const linked = gitFolder(path.join(box, 'linked'));
  fs.writeFileSync(path.join(linked, 'commondir'), '../real'.padEnd(full, '\n'));
  fs.writeFileSync(path.join(linked, 'HEAD'), 'ref: refs/heads/main'.padEnd(full, '\n'));
  const dir = named('dir', '../linked');
  fs.appendFileSync(path.join(dir, '.git'), '\n'.repeat(full));
  const whole = vi.spyOn(fs, 'readFileSync');
  const parts = vi.spyOn(fs, 'readSync');
  expect(isGitFolder(linked)).toBe(true);
  expect(sharedFolder(dir)).toBe(real);
  expect(movedGitFolders(box, path.join(repo, '.git', 'worktrees', 'x'), ['dir']).join()).toMatch(/submodule dir \(its git folder is .*real,/);
  expect(whole.mock.calls.map(([f]) => String(f)).filter((f) => f.startsWith(box))).toEqual([]);
  // seven reads of at most 1 MiB
  expect(parts.mock.results.reduce((n, r) => n + (r.value as number), 0)).toBeLessThanOrEqual(8 * 1024 * 1024);
});

describe('something that is no ordinary file', () => {
  /** Makes a file look like a pipe, on every system. */
  function pipeAt(...files: string[]) {
    const real = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((file: string, ...rest: never[]) => {
      const s = real(file, ...rest);
      return files.includes(String(file)) ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false }) : s;
    }) as never);
    const opened: string[] = [];
    for (const name of ['openSync', 'readFileSync'] as const) {
      const was = fs[name] as (...a: unknown[]) => unknown;
      vi.spyOn(fs, name).mockImplementation(((file: unknown, ...rest: unknown[]) => {
        if (files.includes(String(file))) opened.push(String(file));
        return was(file, ...rest);
      }) as never);
    }
    return opened;
  }

  it('is not opened in place of .git, HEAD or commondir, and no git starts there', () => {
    const a = named('a', '../g');
    const b = named('b', '../h');
    const c = named('c', '../i');
    const [head, link] = [path.join(gitFolder(path.join(box, 'h')), 'HEAD'), path.join(gitFolder(path.join(box, 'i')), 'commondir')];
    fs.writeFileSync(link, '../h');
    const opened = pipeAt(path.join(a, '.git'), head, link);
    for (const dir of [a, b, c]) expect(() => sharedFolder(dir), dir).toThrow(/not an ordinary file/);
    // its settings are looked at all the same
    expect(isGitFolder(path.dirname(head))).toBe(true);
    expect(isGitFolder(path.dirname(link))).toBe(true);
    expect(workInside(box, path.join(repo, '.git'), ['a', 'b', 'c'])).toHaveLength(3);
    // the .git of the first names no folder
    expect(movedGitFolders(box, path.join(repo, '.git', 'worktrees', 'x'), ['a', 'b', 'c'])).toHaveLength(2);
    expect(opened).toEqual([]);
  });

  it('is not opened in place of a settings file, which then counts as one that could not be read', () => {
    const config = path.join(repo, '.git', 'config');
    const opened = pipeAt(config);
    expect([...settingsFiles(path.join(repo, '.git')).keys()]).toContain(NOT_READ);
    expect(opened).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('holds up nothing when it is a real pipe', () => {
    const pipe = (...parts: string[]) => {
      const file = path.join(...parts);
      fs.rmSync(file, { force: true });
      expect(spawnSync('mkfifo', [file]).status).toBe(0);
    };
    pipe(named('a', '../g'), '.git');
    named('b', '../h');
    pipe(gitFolder(path.join(box, 'h')), 'HEAD');
    named('c', '../i');
    pipe(gitFolder(path.join(box, 'i')), 'commondir');
    const wt = checkout('jodd1');
    fs.writeFileSync(path.join(wt.path, 'mod', '.git'), `gitdir: ${path.join(box, 'h')}\n`);
    fs.writeFileSync(path.join(wt.path, 'new.txt'), 'x');
    pipe(repo, '.git', 'hooks', 'post-merge');
    // in a process of its own, which ends when it waits: a test cannot stop a read in its own process
    const url = (name: string) => JSON.stringify(pathToFileURL(path.resolve('dist', `${name}.js`)).href);
    const script = `const g = await import(${url('git-guard')}), w = await import(${url('worktree')}), s = await import(${url('git-settings')}), t = await import(${url('git-watch')});
      const box = ${JSON.stringify(box)}, wt = ${JSON.stringify(wt)}, said = [];
      for (const name of ['a', 'b', 'c']) try { g.sharedFolder(box + '/' + name); said.push('opened'); } catch { said.push('refused'); }
      said.push(g.isGitFolder(box + '/h'), g.isGitFolder(box + '/i'), w.workInside(box, wt.gitDir, ['a', 'b', 'c']).length, w.movedGitFolders(box, wt.gitDir, ['a', 'b', 'c']).length);
      s.gitSettings(wt.gitDir);
      const fin = w.finishWorktree(wt.path, 'the job', wt.gitDir, wt);
      said.push(fin.changed, fin.links);
      (await import('node:fs')).rmSync(wt.root + '/.git/config');
      (await import('node:child_process')).spawnSync('mkfifo', [wt.root + '/.git/config']);
      said.push(t.settingsFiles(wt.root + '/.git').has(g.NOT_READ));
      console.log(JSON.stringify(said));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, OMNITRIX_HOME: home }, encoding: 'utf8', timeout: 40_000, killSignal: 'SIGKILL' });
    expect(r.error, r.stderr).toBeUndefined();
    expect(JSON.parse(r.stdout || 'null'), r.stderr).toEqual(['refused', 'refused', 'refused', true, true, 3, 2, true, ['mod'], true]);
  }, 120_000);
});

describe('a network folder', () => {
  /** Notes every call that would reach it. A look at a link itself does not. */
  function reached(): string[] {
    const calls: string[] = [];
    for (const name of ['statSync', 'lstatSync', 'readFileSync', 'openSync', 'readdirSync', 'existsSync', 'accessSync', 'readlinkSync'] as const) {
      const was = fs[name] as (...a: unknown[]) => unknown;
      vi.spyOn(fs, name).mockImplementation(((file: unknown, ...rest: unknown[]) => {
        if (/far-away/.test(String(file)) || ((/far-link/.test(String(file)) || links.has(String(file))) && !['lstatSync', 'readlinkSync'].includes(name))) calls.push(`${name} ${String(file)}`);
        return was(file, ...rest);
      }) as never);
    }
    const native = fs.realpathSync.native;
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((file: string) => {
      if (/far-away|far-link/.test(file)) calls.push(`realpath ${file}`);
      return native(file);
    }) as never);
    return calls;
  }

  it('is not looked at when a .git file, a commondir or a link names it', () => {
    const far = path.join(box, 'far-away', 'x');
    const a = named('a', far);
    const linked = gitFolder(path.join(box, 'linked'));
    fs.writeFileSync(path.join(linked, 'commondir'), far);
    const b = named('b', '../linked');
    fs.symlinkSync(gitFolder(path.join(box, 'near')), path.join(box, 'far-link'), 'junction');
    const c = path.join(box, 'c');
    fs.mkdirSync(c);
    fs.symlinkSync(path.join(box, 'near'), path.join(c, '.git'), 'junction');
    links.add(path.join(c, '.git'));
    const calls = reached();
    expect(oddFile(path.join(box, 'far-link'))).toBe(true);
    expect(() => sharedFolder(c)).toThrow(/not an ordinary file/);
    for (const dir of [a, b, path.join(box, 'far-link')]) expect(() => sharedFolder(dir), dir).toThrow(/network/);
    expect(() => sharedFolder(box, far)).toThrow(/network/);
    expect(isGitFolder(linked)).toBe(true);
    // the link is among the changed files as any other
    expect(workInside(box, path.join(repo, '.git'), ['a', 'b', 'far-link']).map((f) => path.basename(f))).toEqual(['a', 'b']);
    expect(calls).toEqual([]);
  });

  it('is not looked at when the settings of a submodule name it as the place of its files, which the warning says', () => {
    const wt = checkout('jodd2');
    const before = gitSettings(wt.gitDir);
    const module = gitFolder(path.join(wt.gitDir, 'modules', 'mod'));
    fs.writeFileSync(path.join(module, 'config'), `[core]\n\tworktree = ${path.join(box, 'far-away').replaceAll('\\', '/')}\n`);
    const calls = reached();
    expect(settingsChanges(before).join()).toMatch(/modules\/mod\/config: core\.worktree/);
    expect(calls).toEqual([]);
    // also when the checkout itself is said to be there
    vi.restoreAllMocks();
    fs.writeFileSync(path.join(module, 'config'), `[core]\n\tworktree = ${path.join(wt.path, 'mod').replaceAll('\\', '/')}\n`);
    fs.writeFileSync(path.join(wt.gitDir, 'gitdir'), `${path.join(box, 'far-away', '.git')}\n`);
    const again = reached();
    expect(settingsChanges(before).join()).toMatch(/modules\/mod\/config: core\.worktree/);
    expect(again).toEqual([]);
  });

  it('is not where git looks for the commit of a submodule', () => {
    const wt = checkout('jodd3');
    fs.writeFileSync(path.join(wt.path, 'mod', '.git'), `gitdir: ${path.join(box, 'far-away', 'x')}\n`);
    fs.writeFileSync(path.join(wt.path, 'new.txt'), 'x');
    const calls = reached();
    const fin = finishWorktree(wt.path, 'the job', wt.gitDir, wt);
    expect(fin).toMatchObject({ changed: true, links: ['mod'], made: { files: ['new.txt'] } });
    expect(calls).toEqual([]);
    vi.restoreAllMocks();
    // the mark with which git passes over it, here and in every later look at the checkout
    expect(git(wt.path, 'ls-files', '-v', 'mod')).toBe('S mod');
  });
});
