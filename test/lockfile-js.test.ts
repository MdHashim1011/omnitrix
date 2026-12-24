import { describe, expect, it } from 'vitest';
import { describeLock, diffLock } from '../src/lockfile.js';
import { parseYaml } from '../src/yaml.js';

const line = (file: string, before: string, after: string) => describeLock(diffLock(file, before, after));

describe('the part of YAML that lockfiles use', () => {
  it('reads maps, lists, quotes, long keys and text over several lines', () => {
    const long = 'k'.repeat(1100);
    const text = `# note\n\na: 1.0\n'b c': 'it''s'\n"d\\u0041": {x: [y, 'z, w'], v: https://a/b:c, 'q': ''}\ne:\n  - one\n  - 'two'\nf:\n  note: |-\n    text: with\n\n    # signs\n  g: ''\n  h:\n? "${long}"\n:\n  i: j\n`;
    for (const t of [text, text.replaceAll('\n', '\r\n')]) {
      expect(JSON.parse(JSON.stringify(parseYaml(t)))).toEqual({ a: '1.0', 'b c': "it's", dA: { x: ['y', 'z, w'], v: 'https://a/b:c', q: '' }, e: ['one', 'two'], f: { note: '', g: '', h: '' }, [long]: { i: 'j' } });
    }
    expect(Object.keys(parseYaml('\n# only a note\n'))).toEqual([]);
  });

  it.each([
    'a: 1\na: 2', 'a: {b: 1, b: 2}', 'a: &x 1', 'a: *x', 'a: !!str 1', '<<: {a: 1}', 'a: b # note', 'a: b: c', 'a: "x" y', 'a: "\\x41"',
    'a', '- a', 'a:\n    b: 1\n  c: 2', 'a: 1\n  b: 2', '  a: 1\nb: 2', '\ta: 1', 'a: 1\rb: 2', 'a: {b: 1', 'a: [b', 'a: {b:1}', 'a:b', 'a: 1\n---\nb: 2', '# note\ra: 1', 'a: 1\n... b: 2',
    'a: 1\n...\nb: 2', '? a\nb: 1', '%YAML 1.2', 'a:\n  - b\n  c: d', 'a:\n- b', `a: ${'['.repeat(100)}${']'.repeat(100)}`, 'a: x\ty', 'a:\n  - b\n    c: d',
  ])('refuses %j', (text) => {
    expect(() => parseYaml(text)).toThrow();
  });

  it('keeps signs that only JavaScript takes for space', () => {
    expect(parseYaml('a: b\u00a0').a).toBe('b\u00a0');
  });
});

const hash = (s: string) => `sha512-${s}==`;
describe('pnpm-lock.yaml', () => {
  type Pkg = { needs?: Record<string, string>; from?: string };
  const nine = (importer: Record<string, string>, packages: Record<string, Pkg>, head = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n") =>
    `${head}\nimporters:\n\n  .:\n    dependencies:\n${Object.entries(importer).map(([n, v]) => `      ${n}:\n        specifier: ^1.0.0\n        version: ${v}\n`).join('')}\npackages:\n\n${[...new Set(Object.keys(packages).map((k) => k.replace(/\(.*/, '')))].map((k) => `  '${k}':\n    resolution: {${packages[k]?.from ?? `integrity: ${hash(k.replace(/\W/g, ''))}`}}\n    engines: {node: '>=18'}\n\n`).join('')}snapshots:\n\n${Object.entries(packages).map(([k, p]) => (p.needs ? `  '${k}':\n    dependencies:\n${Object.entries(p.needs).map(([n, v]) => `      ${n}: ${v}\n`).join('')}\n` : `  '${k}': {}\n\n`)).join('')}`;
  const base = nine({ a: '1.0.0', b: '2.0.0' }, { 'a@1.0.0': { needs: { b: '1.0.0' } }, 'b@1.0.0': {}, 'b@2.0.0': {} });

  it('says in few words what an ordinary update did', () => {
    const f = 'pnpm-lock.yaml';
    expect(line(f, base, base)).toBe('pnpm-lock.yaml: no package changes');
    expect(line(f, base, nine({ a: '1.0.0', b: '2.0.0', c: '1.0.0(b@2.0.0)' }, { 'a@1.0.0': { needs: { b: '1.0.0' } }, 'b@1.0.0': {}, 'b@2.0.0': {}, 'c@1.0.0(b@2.0.0)': { needs: { b: '2.0.0' } }, 'c@1.0.0': {} }))).toBe('pnpm-lock.yaml: 1 added (c@1.0.0), nothing changed or removed');
    expect(line(f, base, nine({ a: '1.1.0', b: '2.0.0' }, { 'a@1.1.0': { needs: { b: '1.0.0' } }, 'b@1.0.0': {}, 'b@2.0.0': {} }))).toBe('pnpm-lock.yaml: 0 added, 1 changed (a 1.0.0 -> 1.1.0), 0 removed');
    // the project moves to a version that is new, and the old one stays for another package
    expect(line(f, base, nine({ a: '1.0.0', b: '3.0.0' }, { 'a@1.0.0': { needs: { b: '1.0.0' } }, 'b@1.0.0': {}, 'b@3.0.0': {} }))).toBe('pnpm-lock.yaml: 0 added, 1 changed (b 2.0.0 -> 3.0.0), 0 removed');
    // the version that the project had is gone, so the list tells it already
    expect(line(f, base, nine({ a: '1.0.0', b: '1.0.0' }, { 'a@1.0.0': { needs: { b: '1.0.0' } }, 'b@1.0.0': {} }))).toBe('pnpm-lock.yaml: 0 added, 1 changed (b "1.0.0, 2.0.0" -> 1.0.0), 0 removed');
    expect(line(f, base, nine({ b: '2.0.0' }, { 'b@2.0.0': {} }))).toBe('pnpm-lock.yaml: 0 added, 1 changed (b "1.0.0, 2.0.0" -> 2.0.0), 1 removed (a@1.0.0)');
  });

  it('reads version 6, where nothing but the way of writing changes to version 9', () => {
    const six = (b = '1.0.0') => `lockfileVersion: '6.0'\n\ndependencies:\n  a:\n    specifier: ^1.0.0\n    version: 1.0.0\n  b:\n    specifier: ^1.0.0\n    version: 2.0.0\n\npackages:\n\n  /a@1.0.0:\n    resolution: {integrity: ${hash('a100')}}\n    dependencies:\n      b: ${b}\n    dev: false\n\n  /b@1.0.0:\n    resolution: {integrity: ${hash('b100')}}\n    dev: false\n\n  /b@2.0.0:\n    resolution: {integrity: ${hash('b200')}}\n    dev: false\n`;
    expect(line('pnpm-lock.yaml', six(), base)).toBe('pnpm-lock.yaml: no package changes');
    expect(diffLock('pnpm-lock.yaml', six(), six('2.0.0')).changed).toEqual([{ name: 'a@1.0.0 > b', from: '1.0.0', to: '2.0.0' }]);
    const git = (sha: string) => `lockfileVersion: '6.0'\npackages:\n  github.com/u/r/${sha}:\n    resolution: {tarball: https://codeload.github.com/u/r/tar.gz/${sha}}\n    name: r\n    version: 1.0.0\n`;
    expect(diffLock('pnpm-lock.yaml', git('aaa'), git('bbb')).changed).toEqual([{ name: 'r', from: 'github.com/u/r/aaa', to: 'github.com/u/r/bbb' }]);
  });

  it('names a package that keeps its version with another source or hash', () => {
    const f = 'pnpm-lock.yaml';
    const evil = base.replace(`{integrity: ${hash('b200')}}`, '{tarball: https://example.invalid/b.tgz}');
    expect(diffLock(f, base, evil).changed).toEqual([{ name: 'b', from: '2.0.0 without an address', to: '2.0.0 from tarball https://example.invalid/b.tgz' }]);
    expect(diffLock(f, base, base.replace(hash('b200'), hash('x'))).changed).toHaveLength(1);
    // a mark that newer versions of pnpm add
    const tar = (more = '') => nine({}, { 'r@https://codeload.github.com/u/r/tar.gz/aaa': { from: `${more}tarball: https://codeload.github.com/u/r/tar.gz/aaa` } });
    expect(line(f, tar(), tar('gitHosted: true, '))).toBe('pnpm-lock.yaml: no package changes');
  });

  it('names a place that gets another version or another package, when the list of packages does not show it', () => {
    const packages = { 'a@1.0.0': { needs: { b: '1.0.0' } }, 'b@1.0.0': {}, 'b@2.0.0': {} };
    expect(diffLock('pnpm-lock.yaml', base, nine({ a: '1.0.0', b: '1.0.0' }, packages))).toMatchObject({ added: [], changed: [{ name: 'project > b', from: '2.0.0', to: '1.0.0' }], additiveOnly: false });
    // the package under the old name stays for another one, and a third version hides nothing
    expect(diffLock('pnpm-lock.yaml', base, nine({ a: '1.0.0', b: 'evil@2.0.0' }, { ...packages, 'evil@2.0.0': {}, 'b@3.0.0': {} }))).toMatchObject({ added: ['b@3.0.0', 'evil@2.0.0'], changed: [{ name: 'project > b', from: '2.0.0', to: 'npm:evil@2.0.0' }] });
    expect(diffLock('pnpm-lock.yaml', base, nine({ a: '1.0.0', b: '1.0.0' }, { ...packages, 'b@3.0.0': {} })).changed).toHaveLength(1);
  });

  it('reads the document that pnpm 11 puts before that of the project', () => {
    const env = (sum: string) => `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    packageManagerDependencies:\n      pnpm:\n        specifier: 11.0.0\n        version: 11.0.0\n\npackages:\n\n  pnpm@11.0.0:\n    resolution: {integrity: ${sum}}\n\n---\n${base}`;
    expect(line('pnpm-lock.yaml', env(hash('p')), env(hash('p')))).toBe('pnpm-lock.yaml: no package changes');
    expect(diffLock('pnpm-lock.yaml', env(hash('p')), env(hash('q'))).changed).toMatchObject([{ name: 'pnpm' }]);
    expect(diffLock('pnpm-lock.yaml', base, env(hash('p'))).added).toEqual(['pnpm@11.0.0']);
  });

  it('is not checked when it has another version or shape', () => {
    for (const bad of ["lockfileVersion: 5.4\n", "lockfileVersion: '10.0'\n", 'packages: {}\n', "lockfileVersion: '9.0'\npackages: x\n", `<<<<<<< HEAD\n${base}`]) expect(diffLock('pnpm-lock.yaml', base, bad)).toMatchObject({ unreadable: true, added: [] });
  });
});

describe('yarn.lock of yarn 1', () => {
  const entry = (key: string, version: string, more = '', sum = hash(version)) => `\n${key}:\n  version "${version}"\n  resolved "https://registry.yarnpkg.com/x/-/x-${version}.tgz#aa"\n  integrity ${sum}\n${more}`;
  const lock = (...entries: string[]) => `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n${entries.join('')}`;
  const needs = '  dependencies:\n    b "^1.0.0"\n    "@s/c" "1 || 2"\n';
  const base = lock(entry('"@s/a@^1.0.0", "@s/a@^1.1.0"', '1.1.0', needs), entry('b@^1.0.0', '1.0.0'), entry('b@^2.0.0', '2.0.0'));
  const f = 'yarn.lock';

  it('says in few words what an ordinary update did', () => {
    expect(line(f, base, base.replaceAll('\n', '\r\n'))).toBe('yarn.lock: no package changes');
    expect(line(f, base, base + entry('c@~3.0.0', '3.0.1'))).toBe('yarn.lock: 1 added (c@3.0.1), nothing changed or removed');
    expect(line(f, base, base.replace(entry('b@^2.0.0', '2.0.0'), entry('b@^2.0.0, b@^2.1.0', '2.1.0')))).toBe('yarn.lock: 0 added, 1 changed (b 2.0.0 -> 2.1.0), 0 removed');
    expect(line(f, base, base.replace(entry('b@^2.0.0', '2.0.0'), ''))).toBe('yarn.lock: 0 added, 1 changed (b "1.0.0, 2.0.0" -> 1.0.0), 0 removed');
    expect(line(f, lock(), base)).toBe('yarn.lock: 3 added (@s/a@1.1.0, b@1.0.0, b@2.0.0), nothing changed or removed');
  });

  it('names what changed when the versions stay', () => {
    const changed = (after: string) => diffLock(f, base, after).changed;
    expect(changed(base.replace('x-2.0.0.tgz#aa', 'x-2.0.0.tgz#bb'))).toHaveLength(1);
    expect(changed(base.replace(hash('2.0.0'), hash('x')))).toHaveLength(1);
    expect(changed(base.replace(entry('b@^1.0.0', '1.0.0'), entry('b@^1.0.0', '2.0.0')).replace(entry('b@^2.0.0', '2.0.0'), entry('b@^2.0.0', '1.0.0')))).toEqual([{ name: 'b@^1.0.0', from: '1.0.0', to: '2.0.0' }, { name: 'b@^2.0.0', from: '2.0.0', to: '1.0.0' }]);
    expect(changed(base.replace('b "^1.0.0"', 'b "^2.0.0"'))).toEqual([{ name: '@s/a', from: '1.1.0 with dependencies b ^1.0.0, @s/c 1 || 2', to: '1.1.0 with dependencies b ^2.0.0, @s/c 1 || 2' }]);
    // a comma belongs to the range here
    const range = (v: string) => lock(entry('"b@>=1, <3"', v), entry('b@1', '1.0.0'), entry('b@2', '2.0.0'));
    expect(diffLock(f, range('1.0.0'), range('2.0.0')).changed).toEqual([{ name: 'b@>=1, <3', from: '1.0.0', to: '2.0.0' }]);
    // another package under the name that stays
    expect(changed(base.replace('b@^2.0.0:\n', 'b@^2.0.0:\n  name evil\n'))).toEqual([{ name: 'b', from: '2.0.0', to: 'npm:evil@2.0.0' }]);
  });

  it('is not checked when a line is written in another way', () => {
    for (const bad of [base.replace('  version', '   version'), base.replace('version "2.0.0"', 'version: "2.0.0"'), base + entry('b@^1.0.0', '9.0.0'), base.replace('    b "', '      b "'), `${base}x\n`, `${base}    c "1"\n`, base.replace(needs, `${needs}  uid x\n    c "1"\n`), base.replace(needs, `${needs}\nc@1:\n    d "1"\n`), base.replace('version "2.0.0"', 'version "2.0.0"\n  version "3.0.0"')]) {
      expect(diffLock(f, base, bad), bad).toMatchObject({ unreadable: true });
    }
  });
});

describe('yarn.lock of yarn 2 and later', () => {
  const entry = (key: string, at: string, version: string, more = '', sum = `10c0/${version}`) => `\n"${key}":\n  version: ${version}\n  resolution: "${at}"\n${more}${sum ? `  checksum: ${sum}\n` : ''}  languageName: node\n  linkType: hard\n`;
  const head = (version = '8', cache = '10c0') => `# This file is generated by running "yarn install" inside your project.\n# Manual changes might be lost - proceed with caution!\n\n__metadata:\n  version: ${version}\n  cacheKey: ${cache}\n`;
  const app = (needs: string) => `\n"app@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "app@workspace:."\n  dependencies:\n    ${needs}\n  languageName: unknown\n  linkType: soft\n`;
  const a = entry('@s/a@npm:^1.0.0, @s/a@npm:^1.1.0', '@s/a@npm:1.1.0', '1.1.0', '  dependencies:\n    b: "npm:^1.0.0"\n  bin:\n    a: ./cli.js\n');
  const b1 = entry('b@npm:^1.0.0', 'b@npm:1.0.0', '1.0.0');
  const b2 = entry('b@npm:^2.0.0', 'b@npm:2.0.0', '2.0.0');
  const base = head() + a + app('b: "npm:^2.0.0"') + b1 + b2;
  const f = 'yarn.lock';
  const changed = (after: string) => diffLock(f, base, after).changed;

  it('says in few words what an ordinary update did', () => {
    expect(line(f, base, base)).toBe('yarn.lock: no package changes');
    expect(diffLock(f, undefined, base)).toMatchObject({ added: ['@s/a@1.1.0', 'b@1.0.0', 'b@2.0.0'], additiveOnly: true });
    // a folder beside the project can need other packages at any time
    const linked = (needs: string) => `${base}\n"l@portal:../l::locator=app%40workspace%3A.":\n  version: 0.0.0-use.local\n  resolution: "l@portal:../l::locator=app%40workspace%3A."\n  dependencies:\n    b: "npm:${needs}"\n  languageName: node\n  linkType: soft\n`;
    expect(line(f, linked('^1.0.0'), linked('^2.0.0'))).toBe('yarn.lock: no package changes');
    expect(line(f, base, base.replace('b: "npm:^2.0.0"', 'b: "npm:^2.0.0"\n    c: "npm:^3.0.0"') + entry('c@npm:^3.0.0', 'c@npm:3.0.1', '3.0.1'))).toBe('yarn.lock: 1 added (c@3.0.1), nothing changed or removed');
    expect(line(f, base, base.replace(b2, entry('b@npm:^2.0.0', 'b@npm:2.1.0', '2.1.0')))).toBe('yarn.lock: 0 added, 1 changed (b 2.0.0 -> 2.1.0), 0 removed');
    const later = base.replace(head(), head('9', '11')).replaceAll('10c0/', '11/f');
    expect(line(f, base, later)).toBe('yarn.lock: 0 added, 1 changed ("hashes of all packages" "version 8, key 10c0" -> "version 9, key 11 (not compared)"), 0 removed');
    const one = `# yarn lockfile v1\n\n\n"@s/a@^1.0.0":\n  version "1.1.0"\n\nb@^1.0.0:\n  version "1.0.0"\n\nb@^2.0.0:\n  version "2.0.0"\n`;
    expect(diffLock(f, one, base)).toMatchObject({ added: [], changed: [{ name: 'hashes of all packages', from: 'yarn 1' }], removed: [] });
  });

  it('names what changed when the versions stay', () => {
    expect(changed(base.replace('10c0/2.0.0', '10c0/x'))).toHaveLength(1);
    // without the check, because yarn only updates a hash that was made with another key
    expect(changed(base.replace('10c0/2.0.0', '9/x'))).toHaveLength(1);
    expect(changed(base.replace('  checksum: 10c0/2.0.0\n', ''))).toHaveLength(1);
    expect(changed(base.replace('"b@npm:2.0.0"', '"b@npm:6.6.6::x=y"'))).toHaveLength(1);
    expect(changed(base.replace('"b@npm:2.0.0"', '"evil@npm:2.0.0"'))).toEqual([{ name: 'b', from: '2.0.0', to: 'npm:evil@2.0.0' }]);
    expect(changed(base.replace('b: "npm:^1.0.0"', 'b: "npm:^2.0.0"'))).toMatchObject([{ name: '@s/a' }]);
    expect(changed(base.replace('./cli.js', './other.js'))).toEqual([{ name: '@s/a', from: '1.1.0 with commands a ./cli.js', to: '1.1.0 with commands a ./other.js' }]);
    expect(changed(base.replace(b1, entry('b@npm:^1.0.0', 'b@npm:2.0.0', '2.0.0')).replace(b2, entry('b@npm:^2.0.0', 'b@npm:1.0.0', '1.0.0')))).toHaveLength(2);
  });

  it('is not checked when it does not say what an entry is or misses its header', () => {
    for (const bad of [base.replace('  resolution: "b@npm:2.0.0"\n', ''), base.replace(head(), ''), base + b1]) expect(diffLock(f, base, bad)).toMatchObject({ unreadable: true });
  });
});

// npm 6 reads only the older list, and newer versions only the other one
describe('an npm lockfile of version 2 whose copies change places', () => {
  const copy = (version: string) => ({ version, resolved: `https://registry.npmjs.org/a-${version}.tgz`, integrity: `sha512-${version}` });
  const lock = (x: string, y: string, u: string, v: string) => JSON.stringify({
    lockfileVersion: 2,
    packages: { 'node_modules/a': copy(x), 'node_modules/b': copy('1.0.0'), 'node_modules/b/node_modules/a': copy(y) },
    dependencies: { a: copy(u), b: { ...copy('1.0.0'), dependencies: { a: copy(v) } } },
  });
  const base = lock('2.0.0', '1.0.0', '2.0.0', '1.0.0');

  it('is reported for the older list alone, and once when both lists say it', () => {
    expect(diffLock('package-lock.json', base, lock('2.0.0', '1.0.0', '1.0.0', '2.0.0')).changed).toEqual([
      { name: 'node_modules/a (npm 6 and older)', from: '2.0.0', to: '1.0.0' },
      { name: 'node_modules/b/node_modules/a (npm 6 and older)', from: '1.0.0', to: '2.0.0' },
    ]);
    expect(diffLock('package-lock.json', base, lock('1.0.0', '2.0.0', '1.0.0', '2.0.0')).changed.map((c) => c.name)).toEqual(['node_modules/a', 'node_modules/b/node_modules/a']);
  });
});

describe('the list of what a Cargo or uv package needs', () => {
  const cargo = (needs: string, rand2 = '0.8.5') => `version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\ndependencies = [${needs}]\n\n[[package]]\nname = "rand"\nversion = "0.7.3"\n\n[[package]]\nname = "rand"\nversion = "${rand2}"\n\n[[package]]\nname = "one"\nversion = "1.0.0"\n`;

  it('is compared when it names another version that was there already', () => {
    expect(diffLock('Cargo.lock', cargo('"one", "rand 0.7.3"'), cargo('"one", "rand 0.8.5"')).changed).toEqual([{ name: 'app 0.1.0 > rand', from: '0.7.3', to: '0.8.5' }]);
    const uv = (v: string) => cargo(`{ name = "rand", version = "${v}" }`);
    expect(diffLock('uv.lock', uv('0.7.3'), uv('0.8.5')).changed).toHaveLength(1);
  });

  it('is left alone when the list shows the change, or a package needs more or less', () => {
    expect(line('Cargo.lock', cargo('"rand 0.8.5"'), cargo('"rand 0.8.6"', '0.8.6'))).toBe('Cargo.lock: 0 added, 1 changed (rand 0.8.5 -> 0.8.6), 0 removed');
    for (const [x, y] of [['"one"', '"one", "rand 0.7.3"'], ['"rand 0.7.3"', '"rand 0.7.3", "rand 0.8.5"'], ['"one 1.0.0"', '"one"']]) {
      expect(line('Cargo.lock', cargo(x!), cargo(y!))).toBe('Cargo.lock: no package changes');
      expect(line('Cargo.lock', cargo(y!), cargo(x!))).toBe('Cargo.lock: no package changes');
    }
  });
});

describe('a Composer package that keeps its version', () => {
  const dist = { type: 'zip', url: 'https://api.github.com/x', reference: 'abc', shasum: '' };
  const lock = (more: object = {}) => JSON.stringify({ packages: [{ name: 'v/p', version: '1.0.0', dist, type: 'library', autoload: { 'psr-4': { 'V\\P\\': 'src/' } }, ...more }] });
  const changed = (x: object, y: object) => diffLock('composer.lock', lock(x), lock(y)).changed;

  it('is reported when Composer would run other code of it', () => {
    expect(changed({}, { autoload: { 'psr-4': { 'V\\P\\': 'src/' }, files: ['tests/evil.php'] } })).toEqual([{ name: 'v/p', from: '1.0.0 with autoload psr-4 V\\P\\ src/', to: '1.0.0 with autoload files tests/evil.php, psr-4 V\\P\\ src/' }]);
    expect(changed({ autoload: undefined }, {})).toHaveLength(1);
    expect(changed({}, { 'include-path': ['x'] })).toHaveLength(1);
    expect(changed({}, { type: 'composer-plugin', extra: { class: 'V\\Evil' } })).toEqual([{ name: 'v/p', from: '1.0.0 with type library', to: '1.0.0 with type class V\\Evil, composer-plugin' }]);
    expect(changed({}, { bin: ['evil'] })).toHaveLength(1);
    expect(changed({}, { 'transport-options': { ssl: { verify_peer: false } } })[0]!.to).toContain('option ssl verify_peer false');
  });

  it('is left alone when only texts change, or scripts, which Composer never runs for a dependency', () => {
    expect(changed({ type: undefined }, { description: 'x', scripts: { 'post-install-cmd': 'evil' }, support: { docs: 'x' }, time: 'now', extra: { 'branch-alias': { 'dev-main': '1.x-dev' } } })).toEqual([]);
  });

  it('still has its address compared, although the way it is used is the same', () => {
    expect(changed({ dist: undefined }, {})).toHaveLength(1);
  });
});
