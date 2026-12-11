import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyStatus } from '../src/drivers/http.js';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { files, readJson } from '../src/store.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A request error that comes from the account's address, or from a setting omnitrix itself added to the
// request, says nothing about the task. Another account or model can do the job, so the job moves on.

const closers: (() => unknown)[] = [];
beforeEach(() => tempHome());
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** A web server at a wrong address: every request gets its plain 404 page. */
async function wrongAddress(): Promise<string> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<html><body><h1>404 Not Found</h1>nginx</body></html>');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

describe('a 404 or 405 that is not about a model', () => {
  it("is the account's fault, not the request's", () => {
    expect(classifyStatus(404, '<html><body><h1>404 Not Found</h1></body></html>')).toBe('network');
    expect(classifyStatus(404, '404 page not found')).toBe('network');
    expect(classifyStatus(404, '')).toBe('network');
    // FastAPI servers such as vLLM answer a wrong path with this
    expect(classifyStatus(404, '{"detail":"Not Found"}')).toBe('network');
    expect(classifyStatus(405, '{"error":"Method Not Allowed"}')).toBe('network');
    // a web page is never a provider's answer, even one that mentions a model
    expect(classifyStatus(404, '<html><body>No such model endpoint here</body></html>')).toBe('network');
  });

  it("leaves a provider's own error about the task as a bad request", () => {
    expect(classifyStatus(404, '{"error":{"message":"No endpoints found that support image input","code":404}}')).toBe('bad_request');
    expect(classifyStatus(404, '{"error":{"message":"Deployment not found"}}')).toBe('bad_request');
  });

  it('still names a missing model as one', () => {
    expect(classifyStatus(404, '{"error":"model \'llama3\' not found, try pulling it first"}')).toBe('model_gone');
    expect(classifyStatus(404, '{"error":{"message":"The model `gpt-x` does not exist","code":"model_not_found"}}')).toBe('model_gone');
  });
});

describe('a 400 about a setting omnitrix added', () => {
  it('lets the job move to another model', () => {
    expect(classifyStatus(400, '{"error":{"message":"The \'reasoning_effort\' parameter is not supported with this model."}}')).toBe('too_long');
    expect(classifyStatus(400, '{"error":{"message":"Unsupported parameter: \'max_tokens\' is not supported with this model. Use \'max_completion_tokens\' instead.","param":"max_tokens"}}')).toBe('too_long');
    expect(classifyStatus(400, '{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens for this model"}}')).toBe('too_long');
  });

  it('leaves other bad requests as they were', () => {
    expect(classifyStatus(400, '{"error":{"message":"messages: content must not be empty"}}')).toBe('bad_request');
    expect(classifyStatus(422, '{"error":{"message":"invalid image"}}')).toBe('bad_request');
    expect(classifyStatus(400, '')).toBe('bad_request');
    // a server that repeats the request names max_tokens beside a fault of the task
    expect(classifyStatus(400, '{"detail":"messages.0.content: invalid image","input":{"max_tokens":4096}}')).toBe('bad_request');
    expect(classifyStatus(422, '{"error":{"message":"max_tokens must be an integer"}}')).toBe('bad_request');
  });
});

describe('a job sent to an account at a wrong address', () => {
  it('is done by another account, and the wrong one rests', async () => {
    const bad = await wrongAddress();
    const good = await mockProvider(() => ({ json: chatReply('from good') }));
    closers.push(good.close);
    writeConfig([
      account({ id: 'bad', baseUrl: bad, local: true, models: [makeModel('big-model-70b')] }),
      account({ id: 'good', baseUrl: good.url, local: true, models: [makeModel('small-model-1b')] }),
    ]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q', use: 'bad/big-model-70b' }]);
    const [done] = await engine.wait([job!.id], 15);
    expect(done!.status).toBe('done');
    expect(done!.attempts.at(-1)!.accountId).toBe('good');
    const health = readJson<Record<string, { state: string }>>(files.health(), {});
    expect(health['bad']?.state).toBe('offline');
  }, 20_000);
});

describe('a model that refuses the reasoning effort', () => {
  it('passes the job to the account\'s other model, which stays usable for other jobs', async () => {
    const p = await mockProvider((call) =>
      call.body?.model === 'big-model-70b' && call.body?.reasoning_effort
        ? { status: 400, json: { error: { message: "The 'reasoning_effort' parameter is not supported with this model." } } }
        : { json: chatReply(`from ${call.body?.model}`) },
    );
    closers.push(p.close);
    writeConfig([account({ id: 'two', baseUrl: p.url, local: true, models: [makeModel('big-model-70b'), makeModel('other-model-70b')] })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'q', use: 'two/big-model-70b', effort: 'high' }]);
    const [done] = await engine.wait([job!.id], 15);
    expect(done!.status).toBe('done');
    expect(done!.attempts.at(-1)!.model).toBe('other-model-70b');
    // a job that asks for no effort can still use the model
    const health = readJson<Record<string, { state: string }>>(files.health(), {});
    expect(health['two/big-model-70b']?.state ?? 'ok').not.toBe('cooling');
  }, 20_000);
});
