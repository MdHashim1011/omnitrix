import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A stand-in for Google's `agy`, which needs a Google sign-in. It reads its input and answers the way the official
 * documentation of the headless mode describes, and writes down how it was started. What it cannot show is how the
 * real program behaves; that takes a run on a real account.
 */
export interface FakeAgy {
  /** how each start was made: arguments, folders, the settings file it was given and the standard input */
  starts(): { args: string[]; home: string; cwd: string; settings?: any; stdin: string }[];
  remove(): void;
}

export const answer = (response: string, extra: object = {}) => [
  { event: 'init', conversation_id: 'c1', init: { cwd: '/w', tools: ['run_command', 'write_to_file'], permission_mode: 'request-review' } },
  { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 0, state: 'DONE', step_type: 'user_input' } },
  { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: response, usage: { input_tokens: 10302, output_tokens: 582, thinking_tokens: 551, cache_read_tokens: 8113, total_tokens: 10884 } } },
  { event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response, duration_seconds: 6.88, num_turns: 1, usage: { input_tokens: 10418, output_tokens: 589, thinking_tokens: 551, cache_read_tokens: 8113, total_tokens: 11007 }, ...extra } },
];

/** The error line that agy prints when a run fails. */
export const agyError = (short: string, code: number, status = 'RESOURCE_EXHAUSTED') => `AGY_ERROR: ${JSON.stringify({ short_error: short, status, error_code: code, code_kind: 'http', retryable: true })}\n`;

export const failed = (error: string) => [{ event: 'result', result: { conversation_id: 'c1', status: 'ERROR', response: '', error, duration_seconds: 1, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 } } }];

/** Puts a stand-in first on PATH. `usage` and `models` are what `agy usage --json` and `agy models` print. */
export function fakeAgy(run: { events?: object[]; stderr?: string; code?: number; usage?: string; usageHangs?: boolean; models?: string }): FakeAgy {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-agy-'));
  const script = path.join(bin, 'fake-agy.js');
  const log = path.join(bin, 'starts.jsonl');
  fs.writeFileSync(script, `const fs = require('fs');
const run = ${JSON.stringify(run)};
const args = process.argv.slice(2);
const at = args.indexOf('--settings');
const note = (stdin) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, home: process.env.HOME, cwd: process.cwd(), settings: at < 0 ? undefined : JSON.parse(fs.readFileSync(args[at + 1], 'utf8')), stdin }) + '\\n');
if (args[0] === 'usage' || args[0] === 'models') {
  note('');
  process.stdout.write((args[0] === 'usage' ? run.usage : run.models) || '');
  if (args[0] === 'usage' && run.usageHangs) setTimeout(() => {}, 60000);
  else process.exitCode = run.code || 0;
} else {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { stdin += d; });
  process.stdin.on('end', () => {
    note(stdin);
    for (const e of run.events || []) process.stdout.write(JSON.stringify(e) + '\\n');
    process.stderr.write(run.stderr || '');
    process.exitCode = run.code || 0;
  });
}
`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'agy.cmd'), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'agy'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  return {
    starts: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    remove: () => {
      process.env.PATH = oldPath;
      try {
        fs.rmSync(bin, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch {
        // still held open on Windows by a start in the background; it goes with the temporary folder of the test run
      }
    },
  };
}
