import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIFF_CHARS, showChanges, type FileChange } from '../src/change.js';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { OWNER } from '../src/owner.js';
import { files, redact, writeJson } from '../src/store.js';
import type { Job } from '../src/types.js';
import { readChange } from '../src/worktree.js';
import { commitOnBranch, preparedRepo } from './git-repo.js';
import { tempHome, writeConfig } from './helpers.js';

// Claude opened the change of every finished code job itself, in one to five more requests.

let failGit = false;
let asked: string[][] = [];
vi.mock('../src/programs.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/programs.js')>();
  return {
    ...real,
    gitAsync: (args: string[], options: Parameters<typeof real.gitAsync>[1]) => {
      if (!args.includes('diff-tree')) return real.gitAsync(args, options);
      asked.push(args);
      return failGit ? Promise.resolve(undefined) : real.gitAsync(args, options);
    },
  };
});

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
  writeConfig([]);
  failGit = false;
  asked = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

const git = (dir: string, args: string[], input?: string) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8', input });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const numbered = (n: number, word = 'line') => Array.from({ length: n }, (_, i) => `${word} ${i + 1}\n`).join('');
const prepared = preparedRepo({ 'src/a.ts': numbered(20), 'src/b.ts': 'one\r\ntwo\r\n', 'old.txt': numbered(8), 'gone.txt': 'secret plans\n', 'end.txt': 'no end' }, { autocrlf: false });
const newRepo = () => {
  const dir = prepared('omnitrix-diff-');
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
};

type Over = { task?: Partial<Job['task']>; verify?: Partial<NonNullable<Job['verify']>> } & Partial<Omit<Job, 'task' | 'verify'>>;
function saveJob(id: string, repo: string, commit: string, { task, verify, ...over }: Over = {}): void {
  const now = Date.now();
  fs.mkdirSync(files.jobs(), { recursive: true });
  writeJson(path.join(files.jobs(), `${id}.json`), {
    id, status: 'done', createdAt: now, updatedAt: now, attempts: [], accountId: 'w', model: 'm', preview: 'done',
    task: { title: 't', type: 'code', prompt: 'p', repo, ...task },
    worktree: { path: path.join(files.worktrees(), id), branch: `omnitrix/${id}`, diffStat: '' },
    verify: { files: ['src/a.ts'], commit, ...verify },
    ...over,
  });
}
function job(id: string, repo: string, changes: Record<string, string | null>, over: Over = {}): string {
  const commit = commitOnBranch(repo, id, changes, 'HEAD');
  saveJob(id, repo, commit, over);
  return commit;
}
async function connect() {
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  const engine = new Engine();
  await Promise.all([buildServer(engine).connect(one), client.connect(two)]);
  cleanups.push(() => client.close(), () => engine.close());
  return async (name: string, args: Record<string, unknown>): Promise<any> => {
    const res: any = await client.callTool({ name, arguments: args });
    expect(res.isError, res.content[0].text).toBeFalsy();
    return res;
  };
}
async function results(ids: string[], more = {}): Promise<any[]> {
  return (await (await connect())('get_results', { job_ids: ids, wait_seconds: 0, ...more })).structuredContent.jobs;
}

describe('the change of a finished code job', () => {
  it('comes with its result until the job is rated, with only the lines around each edit', async () => {
    const repo = newRepo();
    job('jdiff1', repo, { 'src/a.ts': numbered(20).replace('line 10\n', 'line ten\n'), 'src/new.ts': 'export const x = 1;\n' });
    const call = await connect();
    const res = await call('get_results', { job_ids: ['jdiff1'], wait_seconds: 0 });
    const { diff } = res.structuredContent.jobs[0];
    expect(diff).toBe('--- a/src/a.ts\n+++ b/src/a.ts\n@@ -8,5 +8,5 @@ line 7\n line 8\n line 9\n-line 10\n+line ten\n line 11\n line 12\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+export const x = 1;');
    expect(res.content[0].text).toContain(JSON.stringify(diff));
    await call('rate_result', { job_id: 'jdiff1', accepted: true });
    expect((await call('get_results', { job_ids: ['jdiff1'], wait_seconds: 0 })).structuredContent.jobs[0]).not.toHaveProperty('diff');
  });

  it('is the checked commit, not the checkout', async () => {
    const repo = newRepo();
    job('jdiff2', repo, { 'src/a.ts': 'checked\n' });
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'edited later\n');
    expect((await results(['jdiff2']))[0].diff).toMatch(/\+checked$/);
  });

  it('is left out when the branch moved, is gone, or was not recorded', async () => {
    const repo = newRepo();
    const first = job('jmoved1', repo, { 'src/a.ts': 'checked\n' });
    commitOnBranch(repo, 'jmoved1', { 'src/a.ts': 'later\n' }, first);
    job('jgone1', repo, { 'src/a.ts': 'x\n' });
    git(repo, ['branch', '-D', 'omnitrix/jgone1']);
    job('jnone1', repo, { 'src/a.ts': 'x\n' }, { verify: { commit: undefined } });
    job('jodd1', repo, { 'src/a.ts': 'x\n' }, { verify: { commit: '--output=x' } });
    for (const j of await results(['jmoved1', 'jgone1', 'jnone1', 'jodd1'])) expect(j, j.job_id).not.toHaveProperty('diff');
    // git would write its answer into the file that such an option names
    expect(fs.readdirSync(repo).filter((f) => f.startsWith('x'))).toEqual([]);
  });

  it('is left out for a job that failed, still has its check running, or was replaced, and for work that stays local', async () => {
    const repo = newRepo();
    const change = { 'src/a.ts': 'x\n' };
    job('jfail1', repo, change, { status: 'failed', error: 'x' });
    job('jcheck1', repo, change, { check: { status: 'pending', jobId: 'jzzzz1' } as Job['check'] });
    // the check itself, at work in this process
    saveJob('jzzzz1', repo, '', { status: 'running', owner: OWNER, pid: process.pid, checkOf: 'jcheck1', task: { type: 'review' } } as Over);
    job('jbetter1', repo, change, { escalatedFrom: 'jcheap1' });
    job('jcheap1', repo, change, { escalatedTo: 'jbetter1' });
    job('jsecret1', repo, change, { task: { privacy: 'secret' } });
    job('jlocal1', repo, change, { task: { route: 'local' } });
    job('jsign1', repo, change, { verify: { signIn: 'found' } });
    const found = await results(['jfail1', 'jcheck1', 'jbetter1', 'jcheap1', 'jsecret1', 'jlocal1', 'jsign1']);
    expect(found.filter((j) => j.diff).map((j) => j.job_id)).toEqual(['jbetter1']);
  });

  it('never costs the result when git fails', async () => {
    const repo = newRepo();
    job('jfault1', repo, { 'src/a.ts': 'x\n' });
    failGit = true;
    const [j] = await results(['jfault1']);
    expect(j).toMatchObject({ status: 'done', result: 'done' });
    expect(j).not.toHaveProperty('diff');
    expect(asked).toHaveLength(1);
  });

  it('never costs the result when omnitrix itself fails there', async () => {
    const repo = newRepo();
    job('jfault2', repo, { 'src/a.ts': 'x\n' });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    for (const part of ['readChanges', 'currentChanges'] as const) {
      const spy = vi.spyOn(Engine.prototype, part).mockImplementation((part === 'readChanges' ? async () => { throw new Error('x'); } : () => { throw new Error('x'); }) as never);
      const [j] = await results(['jfault2']);
      expect(spy).toHaveBeenCalled();
      expect(j).toMatchObject({ status: 'done', result: 'done' });
      expect(j).not.toHaveProperty('diff');
      spy.mockRestore();
    }
  });

  it('is not read for longer than the time limit', async () => {
    const repo = newRepo();
    const commit = commitOnBranch(repo, 'jslow1', { 'src/a.ts': 'x\n' }, 'HEAD');
    expect(await readChange(repo, commit, 1)).toBeUndefined();
  });

  it('shares one limit between the jobs of a call and names what does not fit', async () => {
    const repo = newRepo();
    const big = numbered(1500, 'some longer text');
    job('jbig1', repo, { 'src/big.ts': big, 'src/small.ts': 'small\n' });
    job('jbig2', repo, { 'src/other.ts': big.slice(0, 20_000) });
    job('jbig3', repo, { 'src/third.ts': big.slice(0, 20_500) });
    const jobs = await results(['jbig1', 'jbig2', 'jbig3']);
    expect(jobs[0].diff).toMatch(/^not shown: src\/big\.ts \(3\d,\d{3} characters\)\n\n--- \/dev\/null\n\+\+\+ b\/src\/small\.ts\n@@ -0,0 \+1 @@\n\+small$/);
    expect(jobs[1].diff).toContain('+++ b/src/other.ts');
    expect(jobs[2].diff).toMatch(/^not shown: src\/third\.ts \(2\d,\d{3} characters\)$/);
    expect(jobs.reduce((n, j) => n + JSON.stringify(j.diff).length, 0)).toBeLessThan(DIFF_CHARS + 500);
  });

  it('has room for the same change in a dozen files', async () => {
    const repo = newRepo();
    const ids = ['jdozen1', 'jdozen2'];
    for (const id of ids) job(id, repo, Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`src/${id}-${i}.ts`, numbered(75, 'a line of some length, or so').slice(0, 2700)])));
    const found = await results(ids);
    for (const j of found) expect(j.diff.match(/^\+\+\+ /gm)).toHaveLength(6);
    expect(JSON.stringify(found).length).toBeLessThan(45_000);
  });

  it('leaves the answer small enough to be shown at once', async () => {
    const repo = newRepo();
    const say = 'word '.repeat(5900);
    fs.mkdirSync(files.outputs(), { recursive: true });
    fs.writeFileSync(path.join(files.outputs(), 'jroom1.md'), say);
    const change = { 'src/long.ts': numbered(1700) };
    job('jroom1', repo, change, { preview: 'word', outputChars: say.length, outputFile: path.join(files.outputs(), 'jroom1.md') });
    job('jroom2', repo, change);
    expect((await results(['jroom2']))[0].diff).toMatch(/^---/);
    const found = await results(['jroom1']);
    expect(found[0].result).toBe(say);
    expect(found[0].diff).toMatch(/^not shown: src\/long\.ts \(/);
    expect(JSON.stringify(found).length).toBeLessThan(50_000);
  });
});

describe('many changes at once', () => {
  it('leave the answer small enough, however many files are only named', async () => {
    const repo = newRepo();
    const ids = Array.from({ length: 12 }, (_, i) => `jmany${i + 1}`);
    for (const id of ids) job(id, repo, Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`dist/${id}/${'long-folder-name/'.repeat(4)}file-${i}.js`, 'x\n'])));
    const found = await results(ids);
    for (const j of found) expect(j.diff).toBe('not shown: 22 files');
    expect(JSON.stringify(found.map((j) => j.diff)).length).toBeLessThan(4_500);
  });

  it('do not hold up the server: what no longer fits is named without a look at its text', () => {
    const list = Array.from({ length: 30_000 }, (_, i): FileChange => ({ name: `f${i}.ts`, patch: `diff --git a/f${i}.ts b/f${i}.ts\n--- a/f${i}.ts\n+++ b/f${i}.ts\n@@ -1 +1 @@\n-${'x'.repeat(900)}\n+y` }));
    const looks = vi.spyOn(fs, 'statSync');
    expect(showChanges(new Map([['j', list]])).get('j')).toMatch(/^not shown: f\d+\.ts \(/);
    // each look at a text asks for the state of a few files
    expect(looks.mock.calls.length).toBeLessThan(500);
  });
});

describe('an answer with findings of copies beside changes', () => {
  it('prints the comparison of the copies without indents, as it was counted', async () => {
    const repo = newRepo();
    const say = JSON.stringify({ findings: [{ file: 'src/a.ts', line: 3, problem: 'wrong limit' }] });
    fs.mkdirSync(files.outputs(), { recursive: true });
    for (const id of ['jcopy1', 'jcopy2']) {
      fs.writeFileSync(path.join(files.outputs(), `${id}.md`), say);
      saveJob(id, repo, '', { model: `m-${id}`, structured: { status: 'valid' }, task: { type: 'review', copies: 2, copyGroup: 'g1', outputSchema: { type: 'object' } } as Partial<Job['task']>, worktree: undefined, verify: undefined, preview: say, outputChars: say.length, outputFile: path.join(files.outputs(), `${id}.md`) } as Over);
    }
    job('jbeside1', repo, { 'src/a.ts': 'x\n' });
    const res = await (await connect())('get_results', { job_ids: ['jcopy1', 'jcopy2', 'jbeside1'], wait_seconds: 0 });
    expect(res.structuredContent.agreement).toHaveLength(1);
    expect(res.content[0].text).toContain(`"agreement": ${JSON.stringify(res.structuredContent.agreement)}`);
  });
});

describe('reading a change', () => {
  const read = async (repo: string, commit: string) => (await readChange(repo, commit, 30_000))!;
  const show = (list: FileChange[], room = DIFF_CHARS) => showChanges(new Map([['j', list]]), room).get('j')!;

  it('takes every kind of change', async () => {
    const repo = newRepo();
    const blob = git(repo, ['hash-object', '-w', '--stdin'], 'target');
    const head = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['config', 'core.protectNTFS', 'false']);
    git(repo, ['rm', '-q', '--cached', 'gone.txt', 'old.txt']);
    const add = (mode: string, id: string, name: string) => `${mode} ${id}\t${name}\0`;
    const put = (text: string) => git(repo, ['hash-object', '-w', '--stdin'], text);
    git(repo, ['update-index', '-z', '--index-info'], [
      add('120000', blob, 'src/a.ts'), add('160000', head, 'sub'), add('100644', put(`${numbered(8)}more\n`), 'renämed file.txt'),
      add('100644', blob, 'odd\n+++ b/fake.ts'), add('100644', put(''), 'empty'), add('100644', put('\0\u0001'), 'logo.png'),
      add('100755', git(repo, ['rev-parse', 'HEAD:end.txt']), 'end.txt'), add('100644', put('{}\n'), 'package-lock.json'), add('100644', put('x\n'), 'web/app.min.js'),
      add('100644', put('// Code generated by x. DO NOT EDIT.\n'), 'api.go'), add('100644', put('one\r\n2\r\n'), 'src/b.ts'),
    ].join(''));
    git(repo, ['commit', '-q', '-m', 'all']);
    const text = show(await read(repo, git(repo, ['rev-parse', 'HEAD'])));
    const [said, ...rest] = text.split('\n\n');
    expect(said!.split('\n')).toEqual([
      'not shown: api.go (generated), logo.png (binary), package-lock.json (lockfile), web/app.min.js (generated)',
      'shown without the CR at the end of each line: src/b.ts',
    ]);
    const diff = rest.join('\n\n');
    expect(diff).toContain('diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644');
    expect(diff).not.toContain('secret plans');
    expect(diff).toContain('diff --git a/empty b/empty\nnew file mode 100644');
    expect(diff).toContain('old mode 100644\nnew mode 100755');
    expect(diff).toContain('rename from old.txt\nrename to renämed file.txt');
    expect(diff).toContain(' line 8\n+more');
    expect(diff).toContain('new file mode 120000\n--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+target\n\\ No newline at end of file');
    expect(diff).toContain(`+Subproject commit ${head}`);
    expect(diff).toContain('+++ "b/odd\\n+++ b/fake.ts"');
    expect(diff).toContain('@@ -1,2 +1,2 @@\n one\n-two\n+2');
    expect(diff).not.toMatch(/^index /m);
  });

  it('keeps a file apart from a line of it that looks like the start of another', async () => {
    const repo = newRepo();
    const list = await read(repo, commitOnBranch(repo, 'jx1', { 'src/a.ts': 'x\rdiff --git a/x b/x\ndiff --git a/y b/y\n\u2028diff --git a/z b/z\n' }, 'HEAD'));
    expect(list.map((f) => f.name)).toEqual(['src/a.ts']);
    expect(show(list)).toContain('+x\\u{d}diff --git a/x b/x\n+diff --git a/y b/y\n+\\u{2028}diff');
  });

  it('starts no program that the repository names', async () => {
    const repo = newRepo();
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.ts diff=evil\n');
    git(repo, ['config', 'diff.evil.textconv', 'echo ran']);
    git(repo, ['config', 'diff.external', 'echo ran']);
    git(repo, ['config', 'diff.evil.command', 'echo ran']);
    const list = await read(repo, commitOnBranch(repo, 'jx2', { 'src/a.ts': 'x\n' }, 'HEAD'));
    expect(show(list)).toContain('+x');
    expect(show(list)).not.toContain('ran');
    expect(asked[0]).toEqual(expect.arrayContaining(['--no-optional-locks', '--no-ext-diff', '--no-textconv']));
  });

  it('says that an edited file is a link, and that bytes are not text', async () => {
    const repo = newRepo();
    const put = (text: Buffer | string) => spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: text, encoding: 'utf8' }).stdout.trim();
    const step = (...entries: [mode: string, text: Buffer | string, name: string][]) => {
      git(repo, ['update-index', '-z', '--index-info'], entries.map(([mode, text, name]) => `${mode} ${put(text)}\t${name}\0`).join(''));
      git(repo, ['commit', '-q', '-m', 'x']);
      return git(repo, ['rev-parse', 'HEAD']);
    };
    step(['120000', 'old', 'link'], ['100644', Buffer.from('caf\xe9\n', 'latin1'), 'menu.txt']);
    const text = show(await read(repo, step(['120000', '/etc/passwd', 'link'], ['100644', Buffer.from('caf\xe8\n', 'latin1'), 'menu.txt'])));
    expect(text).toMatch(/^bytes that are not UTF-8 shown as \ufffd: menu\.txt\n\n/);
    expect(text).toContain('mode 120000\n--- a/link\n+++ b/link');
  });

  it('gives nothing for a commit git does not have', async () => {
    expect(await readChange(newRepo(), 'a'.repeat(40), 30_000)).toBeUndefined();
  });
});

describe('what a worker wrote into a file', () => {
  const file = (name: string, ...added: string[]): FileChange => ({ name, patch: `diff --git a/${name} b/${name}\nnew file mode 100644\nindex 0000000..1234567\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1,${added.length} @@\n${added.map((l) => `+${l}`).join('\n')}` });
  const show = (list: FileChange[], room = DIFF_CHARS) => showChanges(new Map([['j', list]]), room).get('j')!;

  it('has its keys hidden, and the result says where', () => {
    const text = show([file('a.ts', `const k = 'ghp_${'a1'.repeat(15)}';`), file('b.ts', 'plain')]);
    expect(text).toMatch(/^keys hidden as \*\*\*, so not the text of the branch: a\.ts\n\n/);
    expect(text).not.toContain('a1a1');
  });

  it('is only named when it holds a private key', () => {
    const text = show([file('k.pem', '-----BEGIN PRIVATE KEY-----', 'abcdef')]);
    expect(text).toBe('not shown: k.pem (private key)');
  });

  it('is only named when it is a part of a private key', () => {
    const line = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj';
    const middle = (indent: string, end = '') => ({ name: 'k.txt', patch: `diff --git a/k.txt b/k.txt\n--- a/k.txt\n+++ b/k.txt\n@@ -9,5 +9,5 @@\n ${indent}${line}${end}\n-${indent}${line}${end}\n+${indent}${line}${end}` });
    for (const f of [middle(''), middle('    ', '\r'), middle('  "', '\\n" +'), middle("'", "',"), file('k.txt', 'abcd==', '-----END RSA PRIVATE KEY-----')]) expect(show([f])).toMatch(/^not shown: k\.txt \((perhaps a )?private key\)$/);
    expect(show([file('k.txt', line, line)])).toContain(line);
  });

  it('has a PGP private key hidden everywhere', () => {
    const key = '-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nabcdef\n-----END PGP PRIVATE KEY BLOCK-----';
    expect(show([file('k.asc', ...key.split('\n'))])).toBe('not shown: k.asc (private key)');
    expect(redact(`x ${key} y`)).toBe('x -----PRIVATE KEY***----- y');
  });

  it('has every name beside names that look like the ends of a key', () => {
    const names = ['-----BEGIN PRIVATE KEY-----a.min.js', 'evil.min.js', '-----END PRIVATE KEY-----b.min.js'];
    expect(show(names.map((n) => file(n, 'x')))).toContain('evil.min.js (generated)');
  });

  it('has a key in its name hidden', () => {
    expect(show([file(`ghp_${'a1'.repeat(15)}/logo.min.js`, 'x')])).toBe('not shown: ghp_***/logo.min.js (generated)');
  });

  it('shows characters that hide or reverse text', () => {
    expect(show([file('a.ts', 'x\u202e\u001b[2Jy')])).toBe('hidden characters written as \\u{...}: a.ts\n\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1,1 @@\n+x\\u{202e}\\u{1b}[2Jy');
  });

  it('keeps a CR that only some lines have', () => {
    expect(show([file('a.ts', 'x\r', 'y')])).toContain('+x\\u{d}\n+y');
  });

  it('names at most 20 files and counts the rest', () => {
    const text = show(Array.from({ length: 30 }, (_, i) => file(`f${i}.ts`, 'x'.repeat(50))), 10);
    expect(text).toMatch(/f19\.ts \(\d+ characters\) and 10 more$/);
  });

  it('fits to the last character', () => {
    const one = file('a.ts', 'x "quoted"');
    const size = JSON.stringify(show([one])).length - 2;
    expect(show([one], size)).toMatch(/^---/);
    expect(show([one], size - 1)).toMatch(/^not shown/);
    const two = file('b.ts', 'x');
    const both = JSON.stringify(show([one, two])).length - 2;
    expect(show([one, two], both)).toMatch(/^---/);
    expect(show([one, two], both - 1)).toMatch(/^not shown: a\.ts/);
  });
});
