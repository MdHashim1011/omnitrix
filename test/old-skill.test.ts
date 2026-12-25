import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { buildServer } from '../src/mcp.js';
import { addNudgeHook, installSkill, oldSkillNote, removeSkill } from '../src/skill.js';
import { account, tempHome, writeConfig } from './helpers.js';

// npm replaces omnitrix, but not the copy of the skill in Claude Code's folder, and nobody told the user.
const root = path.resolve(__dirname, '..');
const cli = path.join(root, 'dist', 'cli.js');
const packaged = path.join(root, 'skills', 'delegation');
const NAMES = fs.readdirSync(packaged);
let home = '';
let claude = '';
let source = '';
beforeEach(() => {
  home = tempHome();
  claude = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-old-skill-'));
  source = path.join(claude, 'package');
  fs.cpSync(packaged, source, { recursive: true });
});
afterEach(() => fs.rmSync(claude, { recursive: true, force: true }));

const at = (name = 'SKILL.md') => path.join(claude, 'skills', 'omnitrix-delegation', name);
const read = (name?: string) => fs.readFileSync(at(name), 'utf8');
const add = (file: string, text: string) => fs.appendFileSync(file, text);
const install = () => installSkill(claude, source, false);
const note = () => oldSkillNote(claude, source);
/** npm brings a new version of these files. */
const update = (...names: string[]) => names.forEach((n) => add(path.join(source, n), '\nnew in this version\n'));
const settings = (s: unknown) => fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify(s));
const nudge = path.join(root, 'hooks', 'nudge.mjs');

describe('the note about an old skill', () => {
  it('says nothing without a copy, about a foreign skill of that name, and right after setup-claude', () => {
    expect(note()).toBeUndefined();
    fs.mkdirSync(path.dirname(at()), { recursive: true });
    fs.writeFileSync(at(), '---\nname: my-delegation\n---\nmine');
    expect(note()).toBeUndefined();
    install();
    expect(note()).toBeUndefined();
  });

  it.each(NAMES)('notices that an update changed %s', (name) => {
    install();
    update(name);
    expect(note()).toMatch(/is from another version of omnitrix; to replace it, run "omnitrix setup-claude --no-statusline --no-hook"$/);
    install();
    expect(note()).toBeUndefined();
  });

  it('notices a file that is new in this version', () => {
    install();
    fs.writeFileSync(path.join(source, 'more.md'), 'x');
    expect(note()).toMatch(/from another version/);
  });

  it('knows the copies of 0.9.0 and before, which carry no notes, from changed ones', () => {
    install();
    fs.rmSync(at('.omnitrix-installed.json'));
    // options.md is new since 0.9.0; the texts of templates.md in a release are known by their git ids
    fs.rmSync(at('options.md'));
    const old = spawnSync('git', ['cat-file', 'blob', '5c5aa219a02aaf4ed2cce0527b4b06995e8487bd'], { cwd: root });
    // a shallow clone, as in CI, does not have it
    if (old.status === 0) fs.writeFileSync(at('templates.md'), old.stdout.toString().replace(/\n/g, '\r\n'));
    expect(note()).toMatch(/from another version of omnitrix; to replace/);
    add(at('templates.md'), 'my own rule');
    expect(note()).toContain('templates.md there was changed by hand');
  });

  it('gives a changed skill another sentence, which says where the text will be kept', () => {
    install();
    add(at(), '\nmy own rule\n');
    // the user's changes to this very version
    expect(note()).toBeUndefined();
    update('SKILL.md');
    expect(note()).toMatch(/SKILL\.md there was changed by hand; "omnitrix setup-claude --no-statusline --no-hook" installs .* keeps the changed text beside it, with \.bak-omnitrix in the name$/);
    add(at('templates.md'), 'mine');
    update('templates.md');
    expect(note()).toContain('SKILL.md, templates.md there were changed by hand');
  });

  it('does not take line ends for a change', () => {
    install();
    fs.writeFileSync(at(), read().replace(/\n/g, '\r\n'));
    expect(note()).toBeUndefined();
    update('SKILL.md');
    expect(note()).not.toContain('by hand');
  });

  it('names the command without the parts that the user left out', () => {
    install();
    update('SKILL.md');
    settings({ statusLine: { type: 'command', command: 'mine' } });
    expect(note()).toContain('"omnitrix setup-claude --no-hook"');
    settings(addNudgeHook({}, 'node', nudge));
    expect(note()).toContain('"omnitrix setup-claude --no-statusline"');
    settings(addNudgeHook({ statusLine: { type: 'command', command: 'mine' } }, 'node', nudge));
    expect(note()).toContain('"omnitrix setup-claude"');
  });

  it('says nothing to a user of the plugin, but does when the plugin is switched off', () => {
    install();
    update('SKILL.md');
    settings({ enabledPlugins: { 'omnitrix@omnitrix': true } });
    expect(note()).toBeUndefined();
    settings({ enabledPlugins: { 'omnitrix@omnitrix': false, 'other@x': true } });
    expect(note()).toMatch(/from another version/);
    const script = process.argv[1]!;
    process.argv[1] = '/home/x/.npm/_npx/1a2b/node_modules/omnitrix/dist/cli.js';
    try {
      expect(note()).toBeUndefined();
    } finally {
      process.argv[1] = script;
    }
  });
});

describe('a skill that the user changed', () => {
  it('is copied before setup-claude replaces it, each time under a free name', () => {
    install();
    add(at(), 'my first rule');
    const first = read();
    expect(installSkill(claude, source, true).kept).toEqual(['SKILL.md']);
    expect(fs.existsSync(at('SKILL.md.bak-omnitrix'))).toBe(false);
    expect(install().kept).toEqual(['SKILL.md.bak-omnitrix']);
    expect(read('SKILL.md.bak-omnitrix')).toBe(first);
    expect(read()).not.toContain('my first rule');
    add(at(), 'second');
    update('SKILL.md');
    expect(install().kept).toEqual(['SKILL.md.bak-omnitrix-2']);
    expect(read('SKILL.md.bak-omnitrix')).toBe(first);
    expect(read('SKILL.md.bak-omnitrix-2')).toContain('second');
    expect(install().kept).toEqual([]);
  });

  it('is not copied when only omnitrix wrote it', () => {
    install();
    update(...NAMES);
    expect(install().kept).toEqual([]);
  });

  it('comes back when a file of it was deleted, with nothing to copy', () => {
    install();
    fs.rmSync(at('options.md'));
    expect(note()).toMatch(/from another version/);
    expect(install().kept).toEqual([]);
    expect(note()).toBeUndefined();
  });

  it('is copied before setup-claude --remove deletes it', () => {
    install();
    add(at(), 'mine');
    expect(removeSkill(claude, source, true)!.kept).toEqual(['SKILL.md']);
    expect(removeSkill(claude, source, false)!.kept).toEqual(['SKILL.md.bak-omnitrix']);
    expect(fs.readdirSync(path.dirname(at()))).toEqual(['SKILL.md.bak-omnitrix']);
  });
});

describe('where the note is said', () => {
  const env = () => {
    const base: Record<string, string> = { OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', CLAUDE_CONFIG_DIR: claude, HOME: home, USERPROFILE: home, PATH: claude };
    for (const name of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) if (process.env[name]) base[name] = process.env[name]!;
    return base;
  };
  /** A copy as another version left it, compared with the real package. */
  const outdated = () => {
    update('SKILL.md');
    install();
  };

  it('is one line in doctor, and setup-claude ends it', () => {
    outdated();
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: env(), encoding: 'utf8', timeout: 30_000 }).stdout;
    const lines = () => run('doctor').split('\n').filter((l) => l.includes('delegation skill'));
    expect(lines()).toEqual(['note  the delegation skill in Claude Code is from another version of omnitrix; to replace it, run "omnitrix setup-claude --no-statusline --no-hook"']);
    add(at(), 'mine');
    expect(run('setup-claude', '--no-statusline', '--no-hook', '--dry-run')).toContain('you changed SKILL.md there; a copy of your text would be kept beside it');
    expect(run('setup-claude', '--no-statusline', '--no-hook')).toContain('your text is kept beside it as SKILL.md.bak-omnitrix');
    expect(lines()).toEqual([]);
  }, 120_000);

  it('reaches Claude once for each start of the server', async () => {
    outdated();
    writeConfig([account({ id: 'a', local: true })]);
    const client = new Client({ name: 'claude-code', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env: env(), stderr: 'ignore' }));
    try {
      const ask = async () => (await client.callTool({ name: 'pool_status', arguments: {} })) as any;
      const first = await ask();
      expect(first.structuredContent.next).toMatch(/^Tell the user once: the delegation skill .* run "omnitrix setup-claude --no-statusline --no-hook"\.$/);
      expect(first.content[0].text).toContain('Tell the user once: the delegation skill');
      expect(JSON.stringify(await ask())).not.toContain('delegation skill');
    } finally {
      await client.close();
    }
  }, 60_000);

  it.each(['dispatch', 'dispatch with wait', 'get_results', 'pool_status'])('comes with the first answer of %s and does not hold up the results', async (how) => {
    writeConfig([account({ id: 'a', local: true, baseUrl: 'http://127.0.0.1:9' })]);
    const engine = new Engine();
    const notes = ['say this'];
    const server = buildServer(engine, { setupNote: () => notes.shift() });
    const [one, two] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'other', version: '1' });
    await Promise.all([server.connect(one), client.connect(two)]);
    const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as any;
    const task = { title: 't', type: 'writing', prompt: 'x' };
    const answer = how === 'pool_status' ? await call(how, {})
      : how === 'get_results' ? await call(how, { job_ids: [engine.dispatch([task as any])[0]!.id], wait_seconds: 0 })
      : await call('dispatch', { tasks: [task], ...(how.endsWith('wait') ? { wait: true } : {}) });
    expect(answer.structuredContent.next).toContain('Tell the user once: say this.');
    expect(answer.content[0].text).toContain('Tell the user once: say this.');
    if (how.endsWith('wait')) expect(answer.structuredContent.results.jobs).toHaveLength(1);
    expect(notes).toEqual([]);
    await client.close();
  }, 90_000);
});
