import { spawnSync } from 'node:child_process';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE } from '../src/dashboard.js';
import { forgetCodexFeatures } from '../src/drivers/cli.js';
import { Engine } from '../src/engine.js';
import { availableLine, buildServer, describeAccount, jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { route, type RouteContext } from '../src/router.js';
import { renderStatusLine } from '../src/statusline.js';
import { defaultSettings, files, loadConfig, updateConfig, writeJson } from '../src/store.js';
import type { Account, TaskSpec, UsageRecord } from '../src/types.js';
import { recordUsage, reserveHold, reserveOf, summarize } from '../src/usage.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

const H = 3600_000;
const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
  forgetCodexFeatures();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const rec = (ts: number, over: Partial<UsageRecord> = {}): UsageRecord => ({ ts, accountId: 'a', model: 'm', inputTokens: 10, outputTokens: 10, ok: true, latencyMs: 5, ...over });
const week = (usedPercent: number, resetsAt = Date.now() + 48 * H) => ({ at: Date.now(), windows: [{ name: '7 days', minutes: 10080, usedPercent, resetsAt }] });
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, OMNITRIX_HOME: home } });
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 't', type: 'writing', prompt: 'q', ...over });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function provider(delayMs = 0) {
  const p = await mockProvider(() => ({ json: chatReply('done'), delayMs }));
  cleanups.push(p.close);
  return p;
}

describe('when an account is held back', () => {
  const now = Date.now();
  const a = (over: Partial<Account> = {}) => account({ id: 'a', reserve: 40, ...over });

  it('holds back when less than the reserve is left of a window the provider reports, until it resets', () => {
    const at = now + 48 * H;
    expect(reserveHold(summarize(a(), [], undefined, now, week(61, at)), now)).toMatchObject({ name: '7 days', freeAt: at });
    // exactly the reserve is not less than it
    expect(reserveHold(summarize(a(), [], undefined, now, week(60, at)), now)).toBeUndefined();
    expect(reserveHold(summarize(a({ reserve: undefined }), [], undefined, now, week(99, at)), now)).toBeUndefined();
    // asked about a time after the reset, the window no longer holds anything back
    expect(reserveHold(summarize(a(), [], undefined, now, week(61, at)), at)).toBeUndefined();
  });

  it('names the window that keeps it back the longest', () => {
    const quota = { at: now, windows: [{ name: '5 hours', usedPercent: 90, resetsAt: now + H }, { name: '7 days', usedPercent: 70, resetsAt: now + 48 * H }] };
    expect(reserveHold(summarize(a(), [], undefined, now, quota), now)!.name).toBe('7 days');
    quota.windows.reverse();
    expect(reserveHold(summarize(a(), [], undefined, now, quota), now)!.name).toBe('7 days');
    // nobody can tell when a window without a reset time ends
    quota.windows[0]!.resetsAt = undefined as never;
    expect(reserveHold(summarize(a(), [], undefined, now, quota), now)!.freeAt).toBeUndefined();
  });

  it('counts the limits the user set, and opens when enough of the older use has left the window', () => {
    const s = summarize(a({ limits: { requestsPerDay: 10 } }), [1, 2, 3, 4, 5, 6, 7].map((h) => rec(now - h * H)), undefined, now);
    // 3 of 10 left; the oldest request leaves after 17 hours, and then 4 of 10 are left
    expect(reserveHold(s, now)).toMatchObject({ name: '24 hours', freeAt: now - 7 * H + 24 * H });
    // one request more, and two have to leave
    expect(reserveHold(summarize(a({ limits: { requestsPerDay: 10 } }), [1, 2, 3, 4, 5, 6, 7, 8].map((h) => rec(now - h * H)), undefined, now), now)!.freeAt).toBe(now - 7 * H + 24 * H);
    expect(reserveHold(summarize(a({ limits: { requestsPerDay: 10 } }), [1, 2, 3, 4, 5, 6].map((h) => rec(now - h * H)), undefined, now), now)).toBeUndefined();
    const tokens = summarize(a({ limits: { tokensPerDay: 100 } }), [rec(now - 3 * H, { inputTokens: 50 }), rec(now - H, { inputTokens: 5 })], undefined, now);
    expect(reserveHold(tokens, now)).toMatchObject({ freeAt: now + 21 * H });
    for (const limits of [{ requestsPer5h: 2 }, { requestsPerWeek: 2 }, { tokensPerMonth: 30 }]) expect(reserveHold(summarize(a({ limits }), [rec(now - 1), rec(now - 2)], undefined, now), now), JSON.stringify(limits)).toBeDefined();
  });

  it('compares whole numbers, so that a reserve met exactly never reads as missed', () => {
    const records = Array.from({ length: 71 }, (_, i) => rec(now - H - i));
    expect(reserveHold(summarize(a({ reserve: 29, limits: { requestsPerDay: 100 } }), records, undefined, now), now)).toBeUndefined();
  });

  it('adds a share for running jobs only where they are not counted already', () => {
    const requests = summarize(a({ limits: { requestsPerDay: 10 } }), [], undefined, now, undefined, 6);
    expect(reserveHold(requests, now, 6)).toBeUndefined();
    const percent = summarize(a(), [], undefined, now, week(53));
    expect(reserveHold(percent, now, 1)).toBeUndefined();
    expect(reserveHold(percent, now, 2)).toMatchObject({ name: '7 days' });
  });

  it('leaves the limit for a minute alone, which is a speed and not an allowance', () => {
    const s = summarize(a({ limits: { requestsPerMinute: 3 } }), [rec(now - 1000), rec(now - 2000)], undefined, now);
    expect(reserveHold(s, now)).toBeUndefined();
    expect(s.reserveUnknown).toBe(true);
  });

  it('holds nothing back when no window has a known size, and says so', () => {
    const s = summarize(a(), [rec(now - H)], undefined, now);
    expect(reserveHold(s, now)).toBeUndefined();
    expect(s).toMatchObject({ reserve: 40, reserveUnknown: true });
    expect(summarize(a(), [], undefined, now, week(10)).reserveUnknown).toBeUndefined();
  });

  it('takes a value edited by hand only as a number up to 90, and none from a team account', () => {
    const values: [unknown, number][] = [[40, 40], [100, 90], [0, 0], [-5, 0], ['40', 0], [NaN, 0], [null, 0], [undefined, 0]];
    for (const [value, is] of values) expect(reserveOf(account({ id: 'a', reserve: value as number })), String(value)).toBe(is);
    expect(reserveOf(account({ id: 'a', reserve: 40, team: true }))).toBe(0);
  });
});

describe('the router', () => {
  it('passes the account over with the numbers, the reserve and the reset time, and takes it again after that', () => {
    const now = Date.now();
    const at = now + 48 * H;
    const a = account({ id: 'a', reserve: 40 });
    const ctx: RouteContext = { config: { version: 1, accounts: [a], settings: defaultSettings }, health: {}, usage: { a: summarize(a, [], undefined, now, week(65, at)) }, running: {}, stats: {}, now };
    const { candidates, rejected } = route(task(), ctx);
    expect(candidates).toEqual([]);
    const when = new Date(at).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    expect(rejected).toEqual([{ accountId: 'a', reserved: true, until: at, reason: `only 35% of its quota for 7 days is left and 40% is reserved, so omnitrix starts no new job here until the window resets on ${when}` }]);
    expect(route(task(), { ...ctx, now: at + 1 }).candidates).toHaveLength(1);
  });
});

describe('jobs', () => {
  it('move to another account, or fail with the reason when they are strict', async () => {
    const [p, other] = [await provider(), await provider()];
    writeConfig([account({ id: 'a', local: true, baseUrl: p.url, reserve: 40 }), account({ id: 'b', local: true, baseUrl: other.url })]);
    writeJson(files.quota(), { a: week(70) });
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const jobs = engine.dispatch([task({ use: 'a' }), task({ use: 'a', strict: true }), task()]);
    const [moved, strict, plain] = await engine.wait(jobs.map((j) => j.id), 10);
    expect(moved).toMatchObject({ status: 'done', accountId: 'b', movedFrom: { use: 'a' } });
    expect(moved!.movedFrom!.reason).toMatch(/only 30% of its quota for 7 days is left and 40% is reserved.* resets on /);
    expect(strict!.status).toBe('failed');
    expect(strict!.error).toMatch(/^no account can take this task\. a: only 30% of its quota for 7 days is left and 40% is reserved/);
    expect(plain!.accountId).toBe('b');
    expect(p.calls).toHaveLength(0);
  }, 20_000);

  it('wait for a window that resets within two minutes, and say why', async () => {
    const p = await provider();
    writeConfig([account({ id: 'a', local: true, baseUrl: p.url, reserve: 40 })]);
    writeJson(files.quota(), { a: week(70, Date.now() + 3000) });
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const [job] = engine.dispatch([task()]);
    expect(engine.getJob(job!.id)).toMatchObject({ status: 'queued', waitingUntil: expect.any(Number) });
    expect(jobView(engine.getJob(job!.id)!, false, engine).waiting).toMatch(/^every account that can take this task is resting or held back \(a: only 30% .* 40% is reserved.*\); omnitrix tries again at /);
    const [done] = await engine.wait([job!.id], 15);
    expect(done!.status).toBe('done');
  }, 20_000);

  it('do not start beside running ones that may already reach the reserve', async () => {
    const p = await provider(1500);
    writeConfig([account({ id: 'a', local: true, baseUrl: p.url, reserve: 40, concurrency: 4 })]);
    // 47% left: one job, and a second one, since the first may take 5; not a third
    writeJson(files.quota(), { a: week(53) });
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const jobs = engine.dispatch([task(), task(), task()]);
    await sleep(700);
    expect(jobs.map((j) => engine.getJob(j.id)!.status)).toEqual(['running', 'running', 'queued']);
    const all = await engine.wait(jobs.map((j) => j.id), 15);
    expect(all.map((j) => j.status)).toEqual(['done', 'done', 'done']);
  }, 30_000);

  it('count running requests against a limit of requests one by one', async () => {
    const p = await provider(1500);
    writeConfig([account({ id: 'a', local: true, baseUrl: p.url, reserve: 50, concurrency: 4, limits: { requestsPerDay: 4 } })]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const jobs = engine.dispatch([task(), task(), task(), task()]);
    const all = await engine.wait(jobs.map((j) => j.id), 15);
    // 4, 3 and 2 of 4 are left before the first three; 1 of 4 is less than half
    expect(all.map((j) => j.status)).toEqual(['done', 'done', 'done', 'failed']);
  }, 30_000);

  it('that run are never stopped when the account falls below its reserve', async () => {
    const p = await provider(2500);
    writeConfig([account({ id: 'a', local: true, baseUrl: p.url, reserve: 40 })]);
    writeJson(files.quota(), { a: week(10) });
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const [job] = engine.dispatch([task()]);
    await sleep(300);
    writeJson(files.quota(), { a: week(95) });
    expect(engine.pool()[0]).toMatchObject({ state: 'reserved', running: 1 });
    const [done] = await engine.wait([job!.id], 15);
    expect(done!.status).toBe('done');
    expect(p.calls).toHaveLength(1);
  }, 20_000);
});

/** A fake Codex: each task uses `perJob` percent, and its app server reports what is used, or fails. */
function fakeCodex(used: number, perJob: number, reads = true): { starts: () => number; reads: () => number } {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-reserve-'));
  const file = (n: string) => path.join(bin, n);
  fs.writeFileSync(file('used'), String(used));
  for (const n of ['starts', 'reads']) fs.writeFileSync(file(n), '');
  fs.writeFileSync(file('fake-codex.js'), `const fs=require('fs');const path=require('path');const args=process.argv.slice(2);
const f=(n)=>path.join(__dirname,n);
if(args[0]==='features')process.exit(0);
if(args[0]==='app-server'){
  fs.appendFileSync(f('reads'),'x');
  if(!${reads})process.exit(1);
  require('readline').createInterface({input:process.stdin}).on('line',(l)=>{const m=JSON.parse(l);
    if(m.id===1)console.log(JSON.stringify({id:1,result:{}}));
    if(m.id===2)console.log(JSON.stringify({id:2,result:{rateLimits:{primary:{usedPercent:Number(fs.readFileSync(f('used'),'utf8')),windowDurationMins:10080,resetsAt:Math.floor(Date.now()/1000)+86400}}}}));
  });
}else{
  process.stdin.resume();process.stdin.on('end',()=>{
    fs.appendFileSync(f('starts'),'x');
    fs.writeFileSync(f('used'),String(Number(fs.readFileSync(f('used'),'utf8'))+${perJob}));
    fs.writeFileSync(args[args.indexOf('-o')+1],'fine');
    console.log(JSON.stringify({type:'thread.started'}));
    console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
  });
}`);
  if (process.platform === 'win32') fs.writeFileSync(file('codex.cmd'), `@ECHO off\r\nnode "${file('fake-codex.js')}" %*\r\n`);
  else fs.writeFileSync(file('codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(file('fake-codex.js'))})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  cleanups.push(() => {
    process.env.PATH = oldPath;
    try {
      fs.rmSync(bin, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      /* Windows may still hold the folder */
    }
  });
  const size = (n: string) => fs.readFileSync(file(n), 'utf8').length;
  return { starts: () => size('starts'), reads: () => size('reads') };
}

const codex = (over: Partial<Account> = {}) => {
  const profileDir = path.join(home, 'profiles', 'cx');
  fs.mkdirSync(profileDir, { recursive: true });
  return account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir, concurrency: 1, reserve: 40, ...over });
};

describe('a Codex account with a reserve', () => {
  it('is read again before each job, so a queue stops at the reserve and not when the next status asks', async () => {
    const fake = fakeCodex(30, 20);
    writeConfig([codex()]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const jobs = engine.dispatch([task(), task(), task(), task()]);
    const all = await engine.wait(jobs.map((j) => j.id), 60);
    // 70% left, then 50%, then 30%: two jobs, although the first reading would have let all four through
    expect(all.map((j) => j.status)).toEqual(['done', 'done', 'failed', 'failed']);
    expect(all[2]!.error).toContain('only 30% of its quota for 7 days is left and 40% is reserved');
    expect(fake.starts()).toBe(2);
  }, 90_000);

  it('reads again when the last reading is older than a minute, since the user may have used ChatGPT meanwhile', async () => {
    const fake = fakeCodex(80, 1);
    writeConfig([codex()]);
    writeJson(files.quota(), { cx: { ...week(10), at: Date.now() - 5 * 60_000 } });
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const [job] = engine.dispatch([task()]);
    const [done] = await engine.wait([job!.id], 30);
    expect(done!.status).toBe('failed');
    expect(fake.starts()).toBe(0);
  }, 60_000);

  it('goes by the last reading when Codex cannot be read, rather than wait for ever', async () => {
    const fake = fakeCodex(0, 1, false);
    writeConfig([codex()]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const [job] = engine.dispatch([task()]);
    const [done] = await engine.wait([job!.id], 45);
    expect(done!.status).toBe('done');
    expect(fake.reads()).toBeGreaterThan(0);
    // the failed read ends the wait, not its limit of 30 seconds
    expect(done!.attempts[0]!.startedAt - done!.createdAt).toBeLessThan(25_000);
  }, 60_000);

  it("waits for a reading after a job of another process on the user's own sign-in, however long that job took", () => {
    const acc = codex({ existingSignIn: path.join(home, 'own') });
    writeConfig([acc]);
    writeJson(files.quota(), { cx: week(10) });
    const engine = new Engine();
    cleanups.push(() => engine.close(), () => vi.restoreAllMocks());
    const due = () => (engine as unknown as { readingDue(a: Account): boolean }).readingDue(acc);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now');
    const at = (seconds: number) => void clock.mockReturnValue(start + seconds * 1000);
    // while the job runs, its one seat keeps the reading away
    at(61);
    expect(due()).toBe(true);
    at(600);
    recordUsage(rec(Date.now(), { accountId: 'cx', model: 'default' }));
    at(601);
    expect(due()).toBe(true);
    // no reading came: the last one has to do
    at(631);
    expect(due()).toBe(false);
  });

  it('is not read for each job when it has no reserve', async () => {
    const fake = fakeCodex(30, 20);
    writeConfig([codex({ reserve: undefined })]);
    const engine = new Engine();
    cleanups.push(() => engine.close());
    const jobs = engine.dispatch([task(), task()]);
    await engine.wait(jobs.map((j) => j.id), 40);
    expect(fake.starts()).toBe(2);
    expect(fake.reads()).toBeLessThanOrEqual(1);
  }, 60_000);
});

describe('what the user and Claude see', () => {
  const setUp = (used: number, reserve = 40) => {
    writeConfig([account({ id: 'a', reserve })]);
    writeJson(files.quota(), { a: week(used) });
    recordUsage(rec(Date.now() - H));
    return new Engine().pool()[0]!;
  };

  it('is a state of its own that does not count as ready', () => {
    const held = setUp(65);
    expect(held).toMatchObject({ state: 'reserved', until: expect.any(Number), reason: expect.stringMatching(/^only 35% .* 40% is reserved/) });
    expect(availableLine([held])).toBe('0/1 accounts available');
    expect(describeAccount(held)).toMatch(/^- a \[reserved\].*40% of each limit is reserved for the user's own use/);
    // the reason gives the day and the time already
    expect(describeAccount(held)).not.toContain('back at');
    const ready = setUp(20);
    expect(ready.state).toBe('ready');
    expect(ready.until).toBeUndefined();
    expect(describeAccount(ready)).toContain("40% of each limit is reserved for the user's own use");
  });

  it('calls a window with nothing left out of quota, not reserved', () => {
    expect(setUp(100).state).toBe('exhausted');
  });

  it('says when a reserve has nothing to act on', () => {
    writeConfig([account({ id: 'a', reserve: 40 })]);
    expect(describeAccount(new Engine().pool()[0]!)).toContain('40% of each limit is reserved for the user\'s own use, but no limit of a known size is there now, so nothing is held back');
  });

  // some clients show Claude only the data, and pool_status leaves out what is empty
  it('is in the data of pool_status, and left out without a reserve', async () => {
    writeConfig([account({ id: 'held', reserve: 40 }), account({ id: 'open', reserve: 40 }), account({ id: 'unknown', reserve: 40 }), account({ id: 'none' })]);
    const reset = Date.now() + 48 * H;
    writeJson(files.quota(), { held: week(65, reset), open: week(20, reset), none: week(20, reset) });
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '0' });
    await Promise.all([buildServer(new Engine()).connect(one), client.connect(two)]);
    cleanups.push(() => client.close());
    const r: any = await client.callTool({ name: 'pool_status', arguments: {} });
    const [held, open, unknown, none] = r.structuredContent.accounts;
    expect(r.structuredContent.ready).toBe(3);
    expect(held).toMatchObject({ state: 'reserved', reserve: 40, until: reset, reason: expect.stringContaining('40% is reserved') });
    expect(open).toMatchObject({ state: 'ready', reserve: 40 });
    for (const field of ['until', 'reason', 'reserve_unknown']) expect(open).not.toHaveProperty(field);
    expect(unknown).toMatchObject({ reserve: 40, reserve_unknown: true });
    for (const field of ['reserve', 'reserve_unknown']) expect(none).not.toHaveProperty(field);
  });

  it('is in the status line, held back or not', () => {
    setUp(65);
    expect(renderStatusLine('')).toBe('omnitrix 0/1 ready · a held, 35% left (40% reserved)');
    setUp(20);
    expect(renderStatusLine('')).toBe('omnitrix 1/1 ready · a 80% (40% reserved)');
    setUp(20, 0);
    expect(renderStatusLine('')).toBe('omnitrix 1/1 ready · a 80%');
  });

  it('is on the dashboard card', () => {
    const cut = (name: string): string => {
      const start = PAGE.indexOf(`function ${name}(`);
      let depth = 0;
      for (let i = PAGE.indexOf('{', start); i < PAGE.length; i++) {
        if (PAGE[i] === '{') depth++;
        else if (PAGE[i] === '}' && --depth === 0) return PAGE.slice(start, i + 1);
      }
      throw new Error(name);
    };
    const line = (n: string) => PAGE.match(new RegExp(`var ${n}=[^\\n]*`))![0];
    const lines = ['esc', 'fmt', 'money', 'about', 'clock', 'span', 'ago', 'STATES', 'SOURCES', 'GRIP', 'DOTS'].map(line);
    const card = new Function(`${lines.join('\n')}\n${['icon', 'sourceOf', 'leftOf', 'windowHtml', 'cardHtml'].map(cut).join('\n')}\nreturn cardHtml;`)() as (a: unknown, open: object, movable: boolean) => string;
    const held = card(setUp(65), {}, false);
    expect(held).toContain('</i>Held for you</span>');
    expect(held).toContain('40% reserved for you');
    expect(held).toMatch(/<div class="note warn">Only 35% of its quota for 7 days is left and 40% is reserved[^<]*\.<\/div>/);
    expect(held).not.toContain('Back in');
    const ready = card(setUp(20), {}, false);
    expect(ready).toContain('40% reserved for you');
    expect(ready).toContain('</i>Ready</span>');
    writeConfig([account({ id: 'a', reserve: 40 })]);
    writeJson(files.quota(), {});
    expect(card(new Engine().pool()[0]!, {}, false)).toContain('The reserve of 40% holds nothing back now, because no limit of a known size is there.');
    // the user chose it, so it is not a fault to look into
    expect(PAGE).toContain("a.state!=='busy'&&a.state!=='reserved'}).length");
  });
});

describe('omnitrix set --reserve', () => {
  it('sets, keeps and removes the reserve', () => {
    writeConfig([account({ id: 'a', limits: { requestsPerDay: 10 } })]);
    const set = run('set', 'a', '--reserve', '40');
    expect(set.stdout).toContain('omnitrix starts no new job on a while less than 40% of one of its limits is left');
    expect(loadConfig().accounts[0]!.reserve).toBe(40);
    run('set', 'a', '--priority', '3');
    expect(loadConfig().accounts[0]!.reserve).toBe(40);
    expect(run('set', 'a', '--no-reserve').stdout).toContain('a has no reserve now');
    expect(loadConfig().accounts[0]).not.toHaveProperty('reserve');
    run('set', 'a', '--reserve', '90%');
    expect(loadConfig().accounts[0]!.reserve).toBe(90);
    run('set', 'a', '--reserve', '0');
    expect(loadConfig().accounts[0]).not.toHaveProperty('reserve');
  }, 60_000);

  it('refuses anything but a whole number from 0 to 90, and changes nothing', () => {
    writeConfig([account({ id: 'a' })]);
    for (const bad of ['91', '-1', 'abc', '12.5', '']) {
      const r = run('set', 'a', `--reserve=${bad}`);
      expect(r.status, bad).not.toBe(0);
      expect(r.stderr, bad).toContain('whole number from 0 to 90');
    }
    expect(loadConfig().accounts[0]).not.toHaveProperty('reserve');
  }, 60_000);

  it('says when the account has no limit that a reserve could act on', () => {
    writeConfig([account({ id: 'a', limits: { requestsPerMinute: 5 } }), codex({ reserve: undefined })]);
    expect(run('set', 'a', '--reserve', '40').stdout).toContain('omnitrix knows no limit of a that a reserve could count from, so nothing is held back yet. Set one with your real limit, for example: omnitrix set a --rpd 1000 --reserve 40');
    expect(run('set', 'cx', '--reserve', '40').stdout).not.toContain('knows no limit');
  }, 60_000);

  it('is suggested once when a ChatGPT plan is added, and not set', () => {
    fakeCodex(0, 0);
    const out = run('add', 'codex').stdout;
    expect(out.match(/--reserve/g)).toHaveLength(1);
    expect(out).toContain('omnitrix set codex --reserve 40');
    expect(loadConfig().accounts[0]).not.toHaveProperty('reserve');
    expect(run('add', 'codex', '--id', 'keyed', '--key-env', 'SOME_CODEX_KEY').stdout).not.toContain('--reserve');
  }, 60_000);

  it('survives another change of the config, as an older version makes it', () => {
    writeConfig([account({ id: 'a', reserve: 40 })]);
    updateConfig((cfg) => { cfg.accounts[0]!.label = 'new'; });
    expect(JSON.parse(fs.readFileSync(files.config(), 'utf8')).accounts[0]).toMatchObject({ label: 'new', reserve: 40 });
  });
});
