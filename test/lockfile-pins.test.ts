import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkLockfiles, diffLock, MAX_LOCKFILE } from '../src/lockfile.js';
import { fileText } from '../src/worktree.js';
import { tempHome } from './helpers.js';

const npm = (packages: Record<string, unknown>, more: Record<string, unknown> = {}) => JSON.stringify({ lockfileVersion: 3, packages, ...more });

function repo(file: string, text: string): { dir: string; git: (...args: string[]) => string } {
  const dir = path.join(tempHome(), 'repo');
  fs.mkdirSync(dir);
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout.trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, file), text);
  git('add', '-A');
  git('commit', '-q', '-m', 'lock');
  return { dir, git };
}

// "1.0.0 to 2.0.0" was shown as "1 added, nothing changed or removed"
describe('an earlier lockfile that git cannot read', () => {
  const broken = () => {
    const r = repo('package-lock.json', npm({ 'node_modules/a': { version: '1.0.0' } }));
    const id = r.git('rev-parse', 'HEAD:package-lock.json');
    fs.rmSync(path.join(r.dir, '.git', 'objects', id.slice(0, 2), id.slice(2)), { force: true });
    fs.writeFileSync(path.join(r.dir, 'package-lock.json'), npm({ 'node_modules/a': { version: '2.0.0' } }));
    return r.dir;
  };

  it('is said by lockcheck, not taken for one that was not there', () => {
    const d = checkLockfiles(broken(), 'HEAD', ['package-lock.json'])[0]!;
    expect(d).toMatchObject({ unreadable: true, added: [] });
    expect(d.additiveOnly).toBeUndefined();
  });

  it('is said for a job, and a file that was not there is still told apart', () => {
    const dir = broken();
    expect(fileText(dir, 'HEAD', 'package-lock.json', undefined, MAX_LOCKFILE)).toBeNull();
    expect(fileText(dir, 'no-such-revision', 'package-lock.json', undefined, MAX_LOCKFILE)).toBeNull();
    expect(fileText(dir, 'HEAD', 'web/go.sum', undefined, MAX_LOCKFILE)).toBeUndefined();
  });

  it('is empty when the lockfile is new', () => {
    const { dir } = repo('a.txt', 'a');
    fs.writeFileSync(path.join(dir, 'go.sum'), 'example.com/m v1.0.0 h1:a=\n');
    expect(checkLockfiles(dir)).toMatchObject([{ added: ['example.com/m@v1.0.0'], additiveOnly: true }]);
  });
});

describe('an npm package that keeps its version', () => {
  const at = (...copies: Record<string, unknown>[]) => npm(Object.fromEntries(copies.map((c, i) => [`${i ? `node_modules/p${i}/` : ''}node_modules/lib`, { version: '1.0.0', ...c }])));
  const pinned = { resolved: 'https://registry.npmjs.org/lib-1.0.0.tgz', integrity: 'sha512-A' };
  const changed = (before: string, after: string) => diffLock('package-lock.json', before, after).changed;

  it('is reported when its hash is gone, because nothing then holds the contents in place', () => {
    expect(changed(at(pinned), at({ resolved: pinned.resolved }))).toEqual([{ name: 'lib', from: '1.0.0 with integrity sha512-A', to: '1.0.0 without integrity' }]);
    // in one of two copies too
    expect(changed(at(pinned, pinned), at(pinned, { resolved: pinned.resolved }))).toEqual([{ name: 'lib', from: '1.0.0 with integrity sha512-A', to: '1.0.0 with integrity none, sha512-A' }]);
  });

  it('is reported when a hash gives way to an address, or an address comes or goes without a hash', () => {
    const evil = { resolved: 'https://example.invalid/x.tgz' };
    expect(changed(at({ integrity: 'sha512-A' }), at(evil))).toEqual([{ name: 'lib', from: '1.0.0 without an address', to: '1.0.0 from https://example.invalid/x.tgz' }]);
    expect(changed(at({}), at(evil))).toHaveLength(1);
    expect(changed(at(evil), at({}))).toHaveLength(1);
  });

  it('is left alone when a hash is added or the package comes inside another', () => {
    expect(changed(at({ resolved: pinned.resolved }), at(pinned))).toEqual([]);
    expect(changed(at(pinned), at(pinned, { inBundle: true }))).toEqual([]);
  });

  it('shows the hash that differs before those that stay', () => {
    const many = ['A', 'B', 'C', 'D'].map((h) => ({ ...pinned, integrity: `sha512-${h}` }));
    expect(changed(at(...many), at(...many, { ...pinned, integrity: 'sha512-Z' }))[0]!.to).toBe('1.0.0 with integrity sha512-Z, sha512-A, sha512-B and 2 more');
  });
});

describe('an entry that does not say what it is', () => {
  it('is listed without a version, so that adding or moving it shows', () => {
    const plain = { 'node_modules/a': { version: '1.0.0' } };
    const added = npm({ ...plain, 'node_modules/evil': { resolved: 'https://example.invalid/evil.tgz' } });
    expect(diffLock('package-lock.json', npm(plain), added).added).toEqual(['evil@(no version)']);
    expect(diffLock('package-lock.json', added, added.replace('evil.tgz', 'other.tgz')).changed).toEqual([
      { name: 'evil', from: '(no version) from https://example.invalid/evil.tgz', to: '(no version) from https://example.invalid/other.tgz' },
    ]);
    // a folder inside node_modules that is not named like a package
    expect(diffLock('package-lock.json', npm(plain), npm({ ...plain, 'node_modules/a/': { version: '2.0.0' } })).added).toEqual(['node_modules/a/@2.0.0']);
    expect(diffLock('npm-shrinkwrap.json', JSON.stringify({ dependencies: {} }), JSON.stringify({ dependencies: { evil: {} } })).added).toEqual(['evil@(no version)']);
    expect(diffLock('Pipfile.lock', '{"default":{}}', '{"default":{"evil":{"index":"pypi"}}}').added).toEqual(['evil@(no version)']);
    expect(diffLock('uv.lock', '', '[[package]]\nname = "app"\n').added).toEqual(['app@(no version)']);
  });

  it('makes the lockfile unreadable when it has no name', () => {
    expect(diffLock('composer.lock', undefined, '{"packages":[{"version":"1.0"}]}').unreadable).toBe(true);
    expect(diffLock('Cargo.lock', undefined, '[[package]]\nversion = "1.0.0"\n').unreadable).toBe(true);
  });
});

// npm 6 reads only "dependencies", newer versions only "packages"
describe('an npm lockfile that lists its packages twice', () => {
  const git = 'git+ssh://git@example.com/x/g.git#0123';
  const packages = {
    'node_modules/a': { version: '1.0.0', resolved: 'https://registry.npmjs.org/a.tgz', integrity: 'sha512-A' },
    'node_modules/alias': { name: 'real', version: '3.0.0' },
    'node_modules/g': { version: '1.2.3', resolved: git },
    'node_modules/tar': { version: '1.0.0', resolved: 'file:tar.tgz', integrity: 'sha512-T' },
    'node_modules/local': { resolved: 'packages/local', link: true },
  };
  const dependencies = {
    a: { version: '1.0.0', resolved: 'https://registry.npmjs.org/a.tgz', integrity: 'sha512-A' },
    alias: { version: 'npm:real@3.0.0' }, g: { version: git, from: 'g@x' }, tar: { version: 'file:tar.tgz', integrity: 'sha512-T' }, local: { version: 'file:packages/local' },
  };
  const both = (over: Record<string, unknown> = {}) => npm(packages, { lockfileVersion: 2, dependencies: { ...dependencies, ...over } });

  it('shows a change that is only in the older list', () => {
    expect(diffLock('package-lock.json', both(), both({ a: { version: '6.6.6' } })).added).toEqual(['a@6.6.6']);
    expect(diffLock('package-lock.json', both(), both({ a: { ...dependencies.a, resolved: 'https://example.invalid/a.tgz' } })).changed).toHaveLength(1);
    expect(diffLock('package-lock.json', both(), both({ a: { ...dependencies.a, integrity: undefined } })).changed).toHaveLength(1);
    expect(diffLock('package-lock.json', both(), both({ g: { version: git.replace('0123', '4567') } })).added).toHaveLength(1);
  });

  it('lists each package once and sees no change when the older list is dropped', () => {
    expect(diffLock('package-lock.json', undefined, both()).added).toHaveLength(5);
    for (const [x, y] of [[both(), npm(packages)], [npm(packages), both()]]) expect(diffLock('package-lock.json', x, y)).toMatchObject({ added: [], changed: [], removed: [] });
  });
});

it('reads a lockfile that starts with a byte order mark', () => {
  const mark = String.fromCharCode(0xfeff);
  const text = npm({ 'node_modules/a': { version: '1.0.0' } });
  expect(diffLock('package-lock.json', text, mark + text)).toMatchObject({ additiveOnly: true, added: [] });
  expect(diffLock('go.sum', 'm v1.0.0 h1:a=\n', `${mark}m v1.0.0 h1:a=\n`)).toMatchObject({ additiveOnly: true, added: [] });
});
