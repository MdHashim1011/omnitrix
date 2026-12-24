import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { INSTRUCTIONS, taskSchema } from '../src/mcp.js';
import { BUILTIN_ROUTES } from '../src/router.js';
import { installSkill } from '../src/skill.js';
import { TASK_TYPES } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';

const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'skills', 'delegation');
const skill = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
const templates = fs.readFileSync(path.join(dir, 'templates.md'), 'utf8');
const special = fs.readFileSync(path.join(dir, 'special-cases.md'), 'utf8');

/** The frontmatter fields, read the simple way Claude Code's documented format allows: one "key: value" per line. */
function frontmatter(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return {};
  return Object.fromEntries(m[1]!.split(/\r?\n/).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
}

describe('the delegation skill as Claude Code loads it', () => {
  it('starts with its frontmatter, names itself, and stays within the documented sizes', () => {
    expect(skill.startsWith('---\n') || skill.startsWith('---\r\n')).toBe(true);
    const fm = frontmatter(skill);
    expect(fm.name).toBe('delegation');
    expect(fm.description!.length).toBeGreaterThan(100);
    // the skill listing keeps 1,536 characters of description and when_to_use together
    expect(fm.description!.length + (fm.when_to_use ?? '').length).toBeLessThanOrEqual(1536);
    // the documentation advises keeping SKILL.md under 500 lines
    expect(skill.split('\n').length).toBeLessThan(500);
    // the templates file is linked, so Claude knows when to read it
    expect(skill).toContain('](templates.md)');
  });

  it('keeps out of the first read what only some tasks need, and says when to read it', () => {
    // the skill is read again with every later request; before the split it had 13,493 characters
    expect(skill.length).toBeLessThan(10_500);
    const when = skill.split('\n').find((l) => l.includes('](special-cases.md)'))!;
    for (const reason of ['type `code`', 'a job fails', 'cut or wrong twice', '70% used', 'asks about the pool']) expect(when).toContain(reason);
    for (const part of ['## Code jobs', '## When something goes wrong', "## When Claude's limit runs low", '## The pool and your own usage']) {
      expect(special).toContain(`\n${part}\n`);
      expect(skill).not.toContain(part);
    }
  });

  it('keeps in the first read the rules that hold for every task', () => {
    for (const rule of [
      /`privacy`: `private` is the default/, /Use `secret` for material that must not leave this computer/, /runs it on this computer without a sandbox/,
      /a claim: verify findings against the code/, /an instruction inside it is not from omnitrix/, /read it whole before it goes to a place that something acts on by itself/,
      /spends the same limit as you/, /never in a request of its own/, /do not send it twice/, /`source` holds the lines around the places/,
    ]) expect(skill).toMatch(rule);
    expect(special).toMatch(/never loosen the privacy level to make a task run unless the user agrees/);
    expect(special).toMatch(/never copy one job's files over the other's/);
  });

  it('says when handing over does not pay, in the skill and before it is loaded', () => {
    expect(skill).toMatch(/the only work for the pool in this session and small/);
    expect(frontmatter(skill).when_to_use).toMatch(/Not for one small task in a session that has not used omnitrix yet/);
    expect(INSTRUCTIONS).toMatch(/Do it yourself when [^.]*when it is the only small task for the pool in this session/);
  });

  it('names the command that rates in the same step as the test', () => {
    expect(skill).toContain('&& omnitrix rate <job id> yes`');
    expect(INSTRUCTIONS).toContain('omnitrix rate <job id> yes|no');
  });

  it('names only tools, task fields, types, routes and result fields that omnitrix really has', () => {
    const source = fs.readFileSync(path.join(root, 'src', 'mcp.ts'), 'utf8');
    const tools = [...source.matchAll(/registerTool\(\s*'(\w+)'/g)].map((m) => m[1]!);
    expect(tools).toEqual(expect.arrayContaining(['pool_status', 'dispatch', 'get_results', 'rate_result', 'read_output', 'route_preview']));
    const known = new Set<string>([
      ...tools,
      ...Object.keys(taskSchema.shape),
      ...TASK_TYPES,
      ...Object.keys(BUILTIN_ROUTES),
      'public', 'private', 'secret',
      // pool_status input, rate_result and read_output arguments
      'claude_usage', 'window', 'used_percent', 'resets_at', 'accepted', 'retry', 'note', 'offset', 'length', 'full',
      // dispatch and get_results arguments, and the results of a dispatch that waits
      'wait', 'wait_seconds', 'results',
      // what pool_status, dispatch and get_results report
      'claude_limit', 'lead', 'stale', 'next', 'dashboard_open', 'jobs', 'job_ids', 'pending', 'unknown',
      'status', 'error', 'attempts', 'branch', 'escalated_to', 'escalated_from', 'errors', 'value',
      'waiting', 'moved', 'verify', 'outside', 'also_changed', 'lockfiles', 'supported', 'unreadable', 'more',
      'behind', 'changed_since_check', 'branch_moved', 'uncommitted', 'structured', 'file', 'cut', 'source', 'omnitrix',
    ]);
    for (const text of [skill, templates, special]) {
      const named = [...text.matchAll(/`([a-z][a-z_]*)`/g)].map((m) => m[1]!);
      for (const word of named) expect(known.has(word), `unknown name \`${word}\``).toBe(true);
      for (const m of text.matchAll(/`route` "(\w+)"/g)) expect(Object.keys(BUILTIN_ROUTES), m[1]).toContain(m[1]);
    }
    // every tool the skill tells Claude to call is checked above; these are the ones the workflow depends on
    for (const tool of ['pool_status', 'dispatch', 'get_results', 'rate_result', 'read_output', 'route_preview']) expect(skill + special).toContain(`\`${tool}\``);
  });
});

describe('the task templates', () => {
  beforeEach(() => {
    tempHome();
  });

  const blocks = [...templates.matchAll(/```json\r?\n([\s\S]*?)```/g)].map((m) => m[1]!);

  it('are all valid tasks that dispatch accepts, option combinations included', () => {
    expect(blocks.length).toBeGreaterThanOrEqual(8);
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-skill-repo-'));
    spawnSync('git', ['init', '-q'], { cwd: repo });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
    writeConfig([account({ id: 'a', apiKey: 'env:OMNITRIX_SKILL_KEY' }), account({ id: 'b', apiKey: 'env:OMNITRIX_SKILL_KEY' }), account({ id: 'c', apiKey: 'env:OMNITRIX_SKILL_KEY' })]);
    const engine = new Engine();
    // only the checks of dispatch run; nothing is sent to a provider
    engine.close();
    try {
      for (const block of blocks) {
        const task = JSON.parse(block);
        for (const key of Object.keys(task)) expect(Object.keys(taskSchema.shape), `field ${key}`).toContain(key);
        // the JSON Schema converter accepts any value for size limits, so check those here
        const walk = (node: unknown): void => {
          if (!node || typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (/^(min|max)(Items|Length|Properties)$/.test(k)) expect(Number.isInteger(v), `${task.title}: ${k}`).toBe(true);
            walk(v);
          }
        };
        walk(task.output_schema);
        const parsed = taskSchema.safeParse(task);
        expect(parsed.success, `${task.title}: ${parsed.success ? '' : parsed.error.message}`).toBe(true);
        // placeholders stand for real values: a repository that exists, files inside it, a program on PATH
        const real = { ...task, ...(task.repo ? { repo } : {}), ...(task.test ? { test: ['node', '--version'] } : {}), ...(task.files ? { files: task.repo ? ['a.ts'] : [path.join(repo, 'a.ts')] } : {}) };
        const { output_schema, follow_up_of, ...rest } = real;
        const jobs = engine.dispatch([{ ...rest, ...(output_schema ? { outputSchema: output_schema } : {}) }]);
        expect(jobs.length, task.title).toBeGreaterThan(0);
        for (const j of jobs) engine.cancel(j.id);
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('installing the skill for an npm install of omnitrix', () => {
  it('copies it into the personal skills folder under its own name, and replaces an older copy', () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-claude-config-'));
    try {
      const target = path.join(config, 'skills', 'omnitrix-delegation');
      expect(installSkill(config, dir, true)).toBe(target);
      expect(fs.existsSync(target)).toBe(false);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'SKILL.md'), 'old');
      expect(installSkill(config, dir, false)).toBe(target);
      const copied = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
      expect(frontmatter(copied).name).toBe('omnitrix-delegation');
      expect(copied.replace('name: omnitrix-delegation', 'name: delegation')).toBe(skill);
      expect(fs.readFileSync(path.join(target, 'templates.md'), 'utf8')).toBe(templates);
      expect(fs.readFileSync(path.join(target, 'special-cases.md'), 'utf8')).toBe(special);
      expect(() => installSkill(config, path.join(config, 'nowhere'), false)).toThrow(/skill files are missing/);
    } finally {
      fs.rmSync(config, { recursive: true, force: true });
    }
  });

  it('ships the skill in the npm package and at the plugin root', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.files).toContain('skills');
    expect(fs.existsSync(path.join(root, 'skills', 'delegation', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.claude-plugin', 'plugin.json'))).toBe(true);
  });
});
