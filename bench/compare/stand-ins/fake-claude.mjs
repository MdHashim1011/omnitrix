// Stands in for the claude program in the tests: no account, no network, no tokens. It writes the session files that
// Claude Code writes, does the task from the published key, and in the omnitrix way really starts the omnitrix server
// and hands it a task. What each run does comes from a list in the JSON file named by FAKE_CLAUDE, one entry per start.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HERE, plant, TASKS } from '../tasks.mjs';
import { SEATS, VERIFY } from '../tasks/faults.mjs';
import { LARGE } from '../tasks/large.mjs';
import { project } from '../tasks/many-files/project.mjs';
import { CODE, MANUAL } from '../tasks/questions.mjs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('0.0.0 (stand-in)\n');
  process.exit(0);
}
const after = (flag) => args[args.indexOf(flag) + 1];
const id = after('--session-id');
const control = JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE, 'utf8'));
const calls = `${process.env.FAKE_CLAUDE}.calls`;
const n = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').length - 1 : 0;
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(calls, `${JSON.stringify({ args, prompt, cwd: process.cwd(), key: process.env.ANTHROPIC_API_KEY ?? null })}\n`);
const step = { ...control.all, ...control.steps?.[n] };

const task = Object.keys(TASKS).find((t) => prompt.startsWith(TASKS[t].prompt));
const omnitrix = args.includes('--mcp-config');
const subagents = !omnitrix && !args.includes('Task');

const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
const write = (file, line) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
};
let clock = Date.now();
let replies = 0;
const total = { inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0 };

/** One reply of the model, written over two lines that repeat its usage, as Claude Code does. */
function reply(file, usage, tool) {
  const message = { id: `msg_${id}_${replies++}`, role: 'assistant', model: 'claude-stand-in' };
  const u = { input_tokens: usage[0], cache_creation_input_tokens: usage[1], cache_read_input_tokens: usage[2], output_tokens: usage[3] };
  const base = { type: 'assistant', sessionId: id, timestamp: new Date(clock++).toISOString() };
  write(file, { ...base, message: { ...message, content: [{ type: 'text', text: 'working' }], usage: { ...u, output_tokens: Math.min(1, usage[3]) } } });
  write(file, { ...base, message: { ...message, content: tool ? [{ type: 'tool_use', id: `tu_${replies}`, name: tool, input: {} }] : [], usage: u } });
  total.inputTokens += usage[0];
  total.cacheCreationInputTokens += usage[1];
  total.cacheReadInputTokens += usage[2];
  total.outputTokens += usage[3];
}

/** Starts the omnitrix server from the given configuration, hands it one reading task and waits for the answer. */
async function delegate() {
  const { command, args: serverArgs, env } = JSON.parse(fs.readFileSync(after('--mcp-config'), 'utf8')).mcpServers.omnitrix;
  const server = spawn(command, serverArgs, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const waiting = new Map();
  let buffer = '';
  server.stdout.setEncoding('utf8').on('data', (d) => {
    buffer += d;
    for (let at; (at = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(at + 1)) {
      const m = JSON.parse(buffer.slice(0, at));
      waiting.get(m.id)?.(m);
    }
  });
  let next = 1;
  const send = (m) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const call = (method, params) => new Promise((resolve) => {
    waiting.set(next, resolve);
    send({ id: next++, method, params });
  });
  await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stand-in', version: '0' } });
  send({ method: 'notifications/initialized' });
  const file = fs.readdirSync(process.cwd(), { recursive: true }).map(String).find((f) => /\.(md|ts|mjs)$/.test(f) && !f.startsWith('.git'));
  const sent = await call('tools/call', { name: 'dispatch', arguments: { tasks: [{ title: 'Part', type: 'review', prompt: 'Read this.', files: [path.join(process.cwd(), file)] }] } });
  const job = /\bj[0-9a-z]{6,}\b/.exec(JSON.stringify(sent.result))?.[0];
  if (!job) throw new Error(`no job: ${JSON.stringify(sent)}`);
  const got = await call('tools/call', { name: 'get_results', arguments: { job_ids: [job], wait_seconds: 30 } });
  if (got.error || got.result?.isError) throw new Error(JSON.stringify(got));
  server.stdin.end();
  await new Promise((resolve) => server.on('close', resolve));
}

function work() {
  const answers = (list) => ({ answers: Object.fromEntries(list.map((q, i) => [i + 1, q[1]])) });
  const findings = (faults) => ({ findings: plant(faults).key.map(({ file, line }) => ({ file, line, problem: 'x' })) });
  const json = { 'read-manual': () => answers(MANUAL), 'read-code': () => answers(CODE), 'read-large': () => answers(LARGE.map((q) => [q.ask, q.answer])), 'review-seats': () => findings(SEATS), 'review-verify': () => findings(VERIFY) }[task];
  if (json) fs.writeFileSync('answer.json', JSON.stringify(json()));
  if (task === 'write-scheduler') fs.copyFileSync(path.join(HERE, 'tasks/scheduler/solution.mjs'), 'schedule.mjs');
  if (task === 'many-files') for (const [name, text] of Object.entries(project('new'))) fs.writeFileSync(name, text);
}

const main = path.join(folder, `${id}.jsonl`);
const end = (result, code) => {
  process.stdout.write(`${JSON.stringify({ type: 'result', session_id: id, modelUsage: { 'claude-stand-in': total }, ...result })}\n`);
  process.exitCode = code;
};
if (step.end === 'no-start') {
  process.stderr.write('unknown option\n');
  process.exitCode = 1;
} else if (step.end === 'signed-out') {
  write(main, { type: 'last-prompt', sessionId: id });
  end({ is_error: true, api_error: 'no_credential', result: 'Not logged in. Please run /login', modelUsage: {} }, 1);
} else {
  reply(main, step.usage ?? [10, 40_000, 0, 500]);
  if (step.end === 'limit') end({ is_error: true, api_error_status: 429, result: "You've hit your session limit" }, 1);
  else if (step.end === 'crash') process.exitCode = 3;
  else if (step.end === 'hang') setTimeout(() => {}, 60_000); // ends by itself, because the test kills only the program above it
  else {
    if (subagents) {
      reply(main, [10, 100, 40_000, 200], 'Task');
      reply(path.join(folder, id, 'subagents', 'agent-1.jsonl'), [10, 20_000, 0, 300], 'Read');
    }
    if (omnitrix && step.delegate !== false) {
      reply(main, [10, 100, 40_000, 200], 'mcp__omnitrix__dispatch');
      await delegate();
    }
    if (step.work !== false) work();
    reply(main, [10, 100, 40_000, 100]);
    end({ is_error: false, result: 'Done.' }, 0);
  }
}
