import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

  it('finds a command with System32 where.exe, and only in full-path PATH folders', () => {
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
    // `where` answers with long folder names, while the temp folder may be a short name (C:\Users\RUNNER~1)
    expect(resolveCommand('omnitrix-fixture-tool')?.file.toLowerCase()).toBe(fs.realpathSync.native(tool).toLowerCase());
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

  it('skips a PATH folder without a drive, which Windows reads on whatever drive is current', () => {
    const driveless = temp('omnitrix-driveless-');
    const trusted = temp('omnitrix-trusted-');
    for (const d of [driveless, trusted]) fs.writeFileSync(path.join(d, 'git.exe'), '');
    process.env.PATH = [driveless.slice(2), trusted].join(path.delimiter);
    expect(gitProgram()).toBe(path.join(trusted, 'git.exe'));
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
    expect(loadConfig().accounts).toHaveLength(0);
    expect(childEnv({ ACME_BRIEFLY: 'value-123456' }, {})).toEqual({});
  });
});

describe('Qwen Code profile', () => {
  it('drops QWEN_HOME and QWEN_RUNTIME_DIR, which Qwen Code reads before the home folder', () => {
    const env = childEnv({ QWEN_HOME: '/me/.qwen', QWEN_RUNTIME_DIR: '/me/.qwen', PLAIN: 'kept' }, profileEnv(CLI_TOOLS.qwen!, '/profiles/qwen'));
    expect(env).toEqual({ PLAIN: 'kept', HOME: '/profiles/qwen', USERPROFILE: '/profiles/qwen' });
  });
});
