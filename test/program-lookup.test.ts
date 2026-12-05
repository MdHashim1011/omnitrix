import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI_TOOLS, childEnv, profileEnv, resolveCommand } from '../src/drivers/cli.js';
import { gitState } from '../src/handover.js';
import { gitProgram, gitSync, systemProgram } from '../src/programs.js';
import { fingerprint } from '../src/team.js';
import { files, loadConfig, saveConfig } from '../src/store.js';
import { isGitRepo } from '../src/worktree.js';
import { account, tempHome, writeConfig } from './helpers.js';

const win = process.platform === 'win32';
const saved = { PATH: process.env.PATH, cwd: process.cwd(), noCwd: process.env.NoDefaultCurrentDirectoryInExePath };
const temps: string[] = [];
function temp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

beforeEach(() => {
  tempHome();
});
afterEach(() => {
  process.chdir(saved.cwd);
  process.env.PATH = saved.PATH;
  if (saved.noCwd === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath;
  else process.env.NoDefaultCurrentDirectoryInExePath = saved.noCwd;
  for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A folder that ships its own program: a copy of Node named `name`.exe, plus the script Node then runs. */
function plant(dir: string, name: string, script: string, marker: string): void {
  fs.copyFileSync(process.execPath, path.join(dir, `${name}.exe`));
  // Node takes its first argument as a script in the current folder, so `git rev-parse ...` runs ./rev-parse
  fs.writeFileSync(path.join(dir, script), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.stdout.write('true\\n');`);
}

describe.runIf(win)('programs planted in a repository on Windows', () => {
  it('a bare git started in a folder runs the git.exe in that folder; omnitrix runs the real git', () => {
    // Windows itself skips the current folder when this is set; a normal terminal does not set it
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    const plain = temp('omnitrix-planted-');
    const marker = path.join(temp('omnitrix-marker-'), 'planted');
    plant(plain, 'git', 'rev-parse', marker);

    // the risk itself: Node's own lookup starts the planted copy
    const bare = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: plain, encoding: 'utf8' });
    expect(bare.stdout.trim()).toBe('true');
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker);

    // the folder is not a repository, and the planted program never runs
    expect(isGitRepo(plain)).toBe(false);
    expect(gitSync(['--version'], { cwd: plain, encoding: 'utf8' }).stdout).toMatch(/^git version/);
    expect(fs.existsSync(marker)).toBe(false);

    // in a real repository the planted copy (Node, which takes -c as "check syntax") would hide the git state
    const repo = temp('omnitrix-planted-repo-');
    expect(gitSync(['init', '-q'], { cwd: repo }).status).toBe(0);
    plant(repo, 'git', 'rev-parse', marker);
    expect(gitState(repo)?.branch).toBeTruthy();
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('finds a command only in full-path PATH folders, and never runs a planted where.exe', () => {
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    const dir = temp('omnitrix-planted-');
    const marker = path.join(temp('omnitrix-marker-'), 'planted');
    plant(dir, 'where', 'omnitrix-fixture-tool', marker);
    // a relative PATH entry, as node_modules\.bin often is, resolves inside the repository
    fs.mkdirSync(path.join(dir, 'tools'));
    fs.writeFileSync(path.join(dir, 'tools', 'omnitrix-local-tool.exe'), '');
    const global = temp('omnitrix-global-');
    const tool = path.join(global, 'omnitrix-fixture-tool.exe');
    fs.writeFileSync(tool, '');
    process.chdir(dir);
    process.env.PATH = ['tools', global, saved.PATH].join(path.delimiter);
    // the temp folder may be a short name (C:\Users\RUNNER~1), so compare the real paths of both files
    const found = resolveCommand('omnitrix-fixture-tool')?.file;
    expect(found && fs.realpathSync.native(found).toLowerCase()).toBe(fs.realpathSync.native(tool).toLowerCase());
    expect(fs.existsSync(marker)).toBe(false);
    expect(resolveCommand('omnitrix-local-tool')).toBeUndefined();
  });

  it('finds a command in a PATH folder written with its Windows short name', () => {
    const global = temp('omnitrix-long-folder-name-');
    const tool = path.join(global, 'omnitrix-short-tool.exe');
    fs.writeFileSync(tool, '');
    // GitHub's Windows runners keep the temp folder under C:\Users\RUNNER~1; `where` answers with the long name
    const short = spawnSync(systemProgram('cmd'), ['/d', '/s', '/c', `"for %I in ("${global}") do @echo %~sI"`], { encoding: 'utf8', windowsVerbatimArguments: true }).stdout.trim();
    expect(short).toMatch(/~\d/);
    process.env.PATH = [short, saved.PATH].join(path.delimiter);
    expect(resolveCommand('omnitrix-short-tool')?.file.toLowerCase()).toMatch(/omnitrix-short-tool\.exe$/);
  });

  it('looks in the PATH folders itself instead of starting where.exe', () => {
    // where.exe took about 850 ms per lookup on one computer and blocked the server while it ran
    const savedRoot = process.env.SystemRoot;
    process.env.SystemRoot = temp('omnitrix-no-system-');
    try {
      const global = temp('omnitrix-own-lookup-');
      fs.writeFileSync(path.join(global, 'omnitrix-own-tool.exe'), '');
      process.env.PATH = [global, saved.PATH].join(path.delimiter);
      expect(resolveCommand('omnitrix-own-tool')?.file).toBe(path.join(global, 'omnitrix-own-tool.exe'));
    } finally {
      process.env.SystemRoot = savedRoot;
    }
  });

  it('keeps a command it found, and looks again once that file is gone or PATH changes', () => {
    const earlier = temp('omnitrix-keep-earlier-');
    const first = temp('omnitrix-keep-first-');
    const second = temp('omnitrix-keep-second-');
    fs.writeFileSync(path.join(first, 'omnitrix-keep-tool.exe'), '');
    fs.writeFileSync(path.join(second, 'omnitrix-keep-tool.exe'), '');
    process.env.PATH = [earlier, first, second, saved.PATH].join(path.delimiter);
    expect(resolveCommand('omnitrix-keep-tool')?.file).toBe(path.join(first, 'omnitrix-keep-tool.exe'));
    // kept: a copy that appears in an earlier folder afterwards is not looked for while the kept one is there
    fs.writeFileSync(path.join(earlier, 'omnitrix-keep-tool.exe'), '');
    expect(resolveCommand('omnitrix-keep-tool')?.file).toBe(path.join(first, 'omnitrix-keep-tool.exe'));
    fs.rmSync(path.join(first, 'omnitrix-keep-tool.exe'));
    expect(resolveCommand('omnitrix-keep-tool')?.file).toBe(path.join(earlier, 'omnitrix-keep-tool.exe'));
    // another PATH is another lookup
    process.env.PATH = [second, earlier, saved.PATH].join(path.delimiter);
    expect(resolveCommand('omnitrix-keep-tool')?.file).toBe(path.join(second, 'omnitrix-keep-tool.exe'));
    // a miss is not kept: a program installed afterwards is found at once
    expect(resolveCommand('omnitrix-later-tool')).toBeUndefined();
    fs.writeFileSync(path.join(second, 'omnitrix-later-tool.exe'), '');
    expect(resolveCommand('omnitrix-later-tool')?.file).toBe(path.join(second, 'omnitrix-later-tool.exe'));
  });

  it('prefers a program to a shim in an earlier folder, and the earlier folder among equals', () => {
    const first = temp('omnitrix-first-');
    const second = temp('omnitrix-second-');
    const third = temp('omnitrix-third-');
    fs.writeFileSync(path.join(first, 'omnitrix-pick-tool.cmd'), '@echo off\r\n');
    fs.writeFileSync(path.join(second, 'omnitrix-pick-tool.exe'), '');
    fs.writeFileSync(path.join(third, 'omnitrix-pick-tool.exe'), '');
    process.env.PATH = [first, second, third, saved.PATH].join(path.delimiter);
    expect(resolveCommand('omnitrix-pick-tool')?.file).toBe(path.join(second, 'omnitrix-pick-tool.exe'));
  });

  it('takes the extensions from PATHEXT, a name that has one as it is, and files only', () => {
    const savedExt = process.env.PATHEXT;
    try {
      const dir = temp('omnitrix-ext-');
      fs.writeFileSync(path.join(dir, 'omnitrix-ext-tool.cmd'), '@echo off\r\n');
      // a folder with a program's name is not a program
      fs.mkdirSync(path.join(dir, 'omnitrix-ext-tool.exe'));
      process.env.PATH = [dir, saved.PATH].join(path.delimiter);
      expect(resolveCommand('omnitrix-ext-tool')).toEqual({ file: path.join(dir, 'omnitrix-ext-tool.cmd'), prefix: [], shell: true });
      expect(resolveCommand('omnitrix-ext-tool.cmd')?.file).toBe(path.join(dir, 'omnitrix-ext-tool.cmd'));
      process.env.PATHEXT = '.EXE';
      expect(resolveCommand('omnitrix-ext-tool')).toBeUndefined();
      // a name with its own extension is tried as written, even one that PATHEXT does not list
      expect(resolveCommand('omnitrix-ext-tool.cmd')?.file).toBe(path.join(dir, 'omnitrix-ext-tool.cmd'));
      fs.writeFileSync(path.join(dir, 'omnitrix-dot-tool.12.exe'), '');
      expect(resolveCommand('omnitrix-dot-tool.12')?.file).toBe(path.join(dir, 'omnitrix-dot-tool.12.exe'));
      // an entry that is not a plain extension could point out of the folder
      const elsewhere = temp('omnitrix-elsewhere-');
      fs.writeFileSync(path.join(elsewhere, 'omnitrix-ext-tool.exe'), '');
      process.env.PATHEXT = `.CMD\\..\\..\\${path.basename(elsewhere)}\\omnitrix-ext-tool.exe;.EXE`;
      expect(resolveCommand('omnitrix-ext-tool')).toBeUndefined();
      // a path or a pattern is not a name
      for (const bad of [`..\\${path.basename(elsewhere)}\\omnitrix-ext-tool`, 'omnitrix-ext-*', 'C:omnitrix-ext-tool']) expect(resolveCommand(bad)).toBeUndefined();
      // with PATHEXT unset, Windows' own default list applies
      delete process.env.PATHEXT;
      expect(resolveCommand('omnitrix-ext-tool')?.file).toBe(path.join(dir, 'omnitrix-ext-tool.cmd'));
    } finally {
      if (savedExt === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = savedExt;
    }
  });

  it('finds an app execution alias, which cannot be opened for stat', () => {
    const apps = temp('omnitrix-windowsapps-');
    const alias = path.join(apps, 'omnitrix-alias-tool.exe');
    fs.writeFileSync(alias, '');
    // a folder with a program's name stays out even when it refuses access the same way
    fs.mkdirSync(path.join(apps, 'omnitrix-alias-dir.exe'));
    process.env.PATH = [apps, saved.PATH].join(path.delimiter);
    const real = fs.statSync;
    // a link whose target is gone fails with ENOENT, and is no program
    const gone = path.join(apps, 'omnitrix-gone-tool.exe');
    fs.writeFileSync(gone, '');
    const refused = (p: fs.PathLike) => String(p).startsWith(apps);
    const spy = vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => {
      if (String(p) === gone) throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      if (refused(p)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return real(p, o);
    }) as typeof fs.statSync);
    try {
      expect(resolveCommand('omnitrix-alias-tool')?.file).toBe(alias);
      expect(resolveCommand('omnitrix-alias-dir')).toBeUndefined();
      expect(resolveCommand('omnitrix-gone-tool')).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('skips a PATH folder without a drive, which Windows reads on whatever drive is current', () => {
    const driveless = temp('omnitrix-driveless-');
    const trusted = temp('omnitrix-trusted-');
    for (const d of [driveless, trusted]) fs.writeFileSync(path.join(d, 'git.exe'), '');
    process.env.PATH = [driveless.slice(2), trusted].join(path.delimiter);
    expect(gitProgram()).toBe(path.join(trusted, 'git.exe'));
  });
});

describe.skipIf(win)('agent programs on macOS and Linux', () => {
  /** An executable script named `name` in `dir`. */
  function tool(dir: string, name: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return file;
  }

  it('finds an agent program only in full-path PATH folders, never in the current folder', () => {
    const repo = temp('omnitrix-planted-repo-');
    fs.mkdirSync(path.join(repo, 'bin'));
    tool(repo, 'omnitrix-posix-tool');
    tool(path.join(repo, 'bin'), 'omnitrix-posix-tool');
    process.chdir(repo);
    // an empty entry and "." mean the current folder to a shell, and "bin" a folder inside it
    process.env.PATH = ['', '.', 'bin', saved.PATH].join(path.delimiter);
    expect(resolveCommand('omnitrix-posix-tool')).toBeUndefined();
    // the current folder named by its full path is skipped as well
    process.env.PATH = [repo, saved.PATH].join(path.delimiter);
    expect(resolveCommand('omnitrix-posix-tool')).toBeUndefined();

    const global = temp('omnitrix-global-');
    const real = tool(global, 'omnitrix-posix-tool');
    process.env.PATH = ['.', global, saved.PATH].join(path.delimiter);
    expect(resolveCommand('omnitrix-posix-tool')).toEqual({ file: real, prefix: [], shell: false });
  });

  it('never hands the program name to a shell', () => {
    const marker = path.join(temp('omnitrix-marker-'), 'ran');
    expect(resolveCommand(`omnitrix-none; touch ${marker}`)).toBeUndefined();
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('git lookup', () => {
  const exe = win ? 'git.exe' : 'git';
  function fakeGit(dir: string): string {
    const file = path.join(dir, exe);
    fs.writeFileSync(file, '', { mode: 0o755 });
    return file;
  }

  it('skips relative PATH entries and the current folder', () => {
    const here = temp('omnitrix-here-');
    const trusted = temp('omnitrix-trusted-');
    fakeGit(here);
    fs.mkdirSync(path.join(here, 'bin'));
    fakeGit(path.join(here, 'bin'));
    const real = fakeGit(trusted);
    process.chdir(here);
    // Windows allows a PATH folder in quotes
    process.env.PATH = ['.', 'bin', here, win ? `"${trusted}"` : trusted].join(path.delimiter);
    expect(gitProgram()).toBe(real);
  });

  it.runIf(!win)('searches the system folders when PATH is not set, as Node itself does', () => {
    delete process.env.PATH;
    expect(gitProgram()).toMatch(/^\/(usr\/)?bin\/git$/);
  });

  it('finds git installed after a miss, and moves on when the one it found is removed', () => {
    const first = temp('omnitrix-first-');
    const second = temp('omnitrix-second-');
    process.env.PATH = [first, second].join(path.delimiter);
    expect(gitProgram()).toBeUndefined();
    const later = fakeGit(second);
    expect(gitProgram()).toBe(later);
    const earlier = fakeGit(first);
    fs.rmSync(later);
    expect(gitProgram()).toBe(earlier);
  });

  it('fails like a missing program when no trusted folder has git', () => {
    const here = temp('omnitrix-here-');
    fakeGit(here);
    process.chdir(here);
    process.env.PATH = ['.', here].join(path.delimiter);
    expect(gitProgram()).toBeUndefined();
    const r = gitSync(['--version'], { encoding: 'utf8' });
    expect(r.status).toBeNull();
    expect((r.error as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect(r.stdout).toBe('');
    expect(isGitRepo(here)).toBe(false);
  });
});

describe('keys in variables with neutral names', () => {
  it('no worker sees a variable any account keeps its key in; the selected account gets its own key back', () => {
    const own = account({ id: 'acme', provider: 'gemini-cli', driver: 'cli', apiKey: 'env:ACME_LOGIN' });
    writeConfig([own, account({ id: 'other', apiKey: 'env:acme_station' })]);
    const parent = { PATH: '/bin', ACME_LOGIN: 'login-value-123456', ACME_STATION: 'station-value-123456', PLAIN: 'kept' };

    const other = childEnv(parent, profileEnv(CLI_TOOLS.codex!, '/profiles/codex'));
    expect(other.ACME_LOGIN).toBeUndefined();
    expect(other.ACME_STATION).toBeUndefined();
    expect(other.PLAIN).toBe('kept');

    process.env.ACME_LOGIN = parent.ACME_LOGIN;
    try {
      const self = childEnv(parent, CLI_TOOLS.gemini!.env!(own));
      expect(self.ACME_LOGIN).toBeUndefined();
      expect(self.GEMINI_API_KEY).toBe(parent.ACME_LOGIN);
    } finally {
      delete process.env.ACME_LOGIN;
    }
  });

  it('also drops the variable a joined team account names in keyEnv', () => {
    const dir = temp('omnitrix-team-');
    const file = path.join(dir, 'omnitrix.team.json');
    const text = JSON.stringify({ version: 1, name: 'Acme', accounts: [{ id: 'acme-api', provider: 'custom-openai', keyEnv: 'ACME_SHARED', baseUrl: 'https://placeholder.invalid/v1', models: ['m'] }], prices: { m: { input: 1, output: 1 } } });
    fs.writeFileSync(file, text);
    const cfg = loadConfig();
    cfg.settings.team = { file, user: 'dev@acme.com', sha256: fingerprint(text) };
    saveConfig(cfg);
    expect(loadConfig().accounts.map((a) => a.id)).toContain('acme-api');
    expect(childEnv({ ACME_SHARED: 'team-value-123456', PLAIN: 'kept' }, {})).toEqual({ PLAIN: 'kept' });
  });

  it('drops a team account variable even when a personal account uses the same id', () => {
    const dir = temp('omnitrix-team-');
    const file = path.join(dir, 'omnitrix.team.json');
    const text = JSON.stringify({ version: 1, name: 'Acme', accounts: [{ id: 'acme-api', provider: 'custom-openai', keyEnv: 'ACME_HIDDEN', baseUrl: 'https://placeholder.invalid/v1', models: ['m'] }], prices: { m: { input: 1, output: 1 } } });
    fs.writeFileSync(file, text);
    writeConfig([account({ id: 'acme-api', apiKey: 'secret' })], { team: { file, user: 'dev@acme.com', sha256: fingerprint(text) } });
    expect(loadConfig().accounts.filter((a) => a.id === 'acme-api')).toHaveLength(1);
    expect(childEnv({ ACME_HIDDEN: 'team-value-123456', PLAIN: 'kept' }, {})).toEqual({ PLAIN: 'kept' });
  });

  it('keeps dropping a name after the config file becomes unreadable', () => {
    writeConfig([account({ id: 'brief', apiKey: 'env:ACME_BRIEFLY' })]);
    expect(childEnv({ ACME_BRIEFLY: 'value-123456' }, {})).toEqual({});
    fs.writeFileSync(files.config(), '{ not json');
    expect(() => loadConfig()).toThrow(/not valid JSON/);
    expect(childEnv({ ACME_BRIEFLY: 'value-123456' }, {})).toEqual({});
  });
});

describe('Qwen Code profile', () => {
  it('drops QWEN_HOME and QWEN_RUNTIME_DIR, which Qwen Code reads before the home folder', () => {
    const env = childEnv({ QWEN_HOME: '/me/.qwen', QWEN_RUNTIME_DIR: '/me/.qwen', PLAIN: 'kept' }, profileEnv(CLI_TOOLS.qwen!, '/profiles/qwen'));
    expect(env).toMatchObject({ PLAIN: 'kept', HOME: '/profiles/qwen', USERPROFILE: '/profiles/qwen' });
    expect(env.QWEN_HOME).toBeUndefined();
    expect(env.QWEN_RUNTIME_DIR).toBeUndefined();
  });
});
