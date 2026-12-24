import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import { checkLockfiles, describeLock } from '../src/lockfile.js';
import { formatReport, buildReport } from '../src/report.js';
import { files, writeJson } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: { ...process.env }, encoding: 'utf8', timeout: 30_000 });
const git = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  expect(r.status, `git ${a.join(' ')}: ${r.stderr}`).toBe(0);
};
function repo(content: Record<string, string>): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-small-')));
  dirs.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(content)) fs.writeFileSync(path.join(dir, name), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}
const npm = (packages: Record<string, string>) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...Object.fromEntries(Object.entries(packages).map(([n, version]) => [`node_modules/${n}`, { version }])) } });

describe('a task forced to an account that does not exist', () => {
  it('says so in the preview and in the failed job, instead of asking to connect an account', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const engine = new Engine();
    for (const use of ['nosuch-account', 'nosuch-account/some-model']) {
      const task = { title: 't', type: 'bulk' as const, prompt: 'p', use };
      expect(engine.previewTask(task)).toEqual({ candidates: [], rejected: [{ accountId: 'nosuch-account', reason: 'no account has this id' }] });
      const [job] = engine.dispatch([task]);
      const [done] = await engine.wait([job!.id], 10);
      expect(done!.status).toBe('failed');
      expect(done!.error).toBe('no account can take this task. nosuch-account: no account has this id');
    }
    // an account that exists is not named that way
    expect(JSON.stringify(engine.previewTask({ title: 't', type: 'bulk', prompt: 'p', use: 'a' }))).not.toContain('no account has this id');
  }, 180_000);
});

describe('lockcheck on a lockfile that is missing', () => {
  it('refuses a name that is neither on disk nor in the revision', () => {
    const dir = repo({ 'package-lock.json': npm({ a: '1.0.0' }) });
    for (const name of ['yarn.lock', 'sub/package-lock.json']) {
      const r = run('lockcheck', name, '--repo', dir);
      expect(r.stderr, name).toContain(`there is no ${name} in ${dir}, on disk or in HEAD`);
      expect(r.stdout).toBe('');
      expect(r.status).toBe(1);
    }
  }, 180_000);

  it('says that a lockfile was deleted, whether or not its format can be read', () => {
    const dir = repo({ 'package-lock.json': npm({ a: '1.0.0', b: '2.0.0' }), 'yarn.lock': 'a@1:\n  version "1"\n', 'go.sum': '' });
    for (const f of ['package-lock.json', 'yarn.lock', 'go.sum']) fs.rmSync(path.join(dir, f));
    const results = checkLockfiles(dir);
    expect(results.map(describeLock)).toEqual([
      'go.sum was deleted',
      'package-lock.json was deleted; it listed 2 packages (a@1.0.0, b@2.0.0)',
      'yarn.lock was deleted',
    ]);
    expect(results.every((r) => r.deleted === true && r.additiveOnly !== true)).toBe(true);
    expect(run('lockcheck', 'go.sum', '--repo', dir).status).toBe(1);
  }, 180_000);

  it('names the added packages as well', () => {
    const dir = repo({ 'package-lock.json': npm({ a: '1.0.0', b: '2.0.0' }) });
    fs.writeFileSync(path.join(dir, 'package-lock.json'), npm({ a: '1.2.0', c: '1.0.0' }));
    const [changed] = checkLockfiles(dir);
    expect(describeLock(changed!)).toBe('package-lock.json: 1 added (c@1.0.0), 1 changed (a 1.0.0 -> 1.2.0), 1 removed (b@2.0.0)');
    expect(changed!.deleted).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'package-lock.json'), npm({ a: '1.0.0', b: '2.0.0', c: '1.0.0', d: '1.0.0', e: '1.0.0', f: '1.0.0' }));
    expect(describeLock(checkLockfiles(dir)[0]!)).toBe('package-lock.json: 4 added (c@1.0.0, d@1.0.0, e@1.0.0, ...), nothing changed or removed');
  }, 180_000);
});

describe('omnitrix clean --branches', () => {
  it('names each branch under its repository, those it deletes too', () => {
    tempHome();
    const old = Date.now() - 30 * 24 * 3600_000;
    const make = (jobs: Record<string, string>) => {
      const dir = repo({ 'a.txt': 'a' });
      for (const [id, status] of Object.entries(jobs)) {
        git(dir, 'checkout', '-q', '-b', `omnitrix/${id}`);
        // omnitrix commits the work of a finished job only
        if (status === 'done') {
          fs.writeFileSync(path.join(dir, `${id}.txt`), id);
          git(dir, 'add', '-A');
          git(dir, 'commit', '-q', '-m', id);
        }
        git(dir, 'checkout', '-q', 'main');
        writeJson(path.join(files.jobs(), `${id}.json`), { id, task: { title: id, type: 'code', prompt: 'p', repo: dir }, status, createdAt: old, updatedAt: old, attempts: [], worktree: { path: path.join(files.worktrees(), id), branch: `omnitrix/${id}` } });
      }
      return dir;
    };
    const one = make({ jfailed1: 'failed', jkept1: 'done', jkept2: 'done' });
    const two = make({ jfailed2: 'failed' });
    const lines = (...args: string[]) => run('clean', '--branches', ...args).stdout.split('\n');
    const dry = lines('--dry-run');
    expect(dry[1]).toBe('would delete 2 branches, would keep 2 that are not merged');
    const block = (dir: string, all: string[]) => all.slice(all.indexOf(`  ${dir}`) + 1, all.indexOf(`  ${dir}`) + 3);
    expect(dry).toContain(`  ${one}`);
    expect(block(one, dry)).toEqual(['    would delete omnitrix/jfailed1', '    would keep omnitrix/jkept1, omnitrix/jkept2']);
    expect(dry).toContain(`  ${two}`);
    expect(block(two, dry)[0]).toBe('    would delete omnitrix/jfailed2');
    expect(block(two, dry)[1]).not.toContain('would keep');
    const real = lines();
    expect(real[1]).toBe('deleted 2 branches, kept 2 that are not merged');
    expect(block(one, real)).toEqual(['    deleted omnitrix/jfailed1', '    kept omnitrix/jkept1, omnitrix/jkept2']);
    expect(real.join('\n')).toContain('git branch -D <name>');
  }, 180_000);
});

describe('a report over one day', () => {
  it('speaks of the last day, not of 1 days', () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    // no session files of the person who runs the tests
    const claude = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-claude-'));
    dirs.push(claude);
    vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
    fs.mkdirSync(path.join(claude, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(claude, 'projects', 'p', 's.jsonl'), '{}\n');
    for (const args of [['report'], ['usage'], ['overhead']]) {
      const one = run(...args, '--days', '1').stdout;
      expect(one, args[0]).toMatch(/last day\b/i);
      expect(one, args[0]).not.toMatch(/\b1 days/);
      expect(run(...args, '--days', '2').stdout, args[0]).toMatch(/last 2 days/i);
    }
    const job = { id: 'j1', status: 'done', task: { type: 'bulk' }, accountId: 'a', model: 'm', updatedAt: Date.now(), createdAt: Date.now(), attempts: [] };
    expect(formatReport(buildReport([job] as never, 0), 1)).toMatch(/^Last day: 1 job\b/);
  }, 180_000);
});
