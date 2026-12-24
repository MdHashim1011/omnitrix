import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyJobs, describeApply } from '../src/apply.js';
import { files } from '../src/store.js';
import type { Job } from '../src/types.js';
import { commitOnBranch, preparedRepo } from './git-repo.js';
import { tempHome } from './helpers.js';

// What a job must not be able to do through `omnitrix apply`, and what a write that fails must leave behind.

// set by a test: takes the place of a git command; undefined lets git run
let instead: ((args: string[]) => object | undefined) | undefined;
vi.mock('../src/programs.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/programs.js')>();
  return { ...real, gitSync: (args: string[], options?: object) => instead?.(args) ?? (real.gitSync as (a: string[], o?: object) => unknown)(args, options) };
});

const cleanups: (() => unknown)[] = [];
let dir = '';
let base = '';
let firstCommit = '';
const newRepo = preparedRepo({ 'a.txt': 'a.txt\n', 'b.txt': 'b.txt\n', 'folder/c.txt': 'folder/c.txt\n' }, { branch: 'main', autocrlf: false });
const git = (args: string[], o: { input?: string } = {}) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', ...args], { cwd: dir, encoding: 'utf8', input: o.input });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const at = (file: string) => path.join(dir, file);
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  fs.writeFileSync(at(file), text);
};
const read = (file: string) => fs.readFileSync(at(file), 'utf8');
beforeEach(() => {
  tempHome();
  dir = newRepo('omnitrix guards & co-');
  const made = dir;
  cleanups.push(() => fs.rmSync(made, { recursive: true, force: true, maxRetries: 5 }));
  // the same in every copy
  base = firstCommit ||= git(['rev-parse', 'HEAD']);
});
afterEach(async () => {
  instead = undefined;
  while (cleanups.length) await cleanups.pop()!();
});

/** A finished job with these changes, made inside git alone, because Windows cannot write some of the names. */
function job(id: string, changes: Record<string, string | null>): Job {
  const tip = commitOnBranch(dir, id, changes, base);
  return {
    id, status: 'done', createdAt: 1, updatedAt: 1, attempts: [], task: { title: id, type: 'code', prompt: 'x', repo: dir },
    worktree: { path: path.join(files.worktrees(), id), branch: `omnitrix/${id}` },
    verify: { files: Object.keys(changes), commit: tip, test: { command: 'npm test', status: 'passed' } },
  } as unknown as Job;
}
const fine = () => ({ branchMoved: false, uncommitted: [] as string[] });
/** Every file in the checkout with its text, and what git says about it. */
const state = () => {
  const all: Record<string, string> = {};
  const walk = (folder: string) => {
    for (const e of fs.readdirSync(at(folder), { withFileTypes: true })) {
      const name = folder ? `${folder}/${e.name}` : e.name;
      if (name === '.git') continue;
      if (e.isDirectory()) all[`${name}/`] = '';
      if (e.isDirectory()) walk(name);
      else all[name] = e.isFile() ? read(name) : 'link';
    }
  };
  walk('');
  // one call of git for the status and the commit of HEAD
  return { all, status: git(['status', '--porcelain=v2', '--branch', '--ignored']) };
};
function refused(jobs: Job[], why: RegExp) {
  const before = state();
  const out = applyJobs(jobs, fine);
  expect(describeApply(out)).toMatch(why);
  expect(out.status).toBe('not_possible');
  expect(state()).toEqual(before);
  // no copy of the index stays behind
  expect(fs.readdirSync(path.join(dir, '.git')).filter((f) => f.startsWith('index.omnitrix'))).toEqual([]);
}
const ACTS = /acts on by itself/;

describe('omnitrix apply refuses names that Windows reads as another name', () => {
  it.each(['CLAUDE~1/settings.json', 'sub/GITATT~1', 'MCP~1.JSO', 'CLAU1A~1/x', 'git~1/hooks/x', 'a~1.txt'])('%s, and says why', (name) => refused([job('jaaaa1', { [name]: '{}\n' })], /short name of another file/));

  it.each([
    '.claude./settings.json', '.Claude /settings.json', '.mcp.json::$DATA', '.gitattributes. .', '.claude::$INDEX_ALLOCATION/settings.json', '.cl\u200caude/settings.json',
    '.agents/hooks.json', '_Agent/MCP_config.json', 'sub/.agents/plugins/x/plugin.json',
  ])('%s', (name) => refused([job('jaaaa1', { [name]: '{}\n' })], ACTS));

  it('and takes names that only look a little like them', () => {
    expect(applyJobs([job('jaaaa1', { 'notes~old.txt': 'x\n', 'claude/settings.json': 'x\n', 'a.mcp.json': 'x\n', '_agents/plugin.py': 'x\n', '.agents/skills/one/SKILL.md': 'x\n' })], fine).status).toBe('applied');
  });
});

describe('omnitrix apply refuses git hooks', () => {
  it('in a folder of the repository that core.hooksPath names', () => {
    git(['config', 'core.hooksPath', 'tools/hooks']);
    refused([job('jaaaa1', { 'tools/hooks/pre-commit': 'x\n' })], ACTS);
    git(['config', 'core.hooksPath', at('tools/hooks')]);
    refused([job('jaaaa2', { 'tools/hooks/pre-commit': 'x\n' })], ACTS);
    expect(applyJobs([job('jaaaa3', { 'tools/other.txt': 'x\n' })], fine).status).toBe('applied');
  });

  it.each(['.pre-commit-config.yaml', 'lefthook.yml', '.lefthook.toml', 'lefthook-local.json', '.cursor/rules/x.mdc'])('and other files that act at the next commit or in an agent: %s', (name) => refused([job('jaaaa1', { [name]: 'x\n' })], ACTS));

  it('but only names files that ordinary work changes', () => {
    const named = ['.devcontainer/x.json', '.envrc', '.github/workflows/ci.yml', '.npmrc', '.vscode/tasks.json', 'AGENTS.md', 'GEMINI.md', 'package.json', 'sub/CLAUDE.md'];
    const text = describeApply(applyJobs([job('jaaaa1', Object.fromEntries([...named, '.github/other.md', 'plain.txt'].map((f) => [f, 'x\n'])))], fine));
    expect(text).toMatch(/^applied/);
    const note = text.split('\n').filter((l) => l.startsWith('note  read before'));
    expect(note).toHaveLength(1);
    for (const f of named) expect(note[0]).toContain(f);
    expect(note[0]).not.toMatch(/other\.md|plain/);
  });

  it('says nothing of the kind about other files', () =>
    expect(describeApply(applyJobs([job('jaaaa1', { 'plain.txt': 'x\n' })], fine))).not.toContain('read before'));

  it('in .husky, also when git is not set to use it', () => refused([job('jaaaa1', { 'web/.husky/pre-commit': 'x\n' })], ACTS));
});

describe('omnitrix apply puts back what a failed write changed', () => {
  const changes = { 'a.txt': 'A\n', 'b.txt': null, 'folder/c.txt': 'C\n', 'new/deep/d.txt': 'd\n', 'folder/e.txt': 'e\n' };
  const failed = { status: 128, stdout: '', stderr: "error: unable to unlink old 'folder/c.txt'" };
  /** git writes part of the change and then stops. */
  const half = (args: string[]) => {
    if (!args.includes('read-tree') || !args.includes('-u') || args.includes('--dry-run')) return undefined;
    write('a.txt', 'A\n');
    fs.rmSync(at('b.txt'));
    write('new/deep/d.txt', 'd\n');
    return failed;
  };

  it('and says that nothing was changed', () => {
    const one = job('jaaaa1', changes);
    instead = half;
    refused([one], /unable to unlink.*Nothing was changed/s);
  });

  it('and names each file that it could not put back', () => {
    const one = job('jaaaa1', changes);
    instead = (args) => (args.includes('checkout-index') ? { status: 1, stdout: '', stderr: 'no' } : half(args));
    const out = describeApply(applyJobs([one], fine));
    expect(out).toMatch(/could not be put back: a\.txt, b\.txt\./);
    expect(out).not.toMatch(/Nothing was changed|folder\/e\.txt|d\.txt/);
    expect(fs.existsSync(at('new'))).toBe(false);
  });

  it('and never says that nothing was changed when git could not restore, also for files whose changes git was told to ignore', () => {
    git(['update-index', '--assume-unchanged', 'a.txt', 'b.txt']);
    const one = job('jaaaa1', changes);
    instead = (args) => (args.includes('checkout-index') ? { status: 1, stdout: '', stderr: 'no' } : half(args));
    const out = describeApply(applyJobs([one], fine));
    expect(out).toMatch(/could not be put back: a\.txt, b\.txt/);
    expect(out).not.toContain('Nothing was changed');
  });

  it('and keeps a second call and every other git command out until it is done', () => {
    const one = job('jaaaa1', changes);
    const two = job('jaaaa2', { 'a.txt': 'other\n' });
    const tried: string[] = [];
    const other = () => {
      const was = instead;
      instead = undefined;
      tried.push(describeApply(applyJobs([two], fine)));
      const add = spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8' });
      tried.push(add.status === 0 ? 'git add went through' : 'git add refused');
      instead = was;
    };
    instead = (args) => {
      const r = half(args);
      // once in the middle of the write, and once in the middle of the restore
      if (r || args.includes('checkout-index')) other();
      return r;
    };
    refused([one], /Nothing was changed/);
    instead = undefined;
    const busy = expect.stringMatching(/another git command is at work.*Nothing was changed/);
    expect(tried).toEqual([busy, 'git add refused', busy, 'git add refused']);
    expect(fs.readdirSync(path.join(dir, '.git')).filter((f) => f.startsWith('index'))).toEqual(['index']);
    expect(applyJobs([one], fine).status).toBe('applied');
  });

  it('and puts everything back when the index cannot be replaced at the end', () => {
    const one = job('jaaaa1', changes);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('in use');
    });
    cleanups.push(() => rename.mockRestore());
    refused([one], /index of the repository could not be replaced.*was put back\. Nothing was changed/);
  });

  it('and touches nothing, nor the lock, when another git command has the index', () => {
    const one = job('jaaaa1', changes);
    write('.git/index.lock', 'theirs');
    refused([one], /another git command is at work/);
    expect(read('.git/index.lock')).toBe('theirs');
    fs.rmSync(at('.git/index.lock'));
  });

  it('and leaves nothing that git calls changed when the files had other line endings than git writes', () => {
    git(['config', 'core.autocrlf', 'true']);
    git(['update-index', '--refresh', '-q']);
    const one = job('jaaaa1', changes);
    expect(git(['status', '--porcelain'])).toBe('');
    instead = half;
    expect(describeApply(applyJobs([one], fine))).toMatch(/was put back\. Nothing was changed/);
    instead = undefined;
    expect(git(['status', '--porcelain'])).toBe('');
    expect(read('a.txt')).toBe('a.txt\r\n');
    expect(applyJobs([one], fine).status).toBe('applied');
  });

  describe('but leaves alone what the user saved meanwhile', () => {
    /** The user saves between the trial and the write; git itself then runs, unless the test stops it half way. */
    const saving = (save: () => void, then?: (args: string[]) => object | undefined) => (args: string[]) => {
      if (!args.includes('read-tree') || !args.includes('-u') || args.includes('--dry-run')) return undefined;
      const r = then?.(args);
      save();
      return r;
    };

    it('in a changed file, a new file and a file that the change deletes, when git refuses', () => {
      const one = job('jaaaa1', changes);
      const mine = { 'a.txt': 'my a\n', 'b.txt': 'my b\n', 'folder/e.txt': 'my e\n' };
      instead = saving(() => Object.entries(mine).forEach(([file, text]) => write(file, text)));
      const out = describeApply(applyJobs([one], fine));
      for (const [file, text] of Object.entries(mine)) expect(read(file)).toBe(text);
      expect(read('folder/c.txt')).toBe('folder/c.txt\n');
      expect(fs.existsSync(at('new'))).toBe(false);
      expect(out).toMatch(/left as they are[^:]*: a\.txt, b\.txt, folder\/e\.txt\./);
      expect(out).not.toMatch(/Nothing was changed|could not be put back/);
      expect(git(['diff', '--cached', '--name-only'])).toBe('');
      expect(fs.readdirSync(at('.git')).filter((f) => f.startsWith('index'))).toEqual(['index']);
    });

    it('when git stopped half way, and puts back the rest', () => {
      const one = job('jaaaa1', changes);
      instead = saving(() => {
        write('folder/c.txt', 'my c\n');
        write('new/deep/d.txt', 'my d\n');
      }, half);
      const out = describeApply(applyJobs([one], fine));
      expect([read('a.txt'), read('b.txt'), read('folder/c.txt'), read('new/deep/d.txt')]).toEqual(['a.txt\n', 'b.txt\n', 'my c\n', 'my d\n']);
      expect(out).toMatch(/left as they are[^:]*: folder\/c\.txt, new\/deep\/d\.txt\./);
    });

    it('right before a file is put back or removed', () => {
      const one = job('jaaaa1', changes);
      instead = (args) => {
        // the comparison with the change is made; the user saves right after it
        if (args.includes('checkout-index') || !args.includes('diff-files') || args.includes('--diff-filter=D') || read('a.txt') !== 'A\n') return half(args);
        const was = instead;
        instead = undefined;
        const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: fs.readdirSync(at('.git')).filter((f) => f.endsWith('.check')).map((f) => at(`.git/${f}`))[0] } });
        instead = was;
        write('a.txt', 'my own a\n');
        write('new/deep/d.txt', 'my own d\n');
        return r;
      };
      expect(describeApply(applyJobs([one], fine))).toMatch(/left as they are[^:]*: a\.txt, new\/deep\/d\.txt\./);
      expect([read('a.txt'), read('new/deep/d.txt'), read('b.txt')]).toEqual(['my own a\n', 'my own d\n', 'b.txt\n']);
    });

    it('in the place of a missing file, right before git writes it again', () => {
      const one = job('jaaaa1', changes);
      instead = (args) => {
        if (args.includes('checkout-index')) write('b.txt', 'my b\n');
        return half(args);
      };
      const out = describeApply(applyJobs([one], fine));
      expect(read('b.txt')).toBe('my b\n');
      expect(read('a.txt')).toBe('a.txt\n');
      expect(out).toMatch(/could not be put back: b\.txt\./);
    });

    it('also in a file whose changes git was told to ignore', () => {
      git(['update-index', '--assume-unchanged', 'a.txt']);
      const one = job('jaaaa1', changes);
      instead = saving(() => write('a.txt', 'my a\n'), half);
      expect(describeApply(applyJobs([one], fine))).toMatch(/left as they are[^:]*: a\.txt\./);
      expect(read('a.txt')).toBe('my a\n');
    });

    it('and removes nothing when git cannot compare the files with the change', () => {
      const one = job('jaaaa1', changes);
      let compared = 0;
      instead = (args) => (args.includes('--index-info') && ++compared === 1 ? { status: 128, stdout: '', stderr: 'no' } : saving(() => write('a.txt', 'my a\n'), half)(args));
      const out = describeApply(applyJobs([one], fine));
      expect(out).toMatch(/could not be put back: a\.txt, new\/deep\/d\.txt\. [^:]*$/);
      expect([read('a.txt'), read('b.txt'), read('new/deep/d.txt')]).toEqual(['my a\n', 'b.txt\n', 'd\n']);
    });
  });

  it('and knows its own files when git writes other line endings', () => {
    git(['config', 'core.autocrlf', 'true']);
    const one = job('jaaaa1', changes);
    instead = (args) => {
      const r = half(args);
      if (r) write('a.txt', 'A\r\n');
      if (r) write('new/deep/d.txt', 'd\r\n');
      return r;
    };
    expect(describeApply(applyJobs([one], fine))).toMatch(/was put back\. Nothing was changed/);
    expect(read('a.txt')).toBe('a.txt\r\n');
    expect(fs.existsSync(at('new'))).toBe(false);
  });

  it('and does not say that a file is back when a git filter hides that it holds the change', () => {
    write('.gitattributes', 'a.txt filter=once\n');
    // git reads a file again, through the filter, when it is as new as the index
    fs.utimesSync(at('a.txt'), 1e9, 1e9);
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'more']);
    base = git(['rev-parse', 'HEAD']);
    const one = job('jaaaa1', changes);
    // what is in the folder never gives the content that git holds
    git(['config', 'filter.once.clean', 'sed s/^/x/']);
    instead = half;
    const out = describeApply(applyJobs([one], fine));
    expect(read('a.txt')).toBe('A\n');
    expect(read('b.txt')).toBe('b.txt\n');
    expect(out).toContain('What else had been written was put back. Git finds neither');
    expect(out).toMatch(/left as they are: a\.txt\..* a git filter .* may still hold the change/);
    expect(out).not.toContain('Nothing was changed');
  });

  it('and puts back a file that the change turns into a folder', () => {
    const one = job('jaaaa1', { 'a.txt': null, 'a.txt/x.txt': 'x\n' });
    instead = (args) => {
      if (!args.includes('read-tree') || !args.includes('-u') || args.includes('--dry-run')) return undefined;
      fs.rmSync(at('a.txt'));
      write('a.txt/x.txt', 'x\n');
      return failed;
    };
    refused([one], /Nothing was changed/);
  });

  it('and names a file of the change that it could not take away', () => {
    const one = job('jaaaa1', changes);
    const real = fs.rmSync;
    instead = half;
    const rm = vi.spyOn(fs, 'rmSync').mockImplementation((file, o) => {
      if (/[\\/](a|d)\.txt$/.test(String(file))) throw new Error('in use');
      real(file, o);
    });
    cleanups.push(() => rm.mockRestore());
    const out = describeApply(applyJobs([one], fine));
    rm.mockRestore();
    expect(out).toMatch(/could not be put back: a\.txt, new\/deep\/d\.txt\./);
    expect(out).not.toContain('left as they are');
  });

  it('and says what to do about a lock that a stopped command left', () => {
    const one = job('jaaaa1', changes);
    write('.git/index.lock', '');
    const text = describeApply(applyJobs([one], fine));
    expect(text).toContain(path.join('.git', 'index.lock'));
    expect(text).toContain(path.basename(dir));
    expect(text).toMatch(/no git program is running.*delete.*half of a change/);
  });

  it('and removes the copies of the index that a killed call left, but no others', () => {
    const one = job('jaaaa1', changes);
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    const left = [gone, process.pid].flatMap((pid) => ['', '.lock', '.check', '.check.lock'].map((end) => `index.omnitrix-${pid}${end}`));
    // the parent of the test runs; the other names are not the command's own
    const stay = [`index.omnitrix-${process.ppid}`, `index.omnitrix-${gone}.txt`, 'index.omnitrix-old', `my-index.omnitrix-${gone}`];
    for (const name of [...left, ...stay]) write(`.git/${name}`, 'x');
    // while another command holds the index nothing is touched
    write('.git/index.lock', '');
    expect(applyJobs([one], fine).status).toBe('not_possible');
    expect(fs.readdirSync(at('.git'))).toEqual(expect.arrayContaining([...left, ...stay]));
    fs.rmSync(at('.git/index.lock'));
    expect(applyJobs([one], fine).status).toBe('applied');
    expect(fs.readdirSync(at('.git')).filter((f) => f.includes('omnitrix-')).sort()).toEqual([...stay].sort());
  });

  it('and says so when the index could not be copied', () => {
    const one = job('jaaaa1', changes);
    const copy = vi.spyOn(fs, 'copyFileSync').mockImplementation(() => {
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    });
    cleanups.push(() => copy.mockRestore());
    refused([one], /index of the repository could not be copied \(ENOSPC\).*Nothing was changed/);
    expect(fs.existsSync(at('.git/index.lock'))).toBe(false);
  });

  it('and never removes a folder that stands in the place of a new file', () => {
    const one = job('jaaaa1', changes);
    instead = (args) => {
      const r = half(args);
      if (r) write('folder/e.txt/x', 'x\n');
      return r;
    };
    expect(describeApply(applyJobs([one], fine))).toMatch(/left as they are[^:]*: folder\/e\.txt\./);
    expect(read('folder/e.txt/x')).toBe('x\n');
  });

  it('and names every file when git cannot say which ones differ', () => {
    const one = job('jaaaa1', changes);
    instead = (args) => (args.includes('diff-files') && !args.includes('--diff-filter=D') ? { status: 128, stdout: '', stderr: 'no' } : half(args));
    expect(describeApply(applyJobs([one], fine))).toMatch(/could not be put back: a\.txt, b\.txt, folder\/c\.txt, new\/deep\/d\.txt\./);
  });

  it('and names every old file when git cannot say at the end which ones differ', () => {
    const one = job('jaaaa1', changes);
    let compared = 0;
    instead = (args) => (args.includes('--index-info') && ++compared === 2 ? { status: 128, stdout: '', stderr: 'no' } : half(args));
    expect(describeApply(applyJobs([one], fine))).toMatch(/could not be put back: a\.txt, b\.txt, folder\/c\.txt\./);
    expect([read('a.txt'), read('b.txt'), fs.existsSync(at('new'))]).toEqual(['a.txt\n', 'b.txt\n', false]);
  });

  it('and keeps an empty folder that was there before', () => {
    fs.mkdirSync(at('new'));
    const one = job('jaaaa1', changes);
    instead = half;
    refused([one], /Nothing was changed/);
    expect(fs.existsSync(at('new'))).toBe(true);
  });

  it.skipIf(process.platform !== 'win32')('with a real file that another program holds open', async () => {
    const one = job('jaaaa1', { ...changes, 'b.txt': 'B\n' });
    const holder = spawn('powershell.exe', ['-NoProfile', '-Command', "$f=[IO.File]::Open($env:HELD,'Open','Read','Read'); 'held'; [Console]::In.ReadLine() | Out-Null; $f.Close()"], { env: { ...process.env, HELD: at('folder/c.txt') } });
    const ended = new Promise((resolve) => holder.on('close', resolve));
    cleanups.push(() => {
      holder.stdin.end('\n');
      return ended;
    });
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once('data', () => resolve());
      holder.on('close', () => reject(new Error('the file was never held')));
    });
    refused([one], /git could not put the changes into the checkout.*Nothing was changed/s);
  });
});

// Linux and macOS say ENOTDIR about a path below a file, which Windows calls missing, so this also makes Windows say it.
describe('omnitrix apply and a file that becomes a folder', () => {
  const isFile = (p: string) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
  beforeEach(() => {
    const real = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((p: string, o?: object) => {
      for (let up = path.dirname(String(p)); up !== path.dirname(up); up = path.dirname(up)) if (isFile(up)) throw Object.assign(new Error(`ENOTDIR: not a directory, lstat '${p}'`), { code: 'ENOTDIR' });
      return real(p, o);
    }) as never);
    cleanups.push(() => spy.mockRestore());
  });
  const changes = { 'a.txt': null, 'a.txt/x.txt': 'x\n', 'a.txt/deep/y.txt': 'y\n' };

  it('applies it', () => {
    expect(applyJobs([job('jaaaa1', changes)], fine)).toMatchObject({ status: 'applied', files: Object.keys(changes).sort() });
    expect(read('a.txt/deep/y.txt')).toBe('y\n');
  });

  it('puts the file back after a write that failed, and names no other file', () => {
    const one = job('jaaaa1', changes);
    instead = (args) => {
      if (!args.includes('read-tree') || !args.includes('-u') || args.includes('--dry-run')) return undefined;
      fs.rmSync(at('a.txt'));
      write('a.txt/x.txt', 'x\n');
      return { status: 128, stdout: '', stderr: 'no' };
    };
    refused([one], /put back\. Nothing was changed/);
  });
});

describe('omnitrix apply and letter case, where the disk ignores it', () => {
  beforeEach(() => git(['config', 'core.ignorecase', 'true']));

  it('refuses two new files whose names differ only in case', () =>
    refused([job('jaaaa1', { 'Notes.md': '1\n' }), job('jaaaa2', { 'notes.md': '2\n' })], /differ only in letter case.*Notes\.md/));
  it('refuses a new file in a folder whose name differs only in case', () =>
    refused([job('jaaaa1', { 'Folder/new.txt': '1\n' })], /differ only in letter case/));
  it('takes a new file where git already has two spellings of the folder, unless its own name clashes', () => {
    const blob = git(['hash-object', '-w', '--stdin'], { input: 'x\n' });
    git(['-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},Docs/one.md`, '--cacheinfo', `100644,${blob},docs/two.md`]);
    git(['commit', '-q', '-m', 'docs']);
    git(['checkout-index', '-a', '-f', '-u']);
    base = git(['rev-parse', 'HEAD']);
    expect(applyJobs([job('jaaaa1', { 'docs/new.md': 'n\n' })], fine)).toMatchObject({ status: 'applied', files: ['docs/new.md'] });
    refused([job('jaaaa2', { 'Docs/two.md': 'n\n' })], /differ only in letter case.*two\.md/);
  });

  it('refuses a change of case alone, and says what it is', () =>
    refused([job('jaaaa1', { 'a.txt': null, 'A.txt': 'a.txt\n' })], /changes only the letter case of A\.txt/));
  it('takes both names where case counts', () => {
    git(['config', 'core.ignorecase', 'false']);
    expect(applyJobs([job('jaaaa1', { 'Notes.md': '1\n' }), job('jaaaa2', { 'notes.md': '2\n' })], fine, true).status).toBe('would_apply');
  });
});

describe('omnitrix apply and what the user did in the folder', () => {
  it('refuses to bring back a tracked file that the user deleted', () => {
    fs.rmSync(at('a.txt'));
    refused([job('jaaaa1', { 'a.txt': 'A\n' })], /a\.txt.*deleted/);
  });

  it('refuses to turn a tracked folder into a file, and says so', () =>
    refused([job('jaaaa1', { 'folder/c.txt': null, folder: 'f\n' })], /folder is a folder now.*by hand/));

  it('takes a job that deletes the file that the user deleted too', () => {
    fs.rmSync(at('a.txt'));
    expect(applyJobs([job('jaaaa1', { 'a.txt': null, 'b.txt': 'B\n' })], fine).status).toBe('applied');
  });

  it('writes nothing through a link out of the repository', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-outside-'));
    cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.copyFileSync(at('folder/c.txt'), path.join(outside, 'c.txt'));
    fs.rmSync(at('folder'), { recursive: true });
    fs.symlinkSync(outside, at('folder'), 'junction');
    for (const [id, text] of [['jaaaa1', 'C\n'], ['jaaaa2', null]] as const) refused([job(id, { 'folder/c.txt': text })], /folder is a link/);
    expect(fs.readFileSync(path.join(outside, 'c.txt'), 'utf8')).toBe('folder/c.txt\n');
  });

  it('warns that undo is only for before any edit or new file', () => {
    expect(describeApply(applyJobs([job('jaaaa1', { 'a.txt': 'A\n' })], fine))).toContain('before you commit, edit or create any file');
  });
});
