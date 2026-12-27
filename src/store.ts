// Everything omnitrix keeps lives in one folder, ~/.omnitrix unless OMNITRIX_HOME says otherwise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeModel } from './models.js';
import { hideSignIns, restOfValue } from './sign-in-values.js';
import { getProvider } from './providers.js';
import { loadTeam, secretsInAddress } from './team.js';
import type { Account, AccountHealth, Config, ModelInfo, Settings } from './types.js';

export function homeDir(): string {
  return process.env.OMNITRIX_HOME || path.join(os.homedir(), '.omnitrix');
}

export const files = {
  config: () => path.join(homeDir(), 'config.json'),
  secrets: () => path.join(homeDir(), 'secrets.json'),
  ledger: () => path.join(homeDir(), 'usage.jsonl'),
  health: () => path.join(homeDir(), 'health.json'),
  quota: () => path.join(homeDir(), 'quota.json'),
  lead: () => path.join(homeDir(), 'lead-quota.json'),
  stats: () => path.join(homeDir(), 'stats.json'),
  jobs: () => path.join(homeDir(), 'jobs'),
  outputs: () => path.join(homeDir(), 'outputs'),
  profiles: () => path.join(homeDir(), 'profiles'),
  worktrees: () => path.join(homeDir(), 'worktrees'),
  seats: () => path.join(homeDir(), 'seats'),
  owners: () => path.join(homeDir(), 'owners'),
  dashboard: () => path.join(homeDir(), 'dashboard.json'),
  /** one line per reminder the hook in hooks/nudge.mjs gave Claude */
  nudges: () => path.join(homeDir(), 'nudges.jsonl'),
  /** briefs written by omnitrix handover */
  handover: () => path.join(homeDir(), 'handover'),
  /** when the first setup began and ended, and when the first job after it was accepted */
  setup: () => path.join(homeDir(), 'setup.json'),
};

/** What job ids look like (see newId in engine.ts). Anything else could name a file outside the jobs folder. */
export const JOB_ID = /^j[0-9a-z]{4,40}$/;

/**
 * A path with links followed as far as it exists; the missing rest is added back unchanged. The path is not
 * tidied first: in "link/../x" the system leaves through the link's target, not back to the link's folder.
 * A link whose target is missing still leads to that target, which is where a file made through it would go.
 */
function realish(p: string, links = 0): string {
  if (links > 40) throw new Error('too many links');
  // a relative path, "D:x" on Windows included, is resolved as before; callers pass full paths
  const full = path.isAbsolute(p) ? p : path.resolve(p);
  try {
    return fs.realpathSync.native(full);
  } catch {
    let target: string | undefined;
    try {
      target = fs.readlinkSync(full);
    } catch {
      // not a link
    }
    if (target !== undefined) return realish(path.isAbsolute(target) ? target : `${path.dirname(full)}${path.sep}${target}`, links + 1);
    const up = path.dirname(full);
    return up === full ? full : path.join(realish(up, links), path.basename(full));
  }
}

export { networkPath } from './netpath.js';

/** True when a path from path.relative leaves its folder. A name that only starts with two dots, such as "..cache", stays inside. */
export function leaves(rel: string): boolean {
  // path.relative joins with path.sep only; on Linux and macOS a backslash belongs to a name
  return rel.split(path.sep)[0] === '..' || path.isAbsolute(rel);
}

/** On Windows a folder outside the user's own takes the permissions of its drive, which often let every user in; file modes do nothing there. */
export function homeMayBeShared(): boolean {
  return process.platform === 'win32' && !inside(homeDir(), os.homedir());
}

/** Follows links as `inside` does, each path once: for a check of many files against the same folders, done in one go. */
export function follower(): (p: string) => string {
  const seen = new Map<string, string>();
  return (p) => {
    const real = seen.get(p) ?? realish(p);
    seen.set(p, real);
    return real;
  };
}

/** True when `child` is `parent` or inside it, after following links as far as each path exists. */
export function inside(child: string, parent: string, follow: (p: string) => string = realish): boolean {
  try {
    const c = follow(child);
    const p = follow(parent);
    const rel = path.relative(p, c);
    return !leaves(rel);
  } catch {
    return false;
  }
}

export function processAlive(pid: number | undefined): boolean {
  // signal 0 to a negative number checks a whole process group, or every process the user may signal (-1)
  if (!pid || !Number.isFinite(pid) || pid < 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0); // signal 0 only checks that the process exists
    return true;
  } catch (err) {
    // EPERM means it exists but belongs to someone else
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export const defaultSettings: Settings = {
  protectPrivate: true,
  resultPreviewChars: 1500,
  jobTimeoutSec: 900,
  mode: 'balanced',
  bannedProviders: [],
  pins: {},
};

export function ensureHome(): void {
  for (const dir of [homeDir(), files.jobs(), files.outputs(), files.profiles(), files.worktrees()]) {
    // keys, prompts and results live here; on macOS and Linux only the owner may read them
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // a folder made by an older version keeps its old permissions unless they are tightened
  if (process.platform !== 'win32') fs.chmodSync(homeDir(), 0o700);
}

const pause = new Int32Array(new SharedArrayBuffer(4));

// A lock that names no readable process and is older than this was left half-written by a crash.
const STALE_LOCK_MS = 10_000;
// A lock is held for milliseconds. One this old whose process still runs was left by a crash, and the system has
// since given its process id to another program, which will never remove it. A holder paused for a minute or two
// (a debugger, a slow disk) keeps its lock.
const LIVE_LOCK_MS = 10 * 60_000;
// After this long, the change goes ahead without the lock rather than hang the caller.
const LOCK_WAIT_MS = 5_000;

/** The text the holder wrote into the lock, or undefined while there is none to read. */
function lockHolder(lock: string): string | undefined {
  try {
    return fs.readFileSync(lock, 'utf8') || undefined;
  } catch {
    return undefined;
  }
}

/** True when a lock was left by a process that is gone, so it can be taken over at once. */
function abandoned(lock: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(lock, 'utf8');
  } catch {
    return false; // gone already, or being replaced
  }
  const pid = Number(text.split(' ')[0]);
  if (Number.isInteger(pid) && pid > 0 && !processAlive(pid)) return true;
  const limit = Number.isInteger(pid) && pid > 0 ? LIVE_LOCK_MS : STALE_LOCK_MS;
  try {
    return Date.now() - fs.statSync(lock).mtimeMs > limit;
  } catch {
    return false;
  }
}

/**
 * Delete a lock whose process is gone. Only one waiter at a time may do this, and it looks again while it may:
 * otherwise a second waiter that saw the same old lock could delete the fresh lock that the first one just took.
 */
function removeAbandoned(lock: string, mine: string): void {
  const guard = `${lock}.takeover`;
  let fd: number;
  try {
    fd = fs.openSync(guard, 'wx');
  } catch {
    // Another waiter is taking over. The guard names its holder too, so one left by a crash is cleared at once,
    // and one whose holder lives is never cleared, however long the system paused that holder.
    if (abandoned(guard)) fs.rmSync(guard, { force: true });
    return;
  }
  try {
    fs.writeSync(fd, mine);
    // Another waiter that cleared this guard by mistake may be taking over now; then leave the lock to it.
    if (abandoned(lock) && lockHolder(guard) === mine) fs.rmSync(lock, { force: true });
  } finally {
    fs.closeSync(fd);
    if (lockHolder(guard) === mine) fs.rmSync(guard, { force: true });
  }
}

/**
 * Run `fn` while holding a lock file beside `file`. Several omnitrix processes change the same files
 * (verdicts, account health, quota readings, keys) by reading, changing and writing them; without the
 * lock, one process's write silently replaces another's.
 */
export function withLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The wait counts from the last change of holder: busy processes that pass the lock on are working,
  // and only one holder that keeps it this long is treated as stuck.
  let deadline = Date.now() + LOCK_WAIT_MS;
  let holder: string | undefined;
  let fd: number | undefined;
  let looked = Date.now();
  // the lock names its holder, so a lock left by a crashed process is recognised at once
  const mine = `${process.pid} ${Math.random().toString(36).slice(2)}`;
  while (fd === undefined) {
    try {
      const opened = fs.openSync(lock, 'wx');
      try {
        fs.writeSync(opened, mine);
      } catch (err) {
        // an empty lock left behind would hold up the next processes and then let them go ahead together
        fs.closeSync(opened);
        fs.rmSync(lock, { force: true });
        throw err;
      }
      fd = opened;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Windows answers EPERM while another process is deleting the lock
      if (code !== 'EEXIST' && code !== 'EPERM') throw err;
      if (abandoned(lock)) removeAbandoned(lock, mine);
      const now = lockHolder(lock);
      if (now !== undefined && now !== holder) {
        holder = now;
        deadline = Date.now() + LOCK_WAIT_MS;
      }
      // Time in which the system paused this process is not time that the holder kept the lock.
      const t = Date.now();
      if (t - looked > 1000) deadline = Math.max(deadline, t + LOCK_WAIT_MS);
      looked = t;
      if (Date.now() > deadline) {
        process.stderr.write(`omnitrix: ${path.basename(file)} stayed locked for ${LOCK_WAIT_MS / 1000} s; changing it without the lock\n`);
        break;
      }
      Atomics.wait(pause, 0, 0, 5);
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
      fs.rmSync(lock, { force: true });
    }
  }
}

/** Write to a temp file then rename, so no reader ever sees half a file. */
export function writeJson(file: string, data: unknown, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  // flushed to disk before the rename, so a power cut cannot leave the renamed file empty
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeSync(fd, JSON.stringify(data, null, 2) + '\n');
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  fs.closeSync(fd);
  // Windows refuses the rename while a virus scanner or indexer has the target open. That clears within
  // moments, so wait and retry. Writing the target in place instead would let other processes read it empty.
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      Atomics.wait(pause, 0, 0, 25);
    }
  }
}

/** Text without the byte order mark that Notepad and Windows PowerShell put at the start of a file; JSON has none. */
export function withoutMark(text: string): string {
  return text.replace(/^\uFEFF/, '');
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/**
 * A missing file is an empty configuration. A file that exists but cannot be read or parsed is an error,
 * because the next save would write the empty one over it and lose every account.
 */
function readConfig(): Config | null {
  let text: string;
  try {
    text = withoutMark(fs.readFileSync(files.config(), 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`the config file ${files.config()} cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'}); it was left as it is`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`the config file ${files.config()} is not valid JSON; fix it or move it away, then add the accounts again`);
  }
  const cfg = parsed as Partial<Config> | null;
  const accounts = cfg?.accounts;
  if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg) || (cfg.settings != null && (typeof cfg.settings !== 'object' || Array.isArray(cfg.settings))) || (accounts != null && (!Array.isArray(accounts) || !accounts.every((a) => a && typeof a === 'object')))) {
    throw new Error(`the config file ${files.config()} does not hold a valid configuration; fix it or move it away`);
  }
  // nothing can stand in for an id, and leaving the account out would lose it at the next save
  const nameless = accounts?.findIndex((a) => typeof a.id !== 'string' || !a.id) ?? -1;
  if (nameless >= 0) throw new Error(`account number ${nameless + 1} in the config file ${files.config()} has no id; give it one, as text of its own`);
  const taken = accounts?.findIndex((a) => a.id in {}) ?? -1;
  if (taken >= 0) throw new Error(`account number ${taken + 1} in the config file ${files.config()} has the id "${accounts![taken]!.id}", which cannot be used; give it another one`);
  return cfg as Config;
}

/** A model as saved, with scores for every skill, or nothing when the entry names no model. */
function savedModel(m: ModelInfo | string | null): ModelInfo[] {
  if (typeof m === 'string' && m) return [makeModel(m)];
  if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id) return [];
  const known = m.skills && typeof m.skills === 'object' ? m.skills : undefined;
  const { skills } = makeModel(m.id);
  const kinds = Object.keys(skills) as (keyof ModelInfo['skills'])[];
  if (known && kinds.every((k) => typeof known[k] === 'number')) return [m];
  for (const k of kinds) if (typeof known?.[k] === 'number') skills[k] = known[k];
  return [{ ...m, skills }];
}

export function loadConfig(): Config {
  const cfg = readConfig();
  // a copy of the defaults for each load, so a change to one loaded config never reaches the next
  if (!cfg) return { version: 1, accounts: [], settings: structuredClone(defaultSettings) };
  // a setting that is null counts as one that is not there
  cfg.settings = { ...structuredClone(defaultSettings), ...Object.fromEntries(Object.entries(cfg.settings ?? {}).filter(([, v]) => v !== null)) };
  cfg.accounts ??= [];
  if (cfg.settings.team) {
    // the developer's own account wins when an id is used by both
    const own = new Set(cfg.accounts.map((a) => a.id));
    cfg.accounts.push(...loadTeam(cfg.settings.team).accounts.filter((a) => !own.has(a.id)));
  }
  for (const a of cfg.accounts) {
    // a hand-edited account without a valid job limit runs one job at a time, rather than without any limit
    if (!Number.isInteger(a.concurrency) || a.concurrency < 1) a.concurrency = 1;
    // a key setting is text such as "env:NAME" or "secret"; a number here stopped every worker from starting
    if (a.apiKey !== undefined && typeof a.apiKey !== 'string') delete a.apiKey;
    // without this, private work would go to a provider that may train on prompts; what the provider is known for decides
    const spec = getProvider(a.provider);
    if (typeof a.trainsOnData !== 'boolean') a.trainsOnData = !!spec?.trainsOnData;
    // nobody was asked about the Gemini CLI before 0.1.18 or about Antigravity before 0.8.39, nor about OpenCode until later, so a "no" saved then says nothing
    else if (!a.trainsOnData && !a.saidNoTraining && !a.team && spec?.trainingMarkedLate) Object.assign(a, { trainsOnData: true, askTraining: true });
    a.models = Array.isArray(a.models) ? a.models.flatMap(savedModel) : [];
    if (!a.limits || typeof a.limits !== 'object') a.limits = {};
  }
  return cfg;
}

export function saveConfig(cfg: Config): void {
  ensureHome();
  // team accounts come from the team file on every load; saving them would freeze an old copy here
  writeJson(files.config(), { ...cfg, accounts: cfg.accounts.filter((a) => !a.team) });
}

/**
 * Change the configuration under its lock: read the latest copy, apply `change`, save. Every change goes
 * through here, so a command that waited for a provider never writes back a copy that is out of date.
 * `change` must not wait for anything; fetch first, then change.
 */
export function updateConfig<T>(change: (cfg: Config) => T): T {
  ensureHome();
  return withLock(files.config(), () => {
    const cfg = loadConfig();
    const result = change(cfg);
    saveConfig(cfg);
    return result;
  });
}

/** Remove a model the provider no longer serves, so the router stops choosing it. */
export function dropModel(accountId: string, modelId: string): void {
  updateConfig((cfg) => {
    const acc = findAccount(cfg, accountId);
    // a team account is rebuilt from the team file on every load; its model rests instead (see the engine)
    if (!acc || acc.team || !acc.models.some((m) => m.id === modelId)) return;
    acc.models = acc.models.filter((m) => m.id !== modelId);
    // the provider may still list it, so the next refresh of the list must not bring it back at once
    acc.skipModels = { ...acc.skipModels, [modelId]: Date.now() };
  });
}

export function findAccount(cfg: Config, id: string): Account | undefined {
  return cfg.accounts.find((a) => a.id === id);
}

type Secrets = Record<string, string>;

/**
 * The saved keys, in an object without a prototype, so an account id such as "constructor" or "__proto__"
 * is an ordinary entry. A missing file is empty; a file that exists but cannot be read or parsed is an
 * error, because writing over it would erase every key in it.
 */
export function readSecrets(): Secrets {
  let text: string;
  try {
    text = withoutMark(fs.readFileSync(files.secrets(), 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return Object.create(null) as Secrets;
    throw new Error(`the secrets file ${files.secrets()} cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'}); it was left as it is`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`the secrets file ${files.secrets()} is not valid JSON; fix it or move it away, then add the keys again`);
  }
  // a string would become one key per character, and the next save would write those over it
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`the secrets file ${files.secrets()} does not hold saved keys; fix it or move it away, then add the keys again`);
  }
  return Object.assign(Object.create(null) as Secrets, parsed);
}

export function setSecret(accountId: string, value: string): void {
  ensureHome();
  withLock(files.secrets(), () => {
    const all = readSecrets();
    all[accountId] = value;
    writeJson(files.secrets(), all, 0o600);
  });
}

export function deleteSecret(accountId: string): void {
  withLock(files.secrets(), () => {
    const all = readSecrets();
    if (Object.hasOwn(all, accountId)) {
      delete all[accountId];
      writeJson(files.secrets(), all, 0o600);
    }
  });
}

/**
 * Whether the name of a key variable is more likely the key itself, pasted in its place: it could not be the name of
 * a variable, it has the form of a known kind of key, or it is a long run of letters and digits, also with underscores
 * when it has small letters and a digit inside a word. A variable that is set under that name settles it: then it is a name.
 */
export function looksLikeKey(name: string): boolean {
  if (process.env[name] !== undefined) return false;
  return !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || hideShapes(name) !== name || (name.length >= 20 && (name.includes('_') ? /[a-z]/.test(name) && /\d[A-Za-z]/.test(name) : /\d/.test(name)));
}

/** Whether an account's settings seem to hold its key where the name of a variable belongs. Versions up to 0.9.0 saved it. */
export function keyAsName(account: Account): boolean {
  return !!account.apiKey?.startsWith('env:') && looksLikeKey(account.apiKey.slice(4));
}

/** The name of the variable that an account's key is read from. Never the key: a name that may be one counts as none. */
export function keyVariable(account: Account): string | undefined {
  const name = account.apiKey?.startsWith('env:') ? account.apiKey.slice(4) : '';
  return name && !looksLikeKey(name) ? name : undefined;
}

/** The start of the refusal that omnitrix writes itself when it has no key to send. */
export const NO_KEY = 'no API key for ';

/** A saved refusal without the key that an older version named in it, taking it for the name of a variable. */
export function cleanRefusal<T>(text: T): T | string {
  return typeof text === 'string' && text.includes(NO_KEY) ? redact(text) : text;
}

/** Resolve the API key of an account. Never log the return value. */
export function resolveKey(account: Account): string | undefined {
  const ref = account.apiKey;
  if (!ref) return undefined;
  if (ref.startsWith('env:')) return known(process.env[ref.slice(4)] || undefined);
  if (ref === 'secret') {
    let all: Secrets;
    try {
      all = readSecrets();
    } catch {
      return undefined;
    }
    const key = all[account.id];
    return known(typeof key === 'string' ? key : undefined);
  }
  return undefined;
}

// Every key omnitrix has handed to a driver, so redact() can hide it even when it has no familiar prefix.
const knownKeys = new Set<string>();
function known(key: string | undefined): string | undefined {
  if (key && key.length >= 12) knownKeys.add(key);
  return key;
}

/**
 * Account and model rests by id, in an object without a prototype, so an id such as "__proto__" is an
 * ordinary entry. The file only holds rests that end anyway, so a damaged entry is dropped: one null entry
 * used to stop every later update.
 */
export function loadHealth(): Record<string, AccountHealth> {
  const raw = readJson<unknown>(files.health(), {});
  const health = Object.create(null) as Record<string, AccountHealth>;
  for (const [id, h] of Object.entries(raw ?? {})) if (h && typeof h === 'object' && !Array.isArray(h)) health[id] = { ...h, ...('reason' in h ? { reason: cleanRefusal(h.reason) } : {}) } as AccountHealth;
  return health;
}

/** Stamps each entry with the time it was written, so readers can tell which process saw the account last. */
export function saveHealth(update: Record<string, AccountHealth>): void {
  withLock(files.health(), () => writeHealth(loadHealth(), update));
}

/**
 * Decides an account's new health from the entry on disk, under the lock, so that no other process can write in
 * between; `change` returns undefined to leave the entry as it is. Returns what was written.
 */
export function updateHealth(id: string, change: (current: AccountHealth | undefined) => AccountHealth | undefined): AccountHealth | undefined {
  return withLock(files.health(), () => {
    const merged = loadHealth();
    const next = change(merged[id]);
    if (!next) return undefined;
    return writeHealth(merged, { [id]: next })[id];
  });
}

/** Forgets an account and its models, so that a later account with the same id does not start with their state. */
export function dropHealth(id: string): void {
  withLock(files.health(), () => {
    const all = loadHealth();
    writeJson(files.health(), Object.fromEntries(Object.entries(all).filter(([key]) => key !== id && !key.startsWith(`${id}/`))));
  });
}

function writeHealth(merged: Record<string, AccountHealth>, update: Record<string, AccountHealth>): Record<string, AccountHealth> {
  const now = Date.now();
  for (const [id, h] of Object.entries(update)) merged[id] = { ...h, at: h.at ?? now };
  // model pauses (keys "account/model") that have run out carry no information, so they are dropped
  for (const [id, h] of Object.entries(merged)) if (id.includes('/') && h.state === 'cooling' && (h.until ?? 0) <= now) delete merged[id];
  writeJson(files.health(), merged);
  return merged;
}

export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'account';
}

export function uniqueAccountId(cfg: Config, base: string): string {
  const root = slug(base);
  let id = root;
  let n = 2;
  // every object has a "constructor", so a list by id would find that one
  while (findAccount(cfg, id) || id in {}) id = `${root}-${n++}`;
  return id;
}

// A worker chooses the names of the files it commits and of the packages in its lockfiles, and Claude reads
// them inside omnitrix's own sentences. Characters that break a line or hide or reverse text become '?'.
const HIDING = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;
// ASCII letters, digits and the signs of paths and versions read as a name and nothing else. Letters of other
// scripts can look like a space or a colon, so a name with any of them is quoted.
const PLAIN = /^[A-Za-z0-9._/@+~=-]+$/;

/** A worker-chosen name as Claude sees it in a list: cleaned, and cut when long. */
export function shortName(name: string): string {
  const s = hideSignIns(name).replace(HIDING, '?');
  if (s.length <= 300) return s;
  // never the first half of a character whose second half is cut off
  const end = /[\uD800-\uDBFF]/.test(s[299]!) ? 299 : 300;
  return `${s.slice(0, end)}...`;
}

/** A worker-chosen name inside a sentence: quoted unless it is plain, so it cannot pass for omnitrix's words. */
export function sayName(name: string): string {
  const s = shortName(name);
  return PLAIN.test(s) ? s : JSON.stringify(s);
}

/** Up to `max` worker-chosen names inside a sentence, and how many more there are. */
export function sayNames(names: string[], max = 5): string {
  return names.slice(0, max).map(sayName).join(', ') + (names.length > max ? ` and ${names.length - max} more` : '');
}

/** Hide anything that looks like a secret before it is shown or saved. */
let learnedFrom = '';
let keyEnvNames: string[] = [];
/** The passwords and keys in saved addresses with the text around them, because a short one alone could be any word. */
let inAddresses: [from: string, to: string][] = [];

/**
 * Makes every configured account's key known to redact, not only those this process has used: a worker on one
 * account, or the test code it wrote, can print another account's key. The files are read again only when they
 * changed; keys kept in environment variables are looked up each time, as they are cheap to read.
 */
function learnKeys(): void {
  const stamp = [files.config(), files.secrets()]
    .map((f) => {
      try {
        const s = fs.statSync(f);
        return `${f}:${s.mtimeMs}:${s.size}`;
      } catch {
        return `${f}:-`;
      }
    })
    .join('|');
  if (stamp !== learnedFrom) {
    try {
      const accounts = loadConfig().accounts;
      keyEnvNames = accounts.flatMap((a) => (a.apiKey?.startsWith('env:') ? [a.apiKey.slice(4)] : []));
      inAddresses = accounts.flatMap((a) => addressSecrets(a.baseUrl));
      for (const a of accounts) {
        if (a.apiKey === 'secret') resolveKey(a);
        else if (keyAsName(a)) known(a.apiKey!.slice(4));
      }
      // only once read: a file held by another program for a moment is read again at the next call
      learnedFrom = stamp;
    } catch {
      // no config yet, or one that cannot be read: the keys already known are still hidden
    }
  }
  for (const name of keyEnvNames) known(process.env[name] || undefined);
}

/** What to hide of an address that an older version, or a person, saved with a password or a key in it. */
function addressSecrets(address: unknown): [from: string, to: string][] {
  if (typeof address !== 'string') return [];
  // messages show it as it was saved or as a program wrote it anew
  const forms = [address, ...(URL.canParse(address) ? [new URL(address).href] : [])];
  return forms.flatMap((form) => {
    const { login, params } = secretsInAddress(form);
    for (const value of [login?.slice(login.indexOf(':') + 1), ...params.map((p) => p.value)]) known(value);
    return [...(login ? [[`//${login}@`, '//***@']] : []), ...params.map((p) => [`${p.name}=${p.value}`, `${p.name}=***`])] as [string, string][];
  });
}

/**
 * Hides each private key from its first line to its last. One expression for both would read a text with many
 * first lines and no last line again and again.
 */
function hidePrivateKeys(text: string): string {
  const first = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g;
  const last = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g;
  let out = '';
  let at = 0;
  for (let begin = first.exec(text); begin; begin = first.exec(text)) {
    last.lastIndex = first.lastIndex;
    if (!last.test(text)) break;
    out += `${text.slice(at, begin.index)}-----PRIVATE KEY***-----`;
    at = last.lastIndex;
    first.lastIndex = at;
  }
  return out + text.slice(at);
}

/** Hides each signed web token, three parts joined by dots. The first part is read once, however often "eyJ" is in it. */
function hideTokens(text: string): string {
  const first = /\beyJ[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*/g;
  const rest = /\.[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*/y;
  let out = '';
  let at = 0;
  for (let begin = first.exec(text); begin; begin = first.exec(text)) {
    rest.lastIndex = first.lastIndex;
    if (!rest.test(text)) continue;
    out += `${text.slice(at, begin.index)}jwt-***`;
    at = rest.lastIndex;
    first.lastIndex = at;
  }
  return out + text.slice(at);
}

/** `cut` says that the start of the text was cut off, so that it can begin with the rest of a key, which looks like none. */
export function redact(text: string, cut = false): string {
  learnKeys();
  let out = hideSignIns(text, cut);
  const rest = cut ? restOfValue(out, knownKeys) : 0;
  if (rest) out = `***${out.slice(rest)}`;
  for (const [from, to] of inAddresses) out = out.split(from).join(to);
  for (const key of knownKeys) out = out.split(key).join('***');
  return hideShapes(out);
}

// A whole curl command, with the lines that a \ (or ^ or ` on Windows) joins to it, and the password after -u or --user
// in it. A value that is a variable or a placeholder is left, as code in an answer has to stay usable.
const CURL = /\bcurl(?:\.exe)?\s[^\n]*(?:(?<=[\\^`]\r?)\n[^\n]*){0,1000}/gi;
const CURL_USER = /(\s(?:-[a-z]{0,8}u|--(?:proxy-)?user)[ =]?)(?:(["'])([^"':\n]*:)(?![$%<{])[^"'\n]+\2|([^\s:"']+:)(?![$%<{])[^\s"']+)/gi;

/**
 * Hides what has the form of a secret, whoever it belongs to. "At least 8" is written as X{8}X* and not as X{8,}, which
 * ends in a RangeError on a run of many millions of characters.
 */
function hideShapes(text: string): string {
  const out = hidePrivateKeys(text)
    .replace(/\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20}[A-Za-z0-9_]*/g, '$1_***')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***')
    .replace(/\b(xox[abprs])-[A-Za-z0-9-]{10}[A-Za-z0-9-]*/g, '$1-***');
  return hideTokens(out)
    .replace(/\bAIza[0-9A-Za-z_-]{30}[0-9A-Za-z_-]*/g, 'AIza***')
    .replace(/\bSG\.[\w-]{16}[\w-]*\.[\w-]{16}[\w-]*/g, 'SG.***')
    .replace(/\bfw_[A-Za-z0-9]{16}[A-Za-z0-9]*/g, 'fw_***')
    // a sign-in's refresh token; a digit and a capital tell it from a name in code
    .replace(/\brt_(?=[\w-]{0,200}\d)(?=[\w-]{0,200}[A-Z])[\w.-]{32}[\w.-]*/g, 'rt_***')
    .replace(/\bglpat-[A-Za-z0-9_-]{16}[A-Za-z0-9_-]*/g, 'glpat-***')
    .replace(/\bnpm_[A-Za-z0-9]{30}[A-Za-z0-9]*/g, 'npm_***')
    .replace(/\b(sk|pk|rk|gsk|xai|nvapi|hf)[-_][A-Za-z0-9_\-]{12}[A-Za-z0-9_\-]*/g, '$1-***')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]{12}[A-Za-z0-9._\-]*/gi, '$1***')
    // Basic carries the user name and password, only encoded
    .replace(/(Basic\s+)[A-Za-z0-9+/]{8}[A-Za-z0-9+/]*={0,2}/gi, '$1***')
    // a value that is nothing but the name of a variable, as in process.env.NAME, is code and gives nothing away
    .replace(/((?:\\?["'])?(api[_-]?key|secret[_-]?(?:access[_-]?)?key|authorization|x-api-key|token|password|passwd|secret)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)(?!(?:process\.env(?:\.\w+|\[["']\w+["']\])|os\.environ(?:\.get\(["']\w+["']\)|\[["']\w+["']\]))[!;)]*(?:[\s,}]|$))[^"\s,}]{8}[^"\s,}]*/gi, '$1***')
    // an AWS secret key has a fixed length, so it is also known after a space or a tag, as in "aws configure set"
    .replace(/(secret[_-]?access[_-]?key["'\s>]{1,4})[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/gi, '$1***')
    // the password in an address such as https://user:password@host
    .replace(/((?<=[a-z0-9+.-]):\/\/[^\s:/@]+:)[^\s@/]+@/gi, '$1***@')
    .replace(CURL, (command) => command.replace(CURL_USER, (_all, option: string, quote = '', quoted = '', plain = '') => `${option}${quote}${quoted}${plain}***${quote}`));
}
