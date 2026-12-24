import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { advice, readsOnly, isReading, handle, contextSize, resultLines, tidy, IGNORED, STEPS, WINDOW_MS, SMALL_CONTEXT, LONG_FILE, LONG_OUTPUT } from '../hooks/nudge.mjs';
import { reminderKind } from '../src/overhead.js';
import { countNudges, formatOverhead, measureOverhead } from '../src/overhead.js';
import { addNudgeHook } from '../src/skill.js';

const NOW = 10 * WINDOW_MS;
const SESSION = 'test-session';
const READ = { session_id: SESSION, tool_name: 'Read' };
const LONG_READ = { ...READ, tool_response: { file: { numLines: LONG_FILE + 1 } } };
const hook = fileURLToPath(new URL('../hooks/nudge.mjs', import.meta.url));
const pluginHooks = JSON.parse(fs.readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8'));

let home: string;
let stateDir: string;
let config: string;
let nudges: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-nudge-test-'));
  stateDir = path.join(home, 'state');
  config = path.join(home, 'config.json');
  nudges = path.join(home, 'nudges.jsonl');
  vi.stubEnv('OMNITRIX_HOME', home);
  vi.stubEnv('OMNITRIX_NUDGE', undefined);
  fs.writeFileSync(config, JSON.stringify({ accounts: [{ id: 'a', enabled: true }] }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function step(input: Parameters<typeof handle>[0] = READ, now = NOW) {
  return handle(input, { stateDir, now });
}

function quietSteps(count: number, input = READ, now = NOW) {
  for (let i = 0; i < count; i++) expect(step(input, now)).toBeUndefined();
}

function loggedNudges() {
  return fs.readFileSync(nudges, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

function writeJsonl(file: string, rows: unknown[]) {
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function assistant(id: string, content: object[], usage?: Record<string, number>) {
  return {
    type: 'assistant',
    sessionId: SESSION,
    timestamp: new Date(NOW).toISOString(),
    message: { id, role: 'assistant', content, usage },
  };
}

it('classifies read-only shell commands', () => {
  const reading = [
    'sed -n 1,5p a',
    "grep 'a > b' file",
    'cat file </dev/null | head',
    'git log',
    'git show HEAD',
    'git diff',
    'git status',
    'ls 2>/dev/null',
    'cd "dir with spaces" && cat x',
    'VAR=value ls',
    'Get-Content a | Select-Object -First 1',
    'git -C repo log --oneline',
    'git branch -a',
    'git remote -v',
    'sort a | uniq -c',
    'find . -name "*.ts"',
    'cat a 2>&1 | head',
  ];
  const working = [
    'sed -i s/a/b/ a',
    'sed --in-place s/a/b/ a',
    'git commit',
    'git push',
    'cat a > b',
    'cat a >> b',
    'echo "$(rm x)"',
    'echo `ls`',
    'node script',
    'npm test',
    'ls\ncat a',
    '',
    42,
    'cat ' + 'a'.repeat(3997),
    // found by review: each of these writes, deletes or runs something
    'sort -o out.txt a',
    'uniq a out.txt',
    'find . -name x -delete',
    'find . -exec touch m {} +',
    "sed -n 'w out.txt' a",
    'git branch -D old',
    'git branch topic',
    'git remote add mirror .',
    'git diff --output=x.patch',
    'cat <(date)',
    'echo x & date',
    `echo "'$(date)'"`,
    'cat <<< x',
    './cat a',
    'Get-Content (Set-Content x y -PassThru)',
  ];
  for (const command of reading) expect(readsOnly(command), command).toBe(true);
  for (const command of working) expect(readsOnly(command), String(command)).toBe(false);
});

it('classifies reading tools and checks commands for both shells', () => {
  for (const tool of ['Read', 'Grep', 'Glob']) {
    for (const input of [undefined, null, {}, { command: 'npm test' }]) {
      expect(isReading(tool, input), tool).toBe(true);
    }
  }
  for (const tool of ['Bash', 'PowerShell']) {
    expect(isReading(tool, { command: 'cat a' }), tool).toBe(true);
    expect(isReading(tool, { command: 'npm test' }), tool).toBe(false);
  }
  expect(isReading('Edit', { command: 'cat a' })).toBe(false);
});

it('reminds after six reads and can remind again in the next window', () => {
  quietSteps(STEPS - 1);
  const reminder = step();
  expect(reminder?.hookSpecificOutput.hookEventName).toBe('PostToolUse');
  expect(reminder?.hookSpecificOutput.additionalContext).toContain('6 reading steps');
  expect(loggedNudges()).toEqual([{ at: NOW, kind: 'steps' }]);
  expect(step()).toBeUndefined();

  const nextWindow = NOW + WINDOW_MS;
  expect(step({ ...READ, tool_name: 'Edit' }, nextWindow)).toBeUndefined();
  quietSteps(STEPS - 1, READ, nextWindow);
  expect(step(READ, nextWindow)?.hookSpecificOutput.additionalContext).toContain('6 reading steps');
  expect(loggedNudges()).toEqual([{ at: NOW, kind: 'steps' }, { at: nextWindow, kind: 'steps' }]);
});

// In 45 days of real use Claude started 258 subagents of its own against 73 dispatches, and they took about 9% of its
// work, while reminders about reading were followed 5 times out of 115.
it('reminds after a subagent whose work the pool could have done', () => {
  const agent = { ...READ, tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'Review a.ts' } };
  const said = step(agent)?.hookSpecificOutput.additionalContext;
  expect(said).toMatch(/^omnitrix: that subagent runs on your own Claude limit/);
  expect(said).toContain('wait true');
  // the overhead report counts it under its own name
  expect(reminderKind(said!)).toBe('agent');
  expect(loggedNudges()).toEqual([{ at: NOW, kind: 'agent' }]);
  // one line per window, whatever it is about
  expect(step(LONG_READ)).toBeUndefined();
  // no kind named is the general one, and the project's own reviewers only read as well
  expect(step({ ...agent, session_id: 'b', tool_input: { prompt: 'p' } })).toBeDefined();
  expect(step({ ...agent, session_id: 'c', tool_input: { subagent_type: 'security-boundary-auditor' } })).toBeDefined();
  expect(step({ ...agent, session_id: 'd', tool_name: 'Task' })).toBeDefined();
});

it('stays silent after a subagent that needs this conversation, Claude itself or the web', () => {
  for (const subagent_type of ['fork', 'claude-code-guide', 'statusline-setup', 'web-fetch']) {
    expect(step({ ...READ, session_id: subagent_type, tool_name: 'Agent', tool_input: { subagent_type } }), subagent_type).toBeUndefined();
  }
});

// A subagent has the session id of the conversation that started it, and often no omnitrix tool of its own.
it('neither speaks nor counts inside a subagent', () => {
  for (let i = 0; i < 3; i++) expect(step({ ...LONG_READ, agent_id: 'a1' }, NOW + i * WINDOW_MS)).toBeUndefined();
  for (let i = 0; i < STEPS - 1; i++) step({ ...READ, agent_id: 'a1', tool_use_id: `sub${i}` }, NOW);
  expect(step(READ, NOW)).toBeUndefined();
  expect(step(LONG_READ, NOW)).toBeDefined();
});

it('gives up in a session that passed over its reminders, until Claude uses omnitrix again', () => {
  expect(IGNORED).toBe(2);
  for (let i = 0; i < IGNORED; i++) expect(step(LONG_READ, NOW + i * WINDOW_MS), String(i)).toBeDefined();
  expect(step(LONG_READ, NOW + 5 * WINDOW_MS)).toBeUndefined();
  // steps are not saved any more either, or a long session would read an ever longer file after every step
  for (let i = 0; i < 3; i++) step({ ...READ, tool_use_id: `quiet${i}` }, NOW + 5 * WINDOW_MS);
  expect(fs.readdirSync(stateDir).filter((f) => f.endsWith('.steps'))).toEqual([]);
  // another session is not affected
  expect(step({ ...LONG_READ, session_id: 'other' }, NOW + 5 * WINDOW_MS)).toBeDefined();
  expect(step({ ...READ, tool_name: 'mcp__omnitrix__dispatch' }, NOW + 6 * WINDOW_MS)).toBeUndefined();
  expect(step(LONG_READ, NOW + 7 * WINDOW_MS)).toBeDefined();
});

it('counts a tool call once when two installed copies of the hook both see it', () => {
  for (let i = 1; i < STEPS; i++) {
    const input = { ...READ, tool_use_id: `toolu_${i}` };
    expect(step(input)).toBeUndefined();
    expect(step(input)).toBeUndefined();
  }
  expect(step({ ...READ, tool_use_id: `toolu_${STEPS}` })?.hookSpecificOutput.additionalContext).toContain('6 reading steps');
});

it('names the last three files of the run, ready to pass as "files", and says to carry on when editing them', () => {
  const read = (input: object) => step({ ...READ, ...input });
  expect(read({ tool_input: { file_path: '/r/a.ts' } })).toBeUndefined();
  expect(read({ tool_input: { file_path: '/r/b.ts' } })).toBeUndefined();
  // a search names the folder it searched; a file read again counts once, at its latest read
  expect(read({ tool_name: 'Grep', tool_input: { pattern: 'x', path: '/r/src' } })).toBeUndefined();
  expect(read({ tool_input: { file_path: '/r/b.ts' } })).toBeUndefined();
  expect(read({ tool_input: { file_path: '/r/c.ts' } })).toBeUndefined();
  // a search with no folder names nothing; of four files, the newest three are named
  const text = read({ tool_name: 'Glob', tool_input: { pattern: '*.ts' } })?.hookSpecificOutput.additionalContext;
  expect(text).toContain('6 reading steps');
  expect(text).toContain('"files": ["/r/src","/r/b.ts","/r/c.ts"]');
  expect(text).toMatch(/If you are reading these to edit them, carry on\./);
  expect(text).not.toContain('*.ts');
});

it('names no file that could break the state file or the reminder', () => {
  // a path with line breaks would add fake steps to the run if it were written as it is
  const forged = `/r/x\n${Array.from({ length: STEPS }, (_, i) => `fake-${i}\t/r/fake`).join('\n')}`;
  expect(step({ ...READ, tool_input: { file_path: forged } })).toBeUndefined();
  expect(step({ ...READ, tool_input: { file_path: `/r/${'a'.repeat(300)}` } })).toBeUndefined();
  expect(step({ ...READ, tool_input: { file_path: '/r/tab\there' } })).toBeUndefined();
  expect(step({ ...READ, tool_input: { file_path: 42 } })).toBeUndefined();
  // a right-to-left mark would show this name as ending in .txt
  expect(step({ ...READ, tool_input: { file_path: '/r/bidi‮txt.ts' } })).toBeUndefined();
  const text = step()?.hookSpecificOutput.additionalContext;
  expect(text).toContain('6 reading steps');
  expect(text).not.toMatch(/fake|aaaa|tab|42|bidi/);
  // with no file to name, it still says what to do
  expect(text).toContain('dispatch the rest as one long_context task with the paths in "files"');
});

it('ends a run at any step that does not read, such as a web search', () => {
  quietSteps(STEPS - 1);
  expect(step({ ...READ, tool_name: 'WebSearch' })).toBeUndefined();
  quietSteps(STEPS - 1);
  expect(step()).toBeDefined();
});

it('counts lines and listed files the way Claude sees them', () => {
  expect(resultLines('Bash', { stdout: 'x\n'.repeat(LONG_OUTPUT) })).toBe(LONG_OUTPUT);
  expect(resultLines('Glob', { filenames: Array.from({ length: 7 }, (_, i) => `f${i}`) })).toBe(7);
  expect(resultLines('Grep', { mode: 'files_with_matches', numLines: 0, filenames: ['a', 'b'] })).toBe(2);
});

it('starts the count again after a reminder, so the next window does not speak at its first step', () => {
  quietSteps(STEPS - 1);
  expect(step()).toBeDefined();
  const nextWindow = NOW + WINDOW_MS;
  quietSteps(STEPS - 1, READ, nextWindow);
  expect(step(READ, nextWindow)?.hookSpecificOutput.additionalContext).toContain('6 reading steps');
});

it('resets the reading run after edits, work commands, and both forms of dispatch', () => {
  const resets = [
    { tool_name: 'Edit' },
    { tool_name: 'Write' },
    { tool_name: 'Bash', tool_input: { command: 'npm test' } },
    { tool_name: 'mcp__omnitrix__dispatch' },
    { tool_name: 'mcp__plugin_omnitrix_omnitrix__dispatch' },
  ];
  for (const reset of resets) {
    const read = { ...READ, session_id: reset.tool_name };
    quietSteps(STEPS - 1, read);
    expect(step({ ...read, ...reset }), reset.tool_name).toBeUndefined();
    quietSteps(STEPS - 1, read);
    const bash = { ...read, tool_name: 'Bash', tool_input: { command: 'sed -n 1,5p a' } };
    expect(step(bash)?.hookSpecificOutput.additionalContext, reset.tool_name).toContain('6 reading steps');
  }
});

it('stays silent when disabled, without enabled accounts, or on missing or unsupported tool data', () => {
  vi.stubEnv('OMNITRIX_NUDGE', 'off');
  expect(step(LONG_READ)).toBeUndefined();
  vi.stubEnv('OMNITRIX_NUDGE', undefined);

  expect(step({ tool_name: 'Read', tool_response: LONG_READ.tool_response })).toBeUndefined();
  expect(step({ session_id: SESSION, tool_response: LONG_READ.tool_response })).toBeUndefined();
  const stdout = Array(LONG_OUTPUT + 1).fill('line').join('\n');
  expect(step({ ...READ, tool_name: 'WebFetch', tool_response: { stdout } })).toBeUndefined();

  fs.unlinkSync(config);
  expect(step(LONG_READ)).toBeUndefined();
  fs.writeFileSync(config, JSON.stringify({ accounts: [{ id: 'a', enabled: false }, { id: 'b', enabled: false }] }));
  expect(step(LONG_READ)).toBeUndefined();
  expect(fs.existsSync(nudges)).toBe(false);
});

it('reminds on the first result strictly above the file or shell output limit', () => {
  expect(step({ ...READ, tool_response: { file: { numLines: LONG_FILE } } })).toBeUndefined();
  expect(step({ ...LONG_READ, session_id: 'long-file' })?.hookSpecificOutput.additionalContext)
    .toContain(`you read ${LONG_FILE + 1} lines`);

  const bash = { session_id: 'shell', tool_name: 'Bash', tool_input: { command: 'npm test' } };
  const stdout = Array(LONG_OUTPUT).fill('line').join('\n');
  expect(step({ ...bash, tool_response: { stdout } })).toBeUndefined();
  expect(step({ ...bash, session_id: 'long-shell', tool_response: { stdout: stdout + '\nline' } })
    ?.hookSpecificOutput.additionalContext).toContain(`result was ${LONG_OUTPUT + 1} lines`);
  expect(loggedNudges()).toEqual([{ at: NOW, kind: 'file' }, { at: NOW, kind: 'output' }]);
});

it('treats a shell command that only reads files like reading a file, and a long search as output', () => {
  // in the first week, five of six output reminders came after cat or sed -n of source files and notes
  const lines = (n: number) => ({ stdout: Array(n).fill('line').join('\n') });
  for (const [tool, command] of [['Bash', 'sed -n 1,600p src/a.ts'], ['PowerShell', 'Get-Content a.ts']] as const) {
    const shell = { session_id: `read-${tool}`, tool_name: tool, tool_input: { command } };
    expect(step({ ...shell, tool_response: lines(LONG_FILE) }), tool).toBeUndefined();
    const text = step({ ...shell, session_id: `long-${tool}`, tool_response: lines(LONG_FILE + 1) })?.hookSpecificOutput.additionalContext;
    expect(text, tool).toContain(`you read ${LONG_FILE + 1} lines of files yourself`);
    expect(text, tool).not.toMatch(/logs|test output/);
  }
  // a search still counts as output above the shorter limit
  const grep = { session_id: 'grep', tool_name: 'Grep', tool_response: { numLines: LONG_OUTPUT + 1 } };
  expect(step(grep)?.hookSpecificOutput.additionalContext).toContain(`result was ${LONG_OUTPUT + 1} lines`);
  expect(loggedNudges().map((n) => n.kind)).toEqual(['file', 'file', 'output']);
});

it('uses the newest transcript usage and suppresses reading-run advice for small contexts', () => {
  const transcript = path.join(home, 'session.jsonl');
  const otherExtension = path.join(home, 'session.json');
  const older = assistant('old', [], { input_tokens: SMALL_CONTEXT - 1 });

  writeJsonl(otherExtension, [older]);
  expect(contextSize(otherExtension)).toBeUndefined();
  expect(contextSize(transcript)).toBeUndefined();
  writeJsonl(transcript, [assistant('no-usage', [])]);
  expect(contextSize(transcript)).toBeUndefined();

  const read = { ...READ, transcript_path: transcript };
  writeJsonl(transcript, [older]);
  expect(contextSize(transcript)).toBe(SMALL_CONTEXT - 1);
  quietSteps(STEPS, read);

  const newest = assistant('new', [], {
    input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 120_000,
  });
  writeJsonl(transcript, [older, newest]);
  expect(contextSize(transcript)).toBe(120_030);
  const large = { ...read, session_id: 'large-context' };
  quietSteps(STEPS - 1, large);
  expect(step(large)?.hookSpecificOutput.additionalContext).toContain('about 120k tokens');
});

it('allows only one threshold-reaching call to claim the same session window', () => {
  // the state file is named by a hash of the session id
  const stepsFile = path.join(stateDir, `${createHash('sha256').update(SESSION).digest('hex').slice(0, 32)}.steps`);
  expect(advice({ tool: 'Read', lines: resultLines('Read', undefined), steps: STEPS })?.kind).toBe('steps');

  quietSteps(STEPS - 1);
  expect(step()?.hookSpecificOutput.additionalContext).toContain('6 reading steps');
  // Recreate the count the second caller could have seen before the first removed it.
  fs.writeFileSync(stepsFile, ['a', 'b', 'c', 'd', 'e'].join('\n') + '\n');
  expect(step()).toBeUndefined();
  expect(loggedNudges()).toEqual([{ at: NOW, kind: 'steps' }]);
});

it('runs the hook script with valid and invalid JSON on stdin', () => {
  const env = { ...process.env, OMNITRIX_HOME: home, TMPDIR: home, TEMP: home, TMP: home };
  const valid = spawnSync(process.execPath, [hook], { env, input: JSON.stringify(LONG_READ), encoding: 'utf8' });
  expect(valid.status).toBe(0);
  if (valid.stdout) expect(JSON.parse(valid.stdout)).toHaveProperty('hookSpecificOutput.hookEventName', 'PostToolUse');

  const invalid = spawnSync(process.execPath, [hook], { env, input: 'not JSON', encoding: 'utf8' });
  expect(invalid.status).toBe(0);
  expect(invalid.stdout).toBe('');
});

it('adds or replaces the npm hook while preserving other hooks and settings', () => {
  const node = 'C:/Program Files/nodejs/node.exe';
  const first = 'C:/old/node_modules/omnitrix/hooks/nudge.mjs';
  const next = 'C:/new/node_modules/omnitrix/hooks/nudge.mjs';
  const matcher = pluginHooks.hooks.PostToolUse[0].matcher;
  // exec form: no shell has to parse the quoted paths
  expect(addNudgeHook({}, node, first).hooks.PostToolUse).toEqual([{ matcher, hooks: [{ type: 'command', command: node, args: ['-e', expect.any(String), first], timeout: 10 }] }]);

  const post = { matcher: 'WebFetch', hooks: [{ type: 'command', command: 'node record-fetch.mjs' }] };
  // someone else's script of the same name, and an omnitrix entry in the older shell form that is replaced
  const theirs = { matcher: 'Write', hooks: [{ type: 'command', command: 'node "/opt/team/nudge.mjs" --project omnitrix' }] };
  const legacy = { matcher: 'Read', hooks: [{ type: 'command', command: `"${node}" "${String.raw`C:\old\omnitrix\hooks\nudge.mjs`}"` }, { type: 'command', command: 'node keep.mjs' }] };
  const pre = { matcher: 'Edit', hooks: [{ type: 'command', command: 'node check-edit.mjs' }] };
  const statusLine = { type: 'command', command: 'node status.mjs' };
  const settings = { statusLine, hooks: { PostToolUse: [post, theirs, legacy], PreToolUse: [pre] } };
  const updated = addNudgeHook(addNudgeHook(settings, node, first), node, next);
  expect(updated.statusLine).toEqual(statusLine);
  expect(updated.hooks.PreToolUse).toEqual([pre]);
  expect(updated.hooks.PostToolUse).toEqual([
    post,
    theirs,
    { matcher: 'Read', hooks: [{ type: 'command', command: 'node keep.mjs' }] },
    { matcher, hooks: [{ type: 'command', command: node, args: ['-e', expect.any(String), next], timeout: 10 }] },
  ]);
});

it('registers the plugin hook and includes it in the npm package', () => {
  expect(pluginHooks.hooks.PostToolUse[0].hooks[0].command).toContain('${CLAUDE_PLUGIN_ROOT}/hooks/nudge.mjs');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(pkg.files).toContain('hooks');
});

it('counts whole reading-only requests and reports their share of requests and input tokens', async () => {
  const projects = path.join(home, 'projects');
  const project = path.join(projects, 'project');
  fs.mkdirSync(project, { recursive: true });
  const reply = (id: string, block: object) => assistant(id, [block], { input_tokens: 1000 });
  const tool = (id: string, name: string, input = {}) => ({ type: 'tool_use', id, name, input });
  writeJsonl(path.join(project, 'session.jsonl'), [
    reply('m1', tool('t1', 'Read', { file_path: 'a' })),
    reply('m2', tool('t2', 'Bash', { command: 'sed -n 1,5p a' })),
    reply('m3', tool('t3', 'Edit')),
    reply('m4', tool('t4', 'Read', { file_path: 'a' })),
    reply('m4', tool('t5', 'Edit')),
    reply('m5', { type: 'text', text: 'Done' }),
  ]);

  const overhead = await measureOverhead(projects, NOW - 1);
  expect(overhead.all).toMatchObject({ requests: 5, readingRequests: 2, readingInputTokens: 2000 });
  expect(formatOverhead(overhead, undefined, 30))
    .toContain('2 requests (40%) only read files or searched the project');
});

it('counts nudges on and after the cutoff and skips malformed lines', () => {
  expect(countNudges(nudges, NOW)).toBe(0);
  writeJsonl(nudges, [
    { at: NOW - 1, kind: 'steps' },
    { at: NOW, kind: 'file' },
    { at: NOW + 1, kind: 'output' },
    { at: String(NOW), kind: 'steps' },
  ]);
  fs.appendFileSync(nudges, 'not JSON\n');
  expect(countNudges(nudges, NOW)).toBe(2);
});

it('reads a config file that starts with a byte order mark, as Windows PowerShell writes it', () => {
  fs.writeFileSync(config, '\uFEFF' + JSON.stringify({ accounts: [{ id: 'a', enabled: true }] }));
  expect(step(LONG_READ)).toBeDefined();
});
