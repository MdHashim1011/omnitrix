import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkLockfiles, describeLock, diffLock, forRecord, MAX_LOCKFILE } from '../src/lockfile.js';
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

  it('shows another hash in the older list for a package that comes from an address', () => {
    const lock = (sum: string) => npm({ 'node_modules/a': { version: '1.0.0', resolved: 'https://example.com/a.tgz', integrity: 'sha512-A' } }, { lockfileVersion: 2, dependencies: { a: { version: 'https://example.com/a.tgz', integrity: sum } } });
    expect(diffLock('package-lock.json', lock('sha512-A'), lock('sha512-B')).changed).toEqual([{ name: 'a', from: '1.0.0 with integrity sha512-A', to: '1.0.0 with integrity sha512-B, sha512-A' }]);
  });

  it('lists each package once and sees no change when the older list is dropped', () => {
    expect(diffLock('package-lock.json', undefined, both()).added).toHaveLength(5);
    for (const [x, y] of [[both(), npm(packages)], [npm(packages), both()]]) expect(diffLock('package-lock.json', x, y)).toMatchObject({ added: [], changed: [], removed: [] });
  });
});

describe('an npm package that is installed in two folders', () => {
  const copy = (version: string) => ({ version, resolved: `https://registry.npmjs.org/a-${version}.tgz`, integrity: `sha512-${version}` });
  const lock = (top: object, nested: object) => npm({ 'node_modules/a': top, 'node_modules/b/node_modules/a': nested });
  const old = (top: string, nested: string) => JSON.stringify({ lockfileVersion: 1, dependencies: { a: copy(top), b: { ...copy('1.0.0'), dependencies: { a: copy(nested) } } } });
  const swapped = [
    { name: 'node_modules/a', from: '2.0.0', to: '1.0.0' },
    { name: 'node_modules/b/node_modules/a', from: '1.0.0', to: '2.0.0' },
  ];

  it('is reported when the two versions change places', () => {
    expect(diffLock('package-lock.json', lock(copy('2.0.0'), copy('1.0.0')), lock(copy('1.0.0'), copy('2.0.0')))).toMatchObject({ added: [], changed: swapped, additiveOnly: false });
    expect(diffLock('package-lock.json', old('2.0.0', '1.0.0'), old('1.0.0', '2.0.0')).changed).toEqual(swapped);
  });

  it('is reported when one copy is said to come inside its parent, and not the other way round', () => {
    const [both, inside] = [lock(copy('1.0.0'), copy('1.0.0')), lock(copy('1.0.0'), { version: '1.0.0', inBundle: true })];
    expect(diffLock('package-lock.json', both, inside).changed).toEqual([{ name: 'node_modules/b/node_modules/a', from: '1.0.0', to: '1.0.0 inside its parent' }]);
    expect(diffLock('package-lock.json', inside, both).changed).toEqual([]);
  });

  it('makes the older format unreadable when a folder has a name that no system allows', () => {
    const lock = (name: string) => JSON.stringify({ lockfileVersion: 1, dependencies: { [name]: { ...copy('1.0.0'), dependencies: { a: copy('1.0.0') } } } });
    expect(diffLock('package-lock.json', undefined, lock('n'.repeat(214))).added).toHaveLength(2);
    expect(diffLock('package-lock.json', undefined, lock('n'.repeat(40_000))).unreadable).toBe(true);
  });

  it('is only listed as added when a new version takes the place of one that moves', () => {
    expect(diffLock('package-lock.json', npm({ 'node_modules/a': copy('1.0.0') }), lock(copy('2.0.0'), copy('1.0.0')))).toMatchObject({ added: ['a@2.0.0'], changed: [], additiveOnly: true });
    // a copy more or less of a version that stays, and the same packages in the older format
    expect(diffLock('package-lock.json', lock(copy('1.0.0'), copy('1.0.0')), npm({ 'node_modules/a': copy('1.0.0') }))).toMatchObject({ added: [], changed: [], removed: [] });
  });
});

it('reads a lockfile that starts with a byte order mark', () => {
  const mark = String.fromCharCode(0xfeff);
  const text = npm({ 'node_modules/a': { version: '1.0.0' } });
  expect(diffLock('package-lock.json', text, mark + text)).toMatchObject({ additiveOnly: true, added: [] });
  expect(diffLock('go.sum', 'm v1.0.0 h1:a=\n', `${mark}m v1.0.0 h1:a=\n`)).toMatchObject({ additiveOnly: true, added: [] });
});

describe('a Cargo, Poetry or uv package that keeps its version', () => {
  const changed = (file: string, before: string, after: string) => {
    const d = diffLock(file, before, after);
    expect(d.unreadable).toBeUndefined();
    expect(diffLock(file, before, before)).toMatchObject({ added: [], changed: [], removed: [] });
    // the same with Windows line ends
    expect(diffLock(file, before.replace(/\n/g, '\r\n'), after)).toEqual(d);
    return d.changed;
  };
  const cargo = `version = 4

[[package]]
name = "app"
version = "0.1.0"
dependencies = [
 "lib",
 "serde 1.0.1", # two versions
]

[[package]]
name = "lib"
version = "1.0.0"
source = "git+https://example.com/lib?rev=main#0123abc"

[[package]]
name = "serde"
version = "1.0.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "aa11"

[[package]]
name = "serde"
version = "2.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "bb22"
`;

  it('is reported for Cargo: another commit, another registry, another or no checksum, or a crate from a folder', () => {
    expect(changed('Cargo.lock', cargo, cargo.replace('#0123abc', '#4567def'))).toEqual([
      { name: 'lib', from: '1.0.0 from git+https://example.com/lib?rev=main#0123abc', to: '1.0.0 from git+https://example.com/lib?rev=main#4567def' },
    ]);
    expect(changed('Cargo.lock', cargo, cargo.replace('aa11', 'cc33'))).toEqual([{ name: 'serde', from: '1.0.1 with hash aa11', to: '1.0.1 with hash cc33' }]);
    expect(changed('Cargo.lock', cargo, cargo.replace('checksum = "bb22"\n', ''))).toEqual([{ name: 'serde', from: '2.0.0 with hash bb22', to: '2.0.0 without hash' }]);
    expect(changed('Cargo.lock', cargo, cargo.replace('registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "aa11', 'sparse+https://example.invalid/"\nchecksum = "aa11'))).toHaveLength(1);
    expect(changed('Cargo.lock', cargo, cargo.replace(/source = "git.*\n/, ''))).toEqual([expect.objectContaining({ name: 'lib', to: '1.0.0 without an address' })]);
  });

  it('is reported for the older Cargo format, and rewriting that in the newer one is no change', () => {
    const source = '(registry+https://github.com/rust-lang/crates.io-index)';
    const old = cargo.replace(/checksum = .*\n/g, '') + `\n[metadata]\n"checksum lib 1.0.0 (git+https://example.com/lib?rev=main#0123abc)" = "<none>"\n"checksum serde 1.0.1 ${source}" = "aa11"\n"checksum serde 2.0.0 ${source}" = "bb22"\n`;
    expect(changed('Cargo.lock', old, old.replace('bb22', 'cc33'))).toEqual([{ name: 'serde', from: '2.0.0 with hash bb22', to: '2.0.0 with hash cc33' }]);
    expect(changed('Cargo.lock', old, cargo)).toEqual([]);
  });

  it('is reported for Cargo when a second checksum in the older place joins the first', () => {
    const second = (sum: string) => `${cargo}\n[metadata]\n"checksum serde 1.0.1 (registry+https://github.com/rust-lang/crates.io-index)" = "${sum}"\n`;
    expect(changed('Cargo.lock', cargo, second('cc33'))).toEqual([{ name: 'serde', from: '1.0.1 with hash aa11', to: '1.0.1 with hash cc33, aa11' }]);
    expect(changed('Cargo.lock', cargo, second('aa11'))).toEqual([]);
  });

  it('is reported for the first Poetry format, and rewriting that in the next one is no change', () => {
    const [a, b] = ['a'.repeat(64), 'b'.repeat(64)];
    const lock = (hashes: string) => `[[package]]\nname = "demo"\nversion = "1.0.0"\n\n[metadata]\ncontent-hash = "x"\n\n${hashes}`;
    const first = lock(`[metadata.hashes]\ndemo = ["${a}"]\n`);
    expect(changed('poetry.lock', first, first.replace(a, b))).toEqual([{ name: 'demo', from: `1.0.0 with hash sha256:${a}`, to: `1.0.0 with hash sha256:${b}` }]);
    expect(changed('poetry.lock', first, lock(`[metadata.files]\ndemo = [\n    {file = "demo.whl", hash = "sha256:${a}"},\n]\n`))).toEqual([]);
  });

  const poetry = `[[package]]
name = "demo"
version = "1.0.0"
description = "It says \\"hi\\" [[package]] # not a comment"
optional = false
python-versions = ">=3.8"
files = [
    {file = "demo-1.0.0-py3-none-any.whl", hash = "sha256:aa"},
    {file = "demo-1.0.0.tar.gz", hash = "sha256:bb"},
]

[package.dependencies]
other = {version = ">=1", markers = "python_version < \\"3.9\\""}

[package.source]
type = "git"
url = "https://example.com/demo.git"
reference = "main"
resolved_reference = "0123abc"

[metadata]
lock-version = "2.0"
content-hash = "ff"
`;

  it('is reported for Poetry: another commit, another hash, or one more file', () => {
    expect(changed('poetry.lock', poetry, poetry.replace('0123abc', '4567def'))).toHaveLength(1);
    expect(changed('poetry.lock', poetry, poetry.replace('sha256:bb', 'sha256:cc'))).toEqual([{ name: 'demo', from: '1.0.0 with hash sha256:bb, sha256:aa', to: '1.0.0 with hash sha256:cc, sha256:aa' }]);
    expect(changed('poetry.lock', poetry, poetry.replace('files = [\n', 'files = [\n    {file = "x.whl", hash = "sha256:evil"},\n'))).toHaveLength(1);
    const old = '[[package]]\nname = "demo"\nversion = "1.0.0"\n\n[metadata]\nlock-version = "1.1"\n\n[metadata.files]\ndemo = [\n    {file = "demo.whl", hash = "sha256:aa"},\n]\n';
    expect(changed('poetry.lock', old, old.replace('sha256:aa', 'sha256:cc'))).toEqual([{ name: 'demo', from: '1.0.0 with hash sha256:aa', to: '1.0.0 with hash sha256:cc' }]);
  });

  const uv = `version = 1

[[package]]
name = "app"
version = "0.1.0"
source = { editable = "." }

[[package]]
name = "demo"
version = "1.0.0"
source = { registry = "https://pypi.org/simple" }
sdist = { url = "https://files.example.com/demo.tar.gz", hash = "sha256:aa", size = 10, upload-time = "2025-01-01T00:00:00Z" }
wheels = [
    { url = "https://files.example.com/demo.whl", hash = "sha256:bb", size = 20 },
]
`;

  it('is reported for uv: another registry, another source hash, another wheel hash', () => {
    expect(changed('uv.lock', uv, uv.replace('https://pypi.org/simple', 'https://example.invalid/simple'))).toEqual([
      { name: 'demo', from: '1.0.0 from registry https://pypi.org/simple', to: '1.0.0 from registry https://example.invalid/simple' },
    ]);
    expect(changed('uv.lock', uv, uv.replace('sha256:aa', 'sha256:cc'))).toHaveLength(1);
    expect(changed('uv.lock', uv, uv.replace('sha256:bb', 'sha256:cc'))).toHaveLength(1);
  });

  it('is seen however the TOML is written, and TOML that cannot be read is said', () => {
    const plain = '[[package]]\nname = "demo"\nversion = "1.0.0"\n';
    for (const text of [
      '  [[package]]\n  name = "demo"\n\tversion = "2.0.0"\n',
      '[[ package ]]\n"name" = "demo"\n\'version\' = \'2.0.0\' # note\n',
      '[["package"]]\nname = """demo"""\nversion = "2.0.\\u0030"\n',
      'package = [{ name = "demo", version = "2.0.0" }]',
    ]) expect(diffLock('Cargo.lock', plain, text).changed, text).toEqual([{ name: 'demo', from: '1.0.0', to: '2.0.0' }]);
    for (const text of ['[[package]]\nname = "demo\n', '[[package]\nname = "demo"\n', `${plain}version = "2.0.0"\n`, plain.replace('"demo"\n', '"demo" '), 'package = "x"', '[package]\nname = "x"\n', `${plain}what is this\n`, `${plain}x = [1`, '[a]\n[a]\n', 'x = "\\q"'])
      expect(diffLock('Cargo.lock', plain, text).unreadable, text).toBe(true);
    // a text of several lines can look like a package
    expect(diffLock('Cargo.lock', plain, `${plain}note = """\n[[package]]\nname = "x"\n"""\n`)).toMatchObject({ additiveOnly: true, added: [] });
  });

  it('reads a very large file in a few seconds', () => {
    const big = Array.from({ length: 70_000 }, (_, i) => `[[package]]\nname = "p${i}"\nversion = "1.0.0"\nsource = "registry+https://example.com"\nchecksum = "h${i}"\n`).join('\n');
    const start = Date.now();
    expect(diffLock('Cargo.lock', big, big.replace('"h69999"', '"x"')).changed).toHaveLength(1);
    expect(Date.now() - start).toBeLessThan(20_000);
  }, 60_000);

  // Read to the end, each of these takes gigabytes or minutes, and the server with all its jobs ends when memory runs out.
  it.each([
    ['a name of a million parts', () => `${'a.'.repeat(1_100_000)}a=1\n`],
    ['many tables with a number as key', () => `x=[${'{322=1},'.repeat(100_000)}]\n`],
    ['more values than a lockfile has', () => `x=[${'1,'.repeat(1_100_000)}]\n`],
    ['one long list of hashes for thousands of versions', () => `${Array.from({ length: 2000 }, (_, i) => `[[package]]\nname="a"\nversion="1.${i}"\n`).join('')}[metadata.files]\na=[${'"h",'.repeat(20_000)}]\n`],
    ['more than 8 MB', () => `#${'x'.repeat(8 * 1024 * 1024)}\n`],
  ])('refuses a file with %s and does not call it unchanged', (_what, more) => {
    const plain = '[[package]]\nname = "demo"\nversion = "1.0.0"\n';
    const d = diffLock('poetry.lock', plain, more() + (_what.startsWith('one long') ? '' : plain));
    expect(d).toMatchObject({ unreadable: true, added: [], changed: [], removed: [] });
    expect(d.additiveOnly).toBeUndefined();
    expect(describeLock(d)).toMatch(/could not be read .* review it by hand/);
  }, 60_000);

  it('still reads packages whose name is a number', () => {
    const lock = Array.from({ length: 2000 }, (_, i) => `[[package]]\nname = "${i}"\nversion = "1.0.0"\n`).join('') + `[metadata.files]\n${Array.from({ length: 2000 }, (_, i) => `${i} = []\n`).join('')}`;
    expect(diffLock('poetry.lock', undefined, lock).added).toHaveLength(2000);
  });
});

describe('a Go module that keeps its version', () => {
  const sum = 'example.com/a v1.0.0 h1:aa=\nexample.com/a v1.0.0/go.mod h1:bb=\nexample.com/b v1.0.0/go.mod h1:cc=\n';
  const changed = (after: string) => diffLock('go.sum', sum, after).changed;

  it('is reported when the hash of the module or of its go.mod changed, is gone or has a second one beside it', () => {
    expect(changed(sum.replace('h1:aa=', 'h1:xx='))).toEqual([{ name: 'example.com/a', from: 'v1.0.0 with hash h1:aa=', to: 'v1.0.0 with hash h1:xx=' }]);
    expect(changed(sum.replace('h1:bb=', 'h1:xx='))).toEqual([{ name: 'example.com/a', from: 'v1.0.0 with go.mod hash h1:bb=', to: 'v1.0.0 with go.mod hash h1:xx=' }]);
    expect(changed(sum.replace('example.com/a v1.0.0 h1:aa=\n', ''))).toEqual([{ name: 'example.com/a', from: 'v1.0.0 with hash h1:aa=', to: 'v1.0.0 without hash' }]);
    // Go accepts a module that matches any of the hashes listed for it
    expect(changed(`${sum}example.com/a v1.0.0 h1:evil=\n`)).toHaveLength(1);
  });

  it('is left alone when its lines move or a hash is added where none was', () => {
    expect(changed(sum.split('\n').reverse().join('\r\n'))).toEqual([]);
    // the code of the module is used from now on, which is ordinary, but the first time its hash is seen
    expect(diffLock('go.sum', sum, `${sum}example.com/b v1.0.0 h1:dd=\n`)).toMatchObject({ added: ['example.com/b@v1.0.0'], changed: [], additiveOnly: true });
    expect(diffLock('go.sum', sum, sum)).toMatchObject({ added: [] });
  });

  it('is not guessed from a line that Go would refuse', () => {
    for (const line of ['example.com/a v1.0.0', 'example.com/a', 'example.com/a v1.0.0 h1:aa= more']) expect(diffLock('go.sum', sum, `${line}\n`).unreadable, line).toBe(true);
  });
});

describe('a Composer package that keeps its version', () => {
  const lock = (over: { source?: object; dist?: object } = {}, group = 'packages') =>
    JSON.stringify({
      [group]: [{
        name: 'a/b', version: '1.0.0',
        source: { type: 'git', url: 'https://example.com/b.git', reference: '0123', ...over.source },
        dist: { type: 'zip', url: 'https://example.com/b.zip', reference: '0123', shasum: '', ...over.dist },
      }],
    });

  it('is reported for another commit, address or hash of either place it installs from', () => {
    const changed = (over: { source?: object; dist?: object }) => diffLock('composer.lock', lock(), lock(over)).changed;
    expect(changed({ source: { reference: '4567' } })).toEqual([
      { name: 'a/b', from: '1.0.0 from git https://example.com/b.git 0123, zip https://example.com/b.zip 0123', to: '1.0.0 from git https://example.com/b.git 4567, zip https://example.com/b.zip 0123' },
    ]);
    expect(changed({ dist: { url: 'https://example.invalid/b.zip' } })).toHaveLength(1);
    expect(changed({ dist: { reference: '4567' } })).toHaveLength(1);
    expect(changed({})).toEqual([]);
    expect(changed({ dist: { shasum: 'aa' } })).toEqual([]);
    expect(diffLock('composer.lock', lock({ dist: { shasum: 'aa' } }), lock({ dist: { shasum: 'bb' } })).changed).toEqual([{ name: 'a/b', from: '1.0.0 with hash aa', to: '1.0.0 with hash bb' }]);
    expect(diffLock('composer.lock', lock({}, 'packages-dev'), lock({ source: { reference: '4567' } }, 'packages-dev')).changed).toHaveLength(1);
  });

  // Composer asks a preferred mirror before the address itself, and most packages have no hash
  it('is reported when a mirror is added, changed or removed', () => {
    const mirrors = (url: string) => [{ url, preferred: true }];
    for (const place of ['source', 'dist']) {
      const [none, one, other] = [lock(), lock({ [place]: { mirrors: mirrors('https://example.invalid/%package%') } }), lock({ [place]: { mirrors: mirrors('https://example.org/%package%') } })];
      for (const [x, y] of [[none, one], [one, other], [one, none]]) expect(diffLock('composer.lock', x, y).changed, place).toHaveLength(1);
      expect(JSON.stringify(diffLock('composer.lock', none, one).changed)).toContain('https://example.invalid/%package%');
      expect(diffLock('composer.lock', none, lock({ [place]: { mirrors: [] } })).changed).toEqual([]);
    }
  });
});

describe('a Pipfile package that keeps its version', () => {
  const lock = (over: object = {}, url = 'https://pypi.org/simple', group = 'default') =>
    JSON.stringify({ _meta: { sources: [{ name: 'pypi', url }] }, [group]: { demo: { version: '==1.0.0', hashes: ['sha256:aa', 'sha256:bb'], index: 'pypi', ...over } } });
  const changed = (before: string, after: string) => diffLock('Pipfile.lock', before, after).changed;

  it('is reported for another hash, one more hash or none', () => {
    expect(changed(lock(), lock({ hashes: ['sha256:aa', 'sha256:cc'] }))).toEqual([{ name: 'demo', from: '1.0.0 with hash sha256:bb, sha256:aa', to: '1.0.0 with hash sha256:cc, sha256:aa' }]);
    expect(changed(lock(), lock({ hashes: ['sha256:aa', 'sha256:bb', 'sha256:cc'] }))).toHaveLength(1);
    for (const hashes of [[], undefined, 'sha256:aa']) expect(changed(lock(), lock({ hashes }))).toHaveLength(1);
    expect(changed(lock(), lock({ hashes: ['sha256:bb', 'sha256:aa'], markers: 'x' }))).toEqual([]);
  });

  it('is reported for another index, repository or folder', () => {
    expect(changed(lock(), lock({}, 'https://example.invalid/simple'))).toEqual([{ name: 'demo', from: '1.0.0 from https://pypi.org/simple', to: '1.0.0 from https://example.invalid/simple' }]);
    expect(changed(lock({ index: undefined }), lock({ index: undefined }, 'https://example.invalid/simple'))).toHaveLength(1);
    expect(changed(lock(), lock({ path: './x' }))).toHaveLength(1);
    const git = { version: undefined, hashes: undefined, ref: '0123' };
    expect(changed(lock({ ...git, git: 'https://example.com/a' }), lock({ ...git, git: 'https://example.invalid/a' }))).toHaveLength(1);
  });

  it('is reported for another commit beside the version, another folder of the repository, or an index without a certificate check', () => {
    const git = { git: 'https://example.com/a', ref: '0123' };
    expect(changed(lock(git), lock({ ...git, ref: '4567' }))).toHaveLength(1);
    expect(changed(lock({ ...git, version: undefined }), lock({ ...git, version: undefined, subdirectory: 'x' }))).toHaveLength(1);
    const ssl = (verify_ssl?: boolean) => JSON.stringify({ _meta: { sources: [{ name: 'pypi', url: 'https://pypi.org/simple', verify_ssl }] }, default: { demo: { version: '==1.0.0', hashes: ['sha256:aa'], index: 'pypi' } } });
    expect(changed(ssl(true), ssl(false))).toEqual([{ name: 'demo', from: '1.0.0 from https://pypi.org/simple', to: '1.0.0 from https://pypi.org/simple without a certificate check' }]);
    expect(changed(ssl(true), ssl())).toEqual([]);
  });

  it('is seen in a group with a name of its own', () => {
    const [before, after] = [lock({}, undefined, 'docs'), lock({ version: '==2.0.0' }, undefined, 'docs')];
    expect(changed(before, after)).toEqual([{ name: 'demo', from: '1.0.0', to: '2.0.0' }]);
  });
});

it('takes the full path of a lockfile through a folder link, and still refuses one that leads outside', () => {
  const { dir } = repo('go.sum', 'm v1.0.0 h1:a=\n');
  const link = path.join(path.dirname(dir), 'link');
  fs.symlinkSync(dir, link, 'junction');
  fs.writeFileSync(path.join(dir, 'go.sum'), 'm v1.0.0 h1:b=\n');
  expect(checkLockfiles(link, 'HEAD', [path.join(link, 'go.sum')])).toMatchObject([{ file: 'go.sum', additiveOnly: false }]);
  const outside = path.join(path.dirname(dir), 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(dir, 'out'), 'junction');
  for (const f of [path.join(outside, 'go.sum'), path.join(link, 'out', 'go.sum')]) expect(() => checkLockfiles(link, 'HEAD', [f]), f).toThrow(/outside/);
});

// The name as typed was looked up in git, which tells letter case apart, so the lockfile looked like a new one.
describe('a lockfile named another way than git names it', () => {
  const lock = (sum: string) => `[[package]]\nname = "a"\nversion = "1.0.0"\nchecksum = "${sum}"\n`;
  const nested = () => {
    const r = repo('a.txt', 'a');
    const file = path.join(r.dir, 'packages', 'app', 'Cargo.lock');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lock('aa'));
    r.git('add', '-A');
    r.git('commit', '-q', '-m', 'nested');
    fs.writeFileSync(file, lock('bb'));
    return { ...r, file, anyCase: fs.existsSync(path.join(r.dir, 'PACKAGES')) };
  };
  const tampered = { file: 'packages/app/Cargo.lock', changed: [{ name: 'a' }], additiveOnly: false };

  it('is compared with its own earlier version', () => {
    const { dir, anyCase } = nested();
    if (!anyCase) return; // here the other spelling is another file
    for (const f of ['Packages/app/Cargo.lock', 'packages/app/CARGO.LOCK', path.join(dir.toUpperCase(), 'PACKAGES', 'APP', 'cargo.lock')]) expect(checkLockfiles(dir, 'HEAD', [f]), f).toMatchObject([tampered]);
  });

  it('is another lockfile where the disk tells letter case apart', () => {
    const { dir, anyCase } = nested();
    if (anyCase) return;
    fs.mkdirSync(path.join(dir, 'Packages', 'app'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Packages', 'app', 'Cargo.lock'), lock('cc'));
    expect(checkLockfiles(dir, 'HEAD', ['Packages/app/Cargo.lock'])).toMatchObject([{ file: 'Packages/app/Cargo.lock', added: ['a@1.0.0'], changed: [] }]);
  });

  it('is compared when the folder on disk got another letter case than in git', () => {
    const { dir, anyCase } = nested();
    if (!anyCase) return;
    fs.renameSync(path.join(dir, 'packages'), path.join(dir, 'Packages'));
    for (const f of ['Packages/app/Cargo.lock', 'packages/app/Cargo.lock']) expect(checkLockfiles(dir, 'HEAD', [f]), f).toMatchObject([tampered]);
  });

  it('is compared through a link to a folder of the repository', () => {
    const { dir } = nested();
    fs.symlinkSync(path.join(dir, 'packages'), path.join(dir, 'link'), 'junction');
    expect(checkLockfiles(dir, 'HEAD', ['link/app/Cargo.lock'])).toMatchObject([tampered]);
  });

  it('is said to be deleted when it is gone, and a new one is still new', () => {
    const { dir, file, anyCase } = nested();
    fs.rmSync(file);
    if (anyCase) expect(checkLockfiles(dir, 'HEAD', ['Packages/app/Cargo.lock'])).toMatchObject([{ file: 'packages/app/Cargo.lock', deleted: true, removed: ['a@1.0.0'] }]);
    fs.writeFileSync(path.join(dir, 'Cargo.lock'), lock('cc'));
    expect(checkLockfiles(dir, 'HEAD', ['Cargo.lock'])).toMatchObject([{ file: 'Cargo.lock', added: ['a@1.0.0'], additiveOnly: true }]);
  });
});

it('keeps a job record small when a worker writes a version of a million characters', () => {
  const lock = (a: string, name = 'b') => npm({ 'node_modules/a': { version: a }, [`node_modules/${name}`]: { version: '1.0.0' } });
  const d = diffLock('package-lock.json', lock('1.0.0'), lock('9'.repeat(1_000_000), 'c'.repeat(1_000_000)));
  const kept = forRecord(d);
  expect(JSON.stringify(kept).length).toBeLessThan(5000);
  expect(kept).toMatchObject({ total: { added: 1, changed: 1, removed: 1 }, additiveOnly: false });
  expect(describeLock(kept)).toBe(describeLock(d));
});
