import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PAGE, recentJobs } from '../src/dashboard.js';
import { Engine } from '../src/engine.js';
import { OWNER } from '../src/owner.js';
import { files } from '../src/store.js';
import { account, tempHome, writeConfig } from './helpers.js';

// The dashboard said only "Running", while list_jobs already told a worker that prints from one that is silent.

/** One function of the page, by its braces. */
function cut(name: string): string {
  const start = PAGE.indexOf(`function ${name}(`);
  let depth = 0;
  for (let i = PAGE.indexOf('{', start); i < PAGE.length; i++) {
    if (PAGE[i] === '{') depth++;
    else if (PAGE[i] === '}' && --depth === 0) return PAGE.slice(start, i + 1);
  }
  throw new Error(`no ${name} in the page`);
}
const vars = [/^var esc=.*$/m, /^var fmt=.*$/m, /^var clock=.*$/m, /^var ago=.*$/m, /^var JOB=.*$/m].map((re) => PAGE.match(re)![0]);
const html = new Function(`${vars.join('\n')}\n${['jobHtml', 'workingHtml', 'sinceHtml', 'behindHtml', 'checkHtml'].map(cut).join('\n')}\nreturn function(j){return jobHtml(j,{})};`)() as (j: unknown) => string;
const clock = (t: number) => new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

const now = Date.now();
function shown(over: Record<string, unknown>): string {
  const id = 'jrunning1';
  fs.mkdirSync(files.jobs(), { recursive: true });
  fs.writeFileSync(path.join(files.jobs(), `${id}.json`), JSON.stringify({ id, task: { title: 't', type: 'writing', prompt: 'p' }, status: 'running', owner: OWNER, pid: process.pid, createdAt: now, updatedAt: now, attempts: [{ accountId: 'a', model: 'm', startedAt: now - 7 * 60_000 }], ...over }));
  return html(JSON.parse(JSON.stringify(recentJobs(new Engine())[0])));
}

beforeEach(() => {
  tempHome();
  writeConfig([account({ id: 'a' })]);
});

describe('a job on the dashboard', () => {
  it('says since when it runs and when it last printed something', () => {
    expect(shown({ lastOutputAt: now - 2 * 60_000 })).toContain(`Running since ${clock(now - 7 * 60_000)}, last output at ${clock(now - 2 * 60_000)}.`);
    expect(shown({})).toContain(`Running since ${clock(now - 7 * 60_000)}, no output yet (most workers print only at the end).`);
  });

  it('says nothing of the kind once it has ended, or before it has an attempt', () => {
    expect(shown({ status: 'done', lastOutputAt: now })).not.toContain('Running since');
    expect(shown({ attempts: [] })).not.toContain('Running since');
  });

  it('names the damaged parts of its record', () => {
    expect(shown({ status: 'done', verify: { files: 'a.txt' } })).toContain('Part of this job&#39;s record is damaged and was left out: verify.files (');
    expect(shown({ status: 'done', verify: { files: 'a.txt' } })).toContain('the changed files are not known');
    // a job that counts as failed because of it says so once, with the reason of its end
    expect(shown({ task: undefined }).split('damaged and was left out').length).toBe(2);
    // its file is left alone, so the page offers no button for it and says what to do
    expect(shown({ task: undefined })).toContain('Delete it to remove the job from this list.');
    expect(shown({ task: undefined })).not.toContain('data-hide');
    expect(shown({ status: 'failed' })).toContain('data-hide');
    const offered = new Function('d', `return ${PAGE.match(/getElementById\('clear-failed'\)\.hidden=!(.*?);$/m)![1]}`);
    expect(offered({ jobs: [{ status: 'failed', stays: true }] })).toBe(false);
    expect(offered({ jobs: [{ status: 'failed' }] })).toBe(true);
  });
});
