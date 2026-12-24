import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addNudgeHook, isOurStatusLine } from '../src/skill.js';
import { tempHome } from './helpers.js';

// Nothing took omnitrix out of Claude Code again: the hook that stayed behind failed after every tool call.
const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
const nudge = path.resolve(__dirname, '..', 'hooks', 'nudge.mjs');
const cleanups: (() => void)[] = [];
let claude = '';
let bin = '';
let home = '';
beforeEach(() => {
  home = tempHome();
  claude = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-remove-'));
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-remove-bin-'));
  cleanups.push(() => [claude, bin].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, [cli, 'setup-claude', ...args], { env: { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', CLAUDE_CONFIG_DIR: claude, HOME: home, USERPROFILE: home, PATH: bin }, encoding: 'utf8', timeout: 30_000 });
  return { ...r, all: r.stdout + r.stderr };
};
const file = () => path.join(claude, 'settings.json');
const settings = () => JSON.parse(fs.readFileSync(file(), 'utf8'));
const skillDir = () => path.join(claude, 'skills', 'omnitrix-delegation');

/**
 * A claude command that keeps one registration in a file, as "mcp add", "mcp get" and "mcp remove" do, and notes every
 * call. `entry` is what "mcp get" says the server runs.
 */
function fakeClaude(entry = `Args: ${cli} mcp`, scope = 'User'): { calls: () => string[]; registered: () => boolean } {
  const script = path.join(bin, 'fake-claude.cjs');
  const [log, reg] = [path.join(bin, 'calls.txt'), path.join(bin, 'registered')];
  fs.writeFileSync(script, `const fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},a.join(' ')+'\\n');
const reg=${JSON.stringify(reg)};const has=fs.existsSync(reg);
if(a[1]==='add'){if(has)process.exit(1);fs.writeFileSync(reg,'');}
else if(a[1]==='get'){if(!has)process.exit(1);console.log('omnitrix:\\n  Scope: ${scope} config\\n  Type: stdio\\n  Command: node\\n  '+${JSON.stringify(entry)});}
else if(a[1]==='remove'){if(!has)process.exit(1);fs.rmSync(reg);}`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return { calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []), registered: () => fs.existsSync(reg) };
}

describe('omnitrix setup-claude --remove', () => {
  const mine = {
    theme: 'mine',
    hooks: {
      PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'node /opt/team/nudge.mjs --project omnitrix' }] }],
      PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'node check.mjs' }] }],
    },
  };

  it('puts Claude Code back as it was before setup-claude', () => {
    const fake = fakeClaude();
    fs.writeFileSync(file(), JSON.stringify(mine));
    fs.mkdirSync(path.join(claude, 'skills', 'other'), { recursive: true });
    expect(run().status).toBe(0);
    const after = settings();
    expect(after.statusLine.command).toContain('statusline');
    expect(after.hooks.PostToolUse).toHaveLength(2);
    expect(fs.existsSync(path.join(skillDir(), 'SKILL.md'))).toBe(true);
    expect(fake.registered()).toBe(true);

    const looked = run('--remove', '--dry-run');
    expect(looked.stdout).toContain('Nothing was changed.');
    expect(looked.stdout.match(/would be removed/g)).toHaveLength(4);
    expect(settings()).toEqual(after);
    expect(fake.registered()).toBe(true);
    expect(fs.readdirSync(claude).filter((f) => f.includes('bak'))).toEqual(['settings.json.bak-omnitrix']);

    const r = run('--remove');
    expect(r.status, r.all).toBe(0);
    expect(settings()).toEqual(mine);
    expect(fake.registered()).toBe(false);
    expect(fake.calls()).toContain('mcp remove --scope user omnitrix');
    expect(fs.readdirSync(path.join(claude, 'skills'))).toEqual(['other']);
    // the copy holds what was there just before, and the older copy stays as it is
    expect(JSON.parse(fs.readFileSync(`${file()}.bak-omnitrix-remove`, 'utf8'))).toEqual(after);
    expect(JSON.parse(fs.readFileSync(`${file()}.bak-omnitrix`, 'utf8'))).toEqual(mine);
    for (const line of [/^1\. the omnitrix server: removed from Claude Code$/m, /^2\. the status line: removed$/m, /^3\. the reminder hook: removed$/m, /^4\. the delegation skill: removed$/m, /npm uninstall -g omnitrix/]) expect(r.stdout).toMatch(line);
    expect(r.stdout.indexOf('A copy of your')).toBeLessThan(r.stdout.indexOf('1. '));

    // once more finds nothing, changes nothing and is no failure
    const again = run('--remove');
    expect(again.status, again.all).toBe(0);
    expect(again.stdout).not.toMatch(/: removed/);
    expect(settings()).toEqual(mine);
    expect(JSON.parse(fs.readFileSync(`${file()}.bak-omnitrix-remove`, 'utf8'))).toEqual(after);
  }, 90_000);

  it('leaves alone what the user made: a server, a status line, hooks and files in the skill folder', () => {
    const fake = fakeClaude('Args: my-own-server.py');
    fs.writeFileSync(path.join(bin, 'registered'), '');
    expect(run('--no-statusline').status).toBe(0);
    const own = { type: 'command', command: 'bash ~/bin/omnitrix-and-git.sh' };
    fs.writeFileSync(file(), JSON.stringify({ ...settings(), statusLine: own }));
    fs.writeFileSync(path.join(skillDir(), 'my-notes.md'), 'mine');
    const r = run('--remove');
    expect(r.status, r.all).toBe(0);
    expect(settings()).toEqual({ statusLine: own });
    expect(fs.readdirSync(skillDir())).toEqual(['my-notes.md']);
    expect(fake.registered()).toBe(true);
    expect(r.stdout).toMatch(/server: left alone/);
    expect(r.stdout).toMatch(/status line: left alone/);
    expect(r.stdout).toContain('my-notes.md');
  }, 60_000);

  it('does not touch a skill of that name that omnitrix did not write', () => {
    fakeClaude();
    fs.mkdirSync(skillDir(), { recursive: true });
    fs.writeFileSync(path.join(skillDir(), 'SKILL.md'), '---\nname: my-delegation\n---\nmine');
    expect(run('--remove').stdout).toMatch(/skill: there is none/);
    expect(fs.existsSync(path.join(skillDir(), 'SKILL.md'))).toBe(true);
  }, 30_000);

  it('does the rest without the claude command, and says what is left', () => {
    const fake = fakeClaude();
    expect(run().status).toBe(0);
    expect(fake.registered()).toBe(true);
    for (const f of ['claude', 'claude.cmd']) fs.rmSync(path.join(bin, f), { force: true });
    const r = run('--remove');
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('claude mcp remove omnitrix');
    expect(settings()).toEqual({});
    expect(fs.existsSync(skillDir())).toBe(false);
  }, 60_000);

  it('leaves settings that are not valid JSON as they are', () => {
    fakeClaude();
    fs.writeFileSync(file(), '{ "theme": ');
    const r = run('--remove');
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/does not hold valid JSON settings/);
    expect(fs.readFileSync(file(), 'utf8')).toBe('{ "theme": ');
  }, 30_000);
});

describe('the status line that setup-claude writes', () => {
  it('is known by its exact form', () => {
    const line = (command: string) => isOurStatusLine({ type: 'command', command }, cli);
    expect(line(`"node" "${cli}" statusline`)).toBe(true);
    expect(line(String.raw`"C:\node\node.exe" "C:\npm\node_modules\omnitrix\dist\cli.js" statusline`)).toBe(true);
    for (const other of ['bash ~/omnitrix.sh', String.raw`"C:\node\node.exe" "C:\npm\node_modules\cc-line\dist\cli.js" statusline`, `"node" "${cli}" statusline | cut -c1-80`]) expect(line(other), other).toBe(false);
    expect(isOurStatusLine(undefined, cli)).toBe(false);
  });
});

describe('the reminder hook', () => {
  const entry = (script: string) => addNudgeHook({}, process.execPath, script).hooks.PostToolUse[0].hooks[0];
  const fire = (script: string, env = {}) => {
    const h = entry(script);
    return spawnSync(h.command, h.args, { input: JSON.stringify({ session_id: 's', tool_name: 'Read', tool_response: { file: { numLines: 5000 } } }), env: { ...process.env, OMNITRIX_HOME: home, ...env }, encoding: 'utf8', timeout: 20_000 });
  };

  it('is silent and succeeds when omnitrix is gone', () => {
    const r = fire(path.join(bin, 'omnitrix', 'hooks', 'nudge.mjs'));
    expect([r.status, r.stdout, r.stderr]).toEqual([0, '', '']);
  });

  it('still reminds while omnitrix is there', () => {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ accounts: [{ id: 'a', enabled: true }] }));
    const r = fire(nudge);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/omnitrix/);
  });

  it('is replaced, not doubled, from any folder and from the older form', () => {
    const odd = path.join(bin, 'pkg', 'hooks', 'nudge.mjs');
    expect(addNudgeHook(addNudgeHook({}, 'node', odd), 'node', odd).hooks.PostToolUse).toHaveLength(1);
    const old = { hooks: { PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node', args: ['/x/omnitrix/hooks/nudge.mjs'], timeout: 10 }] }] } };
    expect(addNudgeHook(old, 'node', '/y/omnitrix/hooks/nudge.mjs').hooks.PostToolUse).toHaveLength(1);
  });
});
