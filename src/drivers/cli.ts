import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COPILOT_TASK_CREDITS, getProvider } from '../providers.js';
import { askCopilotAccount, COPILOT_ACCOUNT_FILE, hiddenWithGh, notOwnAccount, pathWithoutGh, savedAccount, withoutCopilotSettings, type CopilotStatus } from '../copilot.js';
import { stoppedAtLimit } from './anthropic.js';
import { tokenCount } from './http.js';
import { cmdProgram, GIT_LOCATION, pathMatches, systemProgram } from '../programs.js';
import { readSignInFile } from '../sign-in-files.js';
import { keepSignIn, lookForSignIns, tokensIn } from '../sign-in-values.js';
import { files, inside, loadConfig, redact, resolveKey } from '../store.js';
import type { AccountQuota } from '../quota.js';
import { loadTeam } from '../team.js';
import { DriverError, type Account, type AccountHealth, type DriverRequest, type DriverResult, type Effort, type ErrorKind, type WorkerStep } from '../types.js';
import { contained, couldNotStart } from '../contain.js';
import { codexFolder, existingSignInBlocked, inTheWay, settingsInTheWay, userCodexFolder } from '../existing-signin.js';
import { withoutUserSkills } from '../home-skills.js';

/**
 * Agent CLIs (Codex, Claude Code, Gemini, Qwen, Antigravity, Copilot, OpenCode).
 * Each account gets its own config folder, so several accounts of the same tool never mix.
 * The prompt always goes in through stdin, never on the command line.
 */
export interface CliTool {
  id: string;
  command: string;
  /** env var that points the tool at a config folder; "HOME" means override the home folder */
  profileEnv: string;
  /** what the tool needs in a file for one run, written next to outFile (see settingsFile) and deleted with it */
  settings?(run: { edit: boolean; cwd: string }): object;
  /** args for a run; edit=true when the task may change files, existing=the user's own folder when the task uses their sign-in */
  args(opts: { model?: string; edit: boolean; cwd: string; outFile: string; effort?: Effort; off?: string[]; advisor?: string; web?: boolean; existing?: string; shell?: boolean }): string[];
  /** the prompt as the tool reads it from standard input, when that is not the plain text */
  input?(prompt: string): string;
  /** what the tool's own error text means, where the general rules (classifyCliError) would read it wrongly */
  classify?(text: string): { kind: ErrorKind; retryAfterMs?: number } | undefined;
  /**
   * `failure` is a failure the tool reported even though it also wrote an answer; it explains a bad exit. `cut` is set
   * by the tools that say why the model stopped, Claude Code, OpenCode and Copilot; Codex and Gemini CLI do not say it.
   * `quota` is what the plan has left, for a tool that reports it with its answers.
   */
  parse(stdout: string, outFile: string): { text: string; inputTokens: number; outputTokens: number; costUsd?: number; error?: string; failure?: string; cut?: boolean; quota?: AccountQuota };
  /** how many commands of the worker were refused, when not one ran; for a tool that says so */
  refused?(stdout: string, stderr: string): number | undefined;
  loginArgs: string[];
  /** how to get the program, as the end of "to install it, ..." */
  install: string;
  /** the file in the profile folder that a sign-in leaves; only its name is looked for here (tokenFile is the one that is read) */
  loginFile?: string;
  /** the file in the profile folder that holds the tokens; a tool that keeps them in the system's own store has none */
  tokenFile?: string;
  /** a file in the profile folder that may hold a token; a Claude worker may not read it, and omnitrix does not either */
  privateFile?: string;
  /** extra env for a run */
  env?(account: Account): Record<string, string | undefined>;
  /** prepare a fresh profile folder */
  initProfile?(dir: string): void;
  /** what an event that the tool prints while it works says it does; undefined for one that is not known */
  step?(event: any): WorkerStep | undefined;
  /** the tool reports at once that it started (Codex with --json), so a long silence at the start means it hangs */
  reportsStart?: boolean;
}

/**
 * A task as a tool reads it when it takes some first characters for commands of its own ("/logout", Copilot's "&",
 * which hands the task to GitHub's cloud agent, and "!").
 */
const plainStart = (prompt: string) => (/^\s*[/&!]/.test(prompt) ? `Task: ${prompt}` : prompt);

// a model name may not start with "-", where a tool would read it as an option
const SAFE_ARG = /^[\w.:@\/=,+][\w.:@\/=,+\-]*$/;

/** Text from a tool's JSON, where anything may stand in place of text; an object there would throw when joined. */
function textOf(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * The file Codex wrote its answer to, or undefined when it is not a plain file. A pipe there would block
 * omnitrix for good, and a link would hand another file to Claude as the answer. A file larger than the output
 * omnitrix keeps is not read either; the answer in the output is used then.
 */
function readAnswerFile(file: string): string | undefined {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    return stat.isFile() && stat.size <= MAX_OUTPUT ? fs.readFileSync(fd, 'utf8') : undefined;
  } finally {
    fs.closeSync(fd);
  }
}
/** A Claude model alias or id for --advisor; it may not start with "-", where it would read as an option */
export const ADVISOR_NAME = /^[A-Za-z0-9][\w.:-]{0,79}$/;

function lines(stdout: string): any[] {
  const out: any[] = [];
  // a bare carriage return ends a progress line too, and an event may follow it
  for (const line of stdout.split(/\r\n|\r|\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      /* not JSON */
    }
  }
  return out;
}

function lastJson(stdout: string): any {
  const all = lines(stdout);
  if (all.length) return all[all.length - 1];
  const start = stdout.indexOf('{');
  if (start >= 0) {
    try {
      return JSON.parse(stdout.slice(start));
    } catch {
      /* fall through */
    }
  }
  return undefined;
}

/**
 * The models that the Codex login of this account may use, newest first, as Codex lists them in its model
 * picker. Codex saves the list in models_cache.json in its home folder after it has run once; models it
 * hides from the picker are left out. Without that file the list is empty.
 */
export function codexModels(account: Account): string[] {
  const folder = codexFolder(account);
  if (!folder) return [];
  let cache: unknown;
  try {
    cache = JSON.parse(fs.readFileSync(path.join(folder, 'models_cache.json'), 'utf8'));
  } catch {
    return [];
  }
  const list = (cache as { models?: unknown })?.models;
  if (!Array.isArray(list)) return [];
  return list
    .filter((m): m is { slug: string; visibility?: unknown; priority?: unknown } => !!m && typeof m.slug === 'string' && /^[\w.:-]{1,80}$/.test(m.slug) && m.visibility === 'list')
    .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0))
    .map((m) => m.slug);
}

// a Codex without this store setting would look for the sign-in where the settings it now skips say
const FILE_STORE = ['-c', 'cli_auth_credentials_store=file'];
/** Start Codex in the user's own folder without their settings, MCP servers, rules, plugins, memories and own agents (the texts in its agents folder). A Codex too old for a flag refuses to run. */
const EXISTING_SIGN_IN_ARGS = ['--ignore-user-config', '--ignore-rules', ...FILE_STORE, '-c', 'features.memories=false', '-c', 'features.plugins=false', '-c', 'features.multi_agent=false'];
/** The same for `codex app-server`, which has no switch to leave the user's settings out: it reads the limits of the sign-in that tasks use. */
export const EXISTING_SIGN_IN_SERVER_ARGS = EXISTING_SIGN_IN_ARGS.slice(2);

const settingsFile = (outFile: string) => outFile.replace(/(\.\w+)?$/, '.settings.json');

/** The instruction files that Claude Code would find above a folder, as the patterns of its claudeMdExcludes. */
export function instructionsAbove(cwd: string): string[] {
  const above = new Set<string>();
  // it may know the folder by its real name, such as /private/tmp for /tmp
  for (const from of [path.resolve(cwd), fs.realpathSync(cwd)]) {
    for (let dir = path.dirname(from), last = from; dir !== last; last = dir, dir = path.dirname(dir)) above.add(dir);
  }
  return [...above].flatMap((dir) => {
    // "?" stands for any one character, so a sign that means something in a pattern is no trouble
    const base = dir.replace(/\\/g, '/').replace(/\/$/, '').replace(/[^\p{L}\p{N}\p{M}/:._ -]/gu, (c) => '?'.repeat(c.length));
    return ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/**'].map((name) => `${base}/${name}`);
  });
}

/**
 * OpenCode looks for settings, instructions and skills in the folders above its own too. For a task without a repository
 * that went up to the user's home folder: their AGENTS.md and skills reached the worker, and the MCP servers in their
 * opencode.json were started (seen with 1.19.6). In a git repository 1.19.6 stops at its top; the source of 2.6.7 goes on.
 * The switch also leaves out the instructions of the repository, so those are named in the settings of the run.
 */
export function openCodeAlone(repo: string | undefined, content?: string): Record<string, string> {
  const alone = { OPENCODE_DISABLE_PROJECT_CONFIG: '1' };
  // its skills need a switch of their own in 1.19.6, but there those of a repository are found without looking higher
  if (!repo) return { ...alone, OPENCODE_DISABLE_EXTERNAL_SKILLS: '1' };
  const own = ['AGENTS.md', 'CLAUDE.md'].map((name) => path.join(repo, name)).find((file) => fs.existsSync(file));
  if (!own) return alone;
  return { ...alone, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...(content ? JSON.parse(content) : {}), instructions: [own.replace(/\\/g, '/')] }) };
}

// The last rule that fits counts. The tools after "*" are named so that no other settings file can add a rule for them
// behind it. .env files cannot be read, as in OpenCode's own rules. Its search still shows lines of them (seen with
// 1.19.6): a rule for grep is compared with the words that are searched, not with the file.
const OPENCODE_READS = {
  '*': 'deny', edit: 'deny', bash: 'deny', task: 'deny', skill: 'deny', webfetch: 'deny', websearch: 'deny', codesearch: 'deny', external_directory: 'deny',
  read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny', '*.env.example': 'allow' }, grep: 'allow', glob: 'allow', list: 'allow',
};
/**
 * The settings of an OpenCode run that may only read: no change to a file, command, web page, sub-agent or MCP tool, and
 * nothing outside the folder. They are an agent of their own, because OpenCode puts the rules of an agent after those of
 * the user, so permissions that the user saved for the agent "build" do not count here.
 */
export const OPENCODE_READ_ONLY = {
  default_agent: 'omnitrix-read-only',
  agent: { 'omnitrix-read-only': { mode: 'primary', permission: OPENCODE_READS } },
};

/**
 * The programs look for instructions, skills and the state of git up to the nearest folder with a .git, and Qwen Code up
 * to the root of the disk when there is none. For a task without a repository that led to the user's home folder: always
 * with Qwen Code (source of 0.31.1), and with Codex 0.167.1 and Claude Code 2.1.322 when that folder is in git (seen).
 * An empty .git in the folder of the task ends the search there; a working copy has one of its own.
 *
 * Gemini CLI and Qwen Code also take the first .env on the way up, whatever git says (source of 0.74.1 and 0.31.1). For a
 * working copy an empty one goes into the folder that holds all copies, so it is never part of the repository.
 *
 * The .env of the repository itself could name another address for the API, which then received the key of the account,
 * and replace the system prompt (both seen with 0.74.1 and 0.31.1). One in the program's own folder comes before it.
 * createWorktree and createScratch have removed that folder, and what is in it is never committed.
 *
 * Returns what the program needs to run there: Gemini CLI refuses a folder that it was not told to trust.
 */
function stopLookingAbove(tool: string, cwd: string, temp: boolean): Record<string, string> {
  if (temp) fs.mkdirSync(path.join(cwd, '.git'));
  if (tool !== 'gemini' && tool !== 'qwen') return {};
  const above = path.dirname(path.resolve(cwd));
  // the settings of any other folder are still in it, so it is not to be trusted
  if (!temp && above !== path.resolve(files.worktrees())) return {};
  const own = path.join(cwd, `.${tool}`);
  fs.mkdirSync(own, { recursive: true });
  for (const dir of [temp ? cwd : above, own]) fs.closeSync(fs.openSync(path.join(dir, '.env'), 'a'));
  // a variable and not --skip-trust, which older versions refuse as unknown
  return tool === 'gemini' ? { GEMINI_CLI_TRUST_WORKSPACE: 'true' } : {};
}

export const CLI_TOOLS: Record<string, CliTool> = {
  codex: {
    id: 'codex',
    install: 'run "npm install -g @openai/codex"',
    reportsStart: true,
    command: 'codex',
    profileEnv: 'CODEX_HOME',
    args: ({ model, edit, cwd, outFile, effort, off, web, existing, shell }) => [
      'exec', '--json', '--skip-git-repo-check', '--ephemeral',
      ...(existing ? EXISTING_SIGN_IN_ARGS : []),
      ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
      // as config settings rather than --disable, which refuses the whole run over a name it does not know
      ...(off ?? []).flatMap((f) => ['-c', `features.${f}=false`]),
      // indexed rather than live: a page opens only when the search index knows its address, so text on a page
      // cannot make the worker send what it read to an address made up for that
      ...(web ? ['-c', 'web_search=indexed'] : []),
      // plain workspace-write still refuses file writes on Windows; with --approve-for-me, Codex's own reviewer
      // approves them instead of a human. On Windows, a command that it allows runs without a sandbox.
      ...(edit ? ['--approve-for-me'] : ['--sandbox', 'read-only']),
      // Without a sandbox on Windows, 0.167.1 refuses every command of a read-only task, even one that shows a file.
      // This one needs no setup; a Windows that lacks it, or a Codex that does not know the name, goes on as before.
      ...(!edit && process.platform === 'win32' ? ['-c', 'features.prefer_mxc=true'] : []),
      ...withoutUserSkills(shell, existing).args,
      '-C', cwd, '-o', outFile,
      ...(model && model !== 'default' ? ['-m', model] : []),
      '-',
    ],
    parse(stdout, outFile) {
      const events = lines(stdout);
      let inputTokens = 0;
      let outputTokens = 0;
      let error: string | undefined;
      let lastMessage = '';
      for (const e of events) {
        if (e.type === 'turn.completed' && e.usage) {
          inputTokens += tokenCount(e.usage.input_tokens);
          // reasoning_output_tokens is the part of output_tokens spent thinking, not an addition to it
          outputTokens += tokenCount(e.usage.output_tokens);
        }
        if (e.type === 'turn.failed') error = textOf(e.error?.message, 'turn failed');
        if (e.type === 'error') error = textOf(e.message, 'error');
        if (e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') lastMessage = e.item.text;
      }
      let text = lastMessage;
      try {
        text = readAnswerFile(outFile) || lastMessage;
      } catch {
        /* -o file missing: use the streamed message */
      }
      return { text, inputTokens, outputTokens, error: text ? undefined : error, failure: error };
    },
    refused: codexRefused,
    step: codexStep,
    loginArgs: ['login'],
    loginFile: 'auth.json',
    tokenFile: 'auth.json',
    initProfile(dir) {
      // keep the login inside this folder instead of the shared OS keychain
      const file = path.join(dir, 'config.toml');
      if (!fs.existsSync(file)) fs.writeFileSync(file, 'cli_auth_credentials_store = "file"\n');
    },
  },

  claude: {
    id: 'claude',
    install: 'run "npm install -g @anthropic-ai/claude-code"',
    command: 'claude',
    profileEnv: 'CLAUDE_CONFIG_DIR',
    // the tools that are allowed read any file on the computer; with 2.1.353 the rules stop Read and Grep on these
    settings: ({ cwd }) => ({ claudeMdExcludes: instructionsAbove(cwd), permissions: { deny: secretPaths().map(claudeRule) } }),
    args: ({ model, edit, outFile, advisor, web }) => [
      // documented as `cat file | claude -p '...'`: the short prompt here, the task on standard input
      '-p', 'Follow the instructions given on standard input.',
      '--output-format', 'json', '--permission-prompts', 'none',
      '--permission-mode', edit ? 'acceptEdits' : 'dontAsk',
      // Claude Code also looks in the folders above the worker's, and those are the user's home folder: it read their
      // CLAUDE.md and rules and started the servers in their .mcp.json (seen with 2.1.322). No settings.local.json
      // either, which it takes from the main checkout of a worktree
      '--strict-mcp-config', '--setting-sources', 'user,project', '--settings', settingsFile(outFile),
      // it opens any address, so a web task gets no tool that reads local files; the task's files are in the prompt.
      // --allowedTools alone removes nothing: it only approves beforehand
      ...(web && !edit ? ['--tools', 'WebSearch,WebFetch'] : []),
      '--allowedTools',
      edit ? 'Read,Edit,Write,Glob,Grep' : web ? 'WebSearch,WebFetch' : 'Read,Glob,Grep',
      ...(model && model !== 'default' ? ['--model', model] : []),
      // experimental in Claude Code: the main model consults this one at decision points (2.1.330 has the flag)
      ...(advisor ? ['--advisor', advisor] : []),
    ],
    parse(stdout) {
      const j = lastJson(stdout);
      if (!j) return { text: '', inputTokens: 0, outputTokens: 0, error: 'no JSON result from claude' };
      const u = j.usage ?? {};
      const text = typeof j.result === 'string' ? j.result : '';
      return {
        text,
        inputTokens: tokenCount(u.input_tokens) + tokenCount(u.cache_read_input_tokens) + tokenCount(u.cache_creation_input_tokens),
        outputTokens: tokenCount(u.output_tokens),
        costUsd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : undefined,
        error: j.is_error ? text || textOf(j.subtype, '') || 'claude returned an error' : undefined,
        cut: stoppedAtLimit(j.stop_reason) || undefined,
      };
    },
    loginArgs: ['auth', 'login'],
    tokenFile: '.credentials.json',
    env(account) {
      // Without a key the subscription login in the profile folder is used.
      // With a key and base URL this drives a coding plan (GLM, Kimi, MiniMax...) through Claude Code.
      const key = resolveKey(account);
      return {
        ANTHROPIC_API_KEY: key && !account.baseUrl ? key : undefined,
        ANTHROPIC_AUTH_TOKEN: key && account.baseUrl ? key : undefined,
        ANTHROPIC_BASE_URL: account.baseUrl,
      };
    },
  },

  gemini: {
    id: 'gemini',
    install: 'run "npm install -g @google/gemini-cli"',
    command: 'gemini',
    profileEnv: 'GEMINI_CLI_HOME',
    args: ({ model, edit }) => [
      '-p', 'Follow the instructions given on standard input.',
      '--output-format', 'json',
      '--approval-mode', edit ? 'auto_edit' : 'default',
      ...(model && model !== 'default' ? ['-m', model] : []),
    ],
    parse: parseGeminiStyle,
    loginArgs: [],
    tokenFile: '.gemini/oauth_creds.json',
    env: (account) => ({ GEMINI_API_KEY: resolveKey(account) }),
  },

  qwen: {
    id: 'qwen',
    install: 'run "npm install -g @qwen-code/qwen-code"',
    command: 'qwen',
    profileEnv: 'HOME',
    args: ({ model, edit }) => [
      '-p', 'Follow the instructions given on standard input.',
      '--output-format', 'json',
      // Qwen Code spells this mode "auto-edit"; Gemini CLI spells it "auto_edit"
      '--approval-mode', edit ? 'auto-edit' : 'default',
      ...(model && model !== 'default' ? ['-m', model] : []),
    ],
    parse: parseGeminiStyle,
    loginArgs: [],
    tokenFile: '.qwen/oauth_creds.json',
    env: (account) => ({ OPENAI_API_KEY: resolveKey(account), OPENAI_BASE_URL: account.baseUrl }),
  },

  // Written from Google's documentation and release notes (up to 1.6.4) and tested with a stand-in; not yet run with
  // the real program on a real account.
  agy: {
    id: 'agy',
    // from the official installation page; the Antigravity app and the Antigravity IDE do not contain this program
    install: 'see https://antigravity.google/docs/install',
    command: 'agy',
    profileEnv: 'HOME',
    // -p would make agy ignore standard input, so the task goes in as one event of its documented JSON input
    args: ({ model, edit, outFile }) => [
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
      '--settings', settingsFile(outFile),
      ...(edit ? ['--mode', 'accept-edits'] : []),
      ...(model && model !== 'default' ? ['--model', model] : []),
    ],
    // A headless run without a mode takes "auto", which edits files, runs commands and reads outside the folder, so
    // the mode is always set. The refusals hold in every mode. AI credits, which cost money, stay unused.
    settings: ({ edit }) => ({
      agentMode: edit ? 'accept-edits' : '',
      toolPermission: 'request-review',
      allowNonWorkspaceAccess: false,
      useG1Credits: false,
      permissions: { deny: [...(edit ? [] : ['write_file(*)']), 'command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)'] },
    }),
    input: (prompt) => `${JSON.stringify({ event: 'user', message: { content: plainStart(prompt) } })}\n`,
    parse: parseAgy,
    step: agyStep,
    classify: classifyAgyError,
    // agy keeps its sign-in itself, in the system's own store for secrets; omnitrix never looks for it
    loginArgs: ['login'],
  },

  // Written from GitHub's documentation and release notes (up to 1.0.129) and tested with a stand-in; not yet run with
  // the real program on a real account.
  copilot: {
    id: 'copilot',
    install: 'run "npm install -g @github/copilot"',
    command: 'copilot',
    profileEnv: 'COPILOT_HOME',
    // The task arrives on standard input, which Copilot ignores next to -p. Only the named tools exist for the model,
    // so no shell, web page, MCP tool, skill or sub-agent; the refusals hold on top of that, whatever a setting allows.
    // The folder is not trusted, so Copilot loads no hooks, MCP servers or plugins of the repository.
    args: ({ model, edit }) => [
      '--output-format', 'json', '--stream', 'off', '--no-ask-user', '--no-auto-update',
      `--available-tools=view,grep,rg,glob${edit ? ',create,edit,apply_patch' : ''}`,
      ...(edit ? ['--allow-tool=write'] : []),
      `--deny-tool=shell,url,memory${edit ? '' : ',write'}`,
      '--disallow-temp-dir', '--disable-builtin-mcps', '--disable-mcp-server', 'computer-use',
      // text in a repository under review must not steer the reviewer
      ...(edit ? [] : ['--no-custom-instructions']),
      // without this, Copilot copies every session to the GitHub account
      '--sync-session=off',
      `--max-ai-credits=${COPILOT_TASK_CREDITS}`,
      // GitHub's own choice of model is the only one that every plan includes
      '--model', model && model !== 'default' ? model : 'auto',
    ],
    input: plainStart,
    parse: (stdout) => parseCopilot(stdout),
    step: copilotStep,
    classify: classifyCopilotError,
    // Copilot keeps its sign-in itself. omnitrix never looks for it, and notes only which account it is (see copilot.ts)
    loginArgs: ['login'],
    loginFile: COPILOT_ACCOUNT_FILE,
    privateFile: 'config.json',
    env: (account) => (account.profileDir ? { [pathName()]: pathWithoutGh(account.profileDir) } : {}),
  },

  opencode: {
    id: 'opencode',
    install: 'run "npm install -g opencode-ai"',
    command: 'opencode',
    profileEnv: 'HOME',
    // JSON events carry the token counts and any error; the prompt arrives on stdin
    args: ({ model }) => ['run', '--format', 'json', ...(model && model !== 'default' ? ['--model', model] : [])],
    parse: (stdout) => parseOpenCode(stdout),
    step: openCodeStep,
    loginArgs: ['auth', 'login'],
    tokenFile: '.local/share/opencode/auth.json',
  },
};

const names = (list: unknown[]) => list.filter((n): n is string => typeof n === 'string' && n !== '').join(', ');
const says = (what: string, value: unknown, id?: unknown): WorkerStep | undefined =>
  typeof value === 'string' && value.trim() ? { text: `${what}: ${value}`, ...(typeof id === 'string' ? { id } : {}) } : undefined;

/** A command that Codex refuses by its policy is on standard error only; one that its reviewer refuses is an event. */
export function codexRefused(stdout: string, stderr: string): number | undefined {
  const commands = lines(stdout).filter((e) => e?.type === 'item.completed' && e.item?.type === 'command_execution').map((e) => e.item);
  if (commands.some((c) => Number.isInteger(c.exit_code))) return undefined;
  const refused = commands.filter((c) => c.status === 'declined').length + (stderr.match(/^\S+ ERROR codex_core::tools::.*\brejected: blocked by policy\b/gm)?.length ?? 0);
  return refused || undefined;
}

/** A step of `codex exec --json`. What a command printed is never part of it. */
export function codexStep(e: any): WorkerStep | undefined {
  const i = e?.item;
  if (!i || (e.type !== 'item.started' && e.type !== 'item.completed')) return undefined;
  const done = e.type === 'item.completed';
  if (i.type === 'command_execution' && typeof i.command === 'string') {
    // the shell that Codex puts before every command would take up most of the line
    const command = i.command.replace(/^(?:"[^"]*[\\/]|\S*[\\/])?(?:powershell|pwsh|bash|zsh|sh)(?:\.exe)?"? (?:-NoProfile )?-(?:Command|lc|c) /i, '');
    const code = Number.isInteger(i.exit_code) ? i.exit_code : undefined;
    // the outcome comes first, because the end of a long command is cut off
    const ran = i.status === 'declined' || (i.status === 'failed' && code === undefined) ? `Command ${i.status}` : code ? `Ran (exit code ${code})` : 'Ran';
    return says(done ? ran : 'Started', command, i.id);
  }
  const undone = i.status === 'failed' || i.status === 'declined' ? i.status : undefined;
  if (i.type === 'web_search') return says('Searched the web', i.query, i.id);
  if (i.type === 'mcp_tool_call') return says(undone ? `Tool ${undone}` : done ? 'Used tool' : 'Started tool', names([i.server, i.tool]), i.id);
  if (!done) return undefined;
  if (i.type === 'file_change' && Array.isArray(i.changes)) return says(undone ? `Change ${undone}` : 'Changed', names(i.changes.map((c: any) => c?.path)), i.id);
  if (i.type === 'agent_message') return says('Message', i.text, i.id);
  if (i.type === 'reasoning') return says('Thought', i.text, i.id);
  return undefined;
}

/** A step of `opencode run --format json`, which reports a tool only once it has ended. */
export function openCodeStep(e: any): WorkerStep | undefined {
  if (e?.type === 'text') return says('Message', e.part?.text);
  if (e?.type !== 'tool_use' || typeof e.part?.tool !== 'string') return undefined;
  const { tool, state } = e.part;
  const input = state?.input ?? {};
  const failed = state?.status === 'error';
  if (tool === 'bash') return says(failed ? 'Command failed' : 'Ran', input.command);
  if (tool === 'read') return says(failed ? 'Read failed' : 'Read', input.filePath);
  if (tool === 'edit' || tool === 'write') return says(failed ? 'Change failed' : 'Changed', input.filePath);
  return says(failed ? 'Tool failed' : 'Used tool', names([tool, input.pattern ?? input.query ?? input.url]));
}

/** A step of `agy --output-format stream-json`. What a tool printed is never part of it. */
export function agyStep(e: any): WorkerStep | undefined {
  const s = e?.step_update;
  if (e?.event !== 'step_update' || s?.step_type !== 'tool' || s.state !== 'DONE') return undefined;
  const name = s.tool_info?.name ?? s.tool_name;
  const failed = !!s.tool_info?.error;
  if (name === 'run_command') return says(failed ? 'Command failed' : 'Ran', s.tool_info?.parameters?.CommandLine);
  return says(failed ? 'Tool failed' : 'Used tool', name);
}

/** A step of `copilot --output-format json`. What a tool printed is never part of it. */
export function copilotStep(e: any): WorkerStep | undefined {
  if (e?.type !== 'tool.execution_start') return undefined;
  const { toolName, toolCallId, arguments: input } = e.data ?? {};
  return says('Used tool', names([toolName, input?.path ?? input?.pattern]), toolCallId);
}

// a longer event is not looked at; it can hold all that a command printed
const MAX_EVENT = 4_000_000;

/** Passes on the steps in a tool's output as they arrive, whole lines only. */
export function stepReader(step: (event: any) => WorkerStep | undefined, found: (s: WorkerStep) => void): (chunk: string) => void {
  let rest = '';
  let skip = false;
  return (chunk) => {
    const parts = chunk.split(/[\r\n]/);
    const last = parts.pop()!;
    for (const part of parts) {
      if (!skip) {
        for (const event of lines(rest + part)) {
          try {
            const s = step(event);
            if (s) found(s);
          } catch {
            // only a view of the work, read in an event handler, where a throw would end the server
          }
        }
      }
      rest = '';
      skip = false;
    }
    if (skip) return;
    rest += last;
    if (rest.length <= MAX_EVENT) return;
    rest = '';
    skip = true;
  };
}

/**
 * OpenCode's `run --format json` prints one event per line. Every finished step reports its tokens and cost;
 * cached reads count as input and thinking as output. An "error" event carries the provider's message.
 * Output without events (an OpenCode too old for --format) is taken as the answer itself.
 */
export function parseOpenCode(stdout: string): { text: string; inputTokens: number; outputTokens: number; costUsd?: number; error?: string; cut?: boolean } {
  const events = lines(stdout).filter((e) => e && typeof e.type === 'string');
  if (!events.length) return { text: stdout.trim(), inputTokens: 0, outputTokens: 0 };
  const texts: string[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let cost = 0;
  let error: string | undefined;
  let cut = false;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  for (const e of events) {
    // blank lines around a part go, but not the indentation of its first line, which code needs
    if (e.type === 'text' && typeof e.part?.text === 'string' && e.part.text.trim()) texts.push(e.part.text.replace(/^[ \t\r\n]*\n/, '').trimEnd());
    if (e.type === 'step_finish') {
      const k = e.part?.tokens ?? {};
      inputTokens += n(k.input) + n(k.cache?.read) + n(k.cache?.write);
      outputTokens += n(k.output) + n(k.reasoning);
      cost += n(e.part?.cost);
      // the last step decides: an earlier one can be cut and the agent goes on
      cut = e.part?.reason === 'length';
    }
    if (e.type === 'error') {
      // the HTTP status says whether to wait (429) or sign in again (401), which the message alone may not
      const status = e.error?.data?.statusCode;
      error = textOf(e.error?.data?.message ?? e.error?.message ?? e.error?.name, 'error') + (Number.isInteger(status) ? ` (HTTP ${status})` : '');
    }
  }
  return { text: texts.join('\n\n'), inputTokens, outputTokens, ...(cost ? { costUsd: cost } : {}), ...(error ? { error } : {}), ...(cut ? { cut } : {}) };
}

/** The JSON answer: Qwen Code prints one list of messages, ending in the "result"; others print objects. */
function answerJson(stdout: string): any {
  const t = stdout.trim();
  if (t.startsWith('[')) {
    try {
      const all = JSON.parse(t);
      if (Array.isArray(all)) return [...all].reverse().find((m) => m?.type === 'result') ?? all.at(-1);
    } catch {
      // not one JSON list; read it line by line below
    }
  }
  return lastJson(stdout);
}

function parseGeminiStyle(stdout: string) {
  const j = answerJson(stdout);
  if (!j) return { text: stdout.trim(), inputTokens: 0, outputTokens: 0 };
  let inputTokens = tokenCount(j.usage?.input_tokens);
  let outputTokens = tokenCount(j.usage?.output_tokens);
  const models = j.stats?.models;
  if (models && typeof models === 'object') {
    for (const m of Object.values<any>(models)) {
      inputTokens += tokenCount(m?.tokens?.prompt ?? m?.tokens?.input);
      // Gemini counts thinking apart from the answer, and charges it as output
      outputTokens += tokenCount(m?.tokens?.candidates ?? m?.tokens?.output) + tokenCount(m?.tokens?.thoughts);
    }
  }
  const text = typeof j.response === 'string' ? j.response : typeof j.result === 'string' ? j.result : '';
  // Antigravity writes its status in capitals
  const failed = j.status && String(textOf(j.status, 'failed')).toLowerCase() !== 'success' && !text;
  // Qwen ends with a Claude-style result that marks a failure only with is_error; the code says whether to wait or sign in
  const code = j.error && typeof j.error === 'object' ? j.error.code ?? j.error.status : undefined;
  const error = j.error ? (typeof j.error === 'string' ? j.error : textOf(j.error.message, 'error') + (typeof code === 'number' || typeof code === 'string' ? ` (${code})` : ''))
    : j.is_error === true ? text || textOf(j.subtype, '') || 'error' : failed ? textOf(j.status, 'failed') : undefined;
  return { text, inputTokens, outputTokens, error };
}

/**
 * The last "result" event of agy's stream, which has the shape of its plain JSON answer. A run that ended in any
 * other way than SUCCESS is a failure, also with part of an answer in it. The thinking is part of output_tokens.
 */
function parseAgy(stdout: string): ReturnType<CliTool['parse']> {
  const events = lines(stdout).filter((e) => typeof e?.event === 'string');
  if (!events.length) return parseGeminiStyle(stdout);
  const result = events.reverse().find((e) => e.event === 'result')?.result;
  if (!result) return { text: '', inputTokens: 0, outputTokens: 0, error: 'agy ended without a result' };
  const parsed = parseGeminiStyle(JSON.stringify(result));
  const status = textOf(result.status, 'no status');
  return { ...parsed, error: parsed.error ?? (status === 'SUCCESS' ? undefined : `agy ended with status ${status}`) };
}

/** What is left of the plan's AI credits for the month, from the figures Copilot reports with an answer. */
function copilotQuota(usage: any[], now: number): AccountQuota | undefined {
  const id = 'premium_interactions';
  for (const d of [...usage].reverse()) {
    const meter = Array.isArray(d.quota?.meters) ? d.quota.meters.find((m: any) => m?.id === id) : undefined;
    // the older form; its percentage had another scale in some versions, so the amounts are used
    const old = d.quotaSnapshots?.[id];
    if (meter?.unlimited || old?.isUnlimitedEntitlement) return undefined;
    const used = typeof meter?.percentRemaining === 'number' ? 100 - meter.percentRemaining : old?.entitlementRequests > 0 ? (old.usedRequests / old.entitlementRequests) * 100 : NaN;
    if (!Number.isFinite(used)) continue;
    // GitHub's documentation: the allowance starts anew at 00:00 UTC on the first day of each month
    const day = new Date(now);
    const resetsAt = Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 1);
    return { at: now, windows: [{ name: 'this month', minutes: (resetsAt - Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1)) / 60_000, usedPercent: Math.min(100, Math.max(0, Math.round(used * 100) / 100)), resetsAt }] };
  }
  return undefined;
}

/**
 * Copilot's events, one per line, as GitHub documents them for its SDK. The answer is the last message; those before
 * it accompany tool calls. An error after the last message ended the task, whatever the exit code says; one before it
 * Copilot got over. An error's category goes in front of its message, for classifyCopilotError.
 */
export function parseCopilot(stdout: string, now = Date.now()): ReturnType<CliTool['parse']> {
  let text = '';
  let inputTokens = 0;
  let outputTokens = 0;
  let failure: string | undefined;
  let unfinished = false;
  const usage: any[] = [];
  for (const { type, data: d } of lines(stdout)) {
    if (!d || typeof d !== 'object') continue;
    if (type === 'assistant.message' && typeof d.content === 'string' && d.content.trim()) {
      text = d.content;
      unfinished = false;
    }
    if (type === 'assistant.usage') {
      usage.push(d);
      // both already hold their parts: cached tokens the one, thinking the other
      inputTokens += tokenCount(d.inputTokens);
      outputTokens += tokenCount(d.outputTokens);
    }
    if (type === 'session.error') {
      unfinished = true;
      const word = (v: unknown) => textOf(v, '').replace(/[^\w.-]/g, '');
      failure = `[${[word(d.errorType) || 'error', word(d.errorCode)].filter(Boolean).join('/')}${Number.isInteger(d.statusCode) ? ` ${d.statusCode}` : ''}] ${textOf(d.message, 'error')}`;
    }
  }
  const quota = copilotQuota(usage, now);
  return { text, inputTokens, outputTokens, failure, error: unfinished ? failure : undefined, ...(usage.at(-1)?.finishReason === 'length' ? { cut: true } : {}), ...(quota ? { quota } : {}) };
}

/** Copilot names the category of an error, and for some a code; what it prints before a session starts has neither. */
export function classifyCopilotError(text: string): { kind: ErrorKind; retryAfterMs?: number } | undefined {
  if (/^error: model .{1,80} from --model flag is not available/im.test(text)) return { kind: 'model_gone' };
  const [, type, code = '', status] = /^\[([\w.-]+)(?:\/([\w.-]+))?(?: (\d+))?\]/.exec(text) ?? [];
  if (!type) return undefined;
  if (type === 'quota' || code === 'user_weekly_rate_limited') return { kind: 'quota' };
  if (type === 'rate_limit') return { kind: code === 'user_model_rate_limited' ? 'model_quota' : 'rate_limit' };
  // a refused prompt or a task over its credits would end the same way on the next try
  if (type === 'context_limit' || type === 'session_limits' || (type === 'policy' && /_policy/.test(code))) return { kind: 'bad_request' };
  // these keep the account out until the user signs in again, so nothing vaguer may count as one
  if (type === 'authentication' || type === 'authorization') return { kind: 'auth' };
  // a rule of an organization, which may change; the account only rests
  if (type === 'policy') return { kind: 'network' };
  if (type === 'capacity' || Number(status) >= 500) return { kind: 'server' };
  // Copilot said what it is, so loose words in its message or in a notice next to it do not count
  return { kind: 'unknown' };
}

/** Milliseconds in "Resets in 2d3h", "1h1m35s" or "45s". */
function resetsIn(text: string): number | undefined {
  const m = /resets in\s+((?:\d+(?:\.\d+)?\s*[dhms]\s*){1,20})/i.exec(text);
  if (!m) return undefined;
  const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
  let ms = 0;
  for (const [, n, u] of m[1]!.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)) ms += Number(n) * unit[u!.toLowerCase()]!;
  // no allowance is longer than a week, so a longer time is a mistake that would keep the models out for years
  return Math.min(Math.round(ms), 8 * 86_400_000);
}

/**
 * agy reports a used-up plan and a short overload with the same code, 429 RESOURCE_EXHAUSTED; only the words differ.
 * Its Gemini models and those of other companies have allowances of their own, so a used-up one rests only its models.
 */
export function classifyAgyError(text: string): { kind: ErrorKind; retryAfterMs?: number } | undefined {
  if (/invalid model selection|not recognized as a known model/i.test(text)) return { kind: 'model_gone' };
  if (/authentication required|not (logged|signed) in|(accept|agree to).{0,40}terms of service|\b(your|this|google) account.{0,30}(suspended|disabled)|(suspended|disabled).{0,30}\b(your|this|google) account/i.test(text)) return { kind: 'auth' };
  if (/quota (limit )?reached|quota is (used up|exhausted)|out of ai credits|(insufficient|not enough) ai credits/i.test(text)) return { kind: 'model_quota', retryAfterMs: resetsIn(text) };
  // a notice of a new version says "upgrade" too
  if (/upgrade (to|your)\b.{0,40}\b(plan|subscription|tier|pro|ultra)\b|not (available|included) (on|in|for|with) your|requires? .{0,30}(plan|subscription)/i.test(text)) return { kind: 'paid_model' };
  if (/RESOURCE_EXHAUSTED/.test(text)) return { kind: 'rate_limit', retryAfterMs: resetsIn(text) };
  if (/[Rr]equested entity was not found|\bUNAVAILABLE\b|\bINTERNAL\b|\(code 5\d\d\)/.test(text) ) return { kind: 'server' };
  return undefined;
}

export interface Resolved {
  file: string;
  prefix: string[];
  shell: boolean;
}

const resolved = new Map<string, Resolved>();
const lookupKey = (command: string) => [command, process.env.PATH ?? '', process.env.PATHEXT ?? '', process.cwd()].join('\0');

/**
 * Find how to start a command. On Windows, npm installs ".cmd" shims; we run the script inside with node directly.
 * A command found is kept per PATH, PATHEXT and folder, and its file is checked again before each use, because a
 * lookup reads every PATH folder (most of a second on some computers). A miss is not kept, so a program
 * installed while omnitrix runs is found at the next call.
 */
export function resolveCommand(command: string): Resolved | undefined {
  const key = lookupKey(command);
  const kept = resolved.get(key);
  if (kept && fs.existsSync(kept.prefix[0] ?? kept.file)) return kept;
  resolved.delete(key);
  const found = findCommand(command);
  if (found) resolved.set(key, found);
  return found;
}

/**
 * Whether a program called "agy" is the launcher that the Antigravity editor once installed under that name. It would
 * open the editor's window instead of doing a task. Like every launcher of an editor built on VS Code, it lies in the
 * bin folder next to the app's own out/cli.js (on macOS inside the app itself, reached through a link).
 */
function opensEditor(file: string): boolean {
  let real = file;
  try {
    real = fs.realpathSync(file);
  } catch {
    // looked at where it is
  }
  const app = path.dirname(path.dirname(real));
  return fs.existsSync(path.join(app, 'resources', 'app', 'out', 'cli.js')) || fs.existsSync(path.join(app, 'out', 'cli.js'));
}

/**
 * Whether a file has the name of an agent program and is not one: the Antigravity editor's launcher, or the one that
 * VS Code puts on PATH as "copilot", which may offer to install the program instead of doing a task.
 */
function onlyLauncher(command: string, file: string): boolean {
  if (command === 'agy') return opensEditor(file);
  return command === 'copilot' && /^copilot-?(shim|cli)$/i.test(path.basename(path.dirname(file)));
}

function findCommand(command: string): Resolved | undefined {
  if (process.platform !== 'win32') {
    // A shell's `command -v` also searched the current folder (an empty PATH entry or ".") and relative entries,
    // so a cloned repository could plant the program; the name went into the shell's command text as well.
    if (!command || command.includes('/') || command.includes('\0')) return undefined;
    const file = pathMatches([command]).find((f) => !onlyLauncher(command, f));
    return file ? { file, prefix: [], shell: false } : undefined;
  }
  // The same search as where.exe, without starting it (it took most of a second on some computers and blocked the
  // server meanwhile), and only in full-path PATH folders: the current folder and relative entries such as
  // node_modules\.bin depend on where omnitrix runs, so a cloned repo could plant its own codex.cmd there.
  // a name, not a path or a pattern, so every candidate stays inside the folder it is looked up in
  if (/[\\/:*?"<>|]/.test(command)) return undefined;
  // only .exe and .cmd files are ever started, so only those PATHEXT entries are looked for (each check reads the disk)
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => /^\.(exe|cmd)$/i.test(e));
  // like where.exe, a name with an extension of its own ("codex.exe", but also "python3.12") is tried as written too
  const names = exts.map((e) => command + e.toLowerCase());
  const hits = pathMatches(path.extname(command) ? [command, ...names] : names).filter((f) => !onlyLauncher(command, f));
  const exe = hits.find((h) => /\.exe$/i.test(h));
  if (exe) return { file: exe, prefix: [], shell: false };
  const cmd = hits.find((h) => /\.cmd$/i.test(h));
  if (!cmd) return undefined;
  try {
    const shim = fs.readFileSync(cmd, 'utf8');
    const m = shim.match(/"%dp0%\\([^"]+\.(?:js|cjs|mjs))"/i);
    if (m) {
      const script = path.resolve(path.dirname(cmd), m[1]!);
      if (fs.existsSync(script)) return { file: process.execPath, prefix: [script], shell: false };
    }
  } catch {
    /* fall back to the shell */
  }
  return { file: cmd, prefix: [], shell: true };
}

/** Text without the escape sequences that terminals use for colours, cursor moves and titles. */
export function stripTerminalCodes(text: string): string {
  // colour codes may separate their numbers with colons (ESC[38:5:196m) as well as semicolons
  return text.replace(/\u001b\[[0-9;:?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)|\u001b[@-Z\\-_]/g, '');
}

export interface Launch {
  file: string;
  args: string[];
  /** pass the arguments to Windows exactly as given (they are quoted already) */
  verbatim: boolean;
  /** variables the program needs on top of its own environment */
  env: Record<string, string>;
  /** set when the program cannot be started safely with these arguments */
  error?: string;
  /** set when the program runs through the contain helper: the word its own start failure carries */
  mark?: string;
}

/**
 * How to start a resolved program. A .cmd program needs cmd.exe: omnitrix starts cmd.exe itself, from an
 * absolute path, with a fixed command text in which the program path arrives in a variable and every
 * argument is quoted, so spaces and & | < > stay text. Inside quotes cmd.exe still reads " and %, so an
 * argument with either, or with a line break, is refused rather than run; /v:off keeps ! as text.
 */
export function launch(resolved: Resolved, args: string[]): Launch {
  const all = [...resolved.prefix, ...args];
  // Windows looks for programs in the current folder first, which may be a worker's folder
  const base: Record<string, string> = process.platform === 'win32' ? { NoDefaultCurrentDirectoryInExePath: '1' } : {};
  if (!resolved.shell) return { file: resolved.file, args: all, verbatim: false, env: base };
  if (all.some((a) => /["%\r\n]/.test(a))) {
    return { file: '', args: [], verbatim: true, env: {}, error: 'an argument contains a quotation mark, a percent sign or a line break, which cmd.exe could read as part of a command' };
  }
  // backslashes before the closing quotation mark are doubled, or the program would read \" as a quotation mark
  // inside the argument and join it to the next one ("C:\" "next")
  const line = ['%OMNITRIX_PROGRAM%', ...all].map((a) => `"${a.replace(/(\\+)$/, '$1$1')}"`).join(' ');
  return { file: cmdProgram(), args: ['/d', '/v:off', '/s', '/c', `"${line}"`], verbatim: true, env: { ...base, OMNITRIX_PROGRAM: resolved.file } };
}

export function profileEnv(tool: CliTool, dir: string): Record<string, string> {
  if (tool.profileEnv === 'HOME') {
    // XDG folders set by the parent would lead the tool back to the user's own logins and settings (OpenCode
    // keeps its credentials under XDG_DATA_HOME); these are the places it would use under this home anyway
    return {
      HOME: dir,
      USERPROFILE: dir,
      XDG_CONFIG_HOME: path.join(dir, '.config'),
      XDG_DATA_HOME: path.join(dir, '.local', 'share'),
      XDG_STATE_HOME: path.join(dir, '.local', 'state'),
      XDG_CACHE_HOME: path.join(dir, '.cache'),
    };
  }
  return { [tool.profileEnv]: dir };
}

// Names that hold a secret: an agent CLI runs what a prompt tells it to, so it must never see them.
// MYSQL_PWD and similar; PWD and OLDPWD are folders
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSW|CREDENTIAL|_AUTH|AUTH_|COOKIE|SESSION_ID|_PWD$)/i;
// A value that sets a password field, as a connection string (Password=pw; or ,password=pw), an address
// (?access_token=x), a Java option (-Dx.keyStorePassword=pw) or JSON ("password": "pw") does.
// Headers set in a variable (ANTHROPIC_CUSTOM_HEADERS, OTEL_EXPORTER_OTLP_HEADERS) carry "Authorization: Bearer ...".
const SECRET_FIELD = /(?:^|[;?&,\s"'{])[\w.-]*?(?:password|passwd|pwd|secret|token|api_?key|access_?key|account_?key|authorization)["']?\s*[=:]/i;
// Settings that would point a CLI at the parent's provider or session instead of the account's own login.
// OPENCODE_CONFIG, OPENCODE_CONFIG_DIR and OPENCODE_CONFIG_CONTENT name settings, with MCP servers and plugins;
// OPENCODE_PERMISSION allows tools over what those settings say.
// Qwen Code reads QWEN_HOME (and QWEN_RUNTIME_DIR, which follows it) before the home folder its profile sets.
const PARENT_SETTING = /^(.*_BASE_URL|CLAUDECODE|CLAUDE_CODE_.*|GOOGLE_GENAI_USE_VERTEXAI|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION|CODEX_HOME|GEMINI_CLI_.*|OPENCODE_CONFIG.*|OPENCODE_PERMISSION|QWEN_HOME|QWEN_RUNTIME_DIR)$/i;

// Names are kept for the life of the process, so a config file that cannot be read for a moment never lets one through.
const keyNamesSeen = new Set<string>();

/**
 * The variables that configured accounts, team accounts included, read their keys from. A name chosen with
 * --key-env can look harmless (ACME_LOGIN), so the name patterns above would let it through.
 */
export function keyVariables(): Set<string> {
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig();
  } catch {
    // a damaged config must not stop the workers; the names seen before are still dropped
    return new Set(keyNamesSeen);
  }
  // a team account whose id a personal account also uses is left out of the config, but its variable may still be set
  const team = cfg.settings.team ? loadTeam(cfg.settings.team).accounts : [];
  for (const a of [...cfg.accounts, ...team]) if (a.apiKey?.startsWith('env:')) keyNamesSeen.add(a.apiKey.slice(4).toUpperCase());
  return new Set(keyNamesSeen);
}

/**
 * The environment for an agent CLI: the parent's, without anything that looks like a credential, any
 * variable an account keeps its key in, or a provider setting; then the tool's own variables (its profile
 * folder, or the selected account's own key, which env() adds back under the name the tool reads).
 */
export function childEnv(parent: Record<string, string | undefined>, toolEnv: Record<string, string | undefined>, keyNames: Set<string> = keyVariables()): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) {
    // a database address or proxy setting can carry a password inside it, such as postgres://user:pw@host,
    // a connection string with Password=pw; or an address with ?password=pw
    // git's own location variables would point the worker's git at another repository
    // an address with any user part counts, since a token alone can stand there (https://token@host)
    if (v === undefined || SECRET_NAME.test(k) || PARENT_SETTING.test(k) || GIT_LOCATION.test(k) || keyNames.has(k.toUpperCase()) || /:\/\/[^/\s@]+@/.test(v) || (SECRET_FIELD.test(v) && k.toUpperCase() !== 'PATH')) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(toolEnv)) if (v !== undefined) env[k] = v;
  return env;
}

/**
 * Stop a tool and the processes below it. On Windows, the number of a process that has exited goes to the next
 * process that starts, and taskkill cannot find the children of a process that is gone, so a tool that has exited
 * is left alone: stopping its number could stop another program's whole tree. On Linux and macOS a number is not
 * given out again while its process group still has members, and the group is what holds the tool's helpers.
 */
export function stopTree(child: { pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | string | null } | undefined): void {
  if (!child) return;
  if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null)) return;
  killTree(child.pid);
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawnSync(systemProgram('taskkill'), ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

// what an error message quotes of a program's output, so the whole message stays under the 600 characters a job keeps
const QUOTED_CHARS = 500;

/** Text as one JSON string of at most max characters; a longer text keeps its start and ends in an ellipsis. */
export function quoteCut(text: string, max: number): string {
  let quoted = JSON.stringify(text);
  for (let keep = text.length; quoted.length > max && keep > 0; ) {
    keep = Math.min(keep - 1, Math.floor((keep * max) / quoted.length));
    quoted = JSON.stringify(text.slice(0, keep) + '\u2026');
  }
  return quoted;
}

/**
 * A message cut to at most max characters. When it ends in one quoted string, as a failed program's error does, the
 * string is cut and quoted again, so its closing quote is never lost: text after an open quote would read as part
 * of what the program printed, and the program's text as part of the message.
 */
export function clipQuoted(message: string, max: number): string {
  if (message.length <= max) return message;
  const at = message.indexOf(': "');
  if (at >= 0 && at + 2 < max && message.endsWith('"')) {
    try {
      const body: unknown = JSON.parse(message.slice(at + 2));
      if (typeof body === 'string') return message.slice(0, at + 2) + quoteCut(body, max - at - 2);
    } catch {
      // not one quoted string
    }
  }
  return message.slice(0, max);
}

export function classifyCliError(text: string): ErrorKind {
  // A count in JSON output ("output_tokens":403, "duration_ms":429) is no status: only a number under a status or code
  // key ("code", "error_code", "statusCode", "httpStatusCode"), also as escaped JSON inside a message, is left for the
  // rules below to read
  // Nor is a place in a crash report or a parse error: "line 403" in a traceback, "line 1 column 429 (char 428)",
  // "at position 401". After "line" a colon is left alone, since "status line: 403" is a status.
  const t = text.toLowerCase().replace(/\\?"(\w+)\\?"\s*:\s*\d+/g, (all, key: string) => (/(^|_)(code|status)$|status_?code$|^http_?(status|code)/.test(key) ? all : `"${key}":#`)).replace(/\b(?:lines?|lineno)[\s=]*\d+(?:-\d+)?|\b(?:column|col|char|position|offset)[\s=:]*\d+/g, (place) => place.replace(/\d+(?:-\d+)?$/, '#'));
  // "too many tokens per minute" is a limit that passes in a minute, not a prompt that is too long
  if (/(rate limit|rate-limit|too many requests|too many tokens)/.test(t) && /(per min(ute)?\b|\btpm\b|\brpm\b)/.test(t)) return 'rate_limit';
  // a prompt that is too long is the task's problem, wherever it ran
  if (/(context length|context window|too many tokens|prompt is too long|maximum.{0,20}tokens)/.test(t)) return 'bad_request';
  // a 429 that says the quota or credit is gone is a used-up plan, however the status reads
  if (/(insufficient_quota|exceeded your current quota|check your plan and billing|out of credits)/.test(t)) return 'quota';
  // so is an allowance per day, which does not pass in a minute
  if (/(per[ _]?day|perday|daily)/.test(t) && /(quota|exceeded|limit reached)/.test(t)) return 'quota';
  // "rate limit exceeded" is a short wait, not a used-up plan, so it is checked before the other quota words.
  // A status number never sits between colons or right after a file name, which is where a stack trace puts a
  // line number (main.js:429:7); compact JSON such as "code":429 still counts.
  if (/(rate limit|rate-limit|too many requests|(?<!\w:)\b429\b(?!:\d))/.test(t)) return 'rate_limit';
  // A 403 takes the account out until a manual fix only when it is about the login, the key or a permission, as
  // for HTTP accounts (classifyStatus); a block page or a region block only rests the account. A used-up plan
  // that comes with a 403 is checked below.
  if (/(?<!\w:)\b403\b(?!:\d)/.test(t) && !/(log ?in|sign in|unauthori[sz]ed|authenticat|api[ _-]?key|credential|permission|invalid[ _-]?token|not allowed to access|usage limit|quota|exceeded your|out of credits|insufficient|limit reached|hit your limit)/.test(t)) return 'network';
  // "insufficient permissions" is a login problem, not a used-up plan. A bare "permission denied" or a file
  // called login.ts is not: an agent that could not write a file must not take the account out of the pool.
  if (/(not logged in|log ?in again|run \S*login|please (log ?in|sign in)|unauthori[sz]ed|(?<!\w:)\b401\b(?!:\d)|authenticat|(invalid|incorrect|missing|no) api key|api key (is )?(invalid|missing|not valid)|insufficient permissions)/.test(t)) return 'auth';
  // "exceeded" and "insufficient" alone are not enough: a crash ("Maximum call stack size exceeded"), low memory or
  // a retry limit after a 503 would otherwise rest the whole account for an hour
  const usedUp = /(usage limit|quota(?! project)|exceeded your|out of credits|insufficient (credits?|balance|funds)|limit reached|hit your limit)/.test(t);
  // a 403 that asks to sign in again, or names a missing permission or a bad credential, such as Google's "The caller
  // does not have permission"; a used-up plan that says it takes away permission until it resets is still a used-up plan
  if (/(?<!\w:)\b403\b(?!:\d)/.test(t) && !usedUp && /(log ?in|sign in|permission|credential|api[ _-]?key|invalid[ _-]?token|not allowed to access)/.test(t)) return 'auth';
  if (usedUp) return 'quota';
  return 'unknown';
}

const MAX_OUTPUT = 20 * 1024 * 1024;

/** Whether a task on this account runs as an agent in a folder (an agent CLI, or OpenCode for an API account's code task). */
export function runsAsAgent(account: Account, edit: boolean): boolean {
  return account.driver === 'cli' || (edit && account.driver === 'openai');
}

/** Whether the program that does such a task reports its steps while it works. */
export function reportsSteps(account: Account, edit: boolean): boolean {
  return runsAsAgent(account, edit) && !!CLI_TOOLS[account.driver === 'cli' ? providerTool(account.provider) : 'opencode']?.step;
}

/** OpenCode is installed, so API accounts can do code tasks. */
export function apiAgentInstalled(): boolean {
  return resolveCommand('opencode') !== undefined;
}

/**
 * Which adapter OpenCode uses for an account. Most providers speak the OpenAI format, but Gemini's
 * OpenAI-compatible endpoint loses the "thought signatures" that Gemini 3 needs between tool calls, so a
 * Gemini account goes through Google's own adapter, at the same API without "/openai" and without "models/".
 */
export function agentProvider(baseUrl: string, model: string): { npm: string; baseURL: string; model: string } {
  let host = '';
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    // not a URL; the OpenAI format is tried and the provider's error says the rest
  }
  if (host === 'generativelanguage.googleapis.com') {
    return { npm: '@ai-sdk/google', baseURL: baseUrl.replace(/\/openai\/?$/, ''), model: model.replace(/^models\//, '') };
  }
  return { npm: '@ai-sdk/openai-compatible', baseURL: baseUrl, model };
}

/**
 * A code task on an API account: OpenCode does the agent's work (reading, editing, running commands) and
 * omnitrix gives it a config that names one provider, this account's endpoint and the chosen model, so nothing
 * else is loaded and titles and summaries go to the same model. The key travels in its own variable, never in
 * the config, and OpenCode gets a home folder of its own, so the user's own OpenCode setup and MCP servers stay out.
 */
export async function runApiAgent(req: DriverRequest): Promise<DriverResult> {
  const { account, model } = req;
  if (account.driver !== 'openai' || !account.baseUrl) throw new DriverError(`account ${account.id} cannot run code tasks through OpenCode`, 'bad_request');
  if (!model || !SAFE_ARG.test(model)) throw new DriverError(`unsafe model name: ${model}`, 'bad_request');
  const key = resolveKey(account);
  const sdk = agentProvider(account.baseUrl, model);
  const id = `omnitrix/${sdk.model}`;
  const config = {
    $schema: 'https://opencode.ai/config.json',
    provider: {
      omnitrix: {
        npm: sdk.npm,
        name: `omnitrix: ${account.id}`,
        options: { baseURL: sdk.baseURL, apiKey: '{env:OMNITRIX_WORKER_KEY}' },
        models: { [sdk.model]: { name: sdk.model } },
      },
    },
    model: id,
    small_model: id,
    enabled_providers: ['omnitrix'],
    share: 'disabled',
    autoupdate: false,
  };
  // OpenCode keeps each session, prompt and answer included, in its data folder. One home shared by every job
  // let a later job, perhaps on a provider with weaker data terms, read an earlier one's private prompt, so each
  // job gets its own, removed when it ends. The cache holds only the provider packages OpenCode downloads.
  const jobs = path.join(files.profiles(), '.api-agent-jobs');
  fs.rmSync(path.join(files.profiles(), '.api-agent'), { recursive: true, force: true });
  sweepAgentHomes(jobs);
  fs.mkdirSync(jobs, { recursive: true, mode: 0o700 });
  const home = fs.mkdtempSync(path.join(jobs, 'job-'));
  const tool = CLI_TOOLS.opencode!;
  try {
    return await runCli({ ...req, model: id }, true, {
      tool,
      env: { ...profileEnv(tool, home), XDG_CACHE_HOME: path.join(files.profiles(), '.api-agent-cache'), OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OMNITRIX_WORKER_KEY: key ?? 'none' },
    });
  } finally {
    // a file still open on Windows is removed by a later sweep
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
}

/** Removes job homes left behind by a crash or a file that was still open; a home this old has no job running. */
function sweepAgentHomes(jobs: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(jobs);
  } catch {
    return;
  }
  const cutoff = Date.now() - 24 * 3600_000;
  for (const n of names) {
    const dir = path.join(jobs, n);
    try {
      if (fs.lstatSync(dir).mtimeMs < cutoff) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // gone already, or still in use
    }
  }
}

// Codex features whose tools a worker never needs: browsers, computer use, apps and plugins, image
// generation, sub-agents, goals and skill search. Their tool descriptions ride along with every request;
// turning them off took a one-word answer from about 25,000 input tokens to about 13,800 (codex-cli
// 0.167.1). The shell, file edits and view_image stay, so code tasks and pictures in a repo still work.
const LEAN_OFF = [
  'apps', 'plugins', 'remote_plugin', 'plugin_discovery_prefetch', 'browser_use', 'browser_use_external',
  'browser_use_full_cdp_access', 'browser_annotation_api', 'in_app_browser', 'computer_use', 'image_generation',
  'multi_agent', 'goals', 'skill_search', 'tool_suggest', 'sleep_tool',
];

/** Feature names from the table that `codex features list` prints, without removed ones. */
export function readFeatureList(text: string): Set<string> {
  const names = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-z][a-z0-9_]*)\s+(.+?)\s+(true|false)\s*$/.exec(line.trim());
    if (m && m[2] !== 'removed') names.add(m[1]!);
  }
  return names;
}

/** The extra features to turn off: only names this Codex lists, so a renamed feature is simply skipped. */
export function leanFeatures(listed: Set<string>): string[] {
  return LEAN_OFF.filter((f) => listed.has(f));
}

const featureCache = new Map<string, Promise<Set<string>>>();
// when a list could not be read; a failure that passes must not cost the savings until omnitrix restarts
const featureFailedAt = new Map<string, number>();
const FEATURE_RETRY_MS = 10 * 60_000;

/** Forget the feature lists read so far, such as after Codex was updated. */
export function forgetCodexFeatures(): void {
  featureCache.clear();
  featureFailedAt.clear();
}

/** What `codex features list` reports, read once per program (again after a failure); an empty set when it cannot be read. */
function codexFeatures(resolved: Resolved, env: Record<string, string>): Promise<Set<string>> {
  const key = [resolved.file, ...resolved.prefix].join('|');
  let found = featureCache.get(key);
  const failedAt = featureFailedAt.get(key);
  if (found && failedAt !== undefined && Date.now() - failedAt >= FEATURE_RETRY_MS) found = undefined;
  if (!found) {
    featureFailedAt.delete(key);
    found = new Promise<Set<string>>((done) => {
      const start = launch(resolved, ['features', 'list']);
      if (start.error) return done(new Set());
      let out = '';
      let child: ReturnType<typeof spawn>;
      try {
        // from the temp folder: the current one may be a repository, and Windows looks for programs there first
        // its own process group elsewhere than Windows, so that stopTree, which stops the group, can stop it
        child = spawn(start.file, start.args, { cwd: os.tmpdir(), env: { ...env, ...start.env } as NodeJS.ProcessEnv, windowsVerbatimArguments: start.verbatim, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        return done(new Set());
      }
      const timer = setTimeout(() => {
        stopTree(child);
        done(new Set());
      }, 15_000);
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (d: string) => {
        if (out.length < 256 * 1024) out += d;
      });
      child.on('error', () => {
        clearTimeout(timer);
        done(new Set());
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        done(code === 0 ? readFeatureList(out) : new Set());
      });
    });
    featureCache.set(key, found);
    void found.then((list) => {
      if (!list.size) featureFailedAt.set(key, Date.now());
    });
  }
  return found;
}

/**
 * How long a tool that reports its start at once may stay silent before omnitrix stops it: two minutes, or
 * OMNITRIX_CLI_START_SEC. A healthy Codex prints its first event within a few seconds; once it has started,
 * it may think in silence until the job's own limit. Other tools print only at the end, so they get none.
 */
export function cliStartLimitMs(tool: CliTool): number | undefined {
  if (!tool.reportsStart) return undefined;
  const sec = Number(process.env.OMNITRIX_CLI_START_SEC);
  return Number.isFinite(sec) && sec > 0 ? Math.min(sec * 1000, MAX_TIMER) : 120_000;
}

// Node runs a timer set beyond this (about 24.8 days) after 1 ms instead
const MAX_TIMER = 2_147_483_647;
// how long output may still arrive after a tool has exited
const EXIT_GRACE_MS = 3000;

/** The file with an account's tokens, where its tool keeps them in one. */
function tokenFileOf(account: Account, kind: 'tokenFile' | 'privateFile' = 'tokenFile'): string | undefined {
  const file = account.driver === 'cli' && CLI_TOOLS[providerTool(account.provider)]?.[kind];
  const folder = codexFolder(account);
  // a config edited by hand can hold anything
  return file && typeof folder === 'string' ? path.join(folder, file) : undefined;
}

// kept for a config that is damaged while the server runs, as keyNamesSeen
const tokenFilesSeen = new Set<string>();
let accountsSeen: Account[] = [];

/** Files that hold keys or tokens, or may do so, and that no task needs: those of every account, omnitrix's own, and the user's own of Claude Code and Codex. */
function secretPaths(): string[] {
  try {
    for (const a of loadConfig().accounts) {
      for (const file of [tokenFileOf(a), tokenFileOf(a, 'privateFile')]) if (file) tokenFilesSeen.add(file);
    }
  } catch {
    // a damaged config must not stop the workers
  }
  const own = [path.join(os.homedir(), '.claude', '.credentials.json'), path.join(userCodexFolder(), 'auth.json')];
  return [...new Set([files.secrets(), ...own, ...tokenFilesSeen].map((f) => path.resolve(f)))];
}

/** A deny rule of Claude Code for one file: // begins a full path, with the drive as its first folder, and * ? [ ] are signs of a pattern. */
export const claudeRule = (file: string) => `Read(/${file.replace(/\\/g, '/').replace(/^([a-z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`).replace(/[*[\]]/g, '?')})`;

/**
 * Reads the tokens of the CLI accounts into memory, so that they are noticed in what a worker sends back: one that runs
 * commands can open the files of all of them. Asked before and after a task, since the program may renew its sign-in.
 */
export function learnSignIns(...more: Account[]): void {
  try {
    accountsSeen = loadConfig().accounts;
  } catch {
    // a worker or the user can damage the config at any time, and this also runs where a program ends
  }
  for (const account of [...accountsSeen, ...more]) {
    try {
      const file = tokenFileOf(account);
      if (file) keepSignIn(account.id, tokensIn(readSignInFile(file)));
    } catch {
      // not signed in, held by the program for a moment, or an account that is damaged in the config
    }
  }
}

export async function runCli(req: DriverRequest, edit: boolean, via?: { tool: CliTool; env: Record<string, string> }): Promise<DriverResult> {
  const { account } = req;
  // an abort listener added now would never fire for a job that was already cancelled
  if (req.signal?.aborted) throw new DriverError('cancelled', 'cancelled');
  const tool = via?.tool ?? CLI_TOOLS[providerTool(account.provider)];
  if (!tool) throw new DriverError(`unknown CLI tool for provider ${account.provider}`, 'bad_request');
  if (req.model && !SAFE_ARG.test(req.model)) throw new DriverError(`unsafe model name: ${req.model}`, 'bad_request');
  if (req.advisor && !ADVISOR_NAME.test(req.advisor)) throw new DriverError(`unsafe advisor model name: ${req.advisor}`, 'bad_request');

  const resolved = resolveCommand(tool.command);
  // Routing leaves out an account without its program (missingProgram), so this is one that went away a moment ago,
  // or "omnitrix test". No sign-in error: once the program is back, the account works.
  if (!resolved) throw new DriverError(notInstalled(tool), 'network');
  // routing looked already; the user may have added such a file since
  const blocked = via ? undefined : existingSignInBlocked(account, resolved.shell);
  if (blocked) throw new DriverError(blocked, 'network');

  const tempCwd = req.cwd ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-'));
  const cwd = req.cwd ?? tempCwd!;
  const outFile = path.join(os.tmpdir(), `omnitrix-out-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  const folder = codexFolder(account);
  const profile = folder ? profileEnv(tool, folder) : {};
  const off = tool.id === 'codex' && !via && req.lean ? leanFeatures(await codexFeatures(resolved, childEnv(process.env, profile))) : [];
  const removeTemporary = (settings?: string) => {
    for (const left of [settings, tempCwd]) {
      try {
        if (left) fs.rmSync(left, { recursive: true, force: true });
      } catch {
        // held by another program; the reason why the tool did not start counts more
      }
    }
  };
  const otherAccount = tool.id === 'copilot' && !via ? await otherSignIn(account, resolved, req.signal) : undefined;
  if (otherAccount && !req.signal?.aborted) {
    removeTemporary();
    throw otherAccount;
  }
  if (req.signal?.aborted) {
    removeTemporary();
    throw new DriverError('cancelled', 'cancelled');
  }
  const settings = tool.settings && settingsFile(outFile);
  if (settings) fs.writeFileSync(settings, JSON.stringify(tool.settings!({ edit, cwd })), { mode: 0o600, flag: 'wx' });
  // on Windows through the helper that stops what the tool leaves running (see contain.ts)
  const start = contained(launch(resolved, tool.args({ model: req.model, edit, cwd, outFile, effort: req.effort, off, advisor: req.advisor, web: req.web, existing: via ? undefined : account.existingSignIn, shell: resolved.shell })));
  if (start.error) {
    removeTemporary(settings);
    throw new DriverError(`cannot start ${tool.command} safely: ${start.error}`, 'bad_request');
  }

  // never let the parent's keys leak into a worker, which may run whatever a prompt asks
  // an advisor saved in the profile with /advisor would otherwise run on every task; omnitrix decides per task
  const advisorOff = tool.id === 'claude' && !req.advisor ? { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' } : {};
  const env = childEnv(tool.id === 'copilot' ? withoutCopilotSettings() : process.env, via ? { ...via.env, ...start.env } : { ...profile, ...(tool.env?.(account) ?? {}), ...advisorOff, ...start.env });
  if (tool.id === 'opencode' && !edit) env.OPENCODE_CONFIG_CONTENT = JSON.stringify(OPENCODE_READ_ONLY);
  // some tools (OpenCode among them) take their folder from PWD, which still names the parent's folder
  env.PWD = cwd;
  if (tool.id === 'opencode') Object.assign(env, openCodeAlone(req.cwd, env.OPENCODE_CONFIG_CONTENT));
  Object.assign(env, stopLookingAbove(tool.id, cwd, !!tempCwd));

  const learn = () => learnSignIns(account);
  learn();
  const fullPrompt = req.system ? `${req.system}\n\n${req.prompt}` : req.prompt;

  return await new Promise<DriverResult>((resolve, rejected) => {
    // an agent's events also hold what its commands printed, so a file it opened shows here even when no answer names it
    const seen = (text = '') => {
      learn();
      const signIn = lookForSignIns(stdout, stderr, text);
      return signIn ? { signIn } : {};
    };
    const reject = (err: DriverError) => rejected(Object.assign(err, seen()));
    const child = spawn(start.file, start.args, {
      cwd,
      env: env as NodeJS.ProcessEnv,
      windowsVerbatimArguments: start.verbatim,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let finished = false;
    let silentStart: NodeJS.Timeout | undefined;
    const finish = (fn: () => void) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(silentStart);
      req.signal?.removeEventListener('abort', onAbort);
      fs.rm(outFile, { force: true }, () => {});
      try {
        if (settings) fs.rmSync(settings, { force: true });
      } catch {
        // held by another program, such as a virus scanner; it holds no key, and the answer counts
      }
      if (tempCwd) fs.rm(tempCwd, { recursive: true, force: true }, () => {});
      fn();
    };
    const timer = setTimeout(() => {
      stopTree(child);
      finish(() => reject(new DriverError(`${tool.command} did not finish in ${Math.round(req.timeoutMs / 1000)}s`, 'timeout')));
    }, Math.min(req.timeoutMs, MAX_TIMER));
    const onAbort = () => {
      stopTree(child);
      finish(() => reject(new DriverError('cancelled', 'cancelled')));
    };
    req.signal?.addEventListener('abort', onAbort, { once: true });
    const startLimit = cliStartLimitMs(tool);
    silentStart = startLimit === undefined ? undefined : setTimeout(() => {
      stopTree(child);
      finish(() => reject(new DriverError(`${tool.command} printed nothing in ${Math.round(startLimit / 1000)} s after it started, so it was stopped`, 'timeout')));
    }, startLimit);
    child.on('close', () => clearTimeout(silentStart));
    // 'close' waits for every copy of the output pipes, and a helper the tool started can keep one open long after
    // the tool itself has exited; a short wait for the last output, then the helpers go and the pipes are closed
    child.on('exit', () => {
      const grace = setTimeout(() => {
        stopTree(child);
        child.stdout.destroy();
        child.stderr.destroy();
      }, EXIT_GRACE_MS);
      child.on('close', () => clearTimeout(grace));
    });
    // A helper that let go of the output pipes keeps running after the tool: a shell, a test watcher or an MCP
    // server. On Linux and macOS it stays in the tool's process group, which goes once the tool is done. On Windows,
    // a node-based tool's own job object closes as it exits and stops the programs that tool started directly. The
    // job lets their children leave it, so a helper started by a native program (cmd.exe, codex.exe, a native agent)
    // runs on until omnitrix exits; taskkill cannot find it once its parent is gone. Containing those needs a job
    // object without that exception, which Node cannot make and a PowerShell launcher could not compile in time.
    if (process.platform !== 'win32') child.on('close', () => stopTree(child));

    // decoded as one stream, so a character split across two chunks stays whole
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const readStep = tool.step && req.onOutput ? stepReader(tool.step, req.onOutput) : undefined;
    child.stdout.on('data', (d: string) => {
      clearTimeout(silentStart);
      req.onOutput?.();
      readStep?.(d);
      // the tools write their result and token counts last, so a very long output keeps its end
      stdout += d;
      if (stdout.length > 2 * MAX_OUTPUT) stdout = stdout.slice(-MAX_OUTPUT);
    });
    child.stderr.on('data', (d: string) => {
      req.onOutput?.();
      // the reason a tool stopped comes last, after any progress lines, so the end is kept
      stderr += d;
      if (stderr.length > 400_000) stderr = stderr.slice(-200_000);
    });
    child.on('error', (err) => finish(() => reject(new DriverError(`cannot start ${tool.command}: ${err.message}`, 'network'))));
    child.on('close', (code) => {
      // read the -o file before finish() deletes it
      let parsed: ReturnType<CliTool['parse']>;
      try {
        parsed = tool.parse(stdout, outFile);
      } catch (err) {
        parsed = { text: '', inputTokens: 0, outputTokens: 0, error: String(err) };
      }
      finish(() => {
        // an agent that edited files may finish without a closing message; the diff is the result then
        const editedQuietly = edit && code === 0 && !parsed.error;
        // text from a tool that then crashed may be cut off, so only a clean exit counts; or a whole JSON answer after
        // which Node.js itself failed to close (seen on Windows in some runs of Gemini CLI 0.74.1)
        const whole = code === 0 || (stderr.includes('Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)') && tool.parse === parseGeminiStyle && !!answerJson(stdout));
        if ((parsed.text && !parsed.error && whole) || editedQuietly) {
          resolve({ text: parsed.text || '(no summary from the agent; see the diff)', inputTokens: parsed.inputTokens, outputTokens: parsed.outputTokens, costUsd: parsed.costUsd, cut: parsed.cut, refused: tool.refused?.(stdout, stderr), quota: parsed.quota, ...seen(parsed.text) });
          return;
        }
        // a sign-in renewed during the task is hidden in the error too
        learn();
        const notStarted = couldNotStart(code, stderr, start.mark);
        if (notStarted) {
          reject(new DriverError(`cannot start ${tool.command}: ${redact(notStarted)}`, 'network'));
          return;
        }
        // A tool's own failure message counts even after an answer (Codex reports a used-up plan after its last
        // message). Plain output with no JSON in it is the tool's own message here, so it counts too. JSON output is
        // not read: its events hold what the worker's commands printed (a git push refused with a 403), and the
        // tool's own failure in them is already in said.
        const said = [parsed.error, parsed.failure].find((s): s is string => typeof s === 'string' && s !== '') ?? '';
        const plain = !lines(stdout).length && !answerJson(stdout);
        // Invisible format characters go before redact, so one inside a key cannot hide it; line separators and 8-bit
        // control codes become spaces. The cut comes last, since half a key is no longer recognised as one.
        const clean = (printed: string) => redact(stripTerminalCodes(printed.slice(-200_000)).replace(/\p{Cf}/gu, '').replace(/[\p{Zl}\p{Zp}\x80-\x9f]/gu, ' '), printed.length >= 200_000);
        const detail = (clean(said) + '\n' + clean(stderr).slice(-1500) + (plain ? '\n' + clean(stdout).slice(-500) : '')).trim();
        const own = tool.classify?.(detail);
        const kind = own?.kind ?? classifyCliError(detail);
        const hidden = tool.id === 'copilot' && ['unknown', 'server'].includes(kind) ? hiddenWithGh() : undefined;
        // What the program printed can hold text its worker wrote, so it goes to Claude as one quoted string: no line
        // of it can pass for omnitrix's own words.
        reject(new DriverError(`${tool.command} exited with code ${code}: ${detail ? quoteCut(detail, QUOTED_CHARS) : 'no output'}${hidden ? `. ${hidden}` : ''}`, kind, undefined, own?.retryAfterMs));
      });
    });
    child.stdin.on('error', () => {
      /* the tool may exit before reading stdin; the close handler reports it */
    });
    child.stdin.end(tool.input ? tool.input(fullPrompt) : fullPrompt);
  });
}

// Windows writes it "Path"; a second spelling next to it would leave it open which one counts
const pathName = () => Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';

/** Which GitHub account Copilot would use for a task of this account. */
async function copilotStatus(account: Account, resolved: Resolved, signal?: AbortSignal): Promise<CopilotStatus | undefined> {
  const tool = CLI_TOOLS.copilot!;
  const start = launch(resolved, ['--headless', '--no-auto-update', '--stdio']);
  if (start.error) return undefined;
  return askCopilotAccount(start, childEnv(withoutCopilotSettings(), { ...profileEnv(tool, account.profileDir!), ...tool.env!(account), ...start.env }), stopTree, { signal });
}

/** Why a task must not start: Copilot would run it on a sign-in that the user did not make for this account. */
async function otherSignIn(account: Account, resolved: Resolved, signal?: AbortSignal): Promise<DriverError | undefined> {
  const fix = `run: omnitrix login ${account.id}`;
  const own = account.profileDir ? savedAccount(account.profileDir) : undefined;
  if (!own) return new DriverError(`this Copilot account has no sign-in of its own yet; ${fix}`, 'auth');
  const status = await copilotStatus(account, resolved, signal);
  const hidden = hiddenWithGh();
  if (!status) return new DriverError(`Copilot did not say which GitHub account it would use, so the task was not started; an update of Copilot may help${hidden ? `. ${hidden}` : ''}`, 'network');
  const why = notOwnAccount(status, own);
  if (!why) return undefined;
  // "not signed in" may also be a moment without internet, and `auth` keeps the account out until the user signs in
  return status.signedIn ? new DriverError(`${why}, so the task was not started; ${fix}`, 'auth') : new DriverError(`${why}, so the task was not started; if this stays so, ${fix}`, 'network');
}

/** After `copilot login`: notes which GitHub account the user signed in. It throws when Copilot would use another sign-in. */
export async function confirmCopilotSignIn(account: Account): Promise<string> {
  const resolved = resolveCommand('copilot');
  if (!resolved) throw new Error(notInstalled(CLI_TOOLS.copilot!));
  if (!account.profileDir) throw new Error(`${account.id} has no profile folder of its own`);
  const file = path.join(account.profileDir, COPILOT_ACCOUNT_FILE);
  fs.rmSync(file, { force: true });
  const status = await copilotStatus(account, resolved);
  if (!status) throw new Error('Copilot did not say which GitHub account it uses, so omnitrix gives it no tasks; an update of Copilot may help');
  const why = notOwnAccount(status);
  if (why) throw new Error(`${why}, so omnitrix gives it no tasks`);
  fs.writeFileSync(file, JSON.stringify({ host: status.host, login: status.login }), { mode: 0o600 });
  return status.login!;
}

/** Which CLI tool a provider runs, from the provider catalog. */
export function providerTool(provider: string): string {
  return getProvider(provider)?.cli ?? provider;
}

const notInstalled = (tool: CliTool) => `"${tool.command}" is not installed or not on PATH; to install it, ${tool.install}`;

// when a program was last looked for in vain, by the same key as resolveCommand's
const missedAt = new Map<string, number>();
const MISS_MS = 5_000;
// and when it was last found: an update takes a program away for a moment, and jobs that wait for it should not fail
const foundAt = new Map<string, number>();
const GONE_MS = 120_000;

/**
 * Why an account cannot work on this computer at all: the agent program it runs is not here. The account is not marked
 * for it, so it works again as soon as the program is installed. Routing asks on every pass, and a search for a program
 * that is missing reads every PATH folder, so a miss is kept for a few seconds. A program that was here in the last two
 * minutes does not count as missing: a task sent to it meanwhile fails as with a lost connection, and waits.
 * An account on the user's own Codex sign-in also stops while their folder holds settings that Codex cannot leave out.
 */
export function missingProgram(account: Account): string | undefined {
  const tool = account.driver === 'cli' ? CLI_TOOLS[providerTool(account.provider)] : undefined;
  if (!tool) return undefined;
  const key = lookupKey(tool.command);
  const now = Date.now();
  if (now - (missedAt.get(key) ?? 0) >= MISS_MS) {
    const found = resolveCommand(tool.command);
    if (found) {
      foundAt.set(key, now);
      return existingSignInBlocked(account, found.shell);
    }
    missedAt.set(key, now);
  }
  return now - (foundAt.get(key) ?? 0) < GONE_MS ? existingSignInBlocked(account) : notInstalled(tool);
}

/**
 * Whether an account that signs in with a plan has not done so yet, as far as omnitrix knows: no sign-in, answer
 * or refusal is on record for it, and its profile folder holds no sign-in made without omnitrix. It can be wrong
 * for a tool whose sign-in file omnitrix does not know, so it is shown to the user, and routing does not use it.
 */
export function neverSignedIn(account: Account, health: AccountHealth | undefined): boolean {
  // without a profile folder of its own, the tool uses the sign-in the user already has
  const folder = codexFolder(account);
  if (account.driver !== 'cli' || account.apiKey || health || !folder) return false;
  const file = CLI_TOOLS[providerTool(account.provider)]?.loginFile;
  try {
    return !file || !fs.readdirSync(folder).includes(file);
  } catch {
    return true;
  }
}

/** Run the tool's own login inside the account's profile folder, in this terminal. */
export function loginCli(account: Account): number {
  const tool = CLI_TOOLS[providerTool(account.provider)];
  if (!tool) throw new Error(`unknown CLI tool for provider ${account.provider}`);
  const resolved = resolveCommand(tool.command);
  if (!resolved) throw new Error(notInstalled(tool));
  const start = launch(resolved, tool.loginArgs);
  if (start.error) throw new Error(`cannot start ${tool.command} safely: ${start.error}`);
  const env = childEnv(tool.id === 'copilot' ? withoutCopilotSettings() : process.env, { ...(account.profileDir ? profileEnv(tool, account.profileDir) : {}), ...start.env });
  const r = spawnSync(start.file, start.args, { stdio: 'inherit', env, windowsVerbatimArguments: start.verbatim });
  return r.status ?? 1;
}

/**
 * The Codex sign-in that is already on this computer, if omnitrix can use it: its folder, or why not. Nothing when nobody
 * is signed in there. The official program is asked; omnitrix does not open the sign-in file here, and does not pass on what the
 * program says, because with an API key that holds part of the key.
 */
export function findExistingSignIn(): { folder: string } | { why: string } | undefined {
  const folder = userCodexFolder();
  // a worker's own folder is no sign-in of the user
  if (inside(folder, files.profiles())) return undefined;
  try {
    if (!fs.readdirSync(folder).includes(CLI_TOOLS.codex!.loginFile!)) return undefined;
  } catch {
    return undefined;
  }
  const resolved = resolveCommand('codex');
  if (!resolved) return undefined;
  const name = settingsInTheWay(folder, resolved.shell);
  if (name) return { why: `your Codex folder holds ${inTheWay(name)}` };
  const ask = (args: string[]) => {
    const start = launch(resolved, args);
    if (start.error) return undefined;
    const r = spawnSync(start.file, start.args, { cwd: os.tmpdir(), env: childEnv(process.env, { CODEX_HOME: folder, ...start.env }), encoding: 'utf8', timeout: 15_000, windowsHide: true, windowsVerbatimArguments: start.verbatim, stdio: ['ignore', 'pipe', 'pipe'] });
    return r.status === 0 ? `${r.stdout}\n${r.stderr}` : undefined;
  };
  const status = ask(['login', 'status', ...FILE_STORE]);
  if (!status) return undefined;
  if (!/^Logged in using ChatGPT\s*$/m.test(status)) return { why: 'your Codex is not signed in with a ChatGPT plan' };
  const help = ask(['exec', '--help']) ?? '';
  if (!help.includes('--ignore-user-config') || !help.includes('--ignore-rules')) return { why: 'this Codex is too old to leave your settings out of a task; update it with "npm install -g @openai/codex"' };
  return { folder };
}
