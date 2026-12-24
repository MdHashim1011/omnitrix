// Lockfiles record the exact version of every package a project installs. When several jobs each change one,
// merging them by hand rarely works, and a regenerated lockfile can quietly change versions nobody reviewed.
// This module tells, for a lockfile, which packages were added, changed or removed between two versions.
import { gitSync } from './programs.js';
import { inside, leaves, networkPath, sayName } from './store.js';
import { parseToml, type Table } from './toml.js';
import fs from 'node:fs';
import path from 'node:path';

/** Lockfiles by file name. Only some formats can be read; the rest are still flagged. */
const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
  'Cargo.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'pdm.lock', 'composer.lock', 'Gemfile.lock',
  'go.sum', 'packages.lock.json', 'Podfile.lock', 'pubspec.lock', 'mix.lock', 'flake.lock', 'gradle.lockfile',
]);

export function isLockfile(file: string): boolean {
  return LOCKFILES.has(path.posix.basename(file.replace(/\\/g, '/')));
}

/** Package name to the set of versions the lockfile holds for it. */
type Entries = Map<string, Set<string>>;

// a lockfile from a worker is untrusted: an entry that does not say its version is still listed, and one without
// a name makes the lockfile unreadable
const NO_VERSION = '(no version)';
const versionOf = (v: unknown): string => (typeof v === 'string' && v ? v : NO_VERSION);

function put(e: Entries, name: unknown, version: string): void {
  if (typeof name !== 'string' || !name) throw new Error('the lockfile lists a package without a name');
  let set = e.get(name);
  if (!set) e.set(name, (set = new Set()));
  set.add(version);
}

/** Line-based formats would read both sides of a merge conflict as packages, so a conflict marker is an error. */
function noConflict(text: string): string {
  if (/^(?:<{7}|={7}|>{7})(?: |$)/m.test(text)) throw new Error('the lockfile holds merge conflict markers');
  return text;
}

/**
 * What a lockfile says about the contents of each name@version, by kind: the address it is downloaded from, and
 * hashes of its contents. A lockfile that keeps a version but changes these installs other code. '' stands for an
 * entry that does not say.
 */
type Pins = Map<string, Set<string>>;
const PINS = new WeakMap<Entries, Map<string, Pins>>();
const ADDRESS = 'address';

function pin(e: Entries, name: string, version: string, kind: string, value: unknown): void {
  let all = PINS.get(e);
  if (!all) PINS.set(e, (all = new Map()));
  const key = `${name}@${version}`;
  let pins = all.get(key);
  if (!pins) all.set(key, (pins = new Map()));
  let set = pins.get(kind);
  if (!set) pins.set(kind, (set = new Set()));
  set.add(typeof value === 'string' ? value : '');
}

/** Of npm, the version in each folder a package is installed in: two copies can change places. */
const PLACES = new WeakMap<Entries, Map<string, { name: string; version: string }>>();
const INSIDE = ' inside its parent';

const known = (s: Set<string>) => new Set([...s].filter(Boolean));
const same = (x: Set<string>, y: Set<string>) => x.size === y.size && [...x].every((v) => y.has(v));

/** The first kind in which two versions of a lockfile differ about the same name@version, if any. */
function pinChange(was: Pins | undefined, now: Pins | undefined): { kind: string; from: Set<string>; to: Set<string> } | undefined {
  const of = (p: Pins | undefined, kind: string) => (p?.get(kind)?.size ? p.get(kind)! : new Set(['']));
  const hashes = [...new Set([...(was?.keys() ?? []), ...(now?.keys() ?? [])])].filter((k) => k !== ADDRESS);
  // the same hash everywhere means the same contents, so an address that only one side gives does not matter then
  const pinned = hashes.some((k) => !of(was, k).has('') && same(of(was, k), of(now, k)));
  const [x, y] = [of(was, ADDRESS), of(now, ADDRESS)];
  if (pinned ? known(x).size && known(y).size && !same(known(x), known(y)) : !same(x, y)) return { kind: ADDRESS, from: x, to: y };
  for (const kind of hashes) {
    const [from, to] = [of(was, kind), of(now, kind)];
    // a hash that was not there before says nothing about what changed, but one that is gone can hide a change
    if (known(from).size && (!same(known(from), known(to)) || (to.has('') && !from.has('')))) return { kind, from, to };
  }
  return undefined;
}

/** JSON whose top level is an object; any other value is not a lockfile, rather than one without packages. */
function object(text: string): Record<string, unknown> {
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('the lockfile does not hold an object');
  return data as Record<string, unknown>;
}

// the last "node_modules/" that is a whole folder name; a scope such as "@team-node_modules" only ends in it
const INSTALLED = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/;

function npm(text: string): Entries {
  const data = object(text) as { packages?: Record<string, { version?: string; name?: string; link?: boolean; inBundle?: boolean; resolved?: string; integrity?: string }>; dependencies?: Record<string, unknown> };
  const e: Entries = new Map();
  /** by name, the addresses that "packages" gives, with the version of each */
  const from = new Map<string, Map<string, string>>();
  const places = new Map<string, { name: string; version: string }>();
  PLACES.set(e, places);
  if (data.packages !== undefined) {
    if (!data.packages || typeof data.packages !== 'object' || Array.isArray(data.packages)) throw new Error('"packages" is not an object');
    for (const [key, pkg] of Object.entries(data.packages)) {
      // the project itself, or a workspace folder
      if (!/(?:^|\/)node_modules(?:\/|$)/.test(key)) continue;
      // Packages are known by the folder they are installed in. A different "name" there is an alias, written
      // as npm writes one, so a lockfile cannot pass another package off under a name that stays.
      const name = INSTALLED.exec(key)?.[1] ?? key;
      const version = typeof pkg.name === 'string' && pkg.name !== name ? `npm:${pkg.name}@${versionOf(pkg.version)}` : versionOf(pkg.version);
      // a linked package has no version; where it points is what changes
      put(e, name, pkg.link ? `link:${pkg.resolved}` : version);
      from.set(name, (from.get(name) ?? new Map<string, string>()).set(`${pkg.resolved}`, pkg.link ? '' : version));
      if (pkg.link) continue;
      places.set(key, { name, version: pkg.inBundle && !pkg.integrity ? version + INSIDE : version });
      // a bundled package comes inside its parent's download, whose own hash covers it
      if (pkg.resolved || !pkg.inBundle) pin(e, name, version, ADDRESS, pkg.resolved);
      if (pkg.integrity || !pkg.inBundle) pin(e, name, version, 'integrity', pkg.integrity);
    }
  }
  // npm 6 installs from "dependencies", which newer versions write beside "packages" in version 2 of the format.
  // There it gives an address where "packages" gives a version, so what says the same is not listed again.
  const walk = (deps: Record<string, unknown> | undefined, parent = '') => {
    for (const [name, raw] of Object.entries(deps ?? {})) {
      const pkg = raw as { version?: string; resolved?: string; integrity?: string; bundled?: boolean; dependencies?: Record<string, unknown> };
      const version = versionOf(pkg.version);
      const folder = `${parent}node_modules/${name}`;
      // no system has such a path, and thousands of packages below one long name would take all memory
      if (folder.length > 32_768) throw new Error('the lockfile names a folder that cannot exist');
      if (!data.packages) places.set(folder, { name, version: pkg.bundled && !pkg.integrity ? version + INSIDE : version });
      const listed = from.get(name)?.get(version) ?? from.get(name)?.get(version.replace(/^file:/, ''));
      if (listed) {
        if (pkg.integrity) pin(e, name, listed, 'integrity', pkg.integrity);
      } else if (listed === undefined) {
        put(e, name, version);
        if (pkg.resolved || !pkg.bundled) pin(e, name, version, ADDRESS, pkg.resolved);
        if (pkg.integrity || !pkg.bundled) pin(e, name, version, 'integrity', pkg.integrity);
      }
      walk(pkg.dependencies, `${folder}/`);
    }
  };
  walk(data.dependencies);
  return e;
}

const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
/** The fields of a table that hold text, such as "git https://example.com/x reference main"; text stays as it is. */
const said = (v: unknown): string =>
  typeof v === 'string' ? v : v && typeof v === 'object' ? Object.entries(v).filter(([, x]) => typeof x === 'string').map(([k, x]) => `${k} ${x}`).join(' ') : '';

// Reading TOML takes this program longer than JSON, and all other jobs wait meanwhile. Lockfiles of large projects have
// a few megabytes.
const MAX_TOML = 8 * 1024 * 1024;
/** The most hashes looked at in one lockfile; the oldest formats give all versions of a package the same list. */
const MAX_HASHES = 1_000_000;

/** Cargo.lock, poetry.lock and uv.lock: one [[package]] table per package, with name and version keys. */
function tomlPackages(text: string): Entries {
  if (text.length > MAX_TOML) throw new Error('the lockfile is too large');
  const data = parseToml(noConflict(text));
  const e: Entries = new Map();
  if (data.package !== undefined && !Array.isArray(data.package)) throw new Error('"package" is not a list');
  // until 2020 Cargo and until 2022 Poetry kept the hashes in a table of their own
  const old = (data.metadata ?? {}) as Table;
  const files = (old.files ?? {}) as Table;
  const older = (old.hashes ?? {}) as Table;
  let looked = 0;
  for (const p of listOf(data.package) as Table[]) {
    const version = versionOf(p.version);
    put(e, p.name, version);
    const name = p.name as string;
    pin(e, name, version, ADDRESS, [said(p.source), said(p.replace)].filter(Boolean).join(' replaced by '));
    const sum = old[`checksum ${name} ${version} (${said(p.source)})`];
    // each file that can be installed: Cargo has one, the Python tools a source package and a wheel per system
    const hashes = [...listOf(p.checksum), ...listOf(sum === '<none>' ? undefined : sum), ...listOf(p.files ?? files[name]), ...listOf(older[name]).map((h) => `sha256:${said(h)}`), ...listOf(p.sdist), ...listOf(p.wheels)];
    if ((looked += hashes.length) > MAX_HASHES) throw new Error('the lockfile lists too many hashes');
    for (const h of hashes.length ? hashes : ['']) pin(e, name, version, 'hash', (h as Table | undefined)?.hash ?? said(h));
  }
  return e;
}

const GO_MOD = 'go.mod hash';
function goSum(text: string): Entries {
  const e: Entries = new Map();
  for (const line of noConflict(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [mod, ver, hash, more] = line.trim().split(/\s+/);
    if (!ver || !hash || more) throw new Error('a line of go.sum does not hold a module, a version and a hash');
    const version = ver.replace(/\/go\.mod$/, '');
    put(e, mod, version);
    // the module and its go.mod file have a hash each, and often only the second is there
    pin(e, mod!, version, version === ver ? 'hash' : GO_MOD, hash);
  }
  return e;
}

function composer(text: string): Entries {
  type Place = { type?: string; url?: string; reference?: string; shasum?: string; mirrors?: unknown[] };
  type Package = { name?: string; version?: string; source?: Place; dist?: Place };
  const data = object(text) as { packages?: Package[]; 'packages-dev'?: Package[] };
  const e: Entries = new Map();
  for (const p of [...(data.packages ?? []), ...(data['packages-dev'] ?? [])]) {
    const version = versionOf(p.version);
    put(e, p.name, version);
    // Composer installs from either place, and a tag can name another commit later
    const places = [p.source, p.dist].map((at) => (at ? [at.type, at.url, at.reference].filter((x) => typeof x === 'string' && x).join(' ') : '')).filter(Boolean);
    // a preferred mirror is asked before the address itself
    if (p.source?.mirrors?.length) places.push(`source mirrors ${JSON.stringify(p.source.mirrors)}`);
    if (p.dist?.mirrors?.length) places.push(`dist mirrors ${JSON.stringify(p.dist.mirrors)}`);
    for (const at of places.length ? places : ['']) pin(e, p.name!, version, ADDRESS, at);
    pin(e, p.name!, version, 'hash', p.dist?.shasum);
  }
  return e;
}

function pipfile(text: string): Entries {
  type Package = { version?: string; ref?: string; subdirectory?: string; path?: string; file?: string; git?: string; index?: string; hashes?: unknown };
  const { _meta: meta, ...groups } = object(text);
  const e: Entries = new Map();
  const sources = ((meta as { sources?: { name?: string; url?: string; verify_ssl?: boolean }[] } | undefined)?.sources ?? []);
  // "default", "develop" and any group the project named itself
  for (const group of Object.values(groups) as Record<string, Package>[]) {
    // a package taken from git has a commit instead of a version, and one from a folder or file only its place
    // the first field that holds text: an empty version or ref does not hide the folder after it
    const text = (v: unknown) => (typeof v === 'string' ? v : '');
    for (const [name, p] of Object.entries(group ?? {})) {
      const version = versionOf(text(p.version).replace(/^==/, '') || (text(p.ref) && `git:${p.ref}`) || (text(p.path) && `path:${p.path}`) || (text(p.file) && `file:${p.file}`));
      put(e, name, version);
      const index = p.index === undefined ? sources[0] : sources.find((s) => s.name === p.index);
      pin(e, name, version, ADDRESS, [
        text(p.git) || text(p.path) || text(p.file) || text(index?.url) || text(p.index),
        text(p.ref), text(p.subdirectory), index?.verify_ssl === false ? 'without a certificate check' : '',
      ].filter(Boolean).join(' '));
      const hashes = Array.isArray(p.hashes) && p.hashes.length ? p.hashes : [''];
      for (const h of hashes) pin(e, name, version, 'hash', h);
    }
  }
  return e;
}

const READERS: Record<string, (text: string) => Entries> = {
  'package-lock.json': npm,
  'npm-shrinkwrap.json': npm,
  'Cargo.lock': tomlPackages,
  'poetry.lock': tomlPackages,
  'uv.lock': tomlPackages,
  'go.sum': goSum,
  'composer.lock': composer,
  'Pipfile.lock': pipfile,
};

/** The reader for a lockfile's name; only the table's own entries, so a file named "constructor" has none. */
function readerOf(file: string): ((text: string) => Entries) | undefined {
  const name = path.posix.basename(file.replace(/\\/g, '/'));
  // some Windows editors put a byte order mark in front, which the package managers skip as well
  return Object.hasOwn(READERS, name) ? (text) => READERS[name]!(text.replace(/^\uFEFF/, '')) : undefined;
}

/** The packages in a lockfile, or undefined for a format omnitrix cannot read. Throws when the text is not valid. */
export function lockEntries(file: string, text: string): Entries | undefined {
  return readerOf(file)?.(text);
}

export interface LockChange {
  name: string;
  from: string;
  to: string;
}

export interface LockDiff {
  file: string;
  /** false for a lockfile format omnitrix cannot read; nothing is then said about its contents */
  supported: boolean;
  /** true when one of the two versions could not be read, for example because of merge conflict markers */
  unreadable?: boolean;
  /** true when the lockfile was in the revision and is gone now */
  deleted?: boolean;
  /** new packages, or new versions next to versions that stay, as name@version */
  added: string[];
  /** packages where a version that was there before is gone, replaced by another */
  changed: LockChange[];
  /** packages that are gone entirely, as name@version */
  removed: string[];
  /** how many of each there were, when the lists were cut for a job record */
  total?: { added: number; changed: number; removed: number };
  /** true when nothing was changed or removed; unset when the contents could not be compared */
  additiveOnly?: boolean;
}

/** What is said of a lockfile that was not compared, for any reason: never that nothing changed. */
export const notChecked = (file: string): LockDiff => ({ file, supported: !!readerOf(file), unreadable: true, added: [], changed: [], removed: [] });

const sorted = (s: Set<string>) => [...s].sort();

/** The largest lockfile that is read, in bytes: a worker can write one that takes gigabytes of memory to parse. */
export const MAX_LOCKFILE = 32 * 1024 * 1024;

/** Compares two versions of a lockfile. A missing side (undefined) counts as an empty lockfile; null could not be read. */
export function diffLock(file: string, before: string | undefined | null, after: string | undefined | null): LockDiff {
  const base: LockDiff = { file, supported: true, added: [], changed: [], removed: [] };
  const read = readerOf(file);
  if (!read) return { ...base, supported: false };
  if (before === null || after === null) return { ...base, unreadable: true };
  let b: Entries;
  let a: Entries;
  try {
    b = before === undefined ? new Map() : read(before);
    a = after === undefined ? new Map() : read(after);
  } catch {
    return { ...base, unreadable: true };
  }
  const pinsB = PINS.get(b);
  const pinsA = PINS.get(a);
  // The values come from the worker's file: each is shown escaped, on one line and cut, and a long list is counted.
  // The ones that the other side does not have come first.
  const shown = (s: Set<string>, other: Set<string>) => {
    const all = [...sorted(new Set([...s].filter((v) => !other.has(v)))), ...sorted(new Set([...s].filter((v) => other.has(v))))].map((v) => {
      const one = JSON.stringify(v).slice(1, -1) || 'none';
      return one.length > 200 ? `${one.slice(0, 200)}...` : one;
    });
    return all.slice(0, 3).join(', ') + (all.length > 3 ? ` and ${all.length - 3} more` : '');
  };
  const say = (v: string, kind: string, s: Set<string>, other: Set<string>) => {
    if (!known(s).size) return `${v} without ${kind === ADDRESS ? 'an address' : kind}`;
    return `${v} ${kind === ADDRESS ? 'from' : `with ${kind}`} ${shown(s, other)}`;
  };
  const placesA = PLACES.get(a);
  for (const [folder, was] of PLACES.get(b) ?? []) {
    const now = placesA?.get(folder);
    // where a version comes or goes as well, the list below names the package
    if (!now || was.version === now.version || was.version === now.version + INSIDE || !same(b.get(was.name)!, a.get(was.name)!)) continue;
    base.changed.push({ name: folder, from: was.version, to: now.version });
  }
  for (const name of [...new Set([...b.keys(), ...a.keys()])].sort()) {
    const was = b.get(name);
    const now = a.get(name);
    for (const v of was && now ? sorted(was).filter((v) => now.has(v)) : []) {
      const d = pinChange(pinsB?.get(`${name}@${v}`), pinsA?.get(`${name}@${v}`));
      if (d) base.changed.push({ name, from: say(v, d.kind, d.from, d.to), to: say(v, d.kind, d.to, d.from) });
      // go.sum lists many modules by their go.mod only; a hash of the module itself means that its code is used now
      else if (pinsB?.get(`${name}@${v}`)?.has(GO_MOD) && !pinsB.get(`${name}@${v}`)!.has('hash') && pinsA?.get(`${name}@${v}`)?.has('hash')) base.added.push(`${name}@${v}`);
    }
    if (!was) for (const v of sorted(now!)) base.added.push(`${name}@${v}`);
    else if (!now) for (const v of sorted(was)) base.removed.push(`${name}@${v}`);
    else if ([...was].some((v) => !now.has(v))) base.changed.push({ name, from: sorted(was).join(', '), to: sorted(now).join(', ') });
    else for (const v of sorted(now).filter((v) => !was.has(v))) base.added.push(`${name}@${v}`);
  }
  base.additiveOnly = !base.changed.length && !base.removed.length;
  return base;
}

/** The most entries of each list, and characters of each text, that a job record keeps; get_results shows fewer. */
const RECORDED = 100;
const RECORDED_TEXT = 1000;

/**
 * The comparison as a job record keeps it. A regenerated lockfile can change tens of thousands of packages, and
 * every look at the job list reads the whole record again, so long lists are cut and their lengths are kept.
 * A name or version is the worker's text and can be of any length, so it is cut too.
 */
export function forRecord(d: LockDiff): LockDiff {
  const total = { added: d.added.length, changed: d.changed.length, removed: d.removed.length };
  const long = (s: string) => s.length > RECORDED_TEXT;
  const texts = [...d.added.slice(0, RECORDED), ...d.removed.slice(0, RECORDED), ...d.changed.slice(0, RECORDED).flatMap((c) => [c.name, c.from, c.to])];
  if (Math.max(total.added, total.changed, total.removed) <= RECORDED && !texts.some(long)) return d;
  const cut = (s: string) => (long(s) ? `${s.slice(0, RECORDED_TEXT)}...` : s);
  return {
    ...d,
    added: d.added.slice(0, RECORDED).map(cut),
    changed: d.changed.slice(0, RECORDED).map((c) => ({ name: cut(c.name), from: cut(c.from), to: cut(c.to) })),
    removed: d.removed.slice(0, RECORDED).map(cut),
    total,
  };
}

/** How many packages were added, changed and removed, also when the lists were cut. */
export function lockTotals(d: LockDiff): { added: number; changed: number; removed: number } {
  return d.total ?? { added: d.added.length, changed: d.changed.length, removed: d.removed.length };
}

function list(items: string[], max = 3): string {
  return items.slice(0, max).join(', ') + (items.length > max ? ', ...' : '');
}

/** One line, such as "package-lock.json: 2 added, 1 changed (a 1.0.0 -> 2.0.0), 0 removed". */
export function describeLock(d: LockDiff): string {
  const file = sayName(d.file);
  const n = lockTotals(d);
  if (d.deleted) return `${file} was deleted${n.removed ? `; it listed ${n.removed} package${n.removed === 1 ? '' : 's'} (${list(d.removed.map(sayName))})` : ''}`;
  if (!d.supported) return `${file} changed; omnitrix cannot read this format, so review it by hand`;
  if (d.unreadable) return `${file} was not checked: it could not be read as a lockfile (it may be too large or hold merge conflict markers, or git may have failed to read it); review it by hand`;
  if (!d.added.length && d.additiveOnly) return `${file}: no package changes`;
  const added = d.added.length ? ` (${list(d.added.map(sayName))})` : '';
  if (d.additiveOnly) return `${file}: ${n.added} added${added}, nothing changed or removed`;
  const changed = d.changed.length ? ` (${list(d.changed.map((c) => `${sayName(c.name)} ${sayName(c.from)} -> ${sayName(c.to)}`))})` : '';
  const removed = d.removed.length ? ` (${list(d.removed.map(sayName))})` : '';
  return `${file}: ${n.added} added${added}, ${n.changed} changed${changed}, ${n.removed} removed${removed}`;
}

function git(cwd: string, args: string[], maxBuffer = 256 * 1024 * 1024): { ok: boolean; out: string; cut: boolean } {
  const r = gitSync(['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer });
  return { ok: r.status === 0, out: r.stdout ?? '', cut: (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS' };
}

/**
 * Compares the lockfiles in a repository's working copy with a revision, by default HEAD. Without named
 * files it checks every lockfile that differs from that revision, including new ones git does not track yet.
 */
export function checkLockfiles(repo: string, rev = 'HEAD', named?: string[]): LockDiff[] {
  const top = git(repo, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new Error(`${repo} is not inside a git repository`);
  // real paths on both sides: git prints the long, resolved form, while the folder given may be a Windows
  // short name (RUNNER~1) or go through a link (/var and /private/var on macOS)
  const real = (p: string) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const root = real(top.out.trim());
  if (!git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).ok) throw new Error(`there is no commit "${rev}" in ${root}`);
  let targets: string[];
  if (named?.length) {
    const from = real(repo);
    targets = named.map((f) => {
      const full = path.resolve(from, f);
      let rel = path.relative(root, full);
      // The name may be spelled another way than git's: in other letter case, or through a link. A link that leads
      // outside keeps its own name, and the look at the file below refuses it.
      if (!networkPath(full)) {
        const found = path.relative(root, path.join(real(path.dirname(full)), path.basename(full)));
        if (!leaves(found)) rel = found;
      }
      if (!rel || leaves(rel)) throw new Error(`${f} is outside the repository ${root}`);
      return rel.replace(/\\/g, '/');
    });
  } else {
    // an empty answer from a failed command would read as "no lockfile changed"
    const listed = (args: string[]) => {
      const r = git(root, args);
      if (!r.ok) throw new Error(`git could not list the changed files in ${root}`);
      return r.out.split('\0');
    };
    const changed = listed(['diff', '--name-only', '--no-renames', '-z', rev, '--']);
    const untracked = listed(['ls-files', '--others', '--exclude-standard', '-z']);
    targets = [...new Set([...changed, ...untracked].filter((f) => f && isLockfile(f)))].sort();
  }
  // Where letter case does not matter, a file or folder can be called otherwise on disk than in git. That file must
  // not look like a new one, so a name that the revision does not have is looked for in any case.
  let names: string[] | undefined;
  const asInGit = (f: string): string => {
    names ??= git(root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', rev]).out.split('\0');
    if (names.includes(f)) return f;
    const other = names.find((n) => n.toLowerCase() === f.toLowerCase());
    // on a disk that does tell them apart these are two files
    return other && !networkPath(path.join(root, f)) && real(path.join(root, other)) === real(path.join(root, f)) ? other : f;
  };
  return targets.map((given) => {
    const f = asInGit(given);
    const before = git(root, ['cat-file', 'blob', `${rev}:${f}`], MAX_LOCKFILE);
    const file = path.join(root, f);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(file);
    } catch (err) {
      // ENOTDIR: a file now stands where the lockfile's folder was, so the lockfile is gone
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && (err as NodeJS.ErrnoException).code !== 'ENOTDIR') throw err;
    }
    // a link, here or in a parent folder, can lead outside the repository, and a folder cannot be read
    if (stat && (!stat.isFile() || !inside(file, root))) return notChecked(f);
    // cat-file fails in the same way for a file that is not there and for one it cannot read; the list of files tells
    const absent = () => {
      const listed = git(root, ['ls-tree', '-z', '--full-tree', rev, f]);
      return listed.ok && !listed.out;
    };
    const was = before.ok ? before.out : !before.cut && absent() ? undefined : null;
    if (!stat) {
      if (was === undefined) throw new Error(`there is no ${f} in ${root}, on disk or in ${rev}`);
      return { ...diffLock(f, was, undefined), deleted: true, additiveOnly: false };
    }
    return diffLock(f, was, stat.size > MAX_LOCKFILE ? null : fs.readFileSync(file, 'utf8'));
  });
}
