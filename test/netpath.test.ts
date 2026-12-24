import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanOld } from '../src/clean.js';
import { Engine } from '../src/engine.js';
import { openJobs } from '../src/handover.js';
import { gitSync } from '../src/programs.js';
import { files, networkPath, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

// Making a link needs a privilege most Windows users do not have, so the links are described to lstat and readlink.
function links(table: Record<string, string>, watch = true): { opened: string[] } {
  const opened: string[] = [];
  const key = (p: fs.PathLike) => path.resolve(String(p)).toLowerCase();
  const known = Object.fromEntries(Object.entries(table).map(([k, v]) => [key(k), v]));
  vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike) => ({ isSymbolicLink: () => key(p) in known })) as typeof fs.lstatSync);
  vi.spyOn(fs, 'readlinkSync').mockImplementation(((p: fs.PathLike) => {
    if (!(key(p) in known)) throw Object.assign(new Error('not a link'), { code: 'EINVAL' });
    return known[key(p)];
  }) as typeof fs.readlinkSync);
  // anything that follows a link to its end would open the share
  if (!watch) return { opened };
  for (const name of ['statSync', 'existsSync', 'openSync', 'readFileSync'] as const) {
    vi.spyOn(fs, name).mockImplementation(((p: fs.PathLike) => {
      opened.push(String(p));
      throw new Error('opened');
    }) as never);
  }
  vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike) => {
    opened.push(String(p));
    throw new Error('opened');
  }) as never);
  return { opened };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.runIf(process.platform === 'win32')('a network path', () => {
  it('is seen in the text', () => {
    expect(networkPath(String.raw`\\server\share\repo`)).toBe(true);
    expect(networkPath('//server/share/repo')).toBe(true);
  });

  it('is seen in a relative path when the current folder is on a share', () => {
    const seen = links({});
    vi.spyOn(process, 'cwd').mockReturnValue(String.raw`\\192.0.2.1\share\work`);
    expect(networkPath(String.raw`repo\notes.md`)).toBe(true);
    expect(networkPath(String.raw`C:\plain\folder`)).toBe(false);
    expect(seen.opened).toEqual([]);
  });

  it('is seen behind a link in a folder of the path, without the link being followed', () => {
    const seen = links({ [String.raw`C:\work\shared`]: String.raw`\\192.0.2.1\share` });
    expect(networkPath(String.raw`C:\work\shared\repo\notes.md`)).toBe(true);
    expect(networkPath(String.raw`C:\work\shared`)).toBe(true);
    expect(seen.opened).toEqual([]);
  });

  it('is seen at the end of a chain of links, relative ones included', () => {
    const seen = links({ [String.raw`C:\a\one`]: String.raw`..\b`, [String.raw`C:\b\two`]: String.raw`\\192.0.2.1\share` });
    expect(networkPath(String.raw`C:\a\one\two\file.txt`)).toBe(true);
    expect(seen.opened).toEqual([]);
  });

  it('is not claimed for a link to a folder on this computer', () => {
    links({ [String.raw`C:\a\one`]: String.raw`D:\projects` });
    expect(networkPath(String.raw`C:\a\one\repo`)).toBe(false);
    expect(networkPath(String.raw`C:\plain\folder`)).toBe(false);
  });

  // \??\GLOBALROOT\Device\Mup\host\share names a share without two slashes in front
  it('is assumed behind a link whose target is an NT path', () => {
    const seen = links({ [String.raw`C:\a\nt`]: String.raw`\??\GLOBALROOT\Device\Mup\192.0.2.1\share`, [String.raw`C:\a\dev`]: String.raw`\Device\Mup\192.0.2.1\share` });
    expect(networkPath(String.raw`C:\a\nt\x`)).toBe(true);
    expect(networkPath(String.raw`C:\a\dev\x`)).toBe(true);
    expect(seen.opened).toEqual([]);
  });

  it('is assumed behind a link that cannot be read, but not behind one that is gone', () => {
    links({ [String.raw`C:\a\locked`]: 'x' });
    const fails = (code: string) => vi.spyOn(fs, 'readlinkSync').mockImplementation((() => { throw Object.assign(new Error(code), { code }); }) as never);
    fails('EPERM');
    expect(networkPath(String.raw`C:\a\locked\x`)).toBe(true);
    fails('ENOENT');
    expect(networkPath(String.raw`C:\a\locked\x`)).toBe(false);
  });

  it('is assumed for a chain of links that never ends', () => {
    links({ [String.raw`C:\a\loop`]: String.raw`C:\a\loop` });
    expect(networkPath(String.raw`C:\a\loop\x`)).toBe(true);
  });
});

describe.runIf(process.platform === 'win32')('omnitrix never looks into a network folder', () => {
  // A job record names its repository; the record could have been written by an older version, or edited.
  it('when git would run there', () => {
    const r = gitSync(['status'], { cwd: String.raw`\\192.0.2.1\share\repo`, encoding: 'utf8' });
    expect(r.status).toBeNull();
    expect(r.stderr).toMatch(/network folder/);
    const seen = links({ [String.raw`C:\work\shared`]: String.raw`\\192.0.2.1\share` });
    const behind = gitSync(['status'], { cwd: String.raw`C:\work\shared\repo`, encoding: 'utf8' });
    expect(behind.status).toBeNull();
    expect(behind.stderr).toMatch(/network folder/);
    expect(seen.opened).toEqual([]);
  });

  it('when a hand-over lists the open jobs of a project', () => {
    const job = { id: 'jnet1', task: { title: 't', type: 'code', prompt: 'p', repo: String.raw`C:\work\shared\repo` }, status: 'running', createdAt: 0, updatedAt: 0, attempts: [] } as unknown as Job;
    const seen = links({ [String.raw`C:\work\shared`]: String.raw`\\192.0.2.1\share` });
    expect(openJobs([job], String.raw`C:\work`)).toEqual([]);
    expect(seen.opened).toEqual([]);
  });

  it('when clean removes an old job whose record names a network repository', () => {
    tempHome();
    const id = 'jnetclean1';
    const tree = path.join(files.worktrees(), id);
    fs.mkdirSync(tree, { recursive: true });
    const old = Date.now() - 30 * 24 * 3600_000;
    const repo = String.raw`\\192.0.2.1\share\repo`;
    writeJson(path.join(files.jobs(), `${id}.json`), { id, task: { title: 't', type: 'code', prompt: 'p', repo }, status: 'done', createdAt: old, updatedAt: old, attempts: [], worktree: { path: tree, branch: `omnitrix/${id}` } });
    const looked: string[] = [];
    const exists = fs.existsSync;
    vi.spyOn(fs, 'existsSync').mockImplementation((p: fs.PathLike) => {
      if (networkPath(String(p))) {
        looked.push(String(p));
        return false;
      }
      return exists(p);
    });
    expect(cleanOld({ days: 14, branches: true }).jobs).toBe(1);
    expect(looked).toEqual([]);
    expect(fs.existsSync(tree)).toBe(false);
  });

  it('when clean removes an old job whose record names a network checkout', () => {
    tempHome();
    const id = 'jnetclean2';
    const old = Date.now() - 30 * 24 * 3600_000;
    writeJson(path.join(files.jobs(), `${id}.json`), { id, task: { title: 't', type: 'code', prompt: 'p' }, status: 'done', createdAt: old, updatedAt: old, attempts: [], worktree: { path: String.raw`\\192.0.2.1\share\x`, branch: `omnitrix/${id}` } });
    const resolved: string[] = [];
    const real = fs.realpathSync.native;
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike) => {
      if (networkPath(String(p))) {
        resolved.push(String(p));
        throw new Error('opened');
      }
      return real(p);
    }) as never);
    expect(cleanOld({ days: 14 })).toMatchObject({ jobs: 1, trees: 0 });
    expect(resolved).toEqual([]);
  });

  it('when a task names a repository behind a link', () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    const engine = new Engine();
    // the engine reads its own files here, so only the links are described
    links({ [String.raw`C:\work\shared`]: String.raw`\\192.0.2.1\share` }, false);
    expect(() => engine.dispatch([{ title: 'net', type: 'review', prompt: 'p', repo: String.raw`C:\work\shared\repo` }])).toThrow(/network path/);
  });
});
