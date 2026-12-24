import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { CLI_TOOLS } from '../src/drivers/cli.js';
import { settingsInTheWay } from '../src/existing-signin.js';
import { withoutUserSkills } from '../src/home-skills.js';

let home: string;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "o'home-")));
});
const skill = (...at: string[]) => {
  const file = path.join(home, '.agents', 'skills', ...at, 'SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  return file;
};
const off = (...found: string[]) => ['-c', `skills.config=[${found.map((f) => `{path='''${f}''',enabled=false}`).join(',')}]`];
const HIDDEN = ['-c', 'skills.include_instructions=false'];

describe('the skills in ~/.agents/skills', () => {
  it('adds nothing when there are none', () => {
    expect(withoutUserSkills(false, undefined, home).args).toEqual([]);
    fs.mkdirSync(path.join(home, '.agents', 'skills', 'empty'), { recursive: true });
    expect(withoutUserSkills(false, undefined, home).args).toEqual([]);
  });

  it('turns each one off, as deep as Codex looks', () => {
    const top = skill('one');
    const deep = skill('a', 'b', 'c', 'd', 'e', 'f');
    skill('a', 'b', 'c', 'd', 'e', 'f', 'g');
    expect(withoutUserSkills(false, undefined, home).args).toEqual(off(top, deep));
  });

  it('follows a link to a folder, also one that leads back', () => {
    const real = path.join(home, 'elsewhere');
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, 'SKILL.md'), 'x');
    const skills = path.join(home, '.agents', 'skills');
    fs.mkdirSync(skills, { recursive: true });
    fs.symlinkSync(real, path.join(skills, 'linked'), 'junction');
    fs.symlinkSync(skills, path.join(skills, 'round'), 'junction');
    expect(withoutUserSkills(false, undefined, home).args).toEqual(off(path.join(real, 'SKILL.md')));
  });

  it('hides the whole list when the skills do not fit on a command line, or it is one of cmd.exe', () => {
    expect(withoutUserSkills(true, undefined, home).args).toEqual([]);
    skill('one');
    expect(withoutUserSkills(true, undefined, home).args).toEqual(HIDDEN);
    for (let i = 0; i < 250; i++) skill(`skill-with-a-long-name-${i}`);
    expect(withoutUserSkills(false, undefined, home).args).toEqual(HIDDEN);
  });

  it('hides the whole list when the folder cannot be read', () => {
    fs.mkdirSync(path.join(home, '.agents'));
    fs.writeFileSync(path.join(home, '.agents', 'skills'), 'x');
    expect(withoutUserSkills(false, undefined, home).args).toEqual(HIDDEN);
  });

  it('are kept out of every Codex task', () => {
    const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = process.env.USERPROFILE = home;
    try {
      const file = skill('one');
      expect(CLI_TOOLS.codex!.args({ edit: false, shell: true, cwd: home, outFile: 'o' })).toEqual(expect.arrayContaining(HIDDEN));
      for (const existing of [undefined, path.join(home, 'codex')]) for (const edit of [false, true]) {
        expect(CLI_TOOLS.codex!.args({ edit, existing, cwd: home, outFile: 'o' })).toEqual(expect.arrayContaining(off(file)));
      }
    } finally {
      for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  it('are turned off together with those of the user\'s own Codex folder, but not the ones Codex brings', () => {
    const codex = path.join(home, 'codex');
    const mine = path.join(codex, 'skills', 'mine', 'SKILL.md');
    for (const dir of ['mine', '.system/theirs']) {
      fs.mkdirSync(path.join(codex, 'skills', dir), { recursive: true });
      fs.writeFileSync(path.join(codex, 'skills', dir, 'SKILL.md'), 'x');
    }
    const shared = skill('one');
    expect(withoutUserSkills(false, codex, home)).toEqual({ args: off(mine, shared), open: false });
    expect(settingsInTheWay(codex)).toBeUndefined();
    // the list is only hidden here, so the name of a skill in a prompt would still load it
    expect(withoutUserSkills(true, codex, home)).toEqual({ args: HIDDEN, open: true });
    expect(settingsInTheWay(codex, true)).toBe('skills');
    // too long together, though the user's own Codex folder holds only one
    for (let i = 0; i < 250; i++) skill(`skill-with-a-long-name-${i}`);
    expect(withoutUserSkills(false, codex, home)).toEqual({ args: HIDDEN, open: true });
    // none in the Codex folder: what is only shared does not stop the sign-in
    fs.rmSync(path.dirname(mine), { recursive: true });
    expect(withoutUserSkills(false, codex, home)).toEqual({ args: HIDDEN, open: false });
    fs.rmSync(path.join(codex, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(codex, 'skills'), 'x');
    expect(withoutUserSkills(false, codex, home).open).toBe(true);
  });
});
