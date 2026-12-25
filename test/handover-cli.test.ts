import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectFolderName } from '../src/handover.js';
import { Engine } from '../src/engine.js';
import { describeLead } from '../src/lead.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

const cliJs = path.resolve(__dirname, '..', 'dist', 'cli.js');
const cleanups: (() => void)[] = [];
let home = '';
let claudeDir = '';
let work = '';
let bin = '';
let record = '';

/** A fake agent CLI that writes down its arguments and the profile it was pointed at, then exits. */
function fakeTool(name: string, profileVar: string): void {
  const script = path.join(bin, `fake-${name}.js`);
  fs.writeFileSync(script, `require('fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify({tool:${JSON.stringify(name)}, args:process.argv.slice(2), profile:process.env[${JSON.stringify(profileVar)}]||'', cwd:process.cwd()})+'\\n');`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, `${name}.cmd`), `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`);
  // Node by its full path: the test's PATH holds only the fake tools and system folders, where CI has no Node
  else fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
}

beforeEach(() => {
  home = tempHome();
  claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-claude-'));
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-work-')));
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-bin-'));
  record = path.join(bin, 'runs.jsonl');
  fakeTool('codex', 'CODEX_HOME');
  fakeTool('gemini', 'GEMINI_CLI_HOME');
  cleanups.push(() => {
    for (const d of [claudeDir, work, bin]) fs.rmSync(d, { recursive: true, force: true });
  });
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function session(lines: object[], id = '1111aaaa-2222-3333-4444-555566667777'): string {
  const folder = path.join(claudeDir, 'projects', projectFolderName(work));
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${id}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

const user = (content: unknown) => ({ type: 'user', cwd: work, message: { role: 'user', content } });
const reply = (id: string, content: unknown[]) => ({ type: 'assistant', cwd: work, message: { id, role: 'assistant', content } });

function realSession(): void {
  session([
    user('Add a retry to the upload step. My key is sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX'),
    reply('m1', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: path.join(work, 'readme.md') } }]),
    user([{ type: 'tool_result', tool_use_id: 't1', content: 'TOOL OUTPUT THAT MUST STAY OUT' }]),
    reply('m2', [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: path.join(work, 'src', 'upload.ts'), old_string: 'a', new_string: 'b' } }]),
    user([{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }]),
    reply('m3', [{ type: 'text', text: 'Next I will add the test for the retry.' }]),
  ]);
}

// Only the fake tools, the system's own programs and git: a real Codex or Gemini on this computer must never start.
const systemDirs = process.platform === 'win32' ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin'];
const gitDir = (() => {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' });
  const first = r.stdout?.split(/\r?\n/).find(Boolean);
  return first ? [path.dirname(first)] : [];
})();

function handover(args: string[], cwd = work) {
  return spawnSync(process.execPath, [cliJs, 'handover', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, OMNITRIX_HOME: home, CLAUDE_CONFIG_DIR: claudeDir, PATH: [bin, ...systemDirs, ...gitDir].join(path.delimiter) },
  });
}
const briefs = () => (fs.existsSync(files.handover()) ? fs.readdirSync(files.handover()) : []);
const runs = (): { tool: string; args: string[]; profile: string; cwd: string }[] => (fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

const codex = (over = {}) => account({ id: 'codex-main', provider: 'codex', driver: 'cli', baseUrl: undefined, profileDir: path.join(home, 'profiles', 'codex-main'), models: [makeModel('gpt-5.5')], ...over });
/** a Gemini account with a small model, which the router ranks below a strong Codex or OpenCode model */
const weakGemini = () => account({ id: 'gem', provider: 'gemini', driver: 'cli', baseUrl: undefined, profileDir: path.join(home, 'profiles', 'gem'), models: [makeModel('gemma-3-1b')] });
const claudeWorker = () => account({ id: 'cc', provider: 'claude-code', driver: 'cli', baseUrl: undefined, profileDir: path.join(home, 'profiles', 'cc'), models: [makeModel('sonnet')] });

describe('omnitrix handover', () => {
  it('writes a brief without tool output or secrets and opens Codex on it in this folder, in its own profile', () => {
    realSession();
    writeConfig([codex()]);
    const r = handover([]);
    expect(r.status, r.stderr).toBe(0);
    const [run] = runs();
    expect(run!.tool).toBe('codex');
    expect(run!.profile).toBe(path.join(home, 'profiles', 'codex-main'));
    expect(fs.realpathSync(run!.cwd)).toBe(work);
    expect(run!.args.slice(0, 2)).toEqual(['-m', 'gpt-5.5']);
    expect(briefs()).toHaveLength(1);
    const briefFile = path.join(files.handover(), briefs()[0]!, 'brief.md');
    expect(run!.args.at(-1)).toContain(briefFile);
    const brief = fs.readFileSync(briefFile, 'utf8');
    expect(brief).toContain('> Add a retry to the upload step.');
    expect(brief).toContain('- src/upload.ts');
    expect(brief).not.toContain('readme.md');
    expect(brief).toContain('Next I will add the test for the retry.');
    expect(brief).not.toContain('TOOL OUTPUT');
    expect(brief).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWX');
  });

  it('never picks an account that may train on prompts by itself, also with private protection off', () => {
    realSession();
    writeConfig([codex({ trainsOnData: true }), weakGemini()], { protectPrivate: false });
    const r = handover([]);
    expect(r.status, r.stderr).toBe(0);
    expect(runs().map((x) => x.tool)).toEqual(['gemini']);
    fs.rmSync(record);
    writeConfig([codex({ trainsOnData: true })], { protectPrivate: false });
    const alone = handover([]);
    expect(alone.status).toBe(1);
    expect(alone.stderr).toMatch(/codex-main may train on prompts, and the brief is private work/);
    expect(runs()).toEqual([]);
  });

  it('prints the brief with --print, and neither saves it nor starts anything', () => {
    realSession();
    writeConfig([codex()]);
    const r = handover(['--print']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('# Hand-over brief');
    expect(r.stdout).toContain('src/upload.ts');
    expect(runs()).toEqual([]);
    expect(briefs()).toEqual([]);
  });

  it('masks a key omnitrix keeps even when it has no recognizable shape', () => {
    session([user('Use plainkeyvalue0123456789 for the call'), reply('m1', [{ type: 'text', text: 'ok' }])]);
    writeConfig([codex(), account({ id: 'acme', apiKey: 'env:ACME_LOGIN' })]);
    const r = spawnSync(process.execPath, [cliJs, 'handover', '--print'], { cwd: work, encoding: 'utf8', env: { ...process.env, OMNITRIX_HOME: home, CLAUDE_CONFIG_DIR: claudeDir, ACME_LOGIN: 'plainkeyvalue0123456789' } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Use *** for the call');
  });

  it('refuses a named account that may train on prompts or whose provider is banned', () => {
    realSession();
    writeConfig([codex({ trainsOnData: true })]);
    expect(handover(['--use', 'codex-main']).stderr).toMatch(/may train on prompts/);
    writeConfig([codex()], { bannedProviders: ['codex'] });
    expect(handover(['--use', 'codex-main']).stderr).toMatch(/codex is banned/);
    expect(runs()).toEqual([]);
  });

  it('passes over an account that may train on prompts or whose provider is banned when it picks one itself', () => {
    realSession();
    writeConfig([codex({ trainsOnData: true }), weakGemini()]);
    expect(handover([]).status).toBe(0);
    writeConfig([codex(), weakGemini()], { bannedProviders: ['codex'] });
    expect(handover([]).status).toBe(0);
    expect(runs().map((x) => x.tool)).toEqual(['gemini', 'gemini']);
  });

  it('moves on to the next account when the first one has no CLI installed', () => {
    realSession();
    writeConfig([codex(), weakGemini()]);
    // with both installed, Codex ranks first
    expect(handover([]).status).toBe(0);
    fs.rmSync(path.join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'));
    const r = handover([]);
    expect(r.status, r.stderr).toBe(0);
    expect(runs().map((x) => x.tool)).toEqual(['codex', 'gemini']);
  });

  it('passes over a CLI account that cannot be opened with a first message, such as OpenCode', () => {
    realSession();
    fakeTool('opencode', 'HOME');
    writeConfig([account({ id: 'oc', provider: 'opencode', saidNoTraining: true, driver: 'cli', baseUrl: undefined, profileDir: path.join(home, 'profiles', 'oc'), models: [makeModel('gpt-5.5')] }), weakGemini()]);
    const oldPath = process.env.PATH;
    process.env.PATH = [bin, oldPath].join(path.delimiter);
    cleanups.push(() => { process.env.PATH = oldPath; });
    // the router would rank OpenCode first for this work
    expect(new Engine().preview({ title: 'Hand-over', type: 'code', prompt: 'p', privacy: 'private' }).candidates[0]!.accountId).toBe('oc');
    const r = handover([]);
    expect(r.status, r.stderr).toBe(0);
    expect(runs().map((x) => x.tool)).toEqual(['gemini']);
  });

  it("lists this project's open jobs and not another project's", () => {
    realSession();
    writeConfig([codex()]);
    fs.mkdirSync(files.jobs(), { recursive: true });
    const job = (id: string, title: string, repo: string) => ({ id, task: { title, type: 'code', prompt: 'p', repo }, status: 'done', createdAt: Date.now(), updatedAt: Date.now(), attempts: [] });
    fs.writeFileSync(path.join(files.jobs(), 'jaaaa1.json'), JSON.stringify(job('jaaaa1', 'Port the retry tests', work)));
    fs.writeFileSync(path.join(files.jobs(), 'jaaaa2.json'), JSON.stringify(job('jaaaa2', 'Client B pricing', path.join(os.tmpdir(), 'client-b'))));
    const r = handover(['--print']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Port the retry tests');
    expect(r.stdout).not.toContain('Client B');
  });

  it('passes over a newer session with no request in it, and one recorded for another folder', () => {
    realSession();
    const older = path.join(claudeDir, 'projects', projectFolderName(work), '1111aaaa-2222-3333-4444-555566667777.jsonl');
    fs.utimesSync(older, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    session([{ type: 'summary' }, 'not json' as any], 'empty-0000');
    session([{ ...user('Work on the other checkout'), cwd: path.join(os.tmpdir(), 'elsewhere') }], 'other-0000');
    writeConfig([codex()]);
    const r = handover(['--print']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Add a retry');
    expect(r.stdout).not.toContain('other checkout');
  });

  it('never hands over to the Claude subscription, which shares the limit that ran out', () => {
    realSession();
    writeConfig([claudeWorker()]);
    const r = handover([]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no Codex, Gemini or Qwen account is ready/);
    expect(r.stderr).toContain('omnitrix handover --print');
    expect(handover(['--use', 'cc']).stderr).toMatch(/cc cannot take over/);
    expect(runs()).toEqual([]);
  });

  it('passes over a disabled account and takes the next one that can work interactively', () => {
    realSession();
    writeConfig([codex({ enabled: false }), account({ id: 'gem', provider: 'gemini', driver: 'cli', baseUrl: undefined, profileDir: path.join(home, 'profiles', 'gem'), models: [makeModel('gemini-2.5-pro')] })]);
    const r = handover([]);
    expect(r.status, r.stderr).toBe(0);
    const [run] = runs();
    expect(run!.tool).toBe('gemini');
    expect(run!.args).toContain('-i');
  });

  it('says so when there is no session for this folder, and refuses a session id that could name another file', () => {
    writeConfig([codex()]);
    const r = handover([]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no Claude Code session found/);
    realSession();
    expect(handover(['--session', '../../secret']).stderr).toMatch(/no Claude Code session "\.\.\/\.\.\/secret"/);
    expect(runs()).toEqual([]);
  });

  it('finds the session of a parent folder when run inside the repo', () => {
    realSession();
    writeConfig([codex()]);
    const sub = path.join(work, 'src');
    fs.mkdirSync(sub, { recursive: true });
    const r = handover(['--print'], sub);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Add a retry');
  });
});

describe('the pool_status line about the lead', () => {
  const q = (used: number, stale = false) => ({ windows: [{ name: '5 hours' as const, usedPercent: used, resetsAt: null }], seenAt: Date.now(), stale, source: 'app' as const });
  it('names omnitrix handover from 90% used, while Claude can still tell the user', () => {
    expect(describeLead(q(90))).toContain('omnitrix handover');
    expect(describeLead(q(89))).not.toContain('omnitrix handover');
    expect(describeLead(q(95, true))).not.toContain('omnitrix handover');
  });
});
