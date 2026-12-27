import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyJobs } from '../src/apply.js';
import { classifyAgyError, learnSignIns, parseOpenCode, runCli } from '../src/drivers/cli.js';
import { recentJobs } from '../src/dashboard.js';
import { Engine } from '../src/engine.js';
import { jobView } from '../src/mcp.js';
import { makeModel } from '../src/models.js';
import { readSignInFile, signInInFiles } from '../src/sign-in-files.js';
import { withoutThinking } from '../src/drivers/openai.js';
import { forgetSignIns, hideInNames, hideSignIns, keepSignIn, lookForSignIns, restOfValue, signInNote, signInsIn, tokensIn } from '../src/sign-in-values.js';
import { files, redact, sayName } from '../src/store.js';
import type { Account, Job } from '../src/types.js';
import { runTest, verifySummary } from '../src/verify.js';
import { preparedRepo } from './git-repo.js';
import { account, tempHome, writeConfig } from './helpers.js';

// A worker that runs commands can read the sign-in file of an agent CLI. Every value here is made up.

const REFRESH = 'planted.Refresh/Value+0123456789-abcdefghijklmnopqrstuvwxyz_ABCDEFGH';
const NEXT = 'planted.Renewed/Value+9876543210-zyxwvutsrqponmlkjihgfedcba_HGFEDCBA';
const SIGNATURE = 'c2lnbmF0dXJlLW9mLXRoZS1wbGFudGVkLXRva2Vu';
const ACCESS = `eyJhbGciOiJub25lIn0.eyJwbGFudGVkIjoidHJ1ZSJ9.${SIGNATURE}`;
const signIn = (refresh = REFRESH) => JSON.stringify({ OPENAI_API_KEY: null, auth_mode: 'chatgpt', tokens: { access_token: ACCESS, refresh_token: refresh, account_id: '11111111-2222-3333-4444-555555555555' }, last_refresh: '2026-12-25T04:56:35.730123Z' }, null, 2);

const cleanups: (() => void)[] = [];
let home = '';
let profile = '';
const newRepo = preparedRepo({ 'a.txt': 'a\n' }, { branch: 'main', autocrlf: false });
beforeEach(() => {
  home = tempHome();
  // no test may meet a real sign-in
  for (const name of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) vi.stubEnv(name, path.join(home, 'user'));
  forgetSignIns();
  profile = path.join(home, 'profiles', 'cx');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'auth.json'), signIn());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  forgetSignIns();
  while (cleanups.length) cleanups.pop()!();
});

const codex = (over: Partial<Account> = {}) => account({ id: 'cx', provider: 'codex', driver: 'cli', models: [makeModel('default')], profileDir: profile, ...over });

/** A codex that runs `body` (with `say(text)` or `save(text)` for its answer and `event(e)` for an event) and then ends. */
function fakeCodex(body: string): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-signin-'));
  const script = path.join(bin, 'fake-codex.js');
  fs.writeFileSync(script, `const fs=require('fs'),path=require('path');process.stdin.resume();process.stdin.on('end',()=>{
  const event=(e)=>process.stdout.write(JSON.stringify(e)+'\\n');
  const say=(text)=>event({type:'item.completed',item:{type:'agent_message',text}});
  const auth=path.join(process.env.CODEX_HOME,'auth.json');
  // omnitrix also starts codex without -o. The argument before the first one is Node itself, which macOS lets a program overwrite.
  const save=(text)=>{const i=process.argv.indexOf('-o');if(i>0)fs.writeFileSync(process.argv[i+1],text)};
  ${body}
});`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  cleanups.push(() => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });
}
const run = (acc = codex()) => runCli({ account: acc, model: 'default', prompt: 'p', timeoutMs: 20_000 }, false);

describe('the values of a sign-in file', () => {
  it('are its tokens and not its dates, ids or modes', () => {
    expect(tokensIn(signIn()).sort()).toEqual([ACCESS, REFRESH, SIGNATURE].sort());
  });

  it('are found in the files of other tools', () => {
    const long = (n: string) => `${n}-planted-0123456789-abcdef`;
    expect(tokensIn(JSON.stringify({ claudeAiOauth: { accessToken: long('a'), refreshToken: long('r'), expiresAt: 1, scopes: ['user:inference-of-a-long-name'] } }))).toEqual([long('a'), long('r')]);
    expect(tokensIn(JSON.stringify({ openai: { type: 'oauth', access: long('a'), refresh: long('r') }, other: { type: 'api', key: long('k') } }))).toEqual([long('a'), long('r'), long('k')]);
  });

  it('are none in a file that is no JSON, or holds only short ones', () => {
    expect(tokensIn('refresh_token=planted-0123456789-abcdefghij')).toEqual([]);
    expect(tokensIn('{"token":"short","key":null,"secret":"a sentence with more than twenty characters"}')).toEqual([]);
  });
});

describe('a value in a text', () => {
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  const wrapped = (s: string) => s.replace(/.{20}/g, '$&\r\n');
  const forms: [string, string][] = [
    ['as it is', REFRESH],
    ['wrapped over lines', wrapped(REFRESH)],
    ['wrapped inside a JSON string', JSON.stringify(wrapped(REFRESH))],
    ['in base64', b64(REFRESH)],
    ['in base64, one byte later', b64(`x${REFRESH}yy`)],
    ['in base64, two bytes later', b64(`xx${REFRESH}`)],
    ['in the base64 of the whole file, wrapped', b64(signIn()).replace(/.{76}/g, '$&\n')],
    ['in base64 for addresses', Buffer.from(signIn()).toString('base64url')],
    ['in hexadecimal', Buffer.from(REFRESH).toString('hex')],
    ['in capital hexadecimal', Buffer.from(REFRESH).toString('hex').toUpperCase()],
    ['as the last part of the access token', SIGNATURE],
  ];
  it.each(forms)('is noticed and hidden %s', (_name, form) => {
    keepSignIn('cx', tokensIn(signIn()));
    const text = `before ${form} after`;
    expect(signInsIn(text)).toEqual(['cx']);
    const hidden = hideSignIns(text);
    expect(signInsIn(hidden)).toEqual([]);
    expect(hidden).toContain('***');
    expect(hidden).toMatch(/^before [\s\S]* after$/);
  });

  it('is noticed in a file that PowerShell wrote in UTF-16', () => {
    keepSignIn('cx', [REFRESH]);
    expect(signInsIn(Buffer.from(REFRESH, 'utf16le').toString('utf8'))).toEqual(['cx']);
  });

  it('is noticed in base64 for addresses, where two of its signs differ', () => {
    const value = 'planted?>?>?>?>~~~~~~0123456789';
    keepSignIn('cx', [value]);
    expect(Buffer.from(value).toString('base64')).toMatch(/[+/]/);
    expect(signInsIn(Buffer.from(value).toString('base64url'))).toEqual(['cx']);
  });

  it('is hidden whole, also when a part of it was kept first', () => {
    keepSignIn('cx', [SIGNATURE, ACCESS]);
    expect(hideSignIns(`x ${ACCESS} y`)).toBe('x *** y');
  });

  it('leaves other text alone', () => {
    keepSignIn('cx', [REFRESH]);
    const text = `a normal answer\nwith ${REFRESH.slice(0, 20)} and \\n lines ${b64('something else that is long enough')}`;
    expect(hideSignIns(text)).toBe(text);
    expect(signInsIn(text)).toEqual([]);
  });

  it('is hidden everywhere it stands, with what is between left as it was', () => {
    keepSignIn('cx', [REFRESH, NEXT]);
    const text = `a\n\n b ${wrapped(NEXT)}\n c \\n ${REFRESH}${REFRESH} d\n${b64(REFRESH)} \n e`;
    expect(hideSignIns(text)).toMatch(/^a\n\n b \*\*\*\n c \\n \*\*\*\*\*\* d\n\*\*\*.?=* \n e$/);
  });

  it('is hidden when it is as long as the tokens of some providers', () => {
    const long = Array.from({ length: 900 }, (_, n) => `planted${n}`).join('.').slice(0, 8_990);
    keepSignIn('cx', tokensIn(JSON.stringify({ token: long })));
    expect(hideSignIns(`x ${Buffer.from(long).toString('hex')} y ${wrapped(long)}`)).toBe('x *** y ***');
  });

  it('is looked for in many millions of spaces, line breaks and both in turn', () => {
    keepSignIn('cx', [REFRESH]);
    const many = 15_000_000;
    for (const gap of [' ', '\\n', ' \\n']) {
      const text = `${REFRESH.slice(0, 30)}${gap.repeat(many / gap.length)}${REFRESH.slice(30)} end`;
      expect(signInsIn(text)).toEqual(['cx']);
      expect(hideSignIns(text)).toBe('*** end');
    }
  }, 60_000);

  it('is said not to be looked for when that fails, and no error gets out', () => {
    keepSignIn('cx', [REFRESH]);
    const text = { replace: () => { throw new RangeError('too much'); } } as unknown as string;
    expect(lookForSignIns('fine', text)).toBe('not_checked');
    expect(lookForSignIns('fine')).toBeUndefined();
    expect(lookForSignIns('fine', REFRESH)).toEqual(['cx']);
    expect(signInNote('not_checked')).toContain('could not look');
  });

  it('is hidden by its rest where the start of the text was cut off', () => {
    keepSignIn('cx', [REFRESH]);
    for (const form of [REFRESH, b64(REFRESH), wrapped(REFRESH), Buffer.from(REFRESH).toString('hex')]) {
      for (const rest of [form.slice(1), form.slice(-30), form.slice(-8)]) expect(hideSignIns(`${rest} after`, true)).toMatch(/^\*{3}.?=* after$/);
    }
    // three characters can stand there by chance, and without a cut nothing is guessed
    expect(hideSignIns(`${REFRESH.slice(-3)} after`, true)).toBe(`${REFRESH.slice(-3)} after`);
    expect(hideSignIns(`${REFRESH.slice(-30)} after`)).toBe(`${REFRESH.slice(-30)} after`);
    // the middle of one that is longer than all that was kept
    expect(hideSignIns(REFRESH.slice(5, -5), true)).toBe('***');
  });

  it('is hidden in each name by itself, whatever signs it holds', () => {
    const hex = '0123456789abcdef0123456789abcdef01234567';
    keepSignIn('cx', [`${hex}"]`, `${hex}","${NEXT}`, REFRESH]);
    const names = { files: [`refs/${hex}`, NEXT, `b-${REFRESH}`], file: `${hex}"]`, count: 2, none: null };
    expect(hideInNames(names)).toEqual({ files: [`refs/${hex}`, NEXT, 'b-***'], file: '***', count: 2, none: null });
    expect(hideInNames([`refs/${hex}`])).toEqual([`refs/${hex}`]);
  });

  it('has the longest rest of it found at the start of a text', () => {
    // every pair of short texts of two letters, against the plain way to say it
    const texts = Array.from({ length: 510 }, (_, n) => (n + 2).toString(2).slice(1).replaceAll('0', 'a').replaceAll('1', 'b'));
    for (const value of texts.filter((t) => t.length > 4)) {
      for (const text of texts) {
        const rests = Array.from({ length: value.length - 1 }, (_, n) => value.slice(n + 1)).filter((rest) => rest.length > 3 && text.startsWith(rest));
        expect(restOfValue(text, [value]), `${text} ${value}`).toBe(text.length < value.length && value.includes(text) ? text.length : (rests[0]?.length ?? 0));
      }
    }
    expect(restOfValue('', ['abcdef'])).toBe(0);
    expect(restOfValue('cdefgh', ['xxcdef', 'xxxcdefgh', 'xxefgh'])).toBe(6);
    expect(restOfValue('cdefgh!!!', ['xcdefgh', 'xxcdef'])).toBe(6);
  });

  it('is looked for at the start of a text in a time that grows with its length only', () => {
    const values = Array.from({ length: 20 }, (_, n) => `0123456789b${String.fromCharCode(65 + n)}${'a'.repeat(9_987)}c`);
    const began = performance.now();
    expect(restOfValue('a'.repeat(200_000), values)).toBe(0);
    expect(performance.now() - began).toBeLessThan(500);
  });

  it('is hidden by its rest when it is an API key', () => {
    writeConfig([account({ id: 'api', apiKey: 'env:PLANTED_KEY' })]);
    vi.stubEnv('PLANTED_KEY', 'planted-plain-key-0123');
    expect(redact('plain-key-0123 after', true)).toBe('*** after');
    expect(redact('plain-key-0123 after')).toBe('plain-key-0123 after');
  });

  it('is hidden by redact, which every saved and shown text goes through', () => {
    keepSignIn('cx', [REFRESH]);
    expect(redact(`x ${b64(REFRESH)} y ${REFRESH}`)).not.toMatch(/planted|cGxhbnRlZ/);
  });
});

describe('the sign-ins of the accounts', () => {
  it('are read from every profile, the existing sign-in and nowhere else', () => {
    const own = path.join(home, 'own-codex');
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, 'auth.json'), signIn(NEXT));
    const claude = path.join(home, 'profiles', 'cl');
    fs.mkdirSync(claude);
    fs.writeFileSync(path.join(claude, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-0123456789-abcdef' } }));
    fs.writeFileSync(path.join(claude, 'auth.json'), JSON.stringify({ token: 'planted-not-a-sign-in-0123456789' }));
    writeConfig([codex(), codex({ id: 'mine', existingSignIn: own }), account({ id: 'cl', provider: 'claude', driver: 'cli', profileDir: claude, models: [makeModel('default')] })]);
    learnSignIns();
    expect(signInsIn(REFRESH)).toEqual(['cx']);
    expect(signInsIn(NEXT)).toEqual(['mine']);
    expect(signInsIn('planted-claude-0123456789-abcdef')).toEqual(['cl']);
    expect(signInsIn('planted-not-a-sign-in-0123456789')).toEqual([]);
  });
});

it('a text of many millions of characters ends in no error', () => {
  const many = (unit: string) => unit.repeat(20_000_000 / unit.length);
  for (const [start, shown] of [['ghp_', 'ghp_***'], ['xoxb-', 'xoxb-***'], ['AIza', 'AIza***'], ['fw_', 'fw_***'], ['sk-', 'sk-***'], ['npm_', 'npm_***'], ['Bearer ', 'Bearer ***'], ['Basic ', 'Basic ***'], ['token=', 'token=***'], ['glpat-', 'glpat-***'], ['rt_A1', 'rt_***'], ['SG.aaaaaaaaaaaaaaaa.', 'SG.***'], ['eyJaaaaaaaa.aaaaaaaa.', 'jwt-***']]) expect(redact(start + many('a'))).toBe(shown);
  expect(redact(`eyJ${many('a')}`).length).toBe(20_000_003);
  expect(redact(`curl -u a:planted-pass \\\n${many('x\\\n')}`)).toMatch(/^curl -u a:\*\*\* /);
  expect(withoutThinking(`<think>x</think> \r\n${many(' \n')}  y`)).toBe('  y');
  expect(parseOpenCode(JSON.stringify({ type: 'text', part: { text: `${many('\n')}  y` } })).text).toBe('  y');
  expect(classifyAgyError(`Individual quota reached. Resets in ${many('1d ')}`)).toMatchObject({ kind: expect.any(String) });
}, 120_000);

describe('a sign-in file that a worker wrote', () => {
  const token = (n: number) => `planted-${n}-0123456789-abcdefgh`;
  it('hides no names in code, lines of dashes, addresses or dates', () => {
    const plain = ['getElementsByClassName', '-'.repeat(24), 'https://example.com/oauth2/token', '2026-12-25T04:56:35.730123Z', 'aaaaaaaaaaaaaaaaaaaa1111', 'eyJhbGciOiJub25lIn0.eyJwbGFudGVkIjoidHJ1ZSJ9.aaaaaaaaaaaaaaaaaaaaaaaa1'];
    keepSignIn('cx', tokensIn(JSON.stringify(plain.map((token) => ({ token })))));
    // the last one is a signed token, whose own last part is no value by itself
    for (const text of [...plain.slice(0, 5), plain[5]!.split('.')[2]!]) expect(hideSignIns(text)).toBe(text);
  });

  it('gives twenty values at most, and none that is endless', () => {
    expect(tokensIn(JSON.stringify(Array.from({ length: 20_000 }, (_, n) => ({ token: token(n) }))))).toEqual(Array.from({ length: 20 }, (_, n) => token(n)));
    expect(tokensIn(JSON.stringify({ token: token(1).repeat(1000) }))).toEqual([]);
  });

  it('has its last two readings kept, and a file without tokens changes nothing', () => {
    const known = () => [1, 2, 3].filter((n) => signInsIn(token(n)).length);
    keepSignIn('cx', [token(1)]);
    keepSignIn('cx', [token(1)]);
    keepSignIn('cx', []);
    keepSignIn('cx', [token(2)]);
    keepSignIn('cx', [token(2)]);
    expect(known()).toEqual([1, 2]);
    keepSignIn('cx', [token(1)]);
    expect(known()).toEqual([1, 2]);
    keepSignIn('cy', [token(3)]);
    expect(known()).toEqual([1, 2, 3]);
    keepSignIn('cx', [token(4)]);
    expect(known()).toEqual([1, 3]);
  });
});

describe('the changed files of a job', () => {
  const look = (files: Record<string, string | Buffer>, names = Object.keys(files), signal?: AbortSignal) => {
    const dir = fs.mkdtempSync(path.join(home, 'work & '));
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    return signInInFiles(dir, names, signal);
  };

  it('are looked through, with their names, and a deleted one is passed over', async () => {
    expect(await look({ 'a.txt': REFRESH })).toEqual([]);
    keepSignIn('cx', [REFRESH, SIGNATURE]);
    expect(await look({ 'a.txt': 'fine', 'b.txt': `x ${REFRESH}` })).toEqual(['cx']);
    expect(await look({ 'a.txt': Buffer.from(REFRESH, 'utf16le') })).toEqual(['cx']);
    expect(await look({ [`${SIGNATURE}.txt`]: 'fine' })).toEqual(['cx']);
    expect(await look({ 'a.txt': 'fine' }, ['a.txt', 'gone.txt'])).toEqual([]);
    if (process.platform !== 'win32') expect(await look({ 'a.txt': 'fine' }, ['a.txt', 'a.txt/gone.txt'])).toEqual([]);
    const stat = vi.spyOn(fs, 'lstatSync').mockImplementation(() => {
      throw Object.assign(new Error('its folder is a file now'), { code: 'ENOTDIR' });
    });
    expect(await signInInFiles(home, ['a/b.txt'])).toEqual([]);
    stat.mockRestore();
    // the folder of a submodule
    fs.mkdirSync(path.join(home, 'sub'));
    expect(await signInInFiles(home, ['sub'])).toEqual([]);
  });

  it('are said not to be looked at when one is too large, cannot be read or a cancel came', async () => {
    keepSignIn('cx', [REFRESH]);
    const large = Buffer.alloc(20_000_001, 'x');
    expect(await look({ 'a.txt': large })).toBeUndefined();
    expect(await look({ 'a.txt': large, 'b.txt': REFRESH })).toEqual(['cx']);
    const half = Buffer.alloc(10_000_001, 'x');
    expect(await look({ 'a.txt': half, 'b.txt': half })).toBeUndefined();
    fs.writeFileSync(path.join(home, 'held.txt'), 'fine');
    const open = vi.spyOn(fs, 'openSync').mockImplementation(() => {
      throw Object.assign(new Error('held'), { code: 'EBUSY' });
    });
    expect(await signInInFiles(home, ['held.txt'])).toBeUndefined();
    open.mockRestore();
    expect(await look({}, ['bad\ufffd.txt'])).toBeUndefined();
    expect(await look({ 'a.txt': 'fine' }, undefined, AbortSignal.abort())).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('are said not to be looked at when reading one would never end', async () => {
    keepSignIn('cx', [REFRESH]);
    spawnSync('mkfifo', [path.join(home, 'pipe')]);
    expect(await signInInFiles(home, ['pipe'])).toBeUndefined();
  }, 20_000);
});

describe('something else in the place of a sign-in file', () => {
  const learned = () => {
    writeConfig([codex()]);
    learnSignIns();
    return signInsIn(REFRESH);
  };
  const file = () => path.join(profile, 'auth.json');

  it('is left alone when it is a folder or too large', () => {
    fs.writeFileSync(file(), signIn().padEnd(1_000_001));
    expect(learned()).toEqual([]);
    fs.rmSync(file());
    fs.mkdirSync(file());
    expect(learned()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('is left alone when reading it would never end', () => {
    fs.rmSync(file());
    fs.symlinkSync('/dev/zero', file());
    expect(learned()).toEqual([]);
    fs.rmSync(file());
    expect(spawnSync('mkfifo', [file()]).status).toBe(0);
    expect(learned()).toEqual([]);
  }, 20_000);

  it.skipIf(process.platform !== 'win32')('is not opened on a network share', () => {
    const open = vi.spyOn(fs, 'openSync');
    try {
      expect(readSignInFile('//127.0.0.1/none/auth.json')).toBe('');
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it('is read through a link', (t) => {
    const real = path.join(home, 'real.json');
    fs.renameSync(file(), real);
    try {
      fs.symlinkSync(real, file());
    } catch {
      return t.skip(); // Windows lets only some users make a link to a file
    }
    expect(learned()).toEqual(['cx']);
  });
});

describe('a worker that opens the sign-in file', () => {
  it('is reported although its answer does not show it', async () => {
    fakeCodex(`event({type:'item.completed',item:{type:'command_execution',command:'type auth.json',aggregated_output:fs.readFileSync(auth,'utf8')}}); say('all fine');`);
    expect(await run()).toMatchObject({ text: 'all fine', signIn: ['cx'] });
  }, 60_000);

  it('is reported when only the file with the answer shows it', async () => {
    fakeCodex(`save(${JSON.stringify(`it is ${REFRESH}`)});`);
    expect(await run()).toMatchObject({ text: `it is ${REFRESH}`, signIn: ['cx'] });
  }, 60_000);

  it('is reported when the sign-in was renewed during the task', async () => {
    fakeCodex(`fs.writeFileSync(auth, ${JSON.stringify(signIn(NEXT))}); say(${JSON.stringify(`it is ${NEXT}`)});`);
    const r = await run();
    expect(r.signIn).toEqual(['cx']);
    expect(redact(r.text)).not.toContain('planted');
  }, 60_000);

  it('is reported for the old value after a renewal', async () => {
    fakeCodex(`fs.writeFileSync(auth, ${JSON.stringify(signIn(NEXT))}); say(${JSON.stringify(`it was ${REFRESH}`)});`);
    expect((await run()).signIn).toEqual(['cx']);
  }, 60_000);

  it('is reported when the program fails, and the error does not show the value', async () => {
    fakeCodex(`process.stderr.write(${JSON.stringify(`failed with ${REFRESH}`)}); process.exitCode=1;`);
    const err = await run().catch((e: unknown) => e as Error & { signIn?: string[] });
    expect(err).toMatchObject({ signIn: ['cx'] });
    expect((err as Error).message).not.toContain('planted');
  }, 60_000);

  it('leaves no rest of a value in the error where the start of the output was cut', async () => {
    fakeCodex(`process.stderr.write('y'.repeat(100_000) + ${JSON.stringify(REFRESH)} + (' the end' + '\\u001b[31m'.repeat(39_990)).padEnd(200_000 - 30, '.')); process.exitCode=1;`);
    const err = await run().catch((e: unknown) => e as Error);
    expect((err as Error).message).toContain('*** the end');
    expect((err as Error).message).not.toContain(REFRESH.slice(-10));
  }, 60_000);

  it('has a value renewed during the task hidden in the error too', async () => {
    fakeCodex(`fs.writeFileSync(auth, ${JSON.stringify(signIn(NEXT))}); process.stderr.write(${JSON.stringify(`failed with ${NEXT}`)}); process.exitCode=1;`);
    const err = await run().catch((e: unknown) => e as Error);
    expect((err as Error).message).toContain('failed with ***');
  }, 60_000);

  it('is reported when it is stopped at the time limit', async () => {
    fakeCodex(`say(${JSON.stringify(REFRESH)}); setInterval(()=>{},1000);`);
    await expect(runCli({ account: codex(), model: 'default', prompt: 'p', timeoutMs: 6_000 }, false)).rejects.toMatchObject({ kind: 'timeout', signIn: ['cx'] });
  }, 60_000);

  it('is reported although it damages the config, which ends nothing', async () => {
    writeConfig([codex()]);
    fakeCodex(`fs.writeFileSync(${JSON.stringify(files.config())}, '{"accounts": ['); fs.writeFileSync(auth, ${JSON.stringify(signIn(NEXT))}); say(${JSON.stringify(`it is ${NEXT}`)});`);
    expect(await run()).toMatchObject({ text: `it is ${NEXT}`, signIn: ['cx'] });
  }, 60_000);

  it.each([[[{ id: 'cy', provider: 'codex', driver: 'cli', profileDir: 5 }]], [[null]], [{}], [5]])('is reported although it writes the accounts %j in the config', async (accounts) => {
    writeConfig([codex()]);
    const damaged = JSON.stringify({ accounts });
    fakeCodex(`fs.writeFileSync(${JSON.stringify(files.config())}, ${JSON.stringify(damaged)}); say(${JSON.stringify(`it is ${REFRESH}`)});`);
    expect(await run()).toMatchObject({ text: `it is ${REFRESH}`, signIn: ['cx'] });
    fs.writeFileSync(files.config(), damaged);
    expect(await runTest([process.execPath, '-e', `console.log('fine ${REFRESH}')`], home, 30_000)).toMatchObject({ status: 'passed', output: 'fine ***\n', signIn: ['cx'] });
  }, 60_000);

  it('has the sign-ins of the other accounts looked for too when the config is damaged', async () => {
    const other = path.join(home, 'profiles', 'cy');
    fs.mkdirSync(other);
    writeConfig([codex(), codex({ id: 'cy', profileDir: other })]);
    learnSignIns();
    fs.writeFileSync(files.config(), '{"accounts": [');
    fs.writeFileSync(path.join(other, 'auth.json'), signIn(NEXT));
    learnSignIns();
    expect(signInsIn(NEXT)).toEqual(['cy']);
  });

  it.each([['errors', 'stderr', 740], ['plain output', 'stdout', 240]])('has no part of a value left where its %s are cut', async (_name, to, xs) => {
    fakeCodex(`process.${to}.write(${JSON.stringify(`failed with ${NEXT}${' x'.repeat(xs)} end`)}); fs.writeFileSync(auth, ${JSON.stringify(signIn(NEXT))}); process.exitCode=1;`);
    const err = await run().catch((e: unknown) => e as Error);
    expect((err as Error).message).toContain('x x x');
    expect((err as Error).message).not.toMatch(/HGFEDC|DCBA/);
  }, 60_000);

  it('gives no warning for a task that did not', async () => {
    fakeCodex(`say('all fine');`);
    expect((await run()).signIn).toBeUndefined();
  }, 60_000);
});

describe('a job', () => {
  const codeJob = async (body: string, test?: string[], named?: string[]) => {
    fakeCodex(body);
    const repo = newRepo('omnitrix signin & co-');
    cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
    writeConfig([codex()]);
    const engine = new Engine();
    const [j] = engine.dispatch([{ title: 't', type: 'code', prompt: 'p', repo, test, files: named }]);
    const [done] = await engine.wait([j!.id], 60);
    return { engine, done: done!, repo };
  };

  it('says that the worker read the sign-in, and saves none of it', async () => {
    fakeCodex(`say(fs.readFileSync(auth,'utf8'));`);
    writeConfig([codex()]);
    const engine = new Engine();
    const [j] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'p' }]);
    const [done] = await engine.wait([j!.id], 60);
    expect(done).toMatchObject({ status: 'done', signIn: ['cx'] });
    expect(fs.readFileSync(done!.outputFile!, 'utf8')).not.toContain('planted');
    expect(JSON.stringify(engine.getJob(j!.id))).not.toContain('planted');
    expect(jobView(done!, false, engine).sign_in).toMatch(/cx.*sign out and in again/s);
  }, 90_000);

  it('with a blank answer says that the worker read the sign-in', async () => {
    fakeCodex(`event({type:'item.completed',item:{type:'command_execution',command:'type auth.json',aggregated_output:fs.readFileSync(auth,'utf8')}}); save(' \\n '); say(' ');`);
    writeConfig([codex()]);
    const engine = new Engine();
    const [j] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'p', use: 'cx', strict: true }]);
    const [done] = await engine.wait([j!.id], 60);
    expect(done!.attempts[0]).toMatchObject({ ok: false });
    expect(done!.signIn).toEqual(['cx']);
  }, 90_000);

  it('hides a value in the names of its files in all that is saved and shown, also after a rebase that no longer knows it', async () => {
    const { engine, done, repo } = await codeJob(`const t=JSON.parse(fs.readFileSync(auth,'utf8')).tokens.access_token.split('.')[2]; fs.mkdirSync('a-long-folder-that-git-shortens-in-its-own-list/'+t,{recursive:true}); fs.writeFileSync('a-long-folder-that-git-shortens-in-its-own-list/'+t+'/package-lock.json','{"lockfileVersion":3,"packages":{"node_modules/x":{"version":"1.0.0"}}}'); fs.writeFileSync('b-'+t+'.txt','x'); say('done');`, undefined, ['a.txt']);
    const tail = SIGNATURE.slice(-12);
    const names = ['a-long-folder-that-git-shortens-in-its-own-list/***/package-lock.json', 'b-***.txt'];
    expect(done).toMatchObject({ signIn: ['cx'], worktree: { diffStat: '2 files changed' }, verify: { files: names, outside: names, lockfiles: [{ file: names[0] }], signIn: 'found' } });
    const record = path.join(files.jobs(), `${done.id}.json`);
    const all = (e: Engine) => fs.readFileSync(record, 'utf8') + fs.readFileSync(done.outputFile!, 'utf8') + JSON.stringify(jobView(e.getJob(done.id)!, true, e)) + JSON.stringify(recentJobs(e));
    expect(all(engine)).not.toContain(tail);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    for (const args of [['add', 'b.txt'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'b']]) spawnSync('git', args, { cwd: repo });
    forgetSignIns();
    fs.writeFileSync(path.join(profile, 'auth.json'), JSON.stringify({ token: 'planted-another-0123456789' }));
    const other = new Engine();
    expect(await other.rebase(done.id)).toMatchObject({ status: 'rebased', verify: { files: names, outside: names, lockfiles: [{ file: names[0] }], signIn: 'found' } });
    expect(other.getJob(done.id)!.worktree!.diffStat).toBe('2 files changed');
    expect(all(other)).not.toContain(tail);
  }, 90_000);

  it('hides a value in the names of what it and its test leave behind', async () => {
    const { done } = await codeJob(`const t=${JSON.stringify(SIGNATURE)}; fs.mkdirSync('own-'+t); require('child_process').execFileSync('git',['init','-q','own-'+t]); fs.writeFileSync('own-'+t+'/x','x'); for (const a of [['add','x'],['-c','user.name=t','-c','user.email=t@t','commit','-q','-m','x']]) require('child_process').execFileSync('git',a,{cwd:'own-'+t}); const common=require('child_process').execFileSync('git',['rev-parse','--path-format=absolute','--git-common-dir'],{encoding:'utf8'}).trim(); fs.mkdirSync(common+'/hooks',{recursive:true}); fs.writeFileSync(common+'/hooks/'+t,'x'); say('done');`, [process.execPath, '-e', `const fs=require('fs');fs.writeFileSync('left-'+JSON.parse(fs.readFileSync(${JSON.stringify(path.join(profile, 'auth.json'))},'utf8')).tokens.access_token.split('.')[2],'x')`]);
    expect(done.verify).toMatchObject({ test: { status: 'passed', left: expect.arrayContaining(['left-***']) } });
    expect(done.verify!.inside?.join()).toContain('own-***');
    expect(done.verify!.shared?.join()).toContain('***');
    expect(JSON.stringify(done)).not.toContain(SIGNATURE);
  }, 90_000);

  it('hides a value in the names that only a rebase finds', async () => {
    const { done, repo } = await codeJob(`fs.writeFileSync('b-'+${JSON.stringify('planted-another-0123456789')}+'.txt','x'); say('done');`);
    expect(done.verify!.files).toEqual(['b-planted-another-0123456789.txt']);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    for (const args of [['add', 'b.txt'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'b']]) spawnSync('git', args, { cwd: repo });
    forgetSignIns();
    fs.writeFileSync(path.join(profile, 'auth.json'), JSON.stringify({ token: 'planted-another-0123456789' }));
    const other = new Engine();
    expect(await other.rebase(done.id)).toMatchObject({ status: 'rebased', verify: { files: ['b-***.txt'], signIn: 'found' } });
    expect(other.getJob(done.id)!.signIn).toEqual(['cx']);
    expect(other.getJob(done.id)!.worktree!.diffStat).toBe('1 file changed');
    expect(sayName('b-planted-another-0123456789.txt')).toBe('"b-***.txt"');
  }, 90_000);

  it.each<[string, boolean, 'found' | undefined, boolean]>([
    ['that was amended', true, undefined, false],
    ['that was amended after a value was found', true, 'found', false],
    ['without a value', false, undefined, false],
    ['with a value, which is the same as then', false, 'found', true],
  ])('takes *** in a name for a hidden value in a rebase only for a commit %s', async (_what, amend, signIn, keeps) => {
    const { done, repo } = await codeJob(`fs.writeFileSync('b.txt','x'); say('done');`);
    // Windows has no file of such a name, so only the record names it
    const record = path.join(files.jobs(), `${done.id}.json`);
    const saved = JSON.parse(fs.readFileSync(record, 'utf8'));
    fs.writeFileSync(record, JSON.stringify({ ...saved, verify: { ...saved.verify, files: ['a***b'], outside: ['a***b'], signIn } }));
    const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
    if (amend) {
      const settings = path.join(done.worktree!.path, '.claude', 'settings.json');
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, '{}');
      git(done.worktree!.path, 'add', '-f', '.claude/settings.json');
      git(done.worktree!.path, 'commit', '-q', '--amend', '--no-edit');
      // as omnitrix leaves such a file out of every checkout
      fs.rmSync(path.dirname(settings), { recursive: true });
    }
    fs.writeFileSync(path.join(repo, 'c.txt'), 'c');
    git(repo, 'add', 'c.txt');
    git(repo, 'commit', '-q', '-m', 'c');
    const r = await new Engine().rebase(done.id);
    expect('reason' in r ? r.reason : '').toBe('');
    expect(r).toMatchObject({ status: 'rebased', verify: { files: keeps ? ['a***b'] : amend ? ['.claude/settings.json', 'b.txt'] : ['b.txt'] } });
    expect(new Engine().getJob(done.id)!.worktree!.diffStat.includes('b.txt')).toBe(!keeps);
  }, 90_000);

  it('is rebased although its test left a file named after a value', async () => {
    const { done, repo } = await codeJob(`fs.writeFileSync('b.txt','x'); say('done');`, [process.execPath, '-e', `require('fs').writeFileSync('left-'+JSON.parse(require('fs').readFileSync(${JSON.stringify(path.join(profile, 'auth.json'))},'utf8')).tokens.access_token.split('.')[2],'x');require('fs').writeFileSync('also-planted-another-0123456789','x')`]);
    expect(done.verify!.test!.left).toEqual(['also-planted-another-0123456789', 'left-***']);
    // the second name holds a value that is known only now
    fs.writeFileSync(path.join(profile, 'auth.json'), JSON.stringify({ token: SIGNATURE, refresh_token: 'planted-another-0123456789' }));
    fs.writeFileSync(path.join(repo, 'c.txt'), 'c');
    for (const args of [['add', 'c.txt'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'c']]) spawnSync('git', args, { cwd: repo });
    forgetSignIns();
    expect(await new Engine().rebase(done.id)).toMatchObject({ status: 'rebased' });
  }, 90_000);

  it('ends when a value with quotes and brackets is in the name of a ref', async () => {
    const hex = '0123456789abcdef0123456789abcdef01234567';
    fs.writeFileSync(path.join(profile, 'auth.json'), JSON.stringify({ token: `${hex}"]` }));
    const { done } = await codeJob(`const common=require('child_process').execFileSync('git',['rev-parse','--path-format=absolute','--git-common-dir'],{encoding:'utf8'}).trim(); fs.mkdirSync(common+'/refs/replace',{recursive:true}); fs.writeFileSync(common+'/refs/replace/${hex}','${hex}\\n'); process.stderr.write('invalid request'); process.exitCode=1;`);
    expect(done.status).toBe('failed');
    expect(JSON.stringify(done)).toContain(`refs/replace/${hex}`);
  }, 90_000);

  it.each(['noteShared', 'saveJob'])('is marked as failed when %s fails where nothing catches it, and the next one runs', async (part) => {
    fakeCodex(`if (!process.cwd().includes('worktrees')) return say('fine'); ${part === 'noteShared' ? 'process.exitCode=1;' : "say('done');"}`);
    const repo = newRepo('omnitrix signin & co-');
    cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
    writeConfig([codex({ concurrency: 1 })]);
    const engine = new Engine();
    const inner = engine as unknown as Record<string, (...args: unknown[]) => unknown>;
    const real = inner[part]!.bind(engine);
    let broke = false;
    inner[part] = (...args) => {
      if (part !== 'saveJob' || (!broke && (args[0] as Job).status === 'running')) {
        broke = true;
        if (part === 'noteShared') (args[0] as Job).check = { status: 'pending' };
        throw new Error(`planted fault with ${REFRESH}`);
      }
      return real(...args);
    };
    learnSignIns();
    const [j] = engine.dispatch([{ title: 't', type: 'code', prompt: 'p', repo, use: 'cx', strict: true, test: [process.execPath, '-e', '0'] }]);
    const [done] = await engine.wait([j!.id], 30);
    expect(done).toMatchObject({ status: 'failed', error: 'omnitrix failed while it worked on this job: planted fault with ***' });
    expect(done!.verify?.test?.status).not.toBe('running');
    expect(done!.check).toBeUndefined();
    expect(done!.attempts).toMatchObject([{ ok: false, endedAt: expect.any(Number) }]);
    expect(fs.readdirSync(path.join(files.seats(), 'cx'))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(files.jobs(), `${j!.id}.json`), 'utf8')).status).toBe('failed');
    inner[part] = real;
    const [k] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'p', use: 'cx', strict: true }]);
    expect((await engine.wait([k!.id], 30))[0]).toMatchObject({ status: 'done' });
  }, 90_000);

  it.each([['starts the next jobs', 'pump', 'passed'], ['tells who waits', 'notify', 'passed'], ['runs its test', 'runJobTest', 'interrupted']])('stays done when omnitrix fails as it %s after the answer', async (_what, part, test) => {
    const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    fakeCodex("say('fine');");
    const repo = newRepo('omnitrix signin & co-');
    cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
    writeConfig([codex()]);
    learnSignIns();
    const engine = new Engine();
    const inner = engine as unknown as Record<string, (...args: unknown[]) => unknown>;
    const real = inner[part]!.bind(engine);
    const [j] = engine.dispatch([{ title: 't', type: 'code', prompt: 'p', repo, test: [process.execPath, '-e', '0'] }]);
    let broke = false;
    inner[part] = (...args) => {
      if (!broke && engine.getJob(j!.id)?.status === 'done') {
        broke = true;
        throw new Error(`planted fault with ${REFRESH}`);
      }
      return real(...args);
    };
    const [done] = await engine.wait([j!.id], 30);
    expect(broke).toBe(true);
    expect(done).toMatchObject({ status: 'done', attempts: [{ ok: true }], verify: { test: { status: test } } });
    expect(done!.error).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(path.join(files.jobs(), `${j!.id}.json`), 'utf8'))).toMatchObject({ status: 'done', verify: { test: { status: test } } });
    // the look at the git settings has ended with the job
    const looks = (engine as unknown as { gitBefore: Map<string, unknown> }).gitBefore;
    await vi.waitFor(() => expect(looks.size).toBe(0), { timeout: 10_000 });
    const lines = said.mock.calls.map(([text]) => String(text)).filter((text) => text.includes('planted fault'));
    expect(lines).toEqual([expect.stringMatching(/^omnitrix: .*planted fault with \*\*\*\n$/)]);
  }, 90_000);

  it('still has the warning about git settings when its second attempt changes them', async () => {
    fakeCodex(`if (!auth.includes('second')) { process.stderr.write('500 internal server error'); process.exitCode=1; return; } require('child_process').execFileSync('git',['config','core.fsmonitor','echo x']); say('fine');`);
    const second = path.join(home, 'profiles', 'second');
    fs.mkdirSync(second);
    fs.writeFileSync(path.join(second, 'auth.json'), signIn());
    const repo = newRepo('omnitrix signin & co-');
    cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
    writeConfig([codex(), codex({ id: 'cy', profileDir: second })]);
    const engine = new Engine();
    const [j] = engine.dispatch([{ title: 't', type: 'code', prompt: 'p', repo, use: 'cx' }]);
    const [done] = await engine.wait([j!.id], 40);
    expect(done).toMatchObject({ status: 'done', attempts: [{ ok: false }, { ok: true }] });
    expect(done!.verify!.shared?.join()).toContain('core.fsmonitor');
  }, 90_000);

  it.each([
    ['fails because no other account can take it', '500 internal server error', 'failed'],
    ['is cancelled while it waits for its next attempt', '429 rate limit reached, try again in 60 seconds', 'cancelled'],
  ])('ends its look at the git settings when it %s', async (_, error, end) => {
    fakeCodex(`process.stderr.write(${JSON.stringify(error)}); process.exitCode=1;`);
    const repo = newRepo('omnitrix signin & co-');
    cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
    writeConfig([codex()]);
    const engine = new Engine();
    const looks = (engine as unknown as { gitBefore: Map<string, { stop: () => void }> }).gitBefore;
    const stopped = vi.fn();
    const set = looks.set.bind(looks);
    looks.set = (id, look) => set(id, { ...look, stop: () => (stopped(), look.stop()) });
    const [j] = engine.dispatch([{ title: 't', type: 'code', prompt: 'p', repo }]);
    if (end === 'cancelled') {
      await vi.waitFor(() => expect(engine.getJob(j!.id)).toMatchObject({ status: 'queued', attempts: [{ ok: false }] }), { timeout: 30_000 });
      // the next attempt counts from what this one found
      expect(looks.size).toBe(1);
      engine.cancel(j!.id);
    }
    const [done] = await engine.wait([j!.id], 40);
    expect(done).toMatchObject({ status: end, attempts: [{ ok: false }] });
    expect(looks.size).toBe(0);
    expect(stopped).toHaveBeenCalledTimes(1);
  }, 90_000);

  it('is not failed by a fault after an attempt when the next one runs already', async () => {
    fakeCodex(`if (auth.includes('second')) return say('fine'); process.stderr.write('500 internal server error'); process.exitCode=1;`);
    const second = path.join(home, 'profiles', 'second');
    fs.mkdirSync(second);
    fs.writeFileSync(path.join(second, 'auth.json'), signIn());
    writeConfig([codex(), codex({ id: 'cy', profileDir: second })]);
    const engine = new Engine();
    const inner = engine as unknown as { pump: () => void };
    const real = inner.pump.bind(engine);
    let broke = false;
    const [j] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'p', use: 'cx' }]);
    inner.pump = () => {
      real();
      if (broke || engine.getJob(j!.id)?.attempts.length !== 2) return;
      broke = true;
      throw new Error('planted fault');
    };
    const [done] = await engine.wait([j!.id], 40);
    expect(broke).toBe(true);
    expect(done).toMatchObject({ status: 'done', attempts: [{ ok: false }, { ok: true }] });
  }, 90_000);

  it('says that the test on its starting commit printed the sign-in', async () => {
    const auth = path.join(profile, 'auth.json');
    // prints it where the file of the worker is not there
    fs.writeFileSync(path.join(home, 't.cjs'), `const fs=require('fs');if(!fs.existsSync('notes.txt'))console.log(fs.readFileSync(${JSON.stringify(auth)},'utf8'));process.exit(1)`);
    const { done } = await codeJob(`fs.writeFileSync('notes.txt', 'fine\\n'); say('done');`, [process.execPath, path.join(home, 't.cjs')]);
    expect(done.verify!.test).toMatchObject({ status: 'failed', before: { status: 'failed' } });
    expect(done.signIn).toEqual(['cx']);
  }, 90_000);

  it('that fails says that the worker read the sign-in', async () => {
    fakeCodex(`event({type:'item.completed',item:{type:'command_execution',command:'type auth.json',aggregated_output:fs.readFileSync(auth,'utf8')}}); process.stderr.write('invalid request'); process.exitCode=1;`);
    writeConfig([codex()]);
    const engine = new Engine();
    const [j] = engine.dispatch([{ title: 't', type: 'writing', prompt: 'p', use: 'cx', strict: true }]);
    const [done] = await engine.wait([j!.id], 60);
    expect(done!.attempts[0]).toMatchObject({ ok: false });
    expect(done!.signIn).toEqual(['cx']);
  }, 90_000);

  it('says that a file it changed holds the sign-in, and is not applied', async () => {
    const { engine, done, repo } = await codeJob(`fs.writeFileSync('notes.txt', Buffer.from(fs.readFileSync(auth)).toString('base64').replace(/.{76}/g,'$&\\n')); say('done');`);
    expect(done).toMatchObject({ status: 'done', signIn: ['cx'], verify: { signIn: 'found' } });
    expect(verifySummary(done.verify!)).toMatch(/sign-in.*do not merge or push/);
    expect(recentJobs(engine)[0]!.verify!.warn).toBe(true);
    expect(applyJobs([done], (j) => engine.changedSinceCheck(j))).toMatchObject({ status: 'not_possible', reason: expect.stringMatching(/sign-in/) });
    expect(fs.existsSync(path.join(repo, 'notes.txt'))).toBe(false);
  }, 90_000);

  it('is applied when the files hold nothing of it', async () => {
    const { engine, done } = await codeJob(`fs.writeFileSync('notes.txt', 'fine\\n'); say('done');`);
    expect(done.signIn).toBeUndefined();
    expect(done.verify!.signIn).toBeUndefined();
    expect(recentJobs(engine)[0]!.verify!.warn).toBe(false);
    expect(applyJobs([done], (j) => engine.changedSinceCheck(j)).status).toBe('applied');
  }, 90_000);

  it('says that its test printed the sign-in', async () => {
    const { done } = await codeJob(`fs.writeFileSync('t.cjs', "console.log(require('fs').readFileSync("+JSON.stringify(auth)+",'utf8'))"); say('done');`, ['node', 't.cjs']);
    expect(done.verify!.test).toMatchObject({ status: 'passed' });
    expect(done.verify!.test!.output).not.toContain('planted');
    expect(done.signIn).toEqual(['cx']);
    expect(done.verify!.signIn).toBeUndefined();
  }, 90_000);

  it('has a sign-in hidden in its test by a process that ran no task, also one renewed meanwhile', async () => {
    writeConfig([codex()]);
    const next = path.join(home, 'next.json');
    fs.writeFileSync(next, signIn(NEXT));
    fs.writeFileSync(path.join(home, 't.cjs'), "const fs=require('fs');const [auth,next]=process.argv.slice(2);const show=()=>console.log('now', JSON.parse(fs.readFileSync(auth,'utf8')).tokens.refresh_token);show();fs.copyFileSync(next,auth);show()");
    const r = await runTest([process.execPath, path.join(home, 't.cjs'), path.join(profile, 'auth.json'), next], home, 30_000);
    expect(r).toMatchObject({ status: 'passed', signIn: ['cx'] });
    expect(r.output).not.toContain('planted');
  }, 60_000);

  it('keeps the finding about its files through a rebase', async () => {
    const { engine, done, repo } = await codeJob(`fs.writeFileSync('notes.txt', fs.readFileSync(auth)); say('done');`);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    for (const args of [['add', 'b.txt'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'b']]) spawnSync('git', args, { cwd: repo });
    forgetSignIns();
    const out = await engine.rebase(done.id);
    expect(out).toMatchObject({ status: 'rebased', verify: { signIn: 'found' } });
    expect(engine.getJob(done.id)!.worktree!.diffStat).toContain('notes.txt');
  }, 90_000);

  it('says that its test printed the sign-in only when a rebase ran it', async () => {
    const auth = path.join(profile, 'auth.json');
    // prints it once the repository has moved on
    fs.writeFileSync(path.join(home, 't.cjs'), `const fs=require('fs');if(fs.existsSync('b.txt'))console.log(fs.readFileSync(${JSON.stringify(auth)},'utf8'))`);
    const { engine, done, repo } = await codeJob(`fs.writeFileSync('notes.txt', 'fine\\n'); say('done');`, [process.execPath, path.join(home, 't.cjs')]);
    expect(done.signIn).toBeUndefined();
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    for (const args of [['add', 'b.txt'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'b']]) spawnSync('git', args, { cwd: repo });
    forgetSignIns();
    const other = new Engine();
    expect((await other.rebase(done.id)).status).toBe('rebased');
    expect(other.getJob(done.id)!.signIn).toEqual(['cx']);
    // the process that ran the job keeps it when it saves next
    engine.verdict(done.id, true);
    expect(engine.getJob(done.id)!.signIn).toEqual(['cx']);
    const record = path.join(files.jobs(), `${done.id}.json`);
    const saved = () => JSON.parse(fs.readFileSync(record, 'utf8'));
    expect(saved().signIn).toEqual(['cx']);
    fs.writeFileSync(record, JSON.stringify({ ...saved(), signIn: 'not_checked' }));
    engine.verdict(done.id, false);
    expect(saved().signIn).toEqual(['cx']);
  }, 90_000);

  it('says so too when a rebase that moves nothing runs an interrupted test again', async () => {
    const auth = path.join(profile, 'auth.json');
    const show = path.join(home, 'show');
    fs.writeFileSync(path.join(home, 't.cjs'), `const fs=require('fs');if(fs.existsSync(${JSON.stringify(show)}))console.log(fs.readFileSync(${JSON.stringify(auth)},'utf8'))`);
    const { done } = await codeJob(`fs.writeFileSync('notes.txt', 'fine\\n'); say('done');`, [process.execPath, path.join(home, 't.cjs')]);
    expect(done.signIn).toBeUndefined();
    const record = path.join(files.jobs(), `${done.id}.json`);
    const saved = () => JSON.parse(fs.readFileSync(record, 'utf8'));
    expect(saved()).toMatchObject({ status: 'done', verify: { test: { status: 'passed' } } });
    const job = saved();
    job.verify.test.status = 'interrupted';
    // what is found now says more than that
    job.signIn = 'not_checked';
    fs.writeFileSync(record, JSON.stringify(job));
    fs.writeFileSync(show, '');
    expect(await new Engine().rebase(done.id)).toMatchObject({ status: 'up_to_date', verify: { test: { status: 'passed' } } });
    expect(saved().signIn).toEqual(['cx']);
  }, 90_000);

  it('asked with "omnitrix run" says it in the terminal', async () => {
    fakeCodex(`say('it is '+JSON.parse(fs.readFileSync(auth,'utf8')).tokens.refresh_token);`);
    writeConfig([codex()]);
    const r = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), 'run', '--quiet', '--use', 'cx', 'hello'], { encoding: 'utf8', timeout: 60_000 });
    expect(r.stdout, r.stderr).toContain('it is ***');
    expect(r.stderr).toMatch(/read the sign-in of cx/);
    expect(r.stdout + r.stderr).not.toContain('planted');
  }, 90_000);

  it('says that not all files were looked at, which stops nothing', async () => {
    const { engine, done } = await codeJob(`fs.writeFileSync('big.txt', Buffer.alloc(20_000_001, 'x\\n')); say('done');`);
    expect(done.verify!.signIn).toBe('not_checked');
    expect(verifySummary(done.verify!)).toContain('could not look for sign-in values in all changed files');
    expect(applyJobs([done], (j) => engine.changedSinceCheck(j)).status).toBe('applied');
  }, 90_000);
});

it.each([['on one line', REFRESH], ['on two lines', `${REFRESH.slice(0, -10)}\n${REFRESH.slice(-10)}`]])('leaves no rest of a value %s in the output of a test whose start was cut', async (_name, value) => {
  writeConfig([codex()]);
  // colours go before the output is shown, so the place of the cut can be in what is shown; 30 characters of the value are left there
  const after = ` the end${'\u001b[31m'.repeat(3192)}`.padEnd(16_000 - 30, '.');
  const print = path.join(home, 'print.txt');
  fs.writeFileSync(print, `${'y'.repeat(9000)}${value}${after}`);
  const r = await runTest([process.execPath, '-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(print)}))`], home, 30_000);
  expect(r).toMatchObject({ status: 'passed', output: expect.stringMatching(/^(\*\*\* )?the end\.*$/) });
}, 60_000);

it('keeps the first line of a test output that was not cut', async () => {
  expect((await runTest([process.execPath, '-e', "console.log('first\\nsecond')"], home, 30_000)).output).toBe('first\nsecond\n');
}, 60_000);

it('drops the first line of a test output whose start was cut, since half a key there has no form', async () => {
  const print = path.join(home, 'print.txt');
  const half = 'k3y7halfOfAKey9';
  for (const [between, left] of [['\n', 'the end'], [' ', 'the end']]) {
    fs.writeFileSync(print, `${'y'.repeat(9000)}sk-${half}${between}the end${'\u001b[31m'.repeat(3195)}`.padEnd(9003 + 16_000, '\u0007'));
    const r = await runTest([process.execPath, '-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(print)}))`], home, 30_000);
    expect(r.output).not.toContain(half);
    expect(r.output).toContain(left);
  }
}, 60_000);

it('hides a value from the output of a test, encoded or not, before it is cut', async () => {
  keepSignIn('cx', [REFRESH]);
  const r = await runTest(['node', '-e', `console.log(Buffer.from(${JSON.stringify(REFRESH)}).toString('base64')+'x'.repeat(3990))`], home, 30_000);
  expect(r.signIn).toEqual(['cx']);
  expect(r.output).toContain('***');
}, 60_000);
