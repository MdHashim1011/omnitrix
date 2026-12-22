import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureDashboard, ping, stopDashboard } from '../src/dashboard-launch.js';
import { PAGE, startDashboard } from '../src/dashboard.js';
import { files } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** Every event of the live stream, in order: "data", "alive" or "unreadable". */
function listen(port: number): string[] {
  const events: string[] = [];
  const req = http.get({ host: '127.0.0.1', port, path: '/api/events' }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (block.startsWith('event: ')) events.push(/^event: (\w+)/.exec(block)![1]!);
        else if (block.startsWith('data: ')) events.push('data');
      }
    });
  });
  req.on('error', () => {});
  cleanups.push(() => req.destroy());
  return events;
}

async function serve(): Promise<number> {
  const port = await freePort();
  const d = startDashboard(port);
  cleanups.push(() => d.close());
  await expect.poll(async () => (await ping(port))?.pid, { timeout: 5000 }).toBe(process.pid);
  return port;
}

describe('a dashboard that cannot read its data', () => {
  it('tells an open page, stops calling itself alive, and sends the state again once it can read', async () => {
    writeConfig([]);
    const port = await serve();
    const events = listen(port);
    await expect.poll(() => events, { timeout: 5000 }).toContain('data');
    fs.writeFileSync(files.config(), '{');
    await expect.poll(() => events, { timeout: 8000 }).toContain('unreadable');
    // the message comes again in place of the sign of life, so the page knows that the server still runs
    const from = events.indexOf('unreadable') + 1;
    await expect.poll(() => events.slice(from), { timeout: 12_000 }).toContain('unreadable');
    expect(events.slice(from)).not.toContain('alive');
    const broken = await fetch(`http://127.0.0.1:${port}/api/status`);
    expect(broken.status).toBe(503);
    // no error text: it would name the user's folders
    expect(await broken.json()).toEqual({ unreadable: true });
    // the state is the same as before the damage, and is sent all the same
    const at = events.length;
    writeConfig([]);
    await expect.poll(() => events.slice(at), { timeout: 8000 }).toContain('data');
    await expect.poll(() => events.slice(events.lastIndexOf('data')), { timeout: 12_000 }).toContain('alive');
    expect((await fetch(`http://127.0.0.1:${port}/api/status`)).status).toBe(200);
  }, 60_000);

  it('tells a page that opens while the data cannot be read, and sends it no old state', async () => {
    writeConfig([]);
    const port = await serve();
    const first = listen(port);
    await expect.poll(() => first, { timeout: 5000 }).toContain('data');
    fs.writeFileSync(files.config(), '{');
    await expect.poll(() => first, { timeout: 8000 }).toContain('unreadable');
    const second = listen(port);
    await expect.poll(() => second, { timeout: 5000 }).toContain('unreadable');
    expect(second).not.toContain('data');
  }, 40_000);

  it('gives the state to every open page when a new page finds that it can be read again', async () => {
    writeConfig([]);
    fs.writeFileSync(files.config(), '{');
    const port = await serve();
    const first = listen(port);
    await expect.poll(() => first, { timeout: 8000 }).toContain('unreadable');
    writeConfig([]);
    // before the next look, which then finds nothing new
    listen(port);
    await expect.poll(() => first, { timeout: 4000 }).toContain('data');
  }, 40_000);
});

// The part of the page's script that keeps the connection and draws the line about it, run without a browser.
function loadPage(answer: () => { ok: boolean; status: number; text: string }) {
  const from = PAGE.indexOf('var last=0, wasStale=null');
  const drawAt = PAGE.indexOf('function draw(d){');
  const show = PAGE.indexOf('// Draws a new state, and the same state again');
  const end = PAGE.indexOf('// The browser retries a dropped stream by itself');
  if (Math.min(from, drawAt, show, end) < 0) throw new Error('the page script has changed; adjust this test');
  const els: Record<string, { textContent: string; className: string }> = {};
  const drawn: unknown[] = [];
  const handlers: Record<string, (e?: { data: string }) => void> = {};
  const stream: { onmessage?: (e: { data: string }) => void; onerror?: () => void; onopen?: () => void } = {};
  class Source {
    constructor() {
      Object.assign(stream, { self: this });
    }
    addEventListener(name: string, f: () => void) {
      handlers[name] = f;
    }
    close() {}
    set onmessage(f: (e: { data: string }) => void) {
      stream.onmessage = f;
    }
    set onerror(f: () => void) {
      stream.onerror = f;
    }
    set onopen(f: () => void) {
      stream.onopen = f;
    }
  }
  let now = 1_700_000_000_000;
  const clock = Object.assign(function () {}, { now: () => now });
  const FakeDate = new Proxy(Date, { get: (t, k) => (k === 'now' ? clock.now : Reflect.get(t, k)) });
  const document = { getElementById: (id: string) => (els[id] ??= { textContent: '', className: '' }) };
  const fetch = async () => {
    const a = answer();
    return { ok: a.ok, status: a.status, text: async () => a.text, json: async () => JSON.parse(a.text) };
  };
  const body = `${PAGE.match(/var clock=function[^\n]*/)![0]}
${PAGE.slice(from, drawAt)}
var sorting=null, renaming=false, menu=null;function release(){}
function ago(t){return Math.round((Date.now()-t)/1000)+' s ago'}
function draw(d){drawn.push(d);tick()}
${PAGE.slice(show, end)}
return {poll:poll,connect:connect,tick:tick};`;
  const page = new Function('document', 'window', 'EventSource', 'localStorage', 'fetch', 'setTimeout', 'clearTimeout', 'Date', 'drawn', body)(
    document, { EventSource: Source }, Source, { getItem: () => null, setItem: () => {} }, fetch, () => 0, () => {}, FakeDate, drawn,
  ) as { poll: () => Promise<void>; connect: () => void; tick: () => void };
  return {
    page,
    drawn,
    message: (data: string) => stream.onmessage!({ data }),
    event: (name: string) => handlers[name]!(),
    lose: () => stream.onerror!(),
    open: () => stream.onopen!(),
    pass: (ms: number) => {
      now += ms;
      page.tick();
    },
    line: () => els['fresh-text']!.textContent,
    stale: () => els.fresh!.className.includes('stale'),
    said: () => els.announce?.textContent ?? '',
  };
}

describe('the line that says whether the page is live', () => {
  it('says that the data cannot be read, until it can be again', () => {
    const p = loadPage(() => ({ ok: true, status: 200, text: '{}' }));
    p.page.connect();
    p.message('{"n":1}');
    expect(p.line()).toMatch(/^Live, updated/);
    p.pass(3000);
    p.event('unreadable');
    expect(p.line()).toMatch(/^omnitrix cannot read its data\. Run omnitrix doctor in a terminal to see why\. Showing data from /);
    expect(p.stale()).toBe(true);
    expect(p.said()).toBe('omnitrix cannot read its data');
    p.message('{"n":1}');
    expect(p.line()).toMatch(/^Live, updated/);
    expect(p.stale()).toBe(false);
    expect(p.said()).toBe('omnitrix is live');
  });

  it('says that the connection is lost when the server goes away after that', () => {
    const p = loadPage(() => ({ ok: true, status: 200, text: '{}' }));
    p.page.connect();
    p.message('{"n":1}');
    p.event('unreadable');
    p.pass(16_000);
    expect(p.line()).toMatch(/^Connection lost/);
    expect(p.said()).toBe('omnitrix cannot be reached');
    p.event('unreadable');
    p.lose();
    expect(p.line()).toMatch(/^Connection lost/);
    // the stream is back, but nothing says yet that the data still cannot be read
    p.open();
    expect(p.line()).not.toMatch(/cannot read/);
  });

  it('says so on a page that never got any data', () => {
    const p = loadPage(() => ({ ok: true, status: 200, text: '{}' }));
    p.page.connect();
    p.event('unreadable');
    expect(p.line()).toBe('omnitrix cannot read its data. Run omnitrix doctor in a terminal to see why.');
  });

  it('is not live after an answer that is an error or is no JSON, on a page that asks every few seconds', async () => {
    let answer = { ok: false, status: 503, text: '{"unreadable":true}' };
    const p = loadPage(() => answer);
    await p.page.poll();
    expect(p.line()).toMatch(/^omnitrix cannot read its data/);
    answer = { ok: false, status: 500, text: 'unavailable' };
    const q = loadPage(() => answer);
    await q.page.poll();
    expect(q.line()).toBe('Connecting');
    answer = { ok: true, status: 200, text: 'not JSON' };
    await q.page.poll();
    expect(q.line()).toBe('Connecting');
    expect(q.drawn).toEqual([]);
    answer = { ok: true, status: 200, text: '{"n":2}' };
    await q.page.poll();
    expect(q.line()).toMatch(/^Live, updated/);
    expect(q.drawn).toEqual([{ n: 2 }]);
  });
});

describe('a background dashboard that cannot write its record', () => {
  it('ends itself, and the command says that the record could not be written', async () => {
    writeConfig([account({ id: 'a', enabled: false })]);
    const port = await freePort();
    // a folder in the place of the record cannot be replaced by a file on any system
    const record = path.join(home, `dashboard-${port}.json`);
    fs.mkdirSync(path.join(record, 'in the way'), { recursive: true });
    cleanups.push(async () => {
      const p = await ping(port);
      if (p && p.pid !== process.pid) process.kill(p.pid);
    });
    await expect(ensureDashboard({ port, cli, open: false })).rejects.toThrow(new RegExp(`could not write its record, dashboard-${port}\\.json`));
    expect(await ping(port)).toBeUndefined();
    // once the folder is writable again, it starts
    fs.rmSync(record, { recursive: true });
    cleanups.push(() => stopDashboard(port));
    expect((await ensureDashboard({ port, cli, open: false })).started).toBe(true);
  }, 40_000);

  it('is not called another program when one answers that has no record here', async () => {
    writeConfig([]);
    const port = await serve();
    await expect(ensureDashboard({ port, cli, open: false })).rejects.toThrow(new RegExp(`port ${port} is used by an omnitrix dashboard \\(process ${process.pid}\\) that has no record in this data folder`));
  }, 20_000);
});

describe('the accounts sent to the page', () => {
  it('say which of them use an API key, an agent CLI with a key among them', async () => {
    writeConfig([
      account({ id: 'api', apiKey: 'env:SOME_KEY' }),
      account({ id: 'signed-in', provider: 'codex', driver: 'cli' }),
      account({ id: 'cli-with-key', provider: 'claude-code', driver: 'cli', apiKey: 'env:SOME_KEY' }),
    ]);
    const port = await serve();
    const { accounts } = (await (await fetch(`http://127.0.0.1:${port}/api/status`)).json()) as { accounts: { id: string; keyed?: boolean }[] };
    expect(Object.fromEntries(accounts.map((a) => [a.id, !!a.keyed]))).toEqual({ api: true, 'signed-in': false, 'cli-with-key': true });
  }, 20_000);
});
