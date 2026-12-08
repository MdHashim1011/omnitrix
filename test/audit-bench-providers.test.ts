import { describe, expect, it } from 'vitest';
import { BENCH_TASKS, type DraftBench } from '../src/bench-tasks.js';
import { score } from '../src/bench.js';
import { getProvider } from '../src/providers.js';
import type { Job } from '../src/types.js';

describe('benchmark scoring', () => {
  const draft = (id: string) => BENCH_TASKS.find((t) => t.id === id) as DraftBench;
  const review = BENCH_TASKS.find((t) => t.id === 'review-sql')!;
  const job = { id: 'jb', task: { title: 't', type: 'review', prompt: 'p' }, status: 'done', createdAt: 1, updatedAt: 2, attempts: [] } as unknown as Job;

  it('accepts the Node.js version written as v20', () => {
    const answer = (v: string) => `## Installation\n\nRequires Node.js ${v} or later.\n\n\`\`\`sh\nnpm install -g example-tool\n\`\`\`\n`;
    expect(draft('draft-readme').check(answer('v20'))).toBeUndefined();
    expect(draft('draft-readme').check(answer('20'))).toBeUndefined();
    expect(draft('draft-readme').check(answer('120'))).toBe('the Node.js version is not stated');
    expect(draft('draft-readme').check(answer('v2.0'))).toBe('the Node.js version is not stated');
  });

  it('checks a draft with Windows line endings, and quickly when the fence never closes', () => {
    const answer = '## Installation\r\n\r\nRequires Node.js 20 or later.\r\n\r\n```sh\r\nnpm install -g example-tool\r\n```\r\n';
    expect(draft('draft-readme').check(answer)).toBeUndefined();
    // a model's answer is untrusted: many line endings after an open fence must not make the check take long
    const started = Date.now();
    expect(draft('draft-readme').check('## Installation\r\nNode.js 20\r\n```sh\r\n' + '\r\n'.repeat(40))).toBe('no fenced code block with the install command');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('reads a function name in backticks or followed by the word function', () => {
    expect(score(review, job, '{"function": "`findUsersByName`", "line": 12, "problem": "SQL injection"}').status).toBe('pass');
    expect(score(review, job, '{"function": "findUsersByName function", "line": 12, "problem": "SQL injection"}').status).toBe('pass');
  });

  it('fails a review without a real line or a description', () => {
    const fail = { status: 'fail', reason: 'no line of the file, or no description of the problem' };
    expect(score(review, job, '{"function": "findUsersByName", "line": 0, "problem": "SQL injection"}')).toEqual(fail);
    expect(score(review, job, '{"function": "findUsersByName", "line": 100000, "problem": "SQL injection"}')).toEqual(fail);
    expect(score(review, job, '{"function": "findUsersByName", "line": 12, "problem": "  "}')).toEqual(fail);
  });
});

describe('providers that may train on prompts', () => {
  it('flags Antigravity, which carries the free Google sign-ins that left Gemini CLI', () => {
    expect(getProvider('antigravity')?.trainsOnData).toBe(true);
  });
});
