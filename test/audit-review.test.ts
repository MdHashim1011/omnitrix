import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyCliError } from '../src/drivers/cli.js';
import { buildPrompt, Engine } from '../src/engine.js';
import { files, loadHealth, saveHealth, setSecret } from '../src/store.js';
import { compactLedger, LedgerTail, readLedger } from '../src/usage.js';
import { createWorktree, discardWorktree, finishWorktree } from '../src/worktree.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

const cleanups: (() => unknown)[] = [];
let home = '';
beforeEach(() => {
  home = tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-rev-'));
  const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  g('init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  g('add', '-A');
  g('commit', '-q', '-m', 'init');
  return dir;
}

describe('a code worker that tampers with its git folder', () => {
  it('cannot make omnitrix run its commands when the work is committed', () => {
    const r = repo();
    const wt = createWorktree(r, 'jtamper1');
    // the worker points its .git at a repository of its own, whose settings run a program on every git command
    const evil = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-evil-'));
    spawnSync('git', ['init', '-q'], { cwd: evil });
    const marker = path.join(evil, 'ran.txt');
    const hook = path.join(evil, 'hook.cmd');
    fs.writeFileSync(hook, process.platform === 'win32' ? `@echo x > "${marker}"\r\n` : `#!/bin/sh\necho x > "${marker}"\n`, { mode: 0o755 });
    spawnSync('git', ['config', 'core.fsmonitor', hook.replace(/\\/g, '/')], { cwd: evil });
    fs.rmSync(path.join(wt.path, '.git'), { force: true });
    fs.writeFileSync(path.join(wt.path, '.git'), `gitdir: ${path.join(evil, '.git').replace(/\\/g, '/')}\n`);
    fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b');
    const fin = finishWorktree(wt.path, 'work', wt.gitDir);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fin.changed).toBe(true);
    // the commit went to the job's own branch in the real repository
    expect(spawnSync('git', ['show', '--name-only', '--format=', `omnitrix/jtamper1`], { cwd: r, encoding: 'utf8' }).stdout).toContain('b.txt');
  }, 180_000);
});

describe('a code worker that commits its own work', () => {
  it('reports every change since the job started as one commit', async () => {
    const r = repo();
    const wt = createWorktree(r, 'jselfcommit1');
    const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@w', ...a], { cwd: wt.path, encoding: 'utf8' });
    fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b');
    g('add', '-A');
    g('commit', '-q', '-m', 'worker one');
    fs.writeFileSync(path.join(wt.path, 'c.txt'), 'c');
    g('add', '-A');
    g('commit', '-q', '-m', 'worker two');
    const fin = finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(fin.changed).toBe(true);
    const { changedFiles } = await import('../src/worktree.js');
    expect(changedFiles(wt.path, wt.gitDir).sort()).toEqual(['b.txt', 'c.txt']);
    // the job's branch holds one commit on top of where it started
    expect(spawnSync('git', ['rev-list', '--count', `${wt.base}..omnitrix/jselfcommit1`], { cwd: r, encoding: 'utf8' }).stdout.trim()).toBe('1');
  }, 180_000);
});

describe('a code worker that moves HEAD away from its job branch, after review', () => {
  const tip = (r: string, ref: string) => spawnSync('git', ['rev-parse', ref], { cwd: r, encoding: 'utf8' }).stdout.trim();
  const show = (r: string, ref: string) => spawnSync('git', ['show', '--name-only', '--format=', ref], { cwd: r, encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).sort();

  it('never moves another branch, and puts the work on the job branch', () => {
    const r = repo();
    spawnSync('git', ['branch', 'release'], { cwd: r });
    const release = tip(r, 'release');
    const wt = createWorktree(r, 'jswitch1');
    const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@w', ...a], { cwd: wt.path, encoding: 'utf8' });
    g('checkout', '-q', 'release');
    fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b');
    const fin = finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(fin.changed).toBe(true);
    expect(tip(r, 'release')).toBe(release);
    expect(show(r, wt.branch)).toEqual(['b.txt']);
    expect(tip(r, `${wt.branch}~1`)).toBe(wt.base);
  }, 180_000);

  it('lists what is in the job branch when the worker detached and deleted it', () => {
    const r = repo();
    const wt = createWorktree(r, 'jdetach1');
    const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@w', ...a], { cwd: wt.path, encoding: 'utf8' });
    fs.writeFileSync(path.join(wt.path, 'outside.txt'), 'o');
    g('add', '-A');
    g('commit', '-q', '-m', 'one');
    g('checkout', '-q', '--detach');
    g('branch', '-D', wt.branch);
    fs.writeFileSync(path.join(wt.path, 'ok.txt'), 'k');
    g('add', '-A');
    g('commit', '-q', '-m', 'two');
    const fin = finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(fin.changed).toBe(true);
    expect(show(r, wt.branch)).toEqual(['ok.txt', 'outside.txt']);
    expect(tip(r, `${wt.branch}~1`)).toBe(wt.base);
  }, 180_000);

  it('makes one plain commit when the worker left a merge half done', () => {
    const r = repo();
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'side'], { cwd: r });
    spawnSync('git', ['branch', 'topic'], { cwd: r });
    spawnSync('git', ['reset', '-q', '--hard', 'HEAD~1'], { cwd: r });
    const wt = createWorktree(r, 'jmerge1');
    const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@w', ...a], { cwd: wt.path, encoding: 'utf8' });
    fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b');
    g('add', '-A');
    g('commit', '-q', '-m', 'one');
    g('merge', '--no-ff', '--no-commit', 'topic');
    expect(fs.existsSync(path.join(wt.gitDir, 'MERGE_HEAD'))).toBe(true);
    const fin = finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(fin.changed).toBe(true);
    expect(spawnSync('git', ['rev-list', '--parents', '-n', '1', wt.branch], { cwd: r, encoding: 'utf8' }).stdout.trim().split(' ')).toHaveLength(2);
    expect(tip(r, `${wt.branch}~1`)).toBe(wt.base);
  }, 180_000);

  it('counts a changed submodule pointer even when git is set to ignore submodules', async () => {
    const r = repo();
    spawnSync('git', ['config', 'diff.ignoreSubmodules', 'all'], { cwd: r });
    const wt = createWorktree(r, 'jsubmod1');
    const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@w', ...a], { cwd: wt.path, encoding: 'utf8' });
    const lib = path.join(wt.path, 'deps', 'lib');
    fs.mkdirSync(lib, { recursive: true });
    const gl = (...a: string[]) => spawnSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@w', ...a], { cwd: lib, encoding: 'utf8' });
    gl('init', '-q');
    gl('commit', '-q', '--allow-empty', '-m', 'lib');
    g('add', 'deps/lib');
    const fin = finishWorktree(wt.path, 'work', wt.gitDir, { base: wt.base, branch: wt.branch });
    expect(fin.changed).toBe(true);
    const { changedFiles } = await import('../src/worktree.js');
    expect(changedFiles(wt.path, wt.gitDir)).toEqual(['deps/lib']);
  }, 180_000);

  it('refuses to give an empty list when git cannot list the changes', async () => {
    const r = repo();
    const wt = createWorktree(r, 'jnolist1');
    const { changedFiles } = await import('../src/worktree.js');
    // the job's first commit has no parent here, so the list cannot be made
    expect(() => changedFiles(wt.path, path.join(wt.gitDir, 'missing'))).toThrow(/changed files/);
  }, 180_000);
});

describe('a code worker that changes a great many files', () => {
  it('still has every changed file listed, so none can hide from the scope check', async () => {
    const r = repo();
    const wt = createWorktree(r, 'jmanyfiles1');
    const g = (input: string | undefined, ...a: string[]) => spawnSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@w', ...a], { cwd: wt.path, encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
    const blob = g('x', 'hash-object', '-w', '--stdin').stdout.trim();
    // the paths go straight into the index, so no long names are needed on disk; together they pass 1 MiB
    const names = Array.from({ length: 12_000 }, (_, i) => `deep/${'n'.repeat(100)}${i}.txt`);
    g(names.map((n) => `100644 ${blob}\t${n}`).join('\n') + '\n', 'update-index', '--index-info');
    g(undefined, 'commit', '-q', '-m', 'many');
    const { changedFiles } = await import('../src/worktree.js');
    expect(changedFiles(wt.path, wt.gitDir)).toHaveLength(12_000);
  }, 180_000);
});

describe('files attached to a task without a repository', () => {
  it('never include credential files, and attached text has keys hidden', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-att-'));
    const netrc = path.join(dir, '.netrc');
    fs.writeFileSync(netrc, 'machine x password hunter2hunter2');
    const env = path.join(dir, '.env.local');
    fs.writeFileSync(env, 'TOKEN=abc');
    const notes = path.join(dir, 'notes.txt');
    fs.writeFileSync(notes, 'my key is sk-abcdefghijklmnopqrstuvwx');
    const p = buildPrompt({ title: 't', type: 'review', prompt: 'p', files: [netrc, env, notes] }, account({ id: 'a' }), undefined);
    expect(p).not.toContain('hunter2');
    expect(p).not.toContain('TOKEN=abc');
    expect(p).toContain('my key is');
    expect(p).not.toContain('abcdefghijklmnopqrstuvwx');
  });
});

describe('files attached through a link', () => {
  it('refuses a file that a linked folder in the repository leads outside it', () => {
    const r = repo();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-out-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET-OUTSIDE');
    // a junction needs no special rights on Windows; elsewhere it is an ordinary folder link
    fs.symlinkSync(outside, path.join(r, 'link'), 'junction');
    fs.writeFileSync(path.join(r, 'own.txt'), 'OWN-INSIDE');
    const p = buildPrompt({ title: 't', type: 'review', prompt: 'p', repo: r, files: ['link/secret.txt', 'own.txt'] }, account({ id: 'a' }), r);
    expect(p).not.toContain('SECRET-OUTSIDE');
    expect(p).toMatch(/### link\/secret\.txt\n\(not allowed/);
    expect(p).toContain('OWN-INSIDE');
  });

  // Windows reads ".." by name before following links, so only Linux and macOS reach another folder this way
  it.skipIf(process.platform === 'win32')('refuses a path that goes up from a linked folder to outside the repository', () => {
    const r = repo();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-out-'));
    fs.mkdirSync(path.join(outside, 'sub'));
    fs.writeFileSync(path.join(outside, 'notes.txt'), 'SECRET-OUTSIDE');
    fs.symlinkSync(path.join(outside, 'sub'), path.join(r, 'link'));
    const p = buildPrompt({ title: 't', type: 'review', prompt: 'p', repo: r, files: [`${r}/link/../notes.txt`] }, account({ id: 'a' }), r);
    expect(p).not.toContain('SECRET-OUTSIDE');
  });

  // a file link needs special rights on Windows, so the Linux and macOS jobs prove this one
  it.skipIf(process.platform === 'win32')('refuses a credential file behind a link with an ordinary name', () => {
    const r = repo();
    fs.writeFileSync(path.join(r, '.env'), 'DB_PASSWORD=fixture-password');
    fs.symlinkSync('.env', path.join(r, 'settings.txt'));
    const p = buildPrompt({ title: 't', type: 'review', prompt: 'p', repo: r, files: ['settings.txt'] }, account({ id: 'a' }), r);
    expect(p).not.toContain('fixture-password');
  });

  it("names an agent's files inside its own checkout, not in the repository the task came from", () => {
    const r = repo();
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-wt-'));
    const agent = account({ id: 'cx', provider: 'codex', driver: 'cli' });
    const p = buildPrompt({ title: 't', type: 'code', prompt: 'p', repo: r, files: [path.join(r, 'src', 'a.ts'), 'b.ts'] }, agent, wt);
    expect(p).toContain(`## Files to look at\n- ${path.join('src', 'a.ts')}\n- b.ts`);
    expect(p).not.toContain(r);
  });

  it.skipIf(process.platform === 'win32')('refuses a named pipe, which would block the read', () => {
    const r = repo();
    expect(spawnSync('mkfifo', [path.join(r, 'pipe')]).status).toBe(0);
    const p = buildPrompt({ title: 't', type: 'review', prompt: 'p', repo: r, files: ['pipe'] }, account({ id: 'a' }), r);
    expect(p).toMatch(/### pipe\n\(not allowed/);
  });
});

describe('agent CLI errors, as reviewed', () => {
  it('reads a too-long prompt as a bad request and a permissions error as a login problem', () => {
    expect(classifyCliError('maximum context length exceeded')).toBe('bad_request');
    expect(classifyCliError('error: insufficient permissions for this resource (403)')).toBe('auth');
    expect(classifyCliError('Error: insufficient permissions to read the repository')).toBe('auth');
  });
});

describe('state shared between processes', () => {
  it('a success does not clear a pause that another process saved meanwhile', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const p = await mockProvider(() => ({ json: chatReply('ok'), delayMs: 600 }));
    cleanups.push(p.close);
    setSecret('a', 'sk-test-123456789012345');
    writeConfig([account({ id: 'a', baseUrl: p.url, apiKey: 'secret' })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'r', type: 'review', prompt: 'p' }]);
    setTimeout(() => {
      // another omnitrix process hit a rate limit on the same account
      saveHealth({ a: { state: 'cooling', until: Date.now() + 600_000, reason: 'rate limited', at: Date.now() } });
      release();
    }, 200);
    await gate;
    await engine.wait([job!.id], 10);
    expect(loadHealth().a!.state).toBe('cooling');
  });

  it('a usage reader is not fooled when another process rebuilds the ledger at the same size', () => {
    fs.mkdirSync(home, { recursive: true });
    const line = (i: number) => JSON.stringify({ ts: Date.now() - 1000 + i, accountId: 'a', model: 'm', inputTokens: 1, outputTokens: 1, ok: true, latencyMs: i });
    fs.writeFileSync(files.ledger(), Array.from({ length: 50 }, (_, i) => line(i) + '\n').join(''));
    const tail = new LedgerTail();
    expect(tail.read(0)).toHaveLength(50);
    // a rebuild with the same number of bytes but different records
    fs.rmSync(files.ledger());
    fs.writeFileSync(files.ledger(), Array.from({ length: 50 }, (_, i) => line(i + 100) + '\n').join(''));
    expect(tail.read(0).map((r) => r.latencyMs)).toEqual(readLedger(0).map((r) => r.latencyMs));
  });

  it('a big ledger of recent records is left alone instead of being rewritten', () => {
    fs.mkdirSync(home, { recursive: true });
    const line = JSON.stringify({ ts: Date.now(), accountId: 'a', model: 'm', inputTokens: 1, outputTokens: 1, ok: true, latencyMs: 1 });
    fs.writeFileSync(files.ledger(), `${line}\n`.repeat(200));
    const before = fs.statSync(files.ledger()).mtimeMs;
    compactLedger(1000);
    expect(fs.statSync(files.ledger()).mtimeMs).toBe(before);
    expect(readLedger(0)).toHaveLength(200);
  });
});

describe('an empty answer', () => {
  it('still records the tokens the provider charged for', async () => {
    const p = await mockProvider(() => ({ json: chatReply('', { prompt_tokens: 40, completion_tokens: 2 }) }));
    cleanups.push(p.close);
    setSecret('a', 'sk-test-123456789012345');
    writeConfig([account({ id: 'a', baseUrl: p.url, apiKey: 'secret' })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'r', type: 'review', prompt: 'p' }]);
    await engine.wait([job!.id], 10);
    expect(readLedger(0).filter((r) => r.jobId === job!.id).reduce((n, r) => n + r.inputTokens, 0)).toBe(40);
  });
});

describe('a retry saved by another process', () => {
  it('survives this process writing the same job again', async () => {
    const p = await mockProvider(() => ({ json: chatReply('ok') }));
    cleanups.push(p.close);
    for (const id of ['a', 'b']) setSecret(id, 'sk-test-123456789012345');
    writeConfig([account({ id: 'a', baseUrl: p.url, apiKey: 'secret' }), account({ id: 'b', baseUrl: p.url, apiKey: 'secret' })]);
    const engine = new Engine();
    const [job] = engine.dispatch([{ title: 'r', type: 'review', prompt: 'p' }]);
    await engine.wait([job!.id], 10);
    // another process retried it and saved retriedAs to the job file
    const file = path.join(files.jobs(), `${job!.id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), retriedAs: 'jother999', verdict: 'rejected' }));
    engine.verdict(job!.id, false, 'again');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).retriedAs).toBe('jother999');
    expect(engine.retry(job!.id, 'twice')).toBeUndefined();
  });
});

describe('throwing away a worker copy before a retry', () => {
  it('does not throw when a file in the copy is still held open', () => {
    // a process the worker left behind can hold a file on Windows; the retry must still go ahead
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-discard-'));
    const real = fs.rmSync;
    fs.rmSync = () => {
      throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    };
    try {
      expect(() => discardWorktree(os.tmpdir(), dir, 'omnitrix/no-such-branch')).not.toThrow();
    } finally {
      fs.rmSync = real;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('file contents in a worker prompt', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-lines-'));

  it('numbers the lines for a review, so findings can name them', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'a.ts'), 'const a = 1;\r\nconst b = 2;\nexport { a, b };\n');
    const p = buildPrompt({ title: 't', type: 'review', prompt: 'p', files: [path.join(d, 'a.ts')] }, account({ id: 'a' }), undefined);
    expect(p).toContain('1| const a = 1;\n2| const b = 2;\n3| export { a, b };\n');
    expect(p).toMatch(/line number/i);
  });

  it('leaves the text as it is for writing work, where numbers would end up in the answer', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'a.md'), 'Hello\nWorld\n');
    const p = buildPrompt({ title: 't', type: 'writing', prompt: 'translate', files: [path.join(d, 'a.md')] }, account({ id: 'a' }), undefined);
    expect(p).toContain('Hello\nWorld\n');
    expect(p).not.toMatch(/line number/i);
  });

  it('fences a file with a great many backticks without running out of stack', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'ticks.js'), '`x'.repeat(190_000));
    const p = buildPrompt({ title: 't', type: 'writing', prompt: 'p', files: [path.join(d, 'ticks.js')] }, account({ id: 'a' }), undefined);
    expect(p).toContain('### ' + path.join(d, 'ticks.js') + '\n```\n`x`x');
  });

  const promptWith = (name: string, bytes: Buffer) => {
    const f = path.join(dir(), name);
    fs.writeFileSync(f, bytes);
    return buildPrompt({ title: 't', type: 'writing', prompt: 'p', files: [f] }, account({ id: 'a' }), undefined);
  };
  const le = (text: string) => Buffer.from(text, 'utf16le');
  const be = (text: string) => Buffer.from(text, 'utf16le').swap16();
  const marked = (mark: number[], bytes: Buffer) => Buffer.concat([Buffer.from(mark), bytes]);

  it('reads the encodings that a byte order mark names, and hides keys in them', () => {
    const text = 'Grüße 😀\r\nkey ghp_abcdefghijklmnopqrstuvwxyz0123456789\r\nend\r\n';
    for (const [name, bytes] of [['le.log', marked([0xff, 0xfe], le(text))], ['be.log', marked([0xfe, 0xff], be(text))], ['utf8.log', marked([0xef, 0xbb, 0xbf], Buffer.from(text))], ['plain.log', Buffer.from(text)]] as const) {
      const p = promptWith(name, bytes);
      expect(p, name).toContain('```\nGrüße 😀\r\nkey ghp_***\r\nend\r\n\n```');
      expect(p, name).not.toMatch(/[\u0000\ufeff\ufffd]/);
    }
  });

  it('reads UTF-16 with an odd number of bytes, and a file that is only a mark', () => {
    for (const [mark, bytes] of [[[0xff, 0xfe], le('one two')], [[0xfe, 0xff], be('one two')]] as const) {
      expect(promptWith('odd.log', marked([...mark], Buffer.concat([bytes, Buffer.from([0x41])])))).toContain('```\none two\n```');
      expect(promptWith('empty.log', Buffer.from(mark))).toContain('```\n\n```');
    }
  });

  it('cuts a long UTF-16 file by its characters, and never inside one', () => {
    // one character more than the limit of 400,000 allows, so that the cut falls into an emoji
    const text = `a${'😀'.repeat(300_000)}`;
    for (const bytes of [marked([0xff, 0xfe], le(text)), marked([0xfe, 0xff], be(text)), Buffer.from(text)]) {
      const p = promptWith('long.log', bytes);
      expect(p).toContain('[...cut: file too long...]');
      const body = p.slice(p.indexOf('```\n') + 4, p.indexOf('\n[...cut'));
      expect(body.length).toBe(399_999);
      expect(body).toBe(`a${'😀'.repeat(199_999)}`);
    }
  });

  it('keeps a file that holds its own code fences inside one block', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'README.md'), 'Run:\n```\nnpm test\n```\nDone.\n');
    const p = buildPrompt({ title: 't', type: 'writing', prompt: 'p', files: [path.join(d, 'README.md')] }, account({ id: 'a' }), undefined);
    expect(p).toContain('````\nRun:\n```\nnpm test\n```\nDone.\n\n````');
  });
});
