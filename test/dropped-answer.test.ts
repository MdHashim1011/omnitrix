import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { postJson } from '../src/drivers/http.js';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { files, readJson } from '../src/store.js';
import { DriverError } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A provider that answers and then drops the connection reached the account: one model's upstream failed, as
// a 5xx would say. That pauses the model, not the whole account. A 503 that names a longer wait is believed.

const closers: (() => unknown)[] = [];
beforeEach(() => tempHome());
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** A server that sends its headers and half an answer, then waits `holdMs` and drops the connection. */
async function dropping(holdMs = 0): Promise<string> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
      res.write('{"choices":[');
      setTimeout(() => res.socket?.destroy(), holdMs);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('an answer cut off after it began', () => {
  it('is a fault of the provider, not of the connection', async () => {
    const url = await dropping();
    const err = await postJson(`${url}/chat/completions`, {}, {}, 5000).catch((e) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect(err.kind).toBe('server');
  });

  it('is still a cancel when the job was cancelled while the answer came in', async () => {
    const url = await dropping(3000);
    const stop = new AbortController();
    const pending = postJson(`${url}/chat/completions`, {}, {}, 5000, stop.signal).catch((e) => e);
    setTimeout(() => stop.abort(), 200);
    expect((await pending).kind).toBe('cancelled');
  });

  it('is still a time-out when no full answer came in time', async () => {
    const url = await dropping(3000);
    const err = await postJson(`${url}/chat/completions`, {}, {}, 300).catch((e) => e);
    expect(err.kind).toBe('timeout');
  });

  it('pauses only that model, and the account answers with its other one', async () => {
    const url = await dropping();
    const good = await mockProvider(() => ({ json: chatReply('from small') }));
    closers.push(good.close);
    // every answer of the first account is dropped; a second account takes the job
    writeConfig([
      account({ id: 'drop', baseUrl: url, local: true, models: [makeModel('big-model-70b'), makeModel('other-model-70b')] }),
      account({ id: 'good', baseUrl: good.url, local: true, models: [makeModel('small-model-1b')] }),
    ]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q' }]);
    const [done] = await engine.wait([job!.id], 15);
    expect(done!.attempts[0]!.errorKind).toBe('server');
    // the account itself is not resting: its other model can still be asked
    const health = readJson<Record<string, { state: string; until?: number }>>(files.health(), {});
    expect(health['drop']?.state ?? 'ok').not.toBe('cooling');
  }, 20_000);
});

describe('a 503 that names a wait', () => {
  it('pauses the model for that long when it is longer than the usual pause', async () => {
    const busy = await mockProvider((call) => (call.body?.model === 'big-model-70b' ? { status: 503, headers: { 'retry-after': '900' }, json: { error: { message: 'Service Unavailable' } } } : { json: chatReply('from other') }));
    closers.push(busy.close);
    writeConfig([account({ id: 'two', baseUrl: busy.url, local: true, models: [makeModel('big-model-70b'), makeModel('other-model-70b')] })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q', use: 'two/big-model-70b' }]);
    await engine.wait([job!.id], 15);
    const rest = readJson<Record<string, { until: number }>>(files.health(), {})['two/big-model-70b']!;
    expect(rest.until - Date.now()).toBeGreaterThan(14 * 60_000);
  }, 20_000);

  it('pauses the model at most an hour, however long the wait named', async () => {
    const busy = await mockProvider(() => ({ status: 503, headers: { 'retry-after': '36000' }, json: { error: { message: 'Service Unavailable' } } }));
    closers.push(busy.close);
    writeConfig([account({ id: 'two', baseUrl: busy.url, local: true, models: [makeModel('big-model-70b'), makeModel('other-model-70b')] })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q', use: 'two/big-model-70b' }]);
    await engine.wait([job!.id], 15);
    const rest = readJson<Record<string, { until: number }>>(files.health(), {})['two/big-model-70b']!;
    expect(rest.until - Date.now()).toBeLessThanOrEqual(60 * 60_000);
    expect(rest.until - Date.now()).toBeGreaterThan(50 * 60_000);
  }, 20_000);

  it('does not take a rate-limit counter for the wait of a provider error', async () => {
    const p = await mockProvider(() => ({ status: 500, headers: { 'x-ratelimit-reset-requests': '7h' }, json: { error: { message: 'Internal error' } } }));
    closers.push(p.close);
    const err = await postJson(`${p.url}/chat/completions`, {}, {}, 5000).catch((e) => e);
    expect(err.kind).toBe('server');
    expect(err.retryAfterMs).toBeUndefined();
  });
});
