import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPrompt, Engine } from '../src/engine.js';
import { taskSchema } from '../src/mcp.js';
import { contextLimitKey } from '../src/router.js';
import { saveHealth } from '../src/store.js';
import type { TaskSpec } from '../src/types.js';
import { SKILL_CHARS, workerSkill } from '../src/worker-skill.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A worker does not see the user's skills, so a text or a review came back without the user's own rules in it, and
// Claude had to copy them into the prompt or do the work over.

let config = '';
let repo = '';
let before: string | undefined;
beforeEach(() => {
  tempHome();
  before = process.env.CLAUDE_CONFIG_DIR;
  config = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-skill-'));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-skill-repo-'));
  process.env.CLAUDE_CONFIG_DIR = config;
});
afterEach(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = before;
  for (const d of [config, repo]) fs.rmSync(d, { recursive: true, force: true });
});

const put = (base: string, name: string, text: string) => {
  const dir = path.join(base, 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
  return dir;
};
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 't', type: 'writing', prompt: 'write it', skill: 'house-style', ...over });

describe('a skill for a worker', () => {
  it('is read from the user first, then from the project, without its header', () => {
    put(config, 'house-style', '---\nname: house-style\ndescription: d\n---\n\nUse short sentences.\n');
    expect(workerSkill('house-style', undefined)).toEqual({ text: 'Use short sentences.' });
    expect(workerSkill('house-style', repo)).toEqual({ text: 'Use short sentences.' });
    // a repository from elsewhere cannot put its own text in the place of the user's
    put(path.join(repo, '.claude'), 'house-style', 'Other rules.');
    expect(workerSkill('house-style', repo)).toEqual({ text: 'Use short sentences.' });
    put(path.join(repo, '.claude'), 'project-style', 'Project rules.\r\n');
    expect(workerSkill('project-style', repo)).toEqual({ text: 'Project rules.' });
    expect(workerSkill('project-style', undefined).error).toMatch(/no skill/);
  });

  it('is only a SKILL.md of a plain name and a bounded size', () => {
    expect(workerSkill('missing', repo).error).toMatch(/no skill "missing"/);
    for (const name of ['../x', 'a/b', '..', 'C:x', '']) expect(workerSkill(name, repo).error, name).toMatch(/not a skill name/);
    expect(taskSchema.safeParse({ title: 't', type: 'writing', prompt: 'p', skill: '../x' }).success).toBe(false);
    put(config, 'long', 'x'.repeat(SKILL_CHARS + 1));
    expect(workerSkill('long', undefined).error).toMatch(/longer than/);
    put(config, 'empty', '---\nname: empty\n---\n');
    expect(workerSkill('empty', undefined).error).toMatch(/empty/);
    fs.mkdirSync(path.join(config, 'skills', 'folder', 'SKILL.md'), { recursive: true });
    expect(workerSkill('folder', undefined).error).toMatch(/no skill/);
  });

  // a repository from elsewhere could hold a link named like a skill that leads to a private file
  it('is not a link to a file of another name', (ctx) => {
    const secret = path.join(config, 'private.txt');
    fs.writeFileSync(secret, 'private words');
    const dir = path.join(repo, '.claude', 'skills', 'trap');
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.symlinkSync(secret, path.join(dir, 'SKILL.md'), 'file');
    } catch {
      return ctx.skip();
    }
    expect(workerSkill('trap', repo).error).toMatch(/no skill/);
  });

  // the same without a real link, which Windows lets only some users make
  it('is not a file that turns out to have another name', () => {
    put(path.join(repo, '.claude'), 'trap', 'private words');
    const spy = vi.spyOn(fs, 'realpathSync').mockImplementation(((p: string) => {
      if (!p.startsWith(repo)) throw new Error('missing');
      const other = path.join(repo, 'private.txt');
      fs.writeFileSync(other, 'private words');
      return other;
    }) as never);
    try {
      expect(workerSkill('trap', repo).error).toMatch(/no skill/);
    } finally {
      spy.mockRestore();
    }
  });

  // the folder of a project skill can be a link too; one of the user's own may lead anywhere
  it('is not taken from outside the project through a linked folder', () => {
    const other = put(config, 'elsewhere', 'Rules of another project.');
    fs.mkdirSync(path.join(repo, '.claude', 'skills'), { recursive: true });
    fs.symlinkSync(other, path.join(repo, '.claude', 'skills', 'linked'), 'junction');
    expect(workerSkill('linked', repo).error).toMatch(/no skill/);
    fs.symlinkSync(other, path.join(config, 'skills', 'mine'), 'junction');
    expect(workerSkill('mine', undefined)).toEqual({ text: 'Rules of another project.' });
  });

  it('counts when a model reads only a short prompt', () => {
    put(config, 'house-style', 'word '.repeat(4000));
    writeConfig([account({ id: 'a', local: true })]);
    saveHealth({ [contextLimitKey('a', 'test-model')]: { state: 'ok', contextTokens: 3000, until: Date.now() + 3600_000 } } as never);
    const engine = new Engine();
    expect(engine.previewTask(task({ skill: undefined })).candidates).toHaveLength(1);
    expect(engine.previewTask(task()).rejected[0]!.reason).toMatch(/3,000 tokens/);
  });

  // on Windows even a look at a network path sends the user's login hash to that server
  it.runIf(process.platform === 'win32')('is not looked for on a network share', () => {
    process.env.CLAUDE_CONFIG_DIR = '//127.0.0.1/omnitrix-none';
    const spy = vi.spyOn(fs, 'realpathSync');
    try {
      expect(workerSkill('far', repo).error).toMatch(/no skill/);
      expect(spy.mock.calls.map((c) => String(c[0])).filter((p) => !p.startsWith(repo))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('fails the job when the skill is gone by the time it starts', async () => {
    const dir = put(config, 'house-style', 'Use short sentences.');
    const provider = await mockProvider(() => ({ json: chatReply('ok') }));
    try {
      writeConfig([account({ id: 'a', baseUrl: provider.url, local: true })]);
      const engine = new Engine();
      const [job] = engine.dispatch([task()]);
      fs.rmSync(dir, { recursive: true });
      await engine.wait([job!.id], 20);
      // the prompt may have been built before the folder went
      const end = engine.getJob(job!.id)!;
      if (provider.calls.length) expect(end.status).toBe('done');
      else expect(end).toMatchObject({ status: 'failed', error: expect.stringMatching(/no skill "house-style"/) });
      expect(() => buildPrompt(task(), account({ id: 'a' }), undefined)).toThrow(/no skill "house-style"/);
    } finally {
      await provider.close();
    }
  });

  it('comes with the prompt, with keys hidden, and a missing one is refused before the task runs', async () => {
    put(config, 'house-style', 'Use short sentences. Key: sk-abcdefghijklmnopqrstuvwxyz123456');
    const prompt = buildPrompt(task(), account({ id: 'a' }), undefined);
    expect(prompt).toContain('Use short sentences.');
    expect(prompt).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
    expect(prompt.indexOf('write it')).toBeLessThan(prompt.indexOf('Use short sentences.'));
    expect(buildPrompt(task({ skill: undefined }), account({ id: 'a' }), undefined)).not.toMatch(/skill/i);

    const provider = await mockProvider(() => ({ json: chatReply('ok') }));
    try {
      writeConfig([account({ id: 'a', baseUrl: provider.url, local: true })]);
      const engine = new Engine();
      expect(engine.refusal(task({ skill: 'missing' }))).toMatch(/no skill "missing"/);
      expect(engine.refusal(task())).toBeUndefined();
      const [job] = engine.dispatch([task()]);
      await engine.wait([job!.id], 20);
      expect(JSON.stringify(provider.calls.map((c) => c.body))).toContain('Use short sentences.');
    } finally {
      await provider.close();
    }
  });
});
