import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

// Each request Claude makes reads its whole conversation again, so a command that collects the results in a
// second call, or asks for the pool first, makes a hand-over cost twice what it needs to.
const command = (name: string) => fs.readFileSync(`commands/${name}.md`, 'utf8');

describe('the plugin commands', () => {
  it('hand work over in one call that brings the results', () => {
    for (const name of ['delegate', 'review', 'second-opinion']) {
      const text = command(name);
      expect(text, name).toMatch(/`dispatch`[^\n]*`wait` true/);
      // only for what the first answer could not bring
      for (const line of text.split('\n').filter((l) => l.includes('`get_results`'))) expect(line, name).toMatch(/`get_results` only (for|if) [^\n]*still pending/);
      expect(text, name).not.toContain('pool_status');
    }
  });

  it('let the reviewers read a change from a file instead of having Claude write it again', () => {
    const text = command('review');
    expect(text).toMatch(/do not copy code into the prompt/i);
    expect(text).toMatch(/`files`: the absolute paths of the file with the change/);
    expect(text).not.toMatch(/the prompt: the code or diff/);
  });

  it('have git write that file itself, since ">" in Windows PowerShell 5.1 saves UTF-16', () => {
    expect(command('review')).toMatch(/`git diff HEAD --output=<file>` or `git show HEAD --output=<file>`/);
    const templates = fs.readFileSync('skills/delegation/templates.md', 'utf8');
    expect(templates).toContain('git diff main --output=<path to the diff>');
    for (const text of [command('review'), templates]) expect(text).not.toMatch(/`git [^`]* > /);
  });
});
