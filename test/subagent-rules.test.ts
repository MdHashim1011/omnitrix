import { describe, expect, it } from 'vitest';
import { hasSecret, isConfidential, namedFiles, question, readerInstructions, readyLine, suits } from '../hooks/subagent-rules.js';

const review = { description: 'Review the cart', prompt: 'Read src/cart.ts and list the bugs. Do not edit anything.', subagent_type: 'general-purpose' };
const asks = (prompt: string) => suits({ ...review, prompt });

describe('which subagents a worker can stand in for', () => {
  it('takes reading and review, also when the prompt forbids changes', () => {
    expect(suits(review)).toBe(true);
    expect(suits({ ...review, subagent_type: 'Explore' })).toBe(true);
    expect(suits({ ...review, subagent_type: undefined })).toBe(true);
    expect(asks('Summarize docs/a.md. Never commit, create or run anything.')).toBe(true);
    expect(asks('Read the entire file src/cart.ts and suggest a fix for each bug, with the line you would change.')).toBe(true);
  });

  it.each([
    ['edits', 'Read src/cart.ts and fix the rounding.'],
    ['asks politely for an edit', 'Read src/cart.ts. Could you fix it? You should change the total.'],
    ['edits after a rule', 'Do not touch the tests; edit src/cart.ts.'],
    ['writes a file', 'Read src/cart.ts and write a test for it.'],
    ['writes to a file', 'Read src/cart.ts and write the findings to notes.md.'],
    ['runs commands', 'Run the tests and explain src/cart.ts.'],
    ['runs git', 'Review src/cart.ts against git log.'],
    ['needs the web', 'Read src/cart.ts and compare it with https://example.com/api.'],
    ['needs the conversation', 'Review src/cart.ts as we discussed.'],
    ['points at the conversation', 'Review src/cart.ts against this conversation.'],
    ['needs the whole project', 'Read src/cart.ts and find all callers in the codebase.'],
    ['needs a search', 'Search the src folder and review src/cart.ts.'],
    ['only reads nothing', 'Think of names for src/cart.ts.'],
  ])('leaves work alone that %s', (_, prompt) => expect(suits({ ...review, description: 'Cart', prompt })).toBe(false));

  it('leaves an agent with instructions or a copy of its own to Claude', () => {
    expect(suits({ ...review, subagent_type: 'security-auditor' })).toBe(false);
    expect(suits({ ...review, subagent_type: 'fork' })).toBe(false);
    expect(suits({ ...review, isolation: 'worktree' })).toBe(false);
    expect(suits({ ...review, agentId: 'a1' })).toBe(false);
    expect(suits({ ...review, name: 'critic' })).toBe(false);
  });
});

describe('an agent of the project that can only look at files', () => {
  const file = (tools: string) => `---\nname: critic\ndescription: d\n${tools}\nmodel: inherit\n---\n\nFind weak spots.\n`;
  it('has its instructions passed on', () => {
    expect(readerInstructions('critic', file('tools: Read, Grep, Glob'))).toBe('Find weak spots.');
    expect(readerInstructions('critic', file('tools: ["Read", "Grep"]').replaceAll('\n', '\r\n'))).toBe('Find weak spots.');
  });
  it.each(['tools: Read, Bash', 'tools: Read, mcp__x__y', 'color: red', 'tools: "*"'])('is left alone with other tools or none named: %s', (tools) => {
    expect(readerInstructions('critic', file(tools))).toBeUndefined();
  });
  it('is left alone when the file is of another agent or none', () => {
    expect(readerInstructions('other', file('tools: Read'))).toBeUndefined();
    expect(readerInstructions('critic', 'tools: Read')).toBeUndefined();
  });
  it('may be asked about edits, commands and the web, but not for a search or for this conversation', () => {
    const critic = (prompt: string) => suits({ ...review, subagent_type: 'critic', prompt }, true);
    expect(critic('How does src/run.ts fix a merge when git runs on the web server?')).toBe(true);
    expect(critic('Who are the callers of src/run.ts?')).toBe(false);
    expect(critic('Is src/run.ts what we agreed?')).toBe(false);
  });
});

describe('the files a prompt names', () => {
  it('finds plain, quoted and absolute names, and makes them relative to the project', () => {
    const p = 'Read src/a.ts, "docs/my notes.md" and C:\\My Work\\shop & co\\src\\b.test.ts. Then src/a.ts again.';
    expect(namedFiles(p, 'C:\\My Work\\shop & co')).toEqual({ inside: ['src/a.ts', 'docs/my notes.md', 'src/b.test.ts'], outside: false });
    expect(namedFiles('Read ./lib/x.py', '/home/u/p')).toEqual({ inside: ['lib/x.py'], outside: false });
  });

  it.each([
    '../other/a.ts', 'src/../../a.ts', 'D:/else/a.ts', '/etc/app.conf', '~/notes.md', '\\\\server\\share\\a.ts', '"C:/Other Place/a.ts"',
    '~/.npmrc', '~/.ssh/config', '~bob/x', '`~`', '/etc/nginx/sites-enabled/default', 'C:/work/other/app.properties', 'C:notes.md',
    '"C:\\other client\\notes.markdown"', "'/srv/my files/README'", '../other/README', '..\\x', '"../my other/a.ts"', '..', '(/etc/hosts)', 'see:/etc/hosts',
    '$HOME/x/y.js', '${HOME}/y.js', '$env:USERPROFILE\\y.js', '%USERPROFILE%\\x\\y.js', '%2e%2e/a.ts',
    'file:///C:/p/a.ts', '[it](file:///etc/hosts)', 'file:notes.md', '/mnt/C:/p/a.ts', '//server/share',
  ])('says it when one is outside the project: %s', (f) => {
    expect(namedFiles(`Read src/a.ts and ${f} please`, 'C:/p').outside).toBe(true);
  });

  it.each([
    ['schema.graphql, app.properties and notes.markdown', ['schema.graphql', 'app.properties', 'notes.markdown']],
    ['Dockerfile, the makefile, LICENSE and docker/Dockerfile.', ['Dockerfile', 'makefile', 'LICENSE', 'docker/Dockerfile']],
    ['.gitignore and deploy/nginx/default', ['.gitignore', 'deploy/nginx/default']],
    ['docs/überblick.md (and **b.ts**)', ['docs/überblick.md', 'b.ts']],
    ['a.c:12, b.ts:3:5, c.ts:1-9, d.ts#L4-L9 and @e.ts', ['a.c', 'b.ts', 'c.ts', 'd.ts', 'e.ts']],
    ['“docs/my notes.md” and "app/[id]/page.tsx"', ['docs/my notes.md', 'app/[id]/page.tsx']],
    ["the user's list in x.ts's head", ['x.ts']],
    ['C:\\p\\bin\\start', ['bin/start']],
    ['src/*.ts', ['src/*.ts']],
    ['data.2024', ['data.2024']],
  ])('sees every name in: %s', (prompt, names) => {
    expect(namedFiles(`Read ${prompt}`, 'C:/p')).toEqual({ inside: names, outside: false });
  });

  it('does not take ordinary words for names', () => {
    const p = 'Explain in ~20 lines, e.g. with 3.5 or v1.2.3 and/or Node.js 20, how 50% of the read / write calls end... Is it a TCP/IP fault? Say yes/no. In this file: a.ts';
    expect(namedFiles(p, 'C:/p')).toEqual({ inside: ['a.ts'], outside: false });
  });
});

describe('what is never sent', () => {
  it.each(['Read .env.local', 'Check the password rules in a.ts', 'Read MISTRAL_API_KEY use in a.ts', 'This is confidential: a.ts', 'Review certs/server.pem', 'Is the client secret in a.ts?', 'Read ~/.ssh/id_rsa', 'Compare .npmrc with a.ts', 'Read .aws/config', 'Read .git-credentials', 'Under NDA: a.ts', 'Internal use only: a.ts', `use ${'sk-'}${'a1'.repeat(12)}`])('a request such as %s', (p) => {
    expect(isConfidential(p)).toBe(true);
  });

  it('but an ordinary request is', () => {
    expect(isConfidential('Review how a.ts counts tokens and keys of the map. Is the secretary field of the agenda used?')).toBe(false);
  });

  it('a file that holds a key or is marked confidential, but not code that handles passwords', () => {
    expect(hasSecret(`-----BEGIN RSA ${'PRIVATE'} KEY-----`)).toBe(true);
    expect(hasSecret(`const k = "${'AKIA'}${'A1'.repeat(8)}"`)).toBe(true);
    expect(hasSecret(`token: ${'ghp_'}${'a1'.repeat(18)}`)).toBe(true);
    expect(hasSecret('CONFIDENTIAL\nOffer to the customer')).toBe(true);
    expect(hasSecret('function login(password: string) { return api_key; }')).toBe(false);
  });
});

describe('who would get the task', () => {
  it('reads the line of route_preview', () => {
    expect(readyLine('## r (review)\n  1. a/m  score 1.00  (fit)\n  may go to: DeepSeek; Mistral, which may train on prompts')).toEqual(['DeepSeek', 'Mistral, which may train on prompts']);
    expect(readyLine('## may go to: x\n  nobody can take it: a: disabled')).toEqual([]);
  });
});

describe('the question', () => {
  const base = { title: 'Review the cart', files: ['src/a.ts', 'src/b.ts'], names: ['DeepSeek', 'Groq'], used: 60 };
  it('names what leaves the computer, who gets it and what is left', () => {
    expect(question(base)).toBe('Let your other AI accounts do "Review the cart" instead of a Claude subagent? The request and 2 files (src/a.ts, src/b.ts) then leave this computer and go to DeepSeek or Groq. 40% of your Claude limit is left. Send it?');
  });
  it('is shorter without a figure and with one file, and counts files past the third', () => {
    expect(question({ ...base, files: ['src/a.ts'], names: ['DeepSeek'], used: undefined })).toContain('The request and the file src/a.ts then leave this computer and go to DeepSeek. Send it?');
    expect(question({ ...base, files: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'] })).toContain('5 files (a.ts, b.ts, c.ts and 2 more)');
  });
  it('says that an agent program can open more files', () => {
    expect(question({ ...base, names: ['DeepSeek', 'ChatGPT / Codex CLI'] })).toContain('go to DeepSeek or ChatGPT / Codex CLI. A CLI program can also open other files on this computer.');
  });
  it('says that nothing leaves when only a model on this computer can take it', () => {
    const q = question({ ...base, names: ['a model on this computer'] });
    expect(q).toContain('Nothing leaves this computer: a local model does it.');
    expect(q).not.toContain('go to');
    expect(question({ ...base, names: ['a model on this computer', 'DeepSeek'] })).toContain('then leave this computer and go to a model on this computer or DeepSeek.');
  });
  it('keeps to one line, whatever the title holds', () => {
    expect(question({ ...base, title: `Review\nthe "cart" ${'x'.repeat(200)}` })).toMatch(/^Let your other AI accounts do "Review the 'cart' x{1,80}…" instead[^\n]*$/);
  });
});
