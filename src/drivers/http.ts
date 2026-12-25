// Shared pieces for the API drivers: requests with a timeout, and turning provider errors and
// rate-limit headers into something the router can act on.
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { codexFolder } from '../existing-signin.js';
import { keyAsName, NO_KEY, redact, resolveKey } from '../store.js';
import { DriverError, type Account, type AccountHealth, type ErrorKind } from '../types.js';

/**
 * What gives an account work again after this refusal, written so that it can start a stored reason. Undefined
 * when omnitrix had no key to send: that message (missingKey) already says what to do, and testing the key in a
 * terminal, which may have it, would not help the server that does not.
 */
export function accessHelp(account: Account, message: string): string | undefined {
  if (message.startsWith(NO_KEY)) return undefined;
  if (account.existingSignIn) return `run "codex login" in a terminal to sign your own Codex in again, then "omnitrix test ${account.id}"`;
  if (account.driver === 'cli' && !account.apiKey) return `run "omnitrix login ${account.id}" in a terminal to sign in`;
  if (!account.apiKey) return `set its API key with "omnitrix set ${account.id} --key-env NAME"`;
  // the program or the provider refused because no key was sent, which its message rarely says
  if (keyMissing(account)) return missingKey(account);
  return `check its API key, then run "omnitrix test ${account.id}"`;
}

/** Whether an API account cannot send anything because its key is not there. An agent program may sign in instead. */
export function lacksKey(account: Account): boolean {
  return keyAsName(account) || (account.driver !== 'cli' && !account.local && !!account.apiKey && !resolveKey(account));
}

/**
 * The command that saves a key in a variable, for this computer. An export alone ends with its terminal, and the advice
 * goes on with a new one. The file stands before the text, so that the end of a sentence is not taken for a part of its name.
 */
export function setKeyCommand(name: string): string {
  if (process.platform === 'win32') return `setx ${name} "your-key"`;
  const zsh = process.env.SHELL ? /zsh$/.test(process.env.SHELL) : process.platform === 'darwin';
  return `echo >> ~/.${zsh ? 'zshrc' : 'bashrc'} 'export ${name}="your-key"'`;
}

/** Whether the variable that holds an account's key is not set for this process. */
function keyMissing(account: Account): boolean {
  return !!account.apiKey?.startsWith('env:') && !resolveKey(account);
}

/**
 * Whether a refusal, which has no end time, no longer holds, so that the account may be tried again: its key variable
 * was not set and is set now, as after a restart of Claude Code, or another sign-in was refused than the one it uses.
 * An omnitrix up to 0.9.0 that still runs in an open Claude does not know of an existing sign-in: it starts Codex in
 * the empty profile and saves a refusal, without a folder.
 */
export function refusalIsOver(account: Account, h: AccountHealth | undefined): boolean {
  if (h?.state !== 'auth_error') return false;
  if (h.signIn === undefined ? account.existingSignIn : h.signIn !== codexFolder(account)) return true;
  return !!h.reason?.startsWith(NO_KEY) && !!account.apiKey?.startsWith('env:') && !keyMissing(account);
}

/**
 * Why an account has no key, in words that lead to the fix. A key variable set in a terminal is not seen by
 * omnitrix when Claude Code started it before the variable existed, which `omnitrix doctor` in that
 * terminal cannot show.
 */
export function missingKey(account: Account): string {
  // never the value: it is most likely the key
  if (keyAsName(account)) return `${NO_KEY}${account.id}: what was saved as the name of its key variable may be the key itself. Run "omnitrix set ${account.id} --key-env NAME" with the name of the variable`;
  if (account.apiKey?.startsWith('env:')) {
    const name = account.apiKey.slice(4);
    return `${NO_KEY}${account.id}: ${name} is not set where omnitrix runs. If you have not set it yet, run: ${setKeyCommand(name)}. Then open a new terminal and restart Claude Code, because a program sees only the variables that existed when it started`;
  }
  if (account.apiKey === 'secret') return `${NO_KEY}${account.id}: no key is saved for it; save one with "omnitrix set ${account.id} --key-env NAME"`;
  return `${NO_KEY}${account.id}: none is set; use "omnitrix set ${account.id} --key-env NAME"`;
}

// "per-min" as in OpenRouter's "free-models-per-min"
const MINUTE = /per[ _-]?min(ute)?(?![a-z])|perminute|per_minute|\b[rt]pm\b/;
const DAY = /per[ _-]?day|perday|\b[rt]pd\b/;
/** The rest the engine gives a used-up allowance when the provider names no longer one (engine.ts, applyFailure). */
const USED_UP_MS = 3600_000;
// an allowance that names its model: Groq's "rate limit reached for model `m`", Gemini's "PerModel" quota ids,
// OpenAI's "rate limit reached for gpt-x in organization"
// "limit: 0", also at the end of a sentence ("limit: 0."), but not "limit: 0.5"
const ZERO_LIMIT = /limit:? 0(?!\d|\.\d)/;
const MODEL_SCOPE = /(for model\b|per[ _]?model|"model"\s*:\s*"|rate limit reached for \S+ in organization)/;

export function classifyStatus(status: number, body: string): ErrorKind {
  const text = body.toLowerCase();
  if (status === 401) return 'auth';
  if (status === 403) {
    // A sign-in error takes the account out until the owner fixes it, so a 403 counts as one only when the
    // provider's own answer is about the key or the account's rights; a web page ("you don't have permission
    // to access this server") comes from a firewall in front of it. A moderation refusal is about the prompt.
    // Anything else, such as a block page, a region block or an empty answer, rests the account as a network
    // fault does: it uses up none of the job's tries, and the breaker lengthens the rest when it repeats.
    if (!/^\s*</.test(body) && /(api[ _-]?key|unauthori[sz]ed|credential|authenticat|permission|invalid[ _-]?token|not allowed to access)/.test(text)) return 'auth';
    if (/(moderation|flagged)/.test(text)) return 'bad_request';
    return 'network';
  }
  // Gemini answers a wrong key with 400; the key is the problem, not the task
  if (status === 400 && /(api_key_invalid|api key not valid|invalid api key)/.test(text)) return 'auth';
  // Anthropic answers an empty prepaid balance with 400: no request on the account works until it is topped up
  if (status === 400 && /credit balance is too low/.test(text)) return 'quota';
  if (status === 402) {
    // OpenRouter's limit on spending in flight passes in a moment
    if (/in_flight_budget/.test(text)) return 'rate_limit';
    // Mistral's "You need a subscription to access this API" and SambaNova's "A payment method is required" are
    // about the whole account: none of its models work until the owner changes the plan
    if (/(need a subscription|payment method is required|add a payment method)/.test(text)) return 'quota';
    // OpenRouter counts the whole answer asked for against the credit; what is left can still pay for a shorter one
    if (CREDIT_LEFT.test(errorMessage(body).toLowerCase()) && sizeLimit(body) !== undefined) return 'too_long';
    // Free keys at OpenRouter or Mistral answer 402 for the paid models only; the account's free models still
    // work. The engine pauses just that model, or the whole account when it has no other.
    return 'paid_model';
  }
  // One request bigger than the model's whole allowance for a minute (Groq on a free key), or too large for the
  // server at all: waiting never helps, a smaller request or another model does. A limit of 0 is handled below.
  if (status === 413 || (status === 429 && /request too large/.test(text) && !ZERO_LIMIT.test(text))) return 'too_long';
  if (status === 429) {
    // "high demand" or "overloaded" is about one busy model, and so is a model that OpenRouter's upstream
    // provider is throttling; "at capacity" is left out, since providers also say it about the account's own limit
    if (/(high demand|overloaded|rate-limited upstream|upstream_provider_shared_pool)/.test(text)) return 'server';
    // Anthropic's spend cap holds the whole organization until the date it names
    if (/(enforced_spend_limit|reached your api usage limits)/.test(text)) return 'quota';
    // "limit: 0" means the plan includes no allowance for this model at all (Gemini's free tier and Pro
    // models, for example). That is the model's problem, not a sign that the whole account is used up.
    if (ZERO_LIMIT.test(text)) return 'model_gone';
    // OpenRouter's daily allowance of free requests is the key's, shared by all its free models
    if (/free-models-per-day/.test(text)) return 'quota';
    // and its limit per minute passes in a minute, even when an offer of more requests per day comes with it
    if (/free-models-per-min/.test(text)) return 'rate_limit';
    // OpenRouter's "Provider returned error" is the upstream provider of one model, not the key's own limit
    if (/provider returned error/.test(text)) return 'server';
    // A limit per minute passes in a minute, however the provider words it ("tokens per minute", "per min",
    // Gemini's "PerMinutePerProject", Google's "per_minute_per_project"), even with an upgrade offer beside it.
    // Alibaba's DashScope reports its limit per minute as "exceeded your current quota" with a link to "token-limit".
    if ((MINUTE.test(text) && !DAY.test(text)) || /error-code#token-limit/.test(text)) return 'rate_limit';
    // Links are left out: "upgrade at .../settings/billing" says nothing about whether credit is left
    const words = text.replace(/https?:\/\/[^\s"'<>)\]]+/g, ' ');
    // A used-up allowance that names its model is that model's alone
    if (MODEL_SCOPE.test(words) && /(quota|exhausted|exceeded|limit reached)/.test(words)) return 'model_quota';
    // An empty balance or plan is the account's
    if (/(exceeded your current quota|insufficient|credit|balance|billing|payment)/.test(words)) return 'quota';
    // Any other used-up allowance is taken as the model's, which Gemini's "resource has been exhausted" often
    // is: the account's other models still get their turn, and an account with only that model rests
    if (/(quota|exhausted)/.test(words)) return 'model_quota';
    return 'rate_limit';
  }
  if (status === 408) return 'timeout';
  if (status >= 500) return 'server';
  // Providers retire models but keep listing them; this is the model's fault, not the task's. The text must
  // name the model itself: "parameter X is not supported with this model" is about the request instead.
  // A prompt longer than the model's context is the model's limit, not the task's fault: a model with a larger
  // context can take it. A wrong max_tokens or other parameter stays the request's fault.
  if (status === 400 && PAST_CONTEXT.test(text)) return 'too_long';
  if ((status === 404 || status === 400) && retiredModel(text)) return 'model_gone';
  // The request goes to the same path for every task and model, so a 405, or a 404 that is a web page or a bare
  // "not found" (FastAPI's {"detail":"Not Found"}), means the account's address is wrong: it rests as a network
  // fault does, and the job moves on. A provider's own JSON error, such as OpenRouter's "No endpoints found that
  // support image input", can be about the task and stays a bad request.
  if (status === 405 || (status === 404 && (!/^\s*[{[]/.test(body) || /^(404:? )?(page )?not found\.?$/.test(errorMessage(body).toLowerCase())))) return 'network';
  // omnitrix itself sets the answer size and the reasoning effort; a model that refuses either may still serve
  // other jobs, so the job moves on to another model, as for a prompt too long for it, and nothing is paused.
  // Only the message counts: some servers repeat the whole request, max_tokens included, beside another fault.
  if (status === 400 || status === 422) {
    const message = errorMessage(body).toLowerCase();
    if (status === 400 && (SIZE_FIELD.test(message) || /reasoning_effort/.test(message))) return 'too_long';
    // 422 is the answer to any invalid field, so the same part of the message must say that the size is too large
    if (status === 422 && (PAST_CONTEXT.test(message) || message.split('; ').some((part) => SIZE_FIELD.test(part) && TOO_LARGE.test(part)))) return 'too_long';
  }
  if (status >= 400) return 'bad_request';
  return 'unknown';
}

/**
 * The per-minute token limit in Groq's "Request too large for model `m` ... on tokens per minute (TPM): Limit
 * 6000, Requested 16400" (OpenAI writes "tokens per min"). An "output tokens per minute" limit counts only the
 * answer, the other one the prompt too. A limit in other units, such as the bytes of a request, is not one.
 */
export function minuteLimit(body: string): { tokens: number; outputOnly: boolean } | undefined {
  // the limit is named soon after "request too large"; a bounded look keeps a long body from taking seconds
  const text = body.toLowerCase();
  const on = /request too large.{0,400}?\bon ((input |output )?tokens per min(ute)?\b)[^:]{0,200}:\s*limit:?\s+(\d+)/.exec(text);
  if (!on || Number(on[4]) <= 0) return undefined;
  // a limit on the prompt alone leaves the answer free, which a limit on both covers safely
  return { tokens: Number(on[4]), outputOnly: on[2] === 'output ' };
}

/** Below this, an answer is too short to be worth asking a model for. */
export const MIN_ANSWER = 1000;
/** Asked for after a refusal that names no number: the size of a medium task, which most models write. */
const USUAL_ANSWER = 16_000;

/** The shortest answer worth the last credit of an account: that of a small task. With less, it counts as without credit. */
const PAID_ANSWER = 4000;
/** OpenRouter: "You requested up to 16000 tokens, but can only afford 15154" */
const CREDIT_LEFT = /can only afford (\d+)/;

/** The settings for the size of the answer, as providers name them. */
const SIZE_FIELD = /max_(completion_|new_|output_)?tokens|maxoutputtokens/;
const TOO_LARGE = /less than or equal to|at most|no more than|too large|exceed|<=|valid range|supported range/;
/** A prompt, alone or with its answer, that is more than the model's context. */
const PAST_CONTEXT = /context_length_exceeded|maximum context length|prompt is too long|context window|exceeded model token limit|current length is \d+ while limit is/;

/**
 * The answer size, in tokens, to ask for after a refusal: what the prompt leaves of the context when the message
 * gives both, else the longest answer it names, or 16,000 when it names none. Undefined when a shorter answer would
 * not help or is not known to: the prompt alone may be too long, or the setting itself is refused.
 */
export function sizeLimit(body: string): number | undefined {
  // bounded, so a long body cannot take seconds; "16,384" and "`8192`" are read as plain numbers
  const text = errorMessage(body).slice(0, 2000).toLowerCase().replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/[`'"*]/g, '');
  const credit = CREDIT_LEFT.exec(text)?.[1];
  if (credit !== undefined) return Number(credit) >= PAID_ANSWER ? Number(credit) : undefined;
  // Anthropic: "input length and max_tokens exceed context limit: 190000 + 32000 > 200000"
  const sum = /context limit: (\d+) \+ \d+ > (\d+)/.exec(text);
  const total = sum?.[2] ?? /(?:context (?:length|window|size)(?: is| of)?|inputs tokens \+ max_new_tokens must be <=) (\d+)/.exec(text)?.[1];
  if (total !== undefined || /context (length|window|size|limit)/.test(text)) {
    const named = sum ? [sum[1]] : [...text.matchAll(/(\d+) (?:in the messages|of (?:text|tool) input|inputs? tokens)/g)].map((m) => m[1]);
    const left = Number(total) - named.reduce((all, n) => all + Number(n), 0);
    return named.length && left >= MIN_ANSWER ? left : undefined;
  }
  if (!SIZE_FIELD.test(text) || /(not supported|unsupported|unknown|unrecognized|not permitted)/.test(text)) return undefined;
  // Gemini: "from 1 (inclusive) to 65536 (exclusive)"
  const range = /\bto (\d+) \((in|ex)clusive\)/.exec(text);
  const most = range ? Number(range[1]) - (range[2] === 'ex' ? 1 : 0) : Number(
    /(?:at most|less than or equal to|no more than|up to|<=|maximum (?:value |allowed )?(?:is|of)) (\d+)/.exec(text)?.[1]
    ?? /> (\d+), which is the maximum/.exec(text)?.[1]
    // Fireworks takes a longer answer only as a stream, which omnitrix does not ask for
    ?? /max_tokens > (\d+) .{0,40}stream/.exec(text)?.[1]
    ?? /maximum output tokens \((\d+)\)/.exec(text)?.[1]
    ?? /\[\d+, ?(\d+)\]/.exec(text)?.[1]);
  // a number this small is about something else in the message
  return most >= MIN_ANSWER ? most : USUAL_ANSWER;
}

/** Gemini gives its wait in the answer (`"retryDelay": "37s"`) rather than in a Retry-After header. */
export function retryDelayInBody(body: string): number | undefined {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  return m ? Math.min(Number(m[1]) * 1000, MAX_WAIT) : undefined;
}

/**
 * Ollama's answer for a model it has not pulled. One "ollama pull" brings the model back, so it is paused and kept in
 * the account, never dropped (a drop also keeps it out of later refreshes). Read from the message, since an Ollama
 * server can be added under any provider.
 */
export function notPulled(message: string): boolean {
  return /try pulling it first/i.test(message);
}

function retiredModel(text: string): boolean {
  // OpenAI-style errors always carry "param", set to null when no parameter is at fault
  // a code that names a missing model settles it, whatever "param" holds
  if (/"code"\s*:\s*"model_not_found"/.test(text)) return true;
  // Anthropic names a missing model as "model: <id>" in a not_found_error
  if (/"not_found_error"/.test(text) && /"message"\s*:\s*"model: /.test(text)) return true;
  text = text.replace(/"param"\s*:\s*null/g, '');
  if (/(parameter|\bparam\b|argument|max_tokens|max_completion_tokens|reasoning_effort|temperature)/.test(text)) return false;
  // NVIDIA lists models that a given key cannot call and answers them with "Function '<id>': Not found for account"
  if (/function '[^']*': not found for account/.test(text)) return true;
  // Fireworks writes "model not found", Ollama the name in escaped double quotes (model \"x\" not found, try pulling
  // it first); see notPulled
  const names = /(model_not_found|invalid_model|models\/|the model|model `|model '|model not found|model \\")/.test(text);
  return names && /(no longer available|not found|does not exist|is not supported|deprecated|retired)/.test(text);
}

// Largest answers read from a provider; anything bigger is a broken or hostile server.
const MAX_ANSWER = 32 * 1024 * 1024;
const MAX_LIST = 4 * 1024 * 1024;

interface Reply {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
}

/**
 * One POST through Node's own HTTP client. The built-in fetch gives up after 300 seconds without response
 * headers whatever the caller allows, and an API sends its headers only once the whole answer is ready, so a
 * slow model failed at five minutes as a network fault. Here only the caller's signal ends the request.
 */
function send(url: string, headers: Record<string, string>, body: string, limit: number, signal: AbortSignal): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : undefined;
    if (!client) return reject(new Error(`unsupported address ${target.protocol}`));
    const sent = { ...headers, 'accept-encoding': 'gzip, deflate, br', 'content-length': String(Buffer.byteLength(body)) };
    // set once the answer began; see the error handlers below
    let began = 0;
    const req = client.request(target, { method: 'POST', headers: sent, signal }, (res) => {
      const status = res.statusCode ?? 0;
      began = status || 1;
      // a redirect would carry the key and the prompt to another server, so it is never followed or waited on
      if (status >= 300 && status < 400) {
        res.destroy();
        return reject(new DriverError(`the provider answered HTTP ${status} with a redirect, which omnitrix does not follow`, 'server', status));
      }
      const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
      const unpack = encoding === 'gzip' || encoding === 'x-gzip' ? zlib.createGunzip() : encoding === 'deflate' ? zlib.createInflate() : encoding === 'br' ? zlib.createBrotliDecompress() : undefined;
      const stream = unpack ? res.pipe(unpack) : res;
      const chunks: Buffer[] = [];
      // counted after unpacking, so a small packed answer cannot grow past the limit
      let size = 0;
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          reject(new DriverError(`the answer is too large (over ${Math.round(limit / 1024 / 1024)} MB)`, 'server', status));
          unpack?.destroy();
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      // a broken compressed answer must not leave the connection open once the request has failed
      stream.on('error', (err) => {
        reject(new DriverError(`the answer broke off: ${err.message}`, 'server', status));
        req.destroy();
      });
      // once the answer began, the provider was reached: a cut is its fault, as a 5xx would be, and pauses the
      // model rather than the whole account
      res.on('error', (err) => reject(new DriverError(`the answer broke off: ${err.message}`, 'server', status)));
      res.on('close', () => {
        if (!res.complete) reject(new DriverError('the connection closed before the answer was complete', 'server', status));
      });
      stream.on('end', () => {
        const h = new Headers();
        for (const [name, value] of Object.entries(res.headers)) for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) h.append(name, v);
        resolve({ status, ok: status >= 200 && status < 300, headers: h, text: Buffer.concat(chunks).toString('utf8') });
      });
    });
    // a server that switches protocols never answers, and Node then closes the request without an error
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      reject(new DriverError(`the provider switched protocols (HTTP ${res.statusCode}) instead of answering`, 'server', res.statusCode));
    });
    // a network that went away on this computer is still the connection's fault, whenever it happens
    const local = (err: NodeJS.ErrnoException) => ['ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'].includes(err.code ?? '');
    req.on('error', (err) => reject(began && !local(err) ? new DriverError(`the answer broke off: ${err.message}`, 'server', began) : err));
    req.end(body);
  });
}

/** Read a response body, stopping once it passes `limit` bytes. */
export async function readCapped(res: Response, limit: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new DriverError(`the answer is too large (over ${Math.round(limit / 1024 / 1024)} MB)`, 'server', res.status);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// A provider asking for a longer wait than this is wrong or hostile; the account is looked at again after a day.
const MAX_WAIT = 24 * 3600_000;

/** Parse Retry-After (seconds or HTTP date) and the common reset headers, at most a day. */
export function retryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const ms = waitFromHeaders(headers, now);
  return ms === undefined ? undefined : Math.min(ms, MAX_WAIT);
}

function waitFromHeaders(headers: Headers, now: number): number | undefined {
  const ra = headers.get('retry-after');
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const date = Date.parse(ra);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  // the counter that ran out may be the tokens one, which can reset later than the requests one
  const waits = ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens', 'x-ratelimit-reset']
    .map((name) => headers.get(name))
    .map((v) => (v ? parseDuration(v, now) : undefined))
    .filter((ms): ms is number => ms !== undefined && Number.isFinite(ms));
  return waits.length ? Math.max(...waits) : undefined;
}

/** "1m30s", "12.5s", "250ms", a unix timestamp, or plain seconds. */
export function parseDuration(value: string, now = Date.now()): number | undefined {
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) {
    const n = Number(v);
    if (n > 1e12) return Math.max(0, n - now); // ms timestamp
    if (n > 1e9) return Math.max(0, n * 1000 - now); // s timestamp
    return n * 1000;
  }
  let total = 0;
  let matched = false;
  for (const m of v.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    matched = true;
    const n = Number(m[1]);
    total += m[2] === 'h' ? n * 3600_000 : m[2] === 'm' ? n * 60_000 : m[2] === 's' ? n * 1000 : n;
  }
  if (matched) return total;
  const date = Date.parse(v);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

export function readRateHeaders(headers: Headers, now = Date.now()) {
  const num = (name: string) => {
    const v = headers.get(name);
    if (v === null || v.trim() === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const remainingRequests = num('x-ratelimit-remaining-requests') ?? num('anthropic-ratelimit-requests-remaining') ?? num('x-ratelimit-remaining');
  const remainingTokens = num('x-ratelimit-remaining-tokens') ?? num('anthropic-ratelimit-tokens-remaining');
  if (remainingRequests === undefined && remainingTokens === undefined) return undefined;
  let resetAt: number | undefined;
  const reset = headers.get('x-ratelimit-reset-requests') ?? headers.get('anthropic-ratelimit-requests-reset');
  if (reset) {
    const ms = parseDuration(reset, now);
    // an absurd reset (a 400-digit number reads as Infinity) is held to a day, like Retry-After
    if (ms !== undefined && !Number.isNaN(ms)) resetAt = now + Math.min(ms, MAX_WAIT);
  }
  return { remainingRequests, remainingTokens, resetAt };
}

/**
 * What a provider said went wrong, on one line: the sentence from a JSON error such as Gemini's
 * [{"error":{"message":"..."}}], or else the body itself. Only for people and Claude to read; the kind
 * of error is decided from the whole body.
 */
export function errorMessage(text: string): string {
  // the message reaches Claude and the terminal: control characters and direction marks could hide or reorder text
  const plain = (s: string) => s.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  try {
    let j = JSON.parse(text);
    if (Array.isArray(j)) j = j[0];
    const m = j?.error?.message ?? (typeof j?.error === 'string' ? j.error : undefined) ?? j?.message ?? j?.detail;
    if (typeof m === 'string' && m.trim()) return plain(m);
    // FastAPI servers answer 422 with a list of the invalid fields; Mistral puts that list inside its message
    const list = Array.isArray(m) ? m : m?.detail;
    if (Array.isArray(list) && list.length && list.every((d) => typeof d?.msg === 'string')) return plain(list.map((d) => `${Array.isArray(d.loc) ? `${d.loc.join('.')}: ` : ''}${d.msg}`).join('; '));
  } catch {
    // not JSON
  }
  return plain(text);
}

/**
 * The first `n` characters of provider text with keys hidden. Hiding comes first, on a margin longer than any
 * key: cutting first could leave the start of a key that then no longer matches.
 */
function clip(text: string, n: number): string {
  return redact(text.slice(0, n + 1000)).slice(0, n);
}

/** A model id as providers write them ("org/model:free", "gpt-4.1"), short and without control characters. */
export function modelId(id: string): boolean {
  return /^[\w.:@/+-]{1,128}$/.test(id);
}

export async function postJson(url: string, headers: Record<string, string>, body: unknown, timeoutMs: number, signal?: AbortSignal) {
  // an abort listener added now would never fire for a job that was already cancelled
  if (signal?.aborted) throw new DriverError('cancelled', 'cancelled');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => ctrl.abort(new Error('cancelled'));
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await send(url, { 'content-type': 'application/json', ...headers }, JSON.stringify(body), MAX_ANSWER, ctrl.signal);
    const text = res.text;
    if (!res.ok) {
      const kind = classifyStatus(res.status, text);
      const used = kind === 'model_quota' || kind === 'quota';
      const header = retryAfterMs(res.headers);
      const given = header ?? retryDelayInBody(text);
      // A used-up allowance comes back in hours. Gemini sends a short retryDelay in the answer beside a limit
      // per day too, and an empty plan can come with a counter per minute in the headers: both are about
      // another limit, so the engine's own longer rest applies instead. A wait longer than that rest is kept, and
      // so is a header with a limit per day, which Groq counts over the last 24 hours and does free in minutes.
      const ignored = used && given !== undefined && given < USED_UP_MS && (kind === 'quota' || (header === undefined && DAY.test(text.toLowerCase())));
      // A provider error waits only for a Retry-After: the x-ratelimit-reset counters come on ordinary answers
      // too, and one of them can be a daily counter, hours away
      const ra = res.headers.get('retry-after');
      const wait = kind === 'server' ? (ra ? retryAfterMs(new Headers({ 'retry-after': ra })) : undefined) : ignored ? undefined : given;
      throw new DriverError(`HTTP ${res.status}: ${clip(errorMessage(text), 400)}`, kind, res.status, wait, undefined, minuteLimit(text), kind === 'too_long' && [400, 402, 422].includes(res.status) ? sizeLimit(text) : undefined);
    }
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new DriverError(`provider returned invalid JSON: ${clip(text, 200)}`, 'server', res.status);
    }
    return { json, headers: res.headers };
  } catch (err) {
    // first, since stopping the request also cuts an answer that already began
    if (signal?.aborted) throw new DriverError('cancelled', 'cancelled');
    if (ctrl.signal.aborted) throw new DriverError(`no answer after ${Math.round(timeoutMs / 1000)}s`, 'timeout');
    if (err instanceof DriverError) throw err;
    throw unreachable(url, err);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** The error for a request that got no answer, with the host and the cause: "fetch failed" alone says neither. */
function unreachable(url: string, err: unknown): DriverError {
  const msg = err instanceof Error ? (err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message) : String(err);
  // a malformed address fails here too, so it must not be parsed again to name the host
  const host = URL.canParse(url) ? new URL(url).host : 'the provider (the address is not a valid URL)';
  return new DriverError(`cannot reach ${host}: ${redact(msg)}`, 'network');
}

export async function getJson(url: string, headers: Record<string, string>, timeoutMs = 15_000) {
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    text = await readCapped(res, MAX_LIST);
  } catch (err) {
    throw err instanceof DriverError ? err : unreachable(url, err);
  }
  if (!res.ok) throw new DriverError(`HTTP ${res.status}: ${clip(errorMessage(text), 300)}`, classifyStatus(res.status, text), res.status);
  return JSON.parse(text);
}

export function joinUrl(base: string, path: string): string {
  // a query in the base URL (Azure's ?api-version=) stays at the end
  const cut = base.search(/[?#]/);
  const [root, query] = cut < 0 ? [base, ''] : [base.slice(0, cut), base.slice(cut)];
  return root.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '') + query;
}

/** A token count from a provider: a whole number of zero or more, else 0. */
export function tokenCount(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}
