#!/usr/bin/env node
// The omnitrix command line: add and manage accounts, check usage, and wire omnitrix into Claude Code.
// It reads and writes the same files in ~/.omnitrix that the MCP server uses.
import { Command, Option } from 'commander';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { allowHeld, heldSettings, notSeen, sharedFolder, showHeld } from './git-guard.js';
import { settingName } from './git-settings.js';
import { asTheyAre, compareRunning } from './git-watch.js';
import { gitSync } from './programs.js';
import { fileURLToPath } from 'node:url';
import { serveDashboard } from './dashboard.js';
import { DEFAULT_PORT, dashboardOpening, ensureDashboard, paneHint, stopDashboard } from './dashboard-launch.js';
import { accessHelp, lacksKey, missingKey, notPulled, refusalIsOver, setKeyCommand } from './drivers/http.js';
import { discoverModels, runDriver, upgradeCodexModels } from './drivers/index.js';
import { hiddenWithGh, savedAccount } from './copilot.js';
import { ADVISOR_NAME, CLI_TOOLS, confirmCopilotSignIn, findExistingSignIn, launch, loginCli, missingProgram, neverSignedIn, providerTool, resolveCommand } from './drivers/cli.js';
import { Engine } from './engine.js';
import { codexFolder, saysYes, signInCommand } from './existing-signin.js';
import { freeSeat, takeSeat } from './seats.js';
import { signInNote } from './sign-in-values.js';
import { heldEverywhere, verifySummary } from './verify.js';
import { checkLabel, cleanName } from './label.js';
import { FREE_ENDING, capped, freeIds, mergeModels, modelsFor, skipped, wanted } from './refresh.js';
import { basisOf, isChatModel, makeModel, statsKey } from './models.js';
import { loadStats } from './stats.js';
import { PROVIDERS, getProvider } from './providers.js';
import { renderStatusLine } from './statusline.js';
import { routeDef, routeList, subscriptionClaude } from './router.js';
import { deleteSecret, dropHealth, dropModel, ensureHome, files, findAccount, homeDir, homeMayBeShared, inside, JOB_ID, loadConfig, loadHealth, updateConfig, redact, readSecrets, resolveKey, sayName, sayNames, shortName, saveConfig, saveHealth, setSecret, uniqueAccountId, updateHealth, keyAsName, keyVariable, looksLikeKey } from './store.js';
import { applyJobs, describeApply } from './apply.js';
import { cleanOld } from './clean.js';
import { loadJob } from './job-file.js';
import { readSteps, stepsHidden } from './live.js';
import { progressLine } from './progress.js';
import { EFFORTS, DriverError, TASK_TYPES, type Account, type Config, type Job, type Limits, type RouteDef, type TaskType, type UsageRecord } from './types.js';
import { readsQuota, dropQuota, refreshQuotas, saveQuota } from './quota.js';
import { amount, formatTokens, MAX_RESERVE, readLedger, recordUsage, typicalLatency, wasChecked } from './usage.js';
import { describeDelegated } from './value.js';
import { checkLockfiles, describeLock } from './lockfile.js';
import { fromNpx, typeable } from './installed.js';
import { addNudgeHook, claudeDir, hasNudgeHook, hasPlugin, installSkill, isOurStatusLine, oldSkillNote, readClaudeSettings, removeNudgeHook, removeSkill } from './skill.js';
import { claudeProjectsDir, countNudges, formatOverhead, measureOverhead, resultTokens } from './overhead.js';
import { canTakeOver, findSessions, gitState, installed, interactiveArgs, openJobs, readSession, saveBrief, startWorker, writeBrief, type SessionBrief } from './handover.js';

/** The job records created since the given time, for report and overhead. */
function jobsSince(since: number): Job[] {
  const jobs: Job[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(files.jobs()).filter((f) => f.endsWith('.json'));
  } catch {
    // no jobs yet
  }
  const damaged: string[] = [];
  for (const name of names) {
    const j = loadJob(name.slice(0, -5));
    if (!j || j.createdAt < since) continue;
    if (j.damaged?.length) damaged.push(j.id);
    else jobs.push(j);
  }
  if (damaged.length) process.stderr.write(`omnitrix: left out ${damaged.length} job${damaged.length === 1 ? '' : 's'} with a damaged record: ${sayNames(damaged)}\n`);
  return jobs;
}

/** A typical answer time as people read it: "4.2 s", "38 s", or "-" when there is none yet. */
function seconds(ms: number | undefined): string {
  // the same form as the router's "typical 4.2 s"
  return ms === undefined ? '-' : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0).replace(/\.0$/, '')} s`;
}
import { detect } from './init.js';
import { describeSetup, readSetup, recordSetup } from './setup-time.js';
import { benchFile, benchSpec, benchTable, benchTasks, laneProblem, runBench } from './bench.js';
import type { BenchTask } from './bench-tasks.js';
import { keyInAddress, secretsInAddress, budgetFor, estimateCost, fingerprint, loadTeam, officialHost, parseTeam, periodStart, personSpend, readShared, reviewCode, shareRecord, teamAccounts, unpricedModels, validUser, type TeamFile } from './team.js';
import { buildReport, dayCount, formatReport } from './report.js';
import { driftHint } from './drift.js';
import { rate, unratable } from './rate.js';
import { VERSION } from './version.js';

// "omnitrix add" alone stops with an error, so a new user is sent to init, which finds and lists what it can connect
const NO_ACCOUNTS = 'no accounts yet. Run "omnitrix init" to find the AI tools, API keys and local models on this computer, or "omnitrix providers" to see every provider you can connect.';

const program = new Command();
program.name('omnitrix').description('One Claude brain, every AI account you have.').version(VERSION);
// Commands that rank or show models use Codex scores worked out by this version, as the MCP server does at start.
program.hook('preAction', (_, cmd) => {
  if (!['run', 'route', 'models', 'list'].includes(cmd.name())) return;
  try {
    upgradeCodexModels();
  } catch {
    // the saved scores still work; the next command tries again
  }
});

// The first commands of a plugin user, who has no "omnitrix" command: what they print can be typed as it stands.
program.hook('preAction', (_, cmd) => {
  if (!fromNpx() || !['init', 'add', 'login'].includes(cmd.name())) return;
  const log = console.log;
  console.log = (...parts) => log(...parts.map((p) => (typeof p === 'string' ? typeable(p) : p)));
});

/** For an id that does not exist, with the ones that do: the id is often not the name of the provider. */
function noAccount(id: string): string {
  const ids = loadConfig().accounts.map((a) => a.id);
  return `no account "${shortName(id)}"${ids.length ? `; the accounts are: ${ids.slice(0, 20).join(', ')}${ids.length > 20 ? ` and ${ids.length - 20} more` : ''}` : `: ${NO_ACCOUNTS}`}`;
}

/** Report a failure after network work without calling process.exit: exiting while a connection is still
 *  closing trips a libuv assertion on Windows (UV_HANDLE_CLOSING). Node exits once its handles are done. */
function fail(msg: string): void {
  process.stderr.write(`error: ${typeable(msg)}
`);
  process.exitCode = 1;
}

function die(msg: string): never {
  process.stderr.write(`error: ${typeable(msg)}\n`);
  process.exit(1);
}

/** A name checked with the same rule as the dashboard's, or the reason it cannot be used. */
function nameOrDie(text: string): string {
  const r = checkLabel(text);
  return 'error' in r ? die(r.error) : r.label;
}

/** The text after --key-env is saved and shown, so a key pasted there is refused, and not repeated in the message. */
function keyNameOrDie(name: string, example = 'DEEPSEEK_API_KEY'): string {
  if (!looksLikeKey(name)) return name;
  return die(`--key-env takes the name of a variable, such as ${example}, and what you gave looks like the key itself, so nothing was changed. Save the key in a variable and give the name of that variable, or use --key to let omnitrix save the key. If it is the name of a variable after all, set the variable first and run this again.`);
}

/** Team accounts come from the team file; a local change would be lost on the next load, so refuse it. */
function ownAccount(cfg: Config, id: string): Account {
  const acc = findAccount(cfg, id) ?? die(noAccount(id));
  if (acc.team) die(`${id} is managed by the team file ${cfg.settings.team?.file ?? ''}; change it there`);
  return acc;
}

// parseInt reads only the first digits, so "1e3" became a limit of 1 and "5abc" one of 5 without a word
/** A skill score. */
function score(v: string): number {
  const n = int(v);
  if (n > 10) throw new Error(`not a whole number from 0 to 10: ${v}`);
  return n;
}

function int(v: string): number {
  const n = /^\s*\d+\s*$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n)) throw new Error(`not a whole number of zero or more: ${v}`);
  return n;
}

/** The share of each limit that omnitrix leaves to the user, as "40" or "40%". */
function reservePercent(v: string): number {
  const n = /^\s*\d+\s*%?\s*$/.test(v) ? Number.parseInt(v, 10) : NaN;
  if (!(n >= 0 && n <= MAX_RESERVE)) throw new Error(`not a whole number from 0 to ${MAX_RESERVE}: ${v}`);
  return n;
}

// The address receives the API key with every request. Plain http is kept for providers on this computer or the local
// network (Ollama, LM Studio); anywhere else it would send the key in clear text. Team files already require https.
function baseUrl(v: string): string {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    // never repeated: it may hold a password or a key
    throw new Error('that is not a web address; give the whole address, such as https://api.example.com/v1');
  }
  if (keyInAddress(u) || redact(v) !== v) throw new Error('the address holds a password or a key, which would be saved with it in plain sight, so nothing was saved; leave it out of the address and give the key with --key-env NAME or --key');
  if (u.protocol === 'https:' && u.hostname) return v;
  if (u.protocol === 'http:' && nearHost(u.hostname)) return v;
  if (u.protocol === 'http:') throw new Error('use an https:// address; a key sent over http can be read on the way');
  throw new Error('that is not an http or https address; give one such as https://api.example.com/v1');
}

/** A host on this computer or a private network: loopback, *.localhost, *.local, a name without dots, or a private IPv4 or IPv6 address. */
function nearHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  // a name without dots (gpu-box) is normally a computer on the local network
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || /^[a-z0-9_-]+$/.test(h)) return true;
  if (h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h)) return true;
  const ip = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h)?.slice(1).map(Number);
  if (!ip) return false;
  const [a, b] = ip as [number, number];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

// port 0 would run on a random port that nobody finds again, and one above 65535 cannot be opened at all
function port(v: string): number {
  const n = int(v);
  if (n < 1 || n > 65535) throw new Error(`not a port from 1 to 65535: ${v}`);
  return n;
}

// parseFloat("abc") is NaN, which config.json saves as null, and a negative price lowered the team's spending
function price(v: string): number {
  const n = v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) throw new Error(`not a price in US dollars of zero or more: ${v}`);
  return n;
}

/** A list such as "codex-main,groq/llama-3.3" for a pin or a route; every account and model in it must exist. */
function targetsOrDie(accounts: Account[], list: string): string[] {
  const targets = list.split(',').map((x) => x.trim()).filter(Boolean);
  for (const t of targets) {
    const [acc, model] = [t.split('/')[0]!, t.split('/').slice(1).join('/')];
    const a = accounts.find((x) => x.id === acc) ?? die(noAccount(acc));
    if (model && !a.models.some((m) => m.id === model)) die(`account "${acc}" has no model "${model}"`);
  }
  return targets;
}

/** A misspelled provider in a ban would ban nothing, and its accounts would keep getting work. */
function knownProvider(id: string): void {
  if (!getProvider(id)) die(`unknown provider "${id}". Run "omnitrix providers".`);
}

function limitOptions(cmd: Command): Command {
  return cmd
    .option('--rpm <n>', 'requests per minute limit', int)
    .option('--r5h <n>', 'requests per 5 hours limit', int)
    .option('--rpd <n>', 'requests per day limit', int)
    .option('--rpw <n>', 'requests per week limit', int)
    .option('--tpd <n>', 'tokens per day limit', int)
    .option('--tpm <n>', 'tokens per month limit', int);
}

function limitsFrom(o: Record<string, any>, base: Limits = {}): Limits {
  const l = { ...base };
  if (o.rpm !== undefined) l.requestsPerMinute = o.rpm;
  if (o.r5h !== undefined) l.requestsPer5h = o.r5h;
  if (o.rpd !== undefined) l.requestsPerDay = o.rpd;
  if (o.rpw !== undefined) l.requestsPerWeek = o.rpw;
  if (o.tpd !== undefined) l.tokensPerDay = o.tpd;
  if (o.tpm !== undefined) l.tokensPerMonth = o.tpm;
  return l;
}

program
  .command('providers')
  .description('list the providers you can connect')
  .option('--free', 'only providers with a free tier or free allowance, and local ones')
  .action((o: { free?: boolean }) => {
    const groups: [string, (p: (typeof PROVIDERS)[number]) => boolean][] = [
      ['Agent CLIs (sign in with a subscription, can edit files)', (p) => p.driver === 'cli'],
      ['Hosted APIs', (p) => p.driver !== 'cli' && !p.local && !p.id.startsWith('custom')],
      ['On your own machine', (p) => !!p.local],
      ['Anything else', (p) => p.id.startsWith('custom')],
    ];
    for (const [title, test] of groups) {
      const shown = PROVIDERS.filter(test).filter((p) => !o.free || p.free || p.local);
      if (!shown.length) continue;
      console.log(`\n${title}`);
      for (const p of shown) {
        const pad = `\n  ${''.padEnd(17)} `;
        console.log(`  ${p.id.padEnd(17)} ${p.name}${p.tested ? ` (tested with a real account, ${p.tested})` : ''}${p.signup ? `${pad}${p.signup}` : ''}${p.keyEnv ? `${pad}reads its key from ${p.keyEnv} when neither --key nor --key-env is given` : ''}${p.note ? `${pad}${p.note}` : ''}`);
      }
    }
    console.log('\nOnly the providers marked as tested were run with a real account; the automated tests cover the drivers that the others share.');
    console.log('Add one with: omnitrix add <provider> --key-env NAME   (or --key, --base-url, --model)');
  });

limitOptions(
  program
    .command('add <provider>')
    .description('connect an account (API key, subscription CLI or local model)')
    .option('--label <text>', 'display name, e.g. "Hashim ChatGPT Plus"')
    .option('--owner <name>', 'who owns this account', 'me')
    .option('--id <id>', 'account id (default: made from the label, or from the provider id)')
    .option('--key <value>', 'API key, saved in the omnitrix secrets file')
    .option('--key-env <NAME>', 'read the API key from this environment variable instead of saving it')
    .option('--base-url <url>', 'API base URL (needed for custom providers and Cloudflare); https, or http on this computer or the local network', baseUrl)
    .option('--anthropic', 'use the provider\'s Anthropic-compatible endpoint')
    .option('--model <ids>', 'comma separated model ids (skips auto-discovery)')
    .option('--concurrency <n>', 'jobs at the same time on this account', int)
    .option('--trains-on-data', 'mark that this provider may train on your prompts')
    .option('--no-trains-on-data', 'mark that this provider does not train on your prompts')
    .option('--free-only', 'OpenRouter: use only the free models (ids ending in ":free"), for a key without credits')
    .option('--login', 'for CLI accounts: sign in right away')
    .option('--existing-signin', 'Codex: use the ChatGPT sign-in that your own Codex already has on this computer, without your Codex settings')
    .option('--no-existing-signin', 'Codex: do not ask about that sign-in'),
).action(addAccount);

/**
 * What a user must know before a Claude Code account on their own subscription does work: it is not free, and
 * the terms question is theirs to decide. Nothing here claims that one Claude model spends the limit more
 * slowly than another, because Anthropic does not document that.
 */
export function claudeWorkerWarning(id: string): string[] {
  return [
    'warning: this account runs Claude Code on your Claude subscription. It uses the same 5-hour and weekly limits as the Claude you talk to, whichever model it runs, so it is not free.',
    'omnitrix gives it a task only when no other account can take it, when a task names it with "use", or when a task names the route "claude".',
    "note: Anthropic's help center says that \"claude -p\", signed in with your Claude plan, draws from your plan's limits (https://support.claude.com/en/articles/15036540). Anthropic's Consumer Terms do not allow automated access except where Anthropic permits it, so read both and decide whether this use fits your plan.",
    `to pause it: omnitrix disable ${id}   to use it again: omnitrix enable ${id}   to remove it: omnitrix remove ${id}`,
    `optional: omnitrix set ${id} --advisor opus   (Claude Code consults that model on review and reasoning tasks; experimental, and every consultation uses the same limit)`,
  ];
}

/**
 * Signs in a CLI account. The provider may have refused it before, and that has no end time, so after a sign-in
 * that worked it takes tasks again. A rest for another reason, such as a used-up quota, stays as it is, and so
 * does the refusal of an account that uses a key, which a sign-in does not change.
 */
async function signIn(account: Account): Promise<number> {
  const code = loginCli(account);
  if (code !== 0 || account.apiKey) return code;
  if (account.provider === 'copilot') {
    try {
      const before = account.profileDir && savedAccount(account.profileDir);
      const login = await confirmCopilotSignIn(account);
      // nothing asks GitHub for the figures of the plan, so those of another plan would stay until the next month
      if (!before || before.login !== login) otherPlan(account.id);
      console.log(`${account.id} is signed in as ${login} on GitHub, and takes tasks only with that sign-in`);
      const hidden = hiddenWithGh();
      if (hidden) console.log(hidden);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }
  // a tool without a sign-in command only opens here, and it ends the same way when nobody signed in
  if (CLI_TOOLS[providerTool(account.provider)]!.loginArgs.length) updateHealth(account.id, (h) => (!h || h.unchecked || h.state === 'auth_error' ? { state: 'ready' } : undefined));
  else console.log(`now run: omnitrix test ${account.id}   (it checks the sign-in and lets the account take tasks)`);
  return code;
}

/** Forgets rests, paused models and limits that belong to the plan of the sign-in the account had before. */
function otherPlan(id: string, unchecked?: true): void {
  dropHealth(id);
  dropQuota(id);
  saveHealth({ [id]: { state: 'ready', unchecked } });
}

/** What omnitrix does with the sign-in of the user's own Codex, said before they are asked for it. */
const READS_SIGN_IN = 'It does not copy or save the sign-in. Before and after each task and test, it reads the tokens in that file, in memory only, to notice and hide them if a worker prints them.';

/** What the user is told when an account takes the Codex sign-in that was already there: whose it is, and the way back. */
function existingSignInNotes(id: string, folder: string, short = false): string[] {
  return [
    `${id} uses the Codex sign-in that you already have on this computer (${folder}), so its tasks count toward that ChatGPT plan.`,
    ...(short ? [] : [`omnitrix only starts the official codex program there. ${READS_SIGN_IN} It keeps your Codex settings, MCP servers, hooks, plugins, rules and memories out of the tasks.`]),
    `To give omnitrix a sign-in of its own later, run: omnitrix login ${id}`,
  ];
}

/** How long what waited in the input takes to arrive: lines pasted with the command, or typed before the question. */
const WAITING_INPUT_MS = 300;

/** Asks in this terminal. Input that was there before the question does not answer it, and a closed input is a no. */
function askYes(question: string): Promise<boolean> {
  // an input that closed at an earlier question sends no second "close", and the program would end here without a word
  if (process.stdin.readableEnded || process.stdin.destroyed) return Promise.resolve(false);
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let closed = false;
    rl.on('close', () => {
      closed = true;
      done(false);
    });
    setTimeout(() => {
      if (closed) return;
      // a line begun and not ended yet goes too
      if (rl.line) rl.write(null, { ctrl: true, name: 'e' });
      if (rl.line) rl.write(null, { ctrl: true, name: 'u' });
      rl.question(question, (answer) => {
        done(saysYes(answer));
        rl.close();
      });
    }, WAITING_INPUT_MS);
  });
}

/**
 * The user's own Codex folder for a new Codex account, when the flag or their answer says so. It is never taken without
 * one of the two. With --login, --id or --label the user means an account with a sign-in of its own.
 */
async function chooseExistingSignIn(cfg: Config, o: Record<string, any>): Promise<string | undefined> {
  if (o.existingSignin === false || (!o.existingSignin && (o.login || o.id || o.label !== undefined))) return undefined;
  const taken = cfg.accounts.find((a) => a.existingSignIn);
  const found = taken ? { why: `${taken.id} uses it already` } : findExistingSignIn();
  if (found && 'folder' in found) {
    if (o.existingSignin) return found.folder;
    if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
    console.log(`Your own Codex is signed in with a ChatGPT plan on this computer (${found.folder}). omnitrix would only start the official codex program there. ${READS_SIGN_IN}`);
    return (await askYes('Use that sign-in for omnitrix, without your Codex settings? [y/N] ')) ? found.folder : undefined;
  }
  if (!o.existingSignin) return undefined;
  const why = `the Codex sign-in on this computer cannot be used: ${found?.why ?? 'nobody is signed in to Codex here, or Codex keeps the sign-in in the keychain of the system'}`;
  // init goes on with the other tools, and the account gets a sign-in of its own as without the flag
  if (!o.fromInit) die(`${why}. Nothing was changed`);
  console.log(`${why}. The account gets a sign-in of its own.`);
  return undefined;
}

/** Agent CLIs that sign in with a plan and, as far as omnitrix knows, have not done so: each has its own empty profile. */
function needSignIn(): Account[] {
  const health = loadHealth();
  return loadConfig().accounts.filter((a) => a.enabled && a.driver === 'cli' && !a.apiKey && !missingProgram(a) && (refusalIsOver(a, health[a.id]) ? neverSignedIn(a, undefined) : neverSignedIn(a, health[a.id]) || health[a.id]?.state === 'auth_error'));
}

/**
 * Offers the sign-in of accounts that omnitrix knows nobody signed in. Without a login file it cannot know that, and the
 * user's own Codex is theirs to renew. Only a written yes starts the program.
 */
async function offerSignIn(accounts: Account[]): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;
  for (const a of accounts) {
    const tool = CLI_TOOLS[providerTool(a.provider)]!;
    if (a.existingSignIn || !tool.loginFile || !tool.loginArgs.length) continue;
    console.log(`\n${a.id} needs a sign-in of its own for omnitrix. The official ${tool.command} program does it, usually in your browser.`);
    if (!(await askYes('Sign in now? [y/N] '))) continue;
    try {
      const code = await signIn(a);
      if (code !== 0) console.log(`the sign-in did not finish (${tool.command} ended with code ${code})`);
    } catch (err) {
      console.log(err instanceof Error ? err.message : String(err));
    }
  }
}

// OpenAI: do not share one sign-in file between concurrent jobs (https://learn.chatgpt.com/docs/auth/ci-cd-auth)
const ONE_AT_A_TIME = 'an account on the sign-in of your own Codex runs one job at a time, because Codex may renew the sign-in while it works. For more at once, give omnitrix a sign-in of its own with "omnitrix login <id>"';

/** Shared by `add` and `init --apply`, so both connect an account in exactly the same way. */
async function addAccount(providerId: string, o: Record<string, any>): Promise<void> {
  const spec = getProvider(providerId);
  if (!spec) die(`unknown provider "${providerId}". Run "omnitrix providers".`);
  if (o.key && o.keyEnv) die('use either --key or --key-env, not both');
  ensureHome();
  const cfg = loadConfig();
  const label = o.label === undefined ? spec.name : nameOrDie(o.label);
  const id = o.id ? uniqueAccountId(cfg, o.id) : uniqueAccountId(cfg, label === spec.name ? spec.id : label);

  let driver = spec.driver;
  let baseUrl: string | undefined = o.baseUrl ?? spec.baseUrl;
  if (o.anthropic) {
    if (!spec.anthropicUrl && !o.baseUrl) die(`${spec.id} has no known Anthropic endpoint; pass --base-url`);
    driver = 'anthropic';
    baseUrl = o.baseUrl ?? spec.anthropicUrl;
  }
  if (driver !== 'cli' && !baseUrl) die(spec.baseUrlHint ? `this provider needs --base-url ${spec.baseUrlHint}` : 'this provider needs --base-url');
  if (driver === 'cli' && o.baseUrl) baseUrl = o.baseUrl;
  else if (driver === 'cli') baseUrl = undefined;

  let apiKey: string | undefined;
  if (o.keyEnv) apiKey = `env:${keyNameOrDie(o.keyEnv, spec.keyEnv)}`;
  else if (o.key) apiKey = 'secret';
  // a key already sitting in the usual environment variable is used without asking (also by CLIs that need one)
  else if (spec.keyEnv && process.env[spec.keyEnv]) apiKey = `env:${spec.keyEnv}`;
  if (!apiKey && driver !== 'cli' && !spec.local) die(`an API key is needed: --key-env ${spec.keyEnv ?? 'NAME'} or --key <value>${spec.keyEnv ? `. To save it in a variable, run: ${setKeyCommand(spec.keyEnv)}. Then open a new terminal and run this command again` : ''}`);
  const unset = apiKey?.startsWith('env:') && driver !== 'cli' && !spec.local && !process.env[apiKey.slice(4)] ? apiKey.slice(4) : undefined;
  // nothing to ask the provider with; with --model the user knows the models, and may set the key later
  if (unset && !o.model) die(`${unset} is not set in this terminal, so nothing was added. Run: ${setKeyCommand(unset)}. Then open a new terminal and run this command again.`);
  if (o.freeOnly) checkFreeOnly(spec.id);
  // Running the same add twice made a second account on the same key, which shares the first one's limits
  // and only splits its history. A second account on purpose gets its own --id.
  const sameUrl = (x?: string, y?: string) => (x ?? '').toLowerCase().replace(/\/+$/, '') === (y ?? '').toLowerCase().replace(/\/+$/, '');
  const twin = !o.id && cfg.accounts.find((a) => a.provider === spec.id && sameUrl(a.baseUrl, baseUrl) && a.driver === driver && ((apiKey?.startsWith('env:') && a.apiKey === apiKey) || (spec.local && !apiKey && !a.apiKey)));
  if (twin) die(`${twin.id} already connects ${spec.name}${apiKey ? ` with ${apiKey.slice(4)}` : ''}. Change it with "omnitrix set ${twin.id}", or pass --id to add a second account on purpose.`);

  // A plan signs in once, and every account of an agent program gets a profile of its own. So "add codex --login" after
  // init, which had added codex already, made a second account with nobody signed in.
  const same = driver === 'cli' && !o.id && o.label === undefined && !apiKey && !baseUrl && cfg.accounts.find((a) => a.provider === spec.id && !a.apiKey && !a.baseUrl && !a.team);
  if (same) die(`${same.id} already connects ${spec.name}. To sign it in, run: omnitrix login ${same.id}. To add another account of yours, give it a name of its own: omnitrix add ${spec.id} --label "My second account" --login`);

  if (o.existingSignin && spec.id !== 'codex' && !o.fromInit) die('--existing-signin works for Codex only');
  if (o.existingSignin && o.login) die('use either --existing-signin or --login, not both');
  const existingSignIn = spec.id === 'codex' ? await chooseExistingSignIn(cfg, o) : undefined;
  if (existingSignIn && (o.concurrency ?? 1) > 1) die(ONE_AT_A_TIME);

  const account: Account = {
    id,
    label,
    owner: o.owner,
    provider: spec.id,
    driver,
    baseUrl,
    apiKey,
    models: [],
    limits: limitsFrom(o, spec.limits ?? {}),
    concurrency: o.concurrency ?? (driver === 'cli' ? 1 : spec.local ? 1 : 2),
    enabled: true,
    trainsOnData: o.trainsOnData ?? !!spec.trainsOnData,
    ...(o.trainsOnData === false ? { saidNoTraining: true } : {}),
    ...(o.freeOnly ? { freeOnly: true } : {}),
    local: !!spec.local,
    priority: cfg.accounts.length,
    addedAt: new Date().toISOString(),
  };
  if (o.key) setSecret(id, o.key);

  if (driver === 'cli') {
    const tool = CLI_TOOLS[providerTool(spec.id)];
    account.profileDir = path.join(files.profiles(), id);
    fs.mkdirSync(account.profileDir, { recursive: true });
    tool?.initProfile?.(account.profileDir);
    if (existingSignIn) account.existingSignIn = existingSignIn;
  }

  if (o.model) {
    account.models = freeIds(account, String(o.model).split(',').map((s) => s.trim()).filter(Boolean)).map((m) => makeModel(m));
    if (!account.models.length) {
      if (o.key) deleteSecret(id);
      die('--free-only keeps only models whose id ends in ":free", and none of the given ones does');
    }
  } else if (driver === 'cli') {
    account.models = [makeModel('default')];
  } else {
    let advice = 'no models found; pass them with --model id1,id2';
    let reached = true;
    try {
      const found = wanted(account, await discoverModels(account));
      account.models = await modelsFor(account, capped(account, found));
      console.log(`found ${found.length} models`);
      if (spec.id === 'ollama' && !found.length) advice = 'Ollama has no chat model yet. Get one with "ollama pull <model>", using a name from https://ollama.com/library, then run this command again.';
    } catch (err) {
      console.log(`could not list models (${err instanceof Error ? redact(err.message) : err})`);
      if (err instanceof DriverError && err.kind === 'network' && err.status === undefined && !spec.local) {
        reached = false;
        advice = 'nothing was added. Check your internet connection, then run this command again.';
      }
      if (err instanceof DriverError && err.kind === 'auth' && err.status !== undefined) {
        const where = apiKey?.startsWith('env:') ? ` in ${apiKey.slice(4)}` : '';
        advice = resolveKey(account) ? `the provider refused this key, so nothing was added. Check the key${where} and run this command again.` : 'this server asks for an API key, so nothing was added. Name the variable that holds it with --key-env NAME.';
        // a key can be valid without the right to list models, which providers answer with 403
        if (err.status === 403) advice += ' If the key is right but may not list models, name them with --model id1,id2.';
        else {
          if (o.key) deleteSecret(id);
          fail(advice);
          return;
        }
      }
    }
    if (!account.models.length && spec.models?.length && reached) account.models = spec.models.map((m) => makeModel(m));
    if (!account.models.length) {
      if (o.key) deleteSecret(id);
      fail(advice);
      return;
    }
  }

  updateConfig((latest) => {
    // another command may have added an account with this id while this one asked the provider
    if (findAccount(latest, id)) die(`an account "${id}" was added meanwhile; run the command again`);
    if (existingSignIn && latest.accounts.some((a) => a.existingSignIn)) die('another account took that sign-in meanwhile; run the command again');
    latest.accounts.push(account);
  });
  console.log(`added ${id} (${spec.name}, ${account.models.length} model${account.models.length === 1 ? '' : 's'}, owner ${account.owner})`);
  if (spec.note && !o.fromInit) console.log(`note: ${spec.note}`);
  // without this, a new user with only such an account sees it as ready while every ordinary task is refused
  if (account.trainsOnData && loadConfig().settings.protectPrivate) {
    console.log(`note: omnitrix gives ${id} only tasks marked public, because the provider may train on prompts, and a task is private unless it says otherwise. If your terms with the provider rule that out, run: omnitrix set ${id} --no-trains-on-data. For private tasks, connect another account as well.`);
  }
  if (subscriptionClaude(account)) for (const line of claudeWorkerWarning(id)) console.log(line);
  if (account.owner !== 'me' && ['claude-code', 'antigravity', 'copilot'].includes(spec.id)) {
    console.log('warning: Anthropic, Google and GitHub do not allow letting other people use an account. Use accounts you own.');
  }
  // agy keeps its sign-in in the system's store for secrets, once for each user of the computer, not in the profile folder
  if (spec.id === 'antigravity' && cfg.accounts.some((a) => a.provider === spec.id)) {
    console.log('warning: agy keeps one sign-in for each user of this computer, so your Antigravity accounts here would all use the same Google plan. Keep only one.');
  }
  const absent = missingProgram(account);
  if (absent) {
    console.log(`${id} cannot work yet: ${absent}. Then run: omnitrix ${account.apiKey ? 'test' : 'login'} ${id}`);
    if (o.login) process.exitCode = 1;
    return;
  }
  if (spec.id === 'codex' && !account.apiKey && !o.fromInit) {
    console.log(`tip: ChatGPT and Codex share one allowance. To keep part of it for your own use, 40% for example, run: omnitrix set ${id} --reserve 40`);
  }
  if (driver === 'cli') {
    if (o.login) {
      const code = await signIn(account);
      if (code !== 0) console.log(`login exited with code ${code}; try again with: omnitrix login ${id}`);
    } else if (existingSignIn) {
      for (const line of existingSignInNotes(id, existingSignIn, o.fromInit && !o.existingSignin)) console.log(line);
    } else if (!account.apiKey && !o.fromInit) {
      // each CLI account has its own empty profile, so it must sign in once before it can run jobs
      console.log(`next: omnitrix login ${id}`);
    }
  }
  if (unset) console.log(`${id} cannot work yet: ${unset} is not set in this terminal. Run: ${setKeyCommand(unset)}. Then open a new terminal and restart Claude Code.`);
  // init says it once, at its end, for all accounts together
  if (!o.fromInit) console.log(`not checked yet; check it with: omnitrix test ${id}`);
}

program
  .command('login <id>')
  .description('sign in a CLI account inside its own profile folder')
  .option('--existing-signin', 'Codex: use the ChatGPT sign-in that your own Codex already has on this computer instead, without your Codex settings')
  .action(async (id: string, o: { existingSignin?: boolean }) => {
    const cfg = loadConfig();
    const acc = findAccount(cfg, id) ?? die(noAccount(id));
    if (acc.driver !== 'cli') die(`${id} uses an API key; nothing to sign in`);
    if (o.existingSignin) {
      if (acc.provider !== 'codex' || acc.apiKey) die('--existing-signin works for Codex accounts without an API key only');
      const folder = (await chooseExistingSignIn({ ...cfg, accounts: cfg.accounts.filter((a) => a.id !== id) }, o))!;
      updateConfig((latest) => {
        const a = ownAccount(latest, id);
        a.existingSignIn = folder;
        a.concurrency = 1;
      });
      otherPlan(id, true);
      for (const line of existingSignInNotes(id, folder)) console.log(line);
      console.log(`not checked yet; check it with: omnitrix test ${id}`);
      return;
    }
    try {
      // the sign-in goes into the account's own profile, so the one of the user's own Codex stays as it is
      const code = await signIn(acc);
      if (code === 0 && acc.existingSignIn) {
        updateConfig((latest) => void delete ownAccount(latest, id).existingSignIn);
        otherPlan(id);
        console.log(`${id} now uses its own sign-in, and no longer the one of your own Codex, which was not changed`);
      }
      process.exit(code);
    } catch (err) {
      die(err instanceof Error ? err.message : String(err));
    }
  });

program
  .command('list')
  .alias('status')
  .description('show all accounts with usage and what is left')
  .option('--json', 'print JSON')
  .action(async (o) => {
    await refreshQuotas(loadConfig().accounts, 60_000, 5_000);
    const pool = new Engine().pool();
    if (o.json) return console.log(JSON.stringify(pool, null, 2));
    if (!pool.length) return console.log(NO_ACCOUNTS);
    // the MCP server's module loads its SDK; only this listing needs it
    const { availableLine, describeAccount } = await import('./mcp.js');
    console.log(`${availableLine(pool)}   (data: ${homeDir()})\n`);
    for (const a of pool) console.log(describeAccount(a));
  });

program
  .command('rename <id> <name...>')
  .description('give an account the name shown everywhere; emoji and any language are fine, e.g. omnitrix rename my-gemini "🚀 Fast Gemini"')
  .action((id: string, words: string[]) => {
    const name = nameOrDie(words.join(' '));
    let before = '';
    updateConfig((cfg) => {
      const acc = ownAccount(cfg, id);
      before = acc.label;
      acc.label = name;
    });
    // a name saved by an older version may hold characters that a terminal acts on, so the old one is shown cleaned
    console.log(before === name ? `${id} is already called ${name}` : `${id} is now called ${name} (was ${cleanName(before)})`);
  });

limitOptions(
  program
    .command('set <id>')
    .description('change an account: label, owner, limits, reserve, concurrency, priority, key, base URL, effort, advisor, free models only, and whether it trains on prompts')
    .option('--label <text>')
    .option('--owner <name>')
    .option('--concurrency <n>', 'jobs at the same time', int)
    .option('--priority <n>', 'lower is preferred when scores tie', int)
    .option('--reserve <percent>', 'start no new job while less than this share of a limit is left, from 0 to 90, so that the rest stays for your own use', reservePercent)
    .option('--no-reserve', 'use the whole limit again (the same as --reserve 0)')
    .option('--trains-on-data')
    .option('--no-trains-on-data')
    .option('--free-only', 'OpenRouter: use only the free models (ids ending in ":free")')
    .option('--no-free-only', 'use the paid models again; run "omnitrix models <id> --refresh" to get them back')
    .option('--key <value>')
    .option('--key-env <NAME>')
    .option('--base-url <url>', 'API base URL; https, or http on this computer or the local network', baseUrl)
    .addOption(new Option('--effort <level>', 'how hard reasoning models think when a task does not say; "auto" lets omnitrix choose from the kind of task on Codex accounts and leaves it to the model elsewhere ("model" means the same)').choices([...EFFORTS, 'auto', 'model']))
    .option('--advisor <model>', 'Claude subscription accounts: the model Claude Code consults as its advisor on review and reasoning tasks, such as opus; "off" turns it off'),
).action((id: string, o: Record<string, any>) => {
  if (o.key && o.keyEnv) die('use either --key or --key-env, not both');
  if (o.keyEnv) keyNameOrDie(o.keyEnv);
  const changed = updateConfig((cfg) => {
    const acc = ownAccount(cfg, id);
    if (o.reserve) acc.reserve = o.reserve;
    else if (o.reserve !== undefined) delete acc.reserve;
    if (o.label !== undefined) acc.label = nameOrDie(o.label);
    if (o.owner) acc.owner = o.owner;
    if (acc.existingSignIn && o.concurrency > 1) die(ONE_AT_A_TIME);
    if (o.concurrency !== undefined) acc.concurrency = Math.max(1, o.concurrency);
    if (o.priority !== undefined) acc.priority = o.priority;
    if (o.effort) acc.effort = o.effort === 'model' || o.effort === 'auto' ? undefined : o.effort;
    if (o.advisor !== undefined) {
      if (!subscriptionClaude(acc)) die(`${id} is not a Claude Code account on a Claude subscription; only those have an advisor`);
      if (o.advisor === 'off') delete acc.advisor;
      // Claude Code refuses to start with Haiku as the advisor
      else if (/haiku/i.test(o.advisor)) die('Haiku cannot act as an advisor; use opus, or sonnet for a Haiku worker');
      else if (ADVISOR_NAME.test(o.advisor)) acc.advisor = o.advisor;
      else die(`"${o.advisor}" is not a model name; use an alias such as opus, or a full model id`);
    }
    if (o.trainsOnData !== undefined) {
      acc.trainsOnData = o.trainsOnData;
      acc.saidNoTraining = o.trainsOnData ? undefined : true;
      delete acc.askTraining;
    }
    if (o.freeOnly === true) {
      checkFreeOnly(acc.provider);
      const kept = acc.models.filter((m) => m.id.endsWith(FREE_ENDING));
      if (!kept.length) die(`${id} has no free model in its list; run "omnitrix models ${id} --refresh" first`);
      acc.freeOnly = true;
      acc.models = kept;
    } else if (o.freeOnly === false) {
      delete acc.freeOnly;
    }
    if (o.baseUrl) acc.baseUrl = o.baseUrl;
    if (o.key) {
      setSecret(id, o.key);
      acc.apiKey = 'secret';
    } else if (o.keyEnv) {
      deleteSecret(id);
      acc.apiKey = `env:${o.keyEnv}`;
    }
    acc.limits = limitsFrom(o, acc.limits);
    return acc;
  });
  if (o.key || o.keyEnv) saveHealth({ [id]: { state: 'ready', unchecked: true } });
  console.log(`updated ${id}`);
  if (o.reserve) {
    console.log(`omnitrix starts no new job on ${id} while less than ${o.reserve}% of one of its limits is left. Jobs that already run are finished.`);
    const { requestsPerMinute: _speed, ...allowances } = changed.limits;
    if (!Object.values(allowances).some((n) => Number(n) > 0) && !(readsQuota(changed) && !changed.apiKey)) {
      console.log(`note: omnitrix knows no limit of ${id} that a reserve could count from, so nothing is held back yet. Set one with your real limit, for example: omnitrix set ${id} --rpd 1000 --reserve ${o.reserve}`);
    }
  } else if (o.reserve !== undefined) console.log(`${id} has no reserve now, so omnitrix may use all of its limits`);
});

for (const [name, value] of [['enable', true], ['disable', false]] as const) {
  program
    .command(`${name} <id>`)
    .description(`${name} an account`)
    .action((id: string) => {
      updateConfig((cfg) => {
        ownAccount(cfg, id).enabled = value;
      });
      // no record means that a CLI account has not signed in yet, as far as omnitrix knows (needSignIn)
      if (value) updateHealth(id, (h) => (h ? { state: 'ready', ...(h.state === 'ready' && !h.unchecked ? {} : { unchecked: true }) } : undefined));
      console.log(`${id} ${value ? 'enabled' : 'disabled'}`);
    });
}

program
  .command('remove <id>')
  .description('remove an account (its CLI profile folder is kept unless --purge)')
  .option('--purge', 'also delete the profile folder with the saved login')
  .action((id: string, o) => {
    const acc = updateConfig((cfg) => {
      const found = ownAccount(cfg, id);
      cfg.accounts = cfg.accounts.filter((a) => a.id !== id);
      return found;
    });
    deleteSecret(id);
    dropHealth(id);
    // only a folder omnitrix made for the account is deleted; a profile set to a folder of the user's own is kept
    const purge = o.purge && acc.profileDir && inside(acc.profileDir, files.profiles()) && !inside(files.profiles(), acc.profileDir);
    if (purge) fs.rmSync(acc.profileDir!, { recursive: true, force: true });
    console.log(`removed ${id}${acc.profileDir && !purge ? ` (profile kept at ${acc.profileDir})` : ''}${acc.existingSignIn ? '; your own Codex is still signed in' : ''}`);
  });

function checkFreeOnly(provider: string): void {
  if (provider !== 'openrouter') die('--free-only works for OpenRouter accounts only: other providers do not mark which of their models are free');
}

program
  .command('models <id>')
  .description('show an account\'s models and their skill scores')
  .option('--refresh', 'ask the provider for its current model list')
  .action(async (id: string, o) => {
    let acc = o.refresh ? ownAccount(loadConfig(), id) : findAccount(loadConfig(), id) ?? die(noAccount(id));
    if (o.refresh) {
      const listed = await discoverModels(acc);
      const found = capped(acc, wanted(acc, listed));
      if (!found.length) die(acc.freeOnly ? 'the provider returned no free models' : 'the provider returned no models');
      const fresh = await modelsFor(acc, found);
      acc = updateConfig((cfg) => {
        const latest = ownAccount(cfg, id);
        // the free-only setting and removed models are read again, since either may change while the provider answers
        const keep = new Set(wanted(latest, fresh.map((m) => m.id)));
        const next = mergeModels(latest.models, fresh.filter((m) => keep.has(m.id)));
        // models removed by hand while the provider answered can leave nothing; the old list is better than none
        if (next.length) latest.models = next;
        latest.modelsReadAt = Date.now();
        return latest;
      });
      const left = listed.filter((m) => isChatModel(m) && skipped(acc, m));
      console.log(`now ${acc.models.length} models${left.length ? `; left out ${left.length} that were removed earlier (${left.slice(0, 5).join(', ')}${left.length > 5 ? ', ...' : ''}); add one back with "omnitrix model ${id} <model> --add"` : ''}`);
    }
    const stats = loadStats();
    // the name column fits the longest name, so a long one never runs into the scores
    const width = Math.max(44, ...acc.models.map((m) => m.id.length + 2));
    // typical answer time from this computer's usage, so a user can see which models are quick
    const typical = typicalLatency(readLedger(Date.now() - 31 * 24 * 3600_000));
    console.log('model'.padEnd(width) + 'code reas writ long vis  speed  typical  scores     Claude accepted');
    for (const m of acc.models) {
      const s = m.skills;
      // verdicts fade over 30 days, so the counts are rounded
      let ok = 0;
      let all = 0;
      for (const [k, c] of Object.entries(stats)) {
        if (!k.startsWith(`${statsKey(m)}|`)) continue;
        ok += c.ok;
        all += c.ok + c.bad;
      }
      const rated = Math.round(all) ? `${Math.round(ok)} of ${Math.round(all)} rated jobs` : 'no rated jobs';
      console.log(`${m.id.padEnd(width)}${[s.coding, s.reasoning, s.writing, s.longContext, s.vision, s.speed].map((n) => String(n).padEnd(5)).join('')}  ${seconds(typical[`${acc.id}/${m.id}`]).padEnd(9)}${basisOf(m).padEnd(11)}${rated}`);
    }
    console.log('\nScores: "untested" means no information, "estimated" a guess from the name or from what the server reports, "manual" set with "omnitrix model".');
    console.log('They are starting points; the router also follows how often Claude accepted each model\'s work.');
  });

program
  .command('model <id> <model>')
  .description('set skill scores (whole numbers from 0 to 10) or prices for one model, or add/remove it')
  .option('--coding <n>', '', score)
  .option('--reasoning <n>', '', score)
  .option('--writing <n>', '', score)
  .option('--long-context <n>', '', score)
  .option('--vision <n>', '', score)
  .option('--speed <n>', '', score)
  .option('--input-price <usd>', 'USD per million input tokens', price)
  .option('--output-price <usd>', 'USD per million output tokens', price)
  .option('--add', 'add this model to the account')
  .option('--remove', 'remove this model from the account')
  .action((id: string, modelId: string, o: Record<string, any>) => {
    if (o.remove) {
      updateConfig((cfg) => {
        const acc = ownAccount(cfg, id);
        acc.models = acc.models.filter((m) => m.id !== modelId);
        acc.skipModels = { ...acc.skipModels, [modelId]: 0 };
      });
      return console.log(`removed ${modelId} from ${id}`);
    }
    const m = updateConfig((cfg) => {
      const acc = ownAccount(cfg, id);
      let m = acc.models.find((x) => x.id === modelId);
      if (!m) {
        if (!o.add) die(`${id} has no model "${modelId}" (use --add)`);
        // a model added by hand to a local account follows the local rules: its name proves nothing
        m = makeModel(modelId, {}, { local: acc.local });
        acc.models.push(m);
        if (acc.skipModels) delete acc.skipModels[modelId];
      }
      const map: Record<string, keyof typeof m.skills> = { coding: 'coding', reasoning: 'reasoning', writing: 'writing', longContext: 'longContext', vision: 'vision', speed: 'speed' };
      let touched = false;
      for (const [opt, skill] of Object.entries(map)) {
        if (o[opt] !== undefined) {
          m.skills[skill] = o[opt];
          touched = true;
        }
      }
      if (touched) {
        m.pinned = true;
        m.basis = 'manual';
      }
      // a person who sets a vision score vouches for it, on any server
      if (o.vision !== undefined) m.visionChecked = true;
      if (o.inputPrice !== undefined) m.inputPrice = o.inputPrice;
      if (o.outputPrice !== undefined) m.outputPrice = o.outputPrice;
      return m;
    });
    console.log(`${id}/${modelId}: ${JSON.stringify(m.skills)}`);
  });

/** Sends a tiny request to one account, unless its sign-in may run only one job and has one; true when it answered. */
async function testAccount(id: string, o: { model?: string }): Promise<boolean> {
  if (!findAccount(loadConfig(), id)?.existingSignIn) return askAccount(id, o);
  const seat = takeSeat(id, 1, 'test', undefined, false);
  if (!seat) {
    fail(`${id} is busy and was not tested: it uses the sign-in of your own Codex, which runs one job at a time. Try again when the job is done`);
    return false;
  }
  try {
    return await askAccount(id, o);
  } finally {
    freeSeat(seat);
  }
}

/** Tries the account's models in order until one answers. */
async function askAccount(id: string, o: { model?: string }): Promise<boolean> {
  const cfg = loadConfig();
  const acc = findAccount(cfg, id);
  if (!acc) {
    fail(noAccount(id));
    return false;
  }
  // a test on a team account spends the team's money, so it keeps to the budget like any other request
  const blocked = acc.team ? new Engine().teamBlock(id) : undefined;
  if (blocked) {
    fail(`${id} was not tested: ${blocked}`);
    return false;
  }
  // try the listed models in order until one answers; a provider may still list models it has retired
  // a code-completion or scoring model in the list would fail a chat test for reasons of its own
  const chat = acc.models.map((m) => m.id).filter(isChatModel);
  const queue = o.model ? [o.model] : chat.length ? chat : acc.models.length ? acc.models.map((m) => m.id) : ['default'];
  for (const model of queue) {
    const t0 = Date.now();
    process.stdout.write(`testing ${id}/${model} ... `);
    try {
      const r = await runDriver({ account: acc, model, prompt: 'Reply with the single word OK.', timeoutMs: 180_000, maxOutputTokens: 64 });
      const ms = Date.now() - t0;
      const costUsd = r.costUsd ?? estimateCost(acc.models.find((m) => m.id === model), r.inputTokens, r.outputTokens);
      const answered = !!r.text.trim();
      if (r.quota) saveQuota(id, r.quota);
      const rec: UsageRecord = { ts: Date.now(), accountId: id, model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, ok: answered, ...(answered ? {} : { errorKind: 'server' as const }), latencyMs: ms, costUsd, ...(r.costUsd === undefined && costUsd !== undefined ? { costEstimated: true } : {}) };
      // the provider charges for an empty answer all the same when it counted tokens for it
      if (answered || r.inputTokens || r.outputTokens || costUsd) {
        // a test on a team account spends the team's money like any other request
        const team = acc.team && cfg.settings.team ? loadTeam(cfg.settings.team) : undefined;
        const tagged = team?.team ? { ...rec, user: team.membership.user, team: team.team.name } : rec;
        recordUsage(tagged);
        if (team?.team?.auditDir) shareRecord(team.team.auditDir, team.membership.user, tagged);
      }
      // an empty answer means the model cannot do chat work as it is, so it is not counted as a success
      if (!answered) {
        console.log(`answered in ${(ms / 1000).toFixed(1)}s, but the answer was empty`);
        if (!o.model) continue;
        fail(`${model} gave an empty answer; it may need more output room, or it may not suit chat tasks`);
        return false;
      }
      saveHealth({ [id]: { state: 'ready', measured: r.rate ? { ...r.rate, at: Date.now(), source: 'response headers' } : undefined } });
      console.log(`ok in ${(ms / 1000).toFixed(1)}s: "${r.text.trim().slice(0, 60)}"`);
      if (r.rate?.remainingRequests !== undefined) console.log(`provider says ${r.rate.remainingRequests} requests left in this window`);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log('failed');
      if (err instanceof DriverError && err.kind === 'model_gone' && !o.model) {
        if (notPulled(msg)) {
          console.log(`  ${model} is not pulled on this computer; run "ollama pull ${model}". Trying the next model`);
          continue;
        }
        dropModel(id, model);
        console.log(`  ${model} is no longer available, so it was removed from ${id}; trying the next model`);
        continue;
      }
      const refused = err instanceof DriverError && err.kind === 'auth';
      const help = refused ? accessHelp(acc, msg) : undefined;
      if (refused) saveHealth({ [id]: { state: 'auth_error', reason: `${help ? `${help}: ` : ''}${msg.slice(0, 160)}`, signIn: codexFolder(acc) } });
      fail(`${redact(msg)}${help ? `\n${help}` : ''}`);
      return false;
    }
  }
  fail(`no model on ${id} answered`);
  return false;
}

program
  .command('test [id]')
  .description('send a tiny request to check that an account works; --all checks every enabled account')
  .option('--model <id>')
  .option('--all', 'check every enabled account, one after another, and exit with 1 when any fails')
  .action(async (id: string | undefined, o: { model?: string; all?: boolean }) => {
    if (!id === !o.all) die('name an account, or use --all');
    if (o.all && o.model) die('--model names a model of one account; leave it out with --all');
    if (id) {
      await testAccount(id, o);
      return;
    }
    const ids = loadConfig().accounts.filter((a) => a.enabled).map((a) => a.id);
    const failed: string[] = [];
    for (const each of ids) if (!(await testAccount(each, o))) failed.push(each);
    console.log(`${ids.length - failed.length} of ${ids.length} accounts answered${failed.length ? `; failed: ${failed.join(', ')}` : ''}`);
    // a failed account has already set the exit code to 1
  });

program
  .command('run <prompt...>')
  .description('send one task through the router and print the answer')
  .addOption(new Option('--type <type>', 'task type').choices([...TASK_TYPES]).default('writing'))
  .addOption(new Option('--privacy <level>').choices(['public', 'private', 'secret']))
  .option('--use <account[/model]>', 'force an account or model; when it cannot serve, the task moves once to another one and says so')
  .option('--strict', 'with --use: run only on that account or model, never on another')
  .addOption(new Option('--effort <level>', 'how hard a reasoning model should think').choices([...EFFORTS]))
  .option('--repo <path>', 'git repo for code tasks')
  .option('--fast', 'prefer models that answered quickly before')
  .option('--route <name>', 'use a named route (see omnitrix routes)')
  .option('--quiet', 'leave out the account and token lines on stderr; a task that moved still says so')
  .action(async (words: string[], o) => {
    const engine = new Engine();
    // a stopped local server is passed over, and a local model too large for the graphics card counts as slow
    await engine.checkLocal();
    const prompt = words.join(' ');
    const [job] = engine.dispatch([{ title: prompt.slice(0, 60), type: o.type as TaskType, prompt, privacy: o.privacy, use: o.use, strict: o.strict, effort: o.effort, fast: o.fast, route: o.route, repo: o.repo ? path.resolve(o.repo) : undefined }]);
    // wait a moment first so the chosen account is printed before the answer arrives
    let done = await engine.wait([job!.id], 1);
    if (done[0]?.accountId && !o.quiet) process.stderr.write(`-> ${done[0].accountId}/${done[0].model}\n`);
    while (done[0] && (done[0].status === 'queued' || done[0].status === 'running')) done = await engine.wait([job!.id], 30);
    const j = done[0]!;
    // shown even with --quiet: someone who forced an account may be testing that very account
    if (j.signIn?.length) process.stderr.write(`${signInNote(j.signIn)}\n`);
    if (j.movedFrom) process.stderr.write(`${j.movedFrom.use} could not take it (${j.movedFrom.reason}), so it went to another account or model\n`);
    if (j.status !== 'done') {
      fail(j.error ?? j.status);
      return;
    }
    if (j.refused) process.stderr.write(`${(await import('./mcp.js')).refusedNote(j)}\n`);
    if (j.notSeen?.length) process.stderr.write(`${(await import('./mcp.js')).notSeenNote(j)}\n`);
    if (j.cut) process.stderr.write('the model stopped at its length limit, so the end of this answer is missing\n');
    if (!o.quiet) process.stderr.write(`(${j.accountId}/${j.model},${(j.usage?.inputTokens ?? 0) + (j.usage?.outputTokens ?? 0)} tokens)\n`);
    console.log(engine.readOutput(j.id) ?? j.preview);
    // no process.exit here: exiting while a connection is still closing crashes Node on Windows
  });

program
  .command('route <prompt...>')
  .description('show which account and model would get a task, without running it')
  .addOption(new Option('--type <type>', 'task type').choices([...TASK_TYPES]).default('writing'))
  .addOption(new Option('--privacy <level>').choices(['public', 'private', 'secret']))
  .option('--fast', 'prefer models that answered quickly before')
  .option('--route <name>', 'use a named route (see omnitrix routes)')
  .action(async (words: string[], o) => {
    const engine = new Engine();
    await engine.checkLocal(false);
    const { candidates, rejected } = engine.preview({ title: 'preview', type: o.type, prompt: words.join(' '), privacy: o.privacy, fast: o.fast, route: o.route });
    if (!candidates.length) console.log(rejected.length ? 'nobody can take this task' : `nobody can take this task: ${NO_ACCOUNTS}`);
    const shown = candidates.slice(0, 8);
    const width = Math.max(46, ...shown.map((c) => `${c.accountId}/${c.model}`.length));
    shown.forEach((c, i) => console.log(`${String(i + 1).padStart(2)}. ${`${c.accountId}/${c.model}`.padEnd(width)} ${c.score.toFixed(3)}  ${c.why.join(', ')}`));
    if (rejected.length) {
      console.log('\nskipped:');
      for (const r of rejected.slice(0, 12)) console.log(`    ${r.accountId}${r.model ? '/' + r.model : ''}: ${r.reason}`);
    }
  });

program
  .command('bench')
  .description('run the fixed benchmark (8 code tasks, 6 reviews, 6 drafts) on routes or accounts and print a table; uses quota')
  .option('--route <names...>', 'routes to run, one after another (cheap and deep when neither --route nor --use is given)')
  .option('--use <accounts...>', 'accounts or account/model pairs to run every task on, one after another')
  .option('--only <ids...>', 'run only these tasks (see --list)')
  .option('--list', 'list the tasks without running anything')
  .option('--preview', 'show which model would get each task, without running anything')
  .option('--wait <minutes>', 'how long to wait for the tasks of one route or account', int, 120)
  .action(async (o) => {
    const given = [...((o.route as string[] | undefined) ?? []), ...((o.use as string[] | undefined) ?? []).map((u) => `use ${u}`)];
    const lanes = given.length ? given : ['cheap', 'deep'];
    let tasks: BenchTask[];
    try {
      tasks = benchTasks(o.only);
    } catch (e) {
      die((e as Error).message);
    }
    if (o.list) {
      for (const t of tasks) console.log(`${t.id.padEnd(16)} ${t.kind.padEnd(7)} ${t.title}`);
      return;
    }
    const engine = new Engine();
    const problem = laneProblem(lanes, engine.config());
    if (problem) die(problem);
    if (o.preview) {
      const placeholder = path.join(os.tmpdir(), 'omnitrix-bench');
      for (const lane of lanes)
        for (const t of tasks) {
          const p = engine.preview(benchSpec(t, placeholder, lane));
          const best = p.candidates[0];
          const resting = p.rejected.find((r) => r.until !== undefined && r.until > Date.now());
          const who = best ? `${best.accountId}/${best.model}` : resting ? `${resting.accountId} after it rests (${resting.reason})` : 'nobody can take it';
          console.log(`${lane.padEnd(8)} ${t.id.padEnd(16)} ${who}`);
        }
      return;
    }
    console.log(`Running ${tasks.length} tasks on ${lanes.join(', ')}. This uses the quota of the accounts that take them.`);
    const run = await runBench(engine, { lanes, only: o.only, waitSec: o.wait * 60, log: (l) => console.log(l) });
    console.log(`\n${benchTable(run)}\n`);
    for (const r of run.rows.filter((x) => x.status !== 'pass')) console.log(`${r.lane} ${r.task}: ${r.status}${r.reason ? `, ${r.reason}` : ''}`);
    console.log(`\nSaved in ${benchFile(run.id)}; the sample repository and the job branches are in ${run.repo}.`);
    await engine.close();
  });

program
  .command('settings')
  .description('show or change global settings')
  .addOption(new Option('--mode <mode>', 'balanced, quality (ranks by strength, whatever the price) or saver (prefers free and cheap models)').choices(['balanced', 'quality', 'saver']))
  .addOption(new Option('--protect-private <on|off>', 'keep private tasks away from providers that train on data').choices(['on', 'off']))
  .option('--ban <provider>', 'never send tasks to this provider')
  .option('--unban <provider>')
  .option('--pin <type=account[/model],...>', 'try these first for a task type whenever they can take it, e.g. code=codex-main')
  .option('--unpin <type>')
  .option('--timeout <seconds>', 'time limit for each attempt of a job, 900 unless changed; API requests have shorter limits by task size', int)
  .option('--preview-chars <n>', 'how many characters of each result the preview shows, at least 100', int)
  .addOption(new Option('--api-code-agent <opencode|off>', 'let accounts with an OpenAI-compatible API do code tasks through OpenCode when it is installed, or not').choices(['opencode', 'off']))
  .addOption(new Option('--open-dashboard <on|off|browser>', 'show the dashboard at the first task of each Claude session, unless a page already shows it: in the browser pane of the Claude app when Claude runs there, else in your browser; "browser" always uses your browser').choices(['on', 'off', 'browser']))
  .addOption(new Option('--auto-effort <on|off>', 'let omnitrix pick the reasoning effort of Codex tasks from their kind when neither Claude nor the account sets one; off leaves it to Codex').choices(['on', 'off']))
  .addOption(new Option('--codex-tools <lean|all>', 'leave out the Codex tools a worker never needs, such as browser and computer use, which saved about 11,000 input tokens on a one-word request when it was measured; all keeps them').choices(['lean', 'all']))
  .action((o) => {
    const s = updateConfig((cfg) => {
      const s = cfg.settings;
      if (o.mode) s.mode = o.mode;
      if (o.protectPrivate) s.protectPrivate = o.protectPrivate === 'on';
      if (o.ban) {
        knownProvider(o.ban);
        if (!s.bannedProviders.includes(o.ban)) s.bannedProviders.push(o.ban);
      }
      if (o.unban) {
        // a wrong name that an earlier version saved can still be taken out
        if (!s.bannedProviders.includes(o.unban)) knownProvider(o.unban);
        s.bannedProviders = s.bannedProviders.filter((p) => p !== o.unban);
      }
      if (o.pin) {
        const [type, list] = String(o.pin).split('=');
        if (!type || !list || !(TASK_TYPES as readonly string[]).includes(type)) die('use --pin type=account[/model],... with a valid task type');
        const targets = targetsOrDie(cfg.accounts, list);
        if (!targets.length) die('use --pin type=account[/model],... with at least one account');
        s.pins[type as TaskType] = targets;
      }
      if (o.unpin) {
        if (!Object.hasOwn(s.pins, o.unpin) && !(TASK_TYPES as readonly string[]).includes(o.unpin)) die(`unknown task type "${o.unpin}"; the types are ${TASK_TYPES.join(', ')}`);
        delete s.pins[o.unpin as TaskType];
      }
      if (o.timeout !== undefined) {
        if (o.timeout < 1) die('--timeout must be at least 1 second');
        s.jobTimeoutSec = o.timeout;
      }
      if (o.previewChars !== undefined) {
        if (o.previewChars < 100) die('--preview-chars must be at least 100');
        s.resultPreviewChars = o.previewChars;
      }
      if (o.apiCodeAgent) s.apiCodeAgent = o.apiCodeAgent;
      if (o.openDashboard) s.openDashboard = o.openDashboard;
      if (o.autoEffort) s.autoEffort = o.autoEffort;
      if (o.codexTools) s.codexTools = o.codexTools;
      return s;
    });
    console.log(JSON.stringify(s, null, 2));
  });

const routes = program
  .command('routes')
  .description('list named routes; a task with a route uses only the accounts and ranking that route names')
  .action(() => {
    const settings = loadConfig().settings;
    const list = routeList(settings);
    const width = Math.max(...list.map((r) => r.name.length)) + 2;
    for (const { name, description } of list) {
      const r = routeDef(name, settings)!;
      // built-in routes explain themselves; a route of your own also shows what it limits
      const extra = Object.hasOwn(settings.routes ?? {}, name) ? [r.use?.join(', '), r.mode, r.fast ? 'fast' : '', r.local ? 'local only' : ''].filter(Boolean) : [];
      console.log(`${name.padEnd(width)}${description}${extra.length ? ` (${extra.join('; ')})` : ''}`);
    }
  });

routes
  .command('add <name>')
  .description('add or replace a route of your own')
  .requiredOption('--description <text>', 'what the route is for; Claude reads this to choose it')
  .option('--use <account[/model],...>', 'only these accounts or models')
  .addOption(new Option('--mode <mode>', 'how to rank the models').choices(['balanced', 'quality', 'saver']))
  .option('--fast', 'prefer models that answered quickly before')
  .option('--local', 'only models on this computer')
  .action((name: string, o) => {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(name)) die('a route name uses lowercase letters, digits and dashes, and starts with a letter');
    const use = o.use ? targetsOrDie(loadConfig().accounts, String(o.use)) : undefined;
    const def: RouteDef = { description: String(o.description).trim() };
    if (!def.description) die('give the route a description');
    if (use?.length) def.use = use;
    if (o.mode) def.mode = o.mode;
    if (o.fast) def.fast = true;
    if (o.local) def.local = true;
    updateConfig((cfg) => {
      cfg.settings.routes = { ...cfg.settings.routes, [name]: def };
    });
    console.log(`saved route "${name}"`);
  });

routes
  .command('remove <name>')
  .description('remove a route of your own')
  .action((name: string) => {
    if (!Object.hasOwn(loadConfig().settings.routes ?? {}, name)) die(`no route of your own named "${name}"`);
    updateConfig((cfg) => {
      const rest = { ...cfg.settings.routes };
      delete rest[name];
      cfg.settings.routes = Object.keys(rest).length ? rest : undefined;
    });
    console.log(`removed route "${name}"`);
  });

program
  .command('statusline')
  .description('one-line pool summary for the Claude Code status line (reads Claude\'s JSON on stdin)')
  .action(async () => {
    let input = '';
    if (!process.stdin.isTTY) {
      input = await new Promise<string>((resolve) => {
        let data = '';
        const t = setTimeout(() => resolve(data), 250);
        process.stdin.on('data', (d) => (data += d));
        process.stdin.on('end', () => {
          clearTimeout(t);
          resolve(data);
        });
      });
    }
    process.stdout.write(renderStatusLine(input) + '\n');
    process.exit(0);
  });

program
  .command('dashboard')
  .description('open the live dashboard; it keeps running in the background')
  .option('--port <n>', 'port', port, DEFAULT_PORT)
  .option('--no-open', 'do not open a browser tab')
  .option('--stop', 'stop the background dashboard')
  .option('--serve', 'run the dashboard in this terminal until Ctrl+C')
  .action(async (o) => {
    if (o.stop) return console.log((await stopDashboard(o.port)) ? 'dashboard stopped' : `no dashboard of this data folder was stopped: none answered on port ${o.port}. For one on another port, add --port and its number`);
    if (o.serve) return serveDashboard(o.port);
    await showDashboard(o.port, o.open);
  });

/** Start or find the background dashboard and open it, unless a tab is already open. */
async function showDashboard(port: number, open: boolean, onlyToLook = false): Promise<void> {
  const how = dashboardOpening(open, onlyToLook);
  if (!how.start) return console.log('See everything live with "omnitrix dashboard".');
  const d = await ensureDashboard({ port, open: how.browser ? undefined : false });
  console.log(`dashboard: ${d.url}${d.started ? ` (started in the background; stop it with "omnitrix dashboard --stop${port === DEFAULT_PORT ? '' : ` --port ${port}`}")` : ''}${how.browser && !d.opened ? ' (no new browser tab was opened)' : ''}`);
  if (how.paneHint) console.log(paneHint(d.url));
}

program
  .command('mcp')
  .description('run the MCP server (Claude Code starts this for you)')
  .action(async () => {
    const { startMcp } = await import('./mcp.js');
    startMcp();
  });

/**
 * The last step of init --apply: connects omnitrix to Claude Code too, when the flag or an answer in this terminal says
 * so. It changes the user's Claude settings, so without one of the two it only names the command. True when connected.
 */
async function offerClaude(wanted: boolean | undefined): Promise<boolean> {
  const settings = readClaudeSettings(path.join(claudeDir(), 'settings.json')) ?? {};
  const script = fileURLToPath(import.meta.url);
  // the plugin brings the same server, skill and hook, so setup-claude next to it would add each a second time
  if (hasPlugin(settings)) {
    console.log('\nClaude Code has the omnitrix plugin, so it is connected already.');
    return true;
  }
  // the folder npx runs from does not stay, and Claude Code would be sent there at every start
  if (fromNpx()) {
    console.log('\nTo use omnitrix from Claude Code: if you did not install the omnitrix plugin there, run "npm install -g omnitrix" and then "omnitrix setup-claude". Then restart Claude Code.');
    return false;
  }
  let yes = wanted;
  const done = isOurStatusLine(settings.statusLine, script) || hasNudgeHook(settings, path.resolve(path.dirname(script), '..', 'hooks', 'nudge.mjs'));
  if (yes === undefined && !done && process.stdin.isTTY && process.stdout.isTTY && resolveCommand('claude')) {
    console.log('\nomnitrix can connect itself to Claude Code: its server, a status line, a reminder hook and a skill. "omnitrix setup-claude --remove" takes all of it out again. Not needed if you use the omnitrix plugin.');
    yes = await askYes('Connect omnitrix to Claude Code? [y/N] ');
  }
  if (yes) return setupClaude({ scope: 'user', statusline: true, hook: true, skill: true, short: true });
  if (done) return true;
  console.log('\nTo use omnitrix from Claude Code: if you did not install the omnitrix plugin there, run "omnitrix setup-claude" once. Then restart Claude Code.');
  return false;
}

const TWO_WAYS = `Two ways to start:
  with a ChatGPT plan: run "${CLI_TOOLS.codex!.install.replace(/^run "|"$/g, '')}", then "omnitrix init --apply"
  with a free API key: make one at https://console.groq.com, run ${setKeyCommand('GROQ_API_KEY')}, open a new terminal and run "omnitrix init --apply" there
"omnitrix providers" lists everything that omnitrix can connect.`;

program
  .command('init')
  .description('find AI tools, API keys and local models on this computer and connect them')
  .option('--apply', 'connect what was found, except tools listed with a reason; without it, nothing is changed')
  .option('--no-open', 'do not open the dashboard afterwards')
  .option('--existing-signin', 'with --apply: let omnitrix use the ChatGPT sign-in that your own Codex already has, without your Codex settings')
  .option('--no-existing-signin', 'with --apply: do not ask about that sign-in')
  .option('--setup-claude', 'with --apply: also connect omnitrix to Claude Code, as "omnitrix setup-claude" does')
  .option('--no-setup-claude', 'with --apply: do not ask about that')
  .action(async (o) => {
    const startedAt = Date.now();
    // looking changes nothing; addAccount creates the data folder when something is connected
    const before = loadConfig();
    const found = await detect(before);
    // only --apply starts anything; looking, as the first step is described, changes nothing at all
    const dashboard = async () => {
      if (o.apply) await showDashboard(DEFAULT_PORT, o.open, true).catch((err) => console.log(`could not open the dashboard: ${err instanceof Error ? err.message : err}`));
      else console.log('See the pool live with "omnitrix dashboard".');
    };
    if (!found.length) {
      console.log(`Nothing to connect was found. ${TWO_WAYS}`);
      if (o.apply && o.setupClaude) await offerClaude(true);
      await dashboard();
      return;
    }
    // Claude Code leads and is no find: listed alone, it looked as if omnitrix had something to work with
    const shown = found.filter((f) => f.provider !== 'claude-code' || f.action === 'connected');
    if (shown.length) console.log('Found on this computer:');
    for (const f of shown) {
      const mark = f.action === 'add' ? '+' : f.action === 'connected' ? '=' : '-';
      const state = f.action === 'add' ? (o.apply ? 'connecting' : 'not connected yet')
        : f.action === 'connected' ? `already connected as ${f.connectedAs!.join(', ')}` : `not added: ${f.reason}`;
      console.log(`  ${mark} ${f.name.padEnd(26)} ${f.how.padEnd(44)} ${state}`);
    }
    const todo = found.filter((f) => f.action === 'add');
    const refused: string[] = [];
    if (!o.apply) {
      if (shown.length) console.log(todo.length ? `\nNothing was changed. Run "omnitrix init --apply" to connect the ${todo.length} marked with +.` : shown.every((f) => f.action === 'connected') ? '\nEverything found is already connected.' : '\nNothing was changed. The lines marked with - say why init leaves those out.');
    } else {
      for (const f of todo) {
        console.log(`\n${f.name}:`);
        await addAccount(f.provider, { owner: 'me', existingSignin: o.existingSignin, fromInit: true });
        if (!loadConfig().accounts.some((a) => a.provider === f.provider)) refused.push(f.name);
      }
    }
    const connected = await offerClaude(o.apply ? o.setupClaude : false);
    await dashboard();
    // last, because a pool whose accounts nobody signed in looks ready until the first task fails
    if (o.apply) await offerSignIn(needSignIn());
    const unsigned = o.apply ? needSignIn() : [];
    if (unsigned.length) {
      console.log(`\nStill to do before the first task, unless you did it before: sign in for omnitrix, which keeps a sign-in of its own:`);
      for (const a of unsigned) console.log(`  ${signInCommand(a)}`);
      const own = o.existingSignin !== false && unsigned.find((a) => a.provider === 'codex');
      const there = own && !loadConfig().accounts.some((a) => a.existingSignIn) ? findExistingSignIn() : undefined;
      if (own && there) console.log('folder' in there ? `  (your own Codex is signed in already; to use that sign-in instead, run: omnitrix login ${own.id} --existing-signin)` : `  (omnitrix cannot use the sign-in of your own Codex: ${there.why})`);
    }
    if (refused.length) console.log(`\nNot connected: ${refused.join(', ')}. The reason is given above; once it is put right, run "omnitrix init --apply" again.`);
    if (!todo.length && !loadConfig().accounts.length) console.log(`\nNothing here can work for omnitrix yet. ${TWO_WAYS}`);
    const health = loadHealth();
    const unchecked = o.apply ? loadConfig().accounts.filter((a) => a.enabled && !unsigned.some((x) => x.id === a.id) && !missingProgram(a) && !lacksKey(a) && !health[a.id]) : [];
    if (unchecked.length) console.log(`\nNot checked yet: ${unchecked.map((a) => a.id).join(', ')}. "omnitrix test --all" sends each account one small request.`);
    if (o.apply && connected && loadConfig().accounts.length) console.log(`\n${unsigned.length ? 'After that,' : 'Now'} restart Claude Code and ask it: Use omnitrix to review <a file of yours>`);
    // Timed to the end of the whole command, dashboard included, because the user waits for all of it.
    // Without --apply nothing was connected, so nothing is recorded and no file is created.
    try {
      recordSetup(startedAt, before.accounts.length, loadConfig().accounts.length, VERSION);
    } catch {
      // the accounts are connected; only the setup timing is missing
    }
  });

function money(v: number): string {
  return `$${v.toFixed(2)}`;
}

/** Who this developer is in the team: an explicit name, else their git email, else their login name. */
function defaultUser(): string {
  const git = gitSync(['config', '--global', 'user.email'], { encoding: 'utf8', windowsHide: true });
  return git.status === 0 && git.stdout.trim() ? git.stdout.trim() : os.userInfo().username;
}

const team = program.command('team').description('share company API accounts, prices and budgets through a team file');

team
  .command('join <file>')
  .description('review a team file, then join it with --yes')
  .option('--as <name>', 'who you are in the team (default: your global git email, or else your login name)')
  .option('--yes <code>', 'join, giving the review code shown when you reviewed the file')
  .action((file: string, o) => {
    const full = path.resolve(file);
    let text: string;
    try {
      text = fs.readFileSync(full, 'utf8');
    } catch {
      die(`cannot read ${full}`);
    }
    let parsed: TeamFile;
    try {
      parsed = parseTeam(text);
    } catch (err) {
      die(err instanceof Error ? err.message : String(err));
    }
    const user = o.as ?? defaultUser();
    if (!validUser(user)) die(`"${user}" cannot be used as your name in the team: it may have at most 80 characters, each an English letter, a digit or one of . _ @ + -. Choose one with --as, such as your work email`);
    const code = reviewCode(text);
    if (o.yes !== undefined && o.yes !== code) {
      // the code ties the join to the exact contents that were reviewed, so a file edited in between is not pinned
      die(`the review code ${o.yes} does not match this file: it has changed since you reviewed it, or the code is wrong. Run "omnitrix team join ${file}" without --yes to review it again`);
    }
    // everything a key could be sent to, so the developer can see where their keys would go
    console.log(`${parsed.name} (${full})`);
    console.log('Accounts, and where their keys would be sent:');
    const warnings: string[] = [];
    for (const a of teamAccounts(parsed)) {
      const spec = parsed.accounts.find((s) => s.id === a.id)!;
      const host = new URL(a.baseUrl!).host;
      const official = officialHost(a.provider);
      const where = official === undefined ? `${host} (a custom address)` : host === official ? host : `${host} (not the provider's own address, ${official})`;
      const set = process.env[spec.keyEnv] ? 'set' : 'not set on this computer';
      const limit = [spec.usdPerDay !== undefined ? `${money(spec.usdPerDay)} a day` : '', spec.usdPerMonth !== undefined ? `${money(spec.usdPerMonth)} a month` : ''].filter(Boolean).join(', ');
      console.log(`  ${a.id.padEnd(18)} ${a.provider.padEnd(14)} ${where.padEnd(30)} key from ${spec.keyEnv} (${set})${limit ? `; team limit ${limit}` : ''}${a.trainsOnData ? '; may train on prompts, so no private tasks while private protection is on' : ''}`);
      if (PROVIDERS.some((p) => p.keyEnv === spec.keyEnv)) warnings.push(`${spec.keyEnv} usually holds a personal key; ask the team to use a variable of its own, such as ACME_${spec.keyEnv}`);
    }
    for (const m of unpricedModels(parsed)) warnings.push(`no price for ${m}, so its requests count as costing nothing against budgets`);
    const b = budgetFor(parsed, user);
    console.log(`Your budget as ${user}: ${b.day !== undefined ? `${money(b.day)} a day` : 'no daily limit'}, ${b.month !== undefined ? `${money(b.month)} a month` : 'no monthly limit'}`);
    if (o.as && o.as !== defaultUser()) console.log(`  (your default name is ${defaultUser()})`);
    if (parsed.auditDir) console.log(`Your name and your requests on team accounts (account, model, tokens, cost, time, job id and errors by kind; never prompts or results) are also copied to ${parsed.auditDir}`);
    for (const w of warnings) console.log(`warning: ${w}`);
    if (o.yes === undefined) {
      console.log(`\nreview code: ${code}`);
      console.log(`Nothing was changed. If this looks right, join with: omnitrix team join ${file}${o.as ? ` --as ${o.as}` : ''} --yes ${code}`);
      return;
    }
    const clash = updateConfig((cfg) => {
      cfg.settings.team = { file: full, user, sha256: fingerprint(text) };
      return parsed.accounts.filter((a) => cfg.accounts.some((own) => own.id === a.id && !own.team)).map((a) => a.id);
    });
    console.log(`\njoined ${parsed.name} as ${user}`);
    if (clash.length) console.log(`note: you already have accounts named ${clash.join(', ')}; your own ones are used, and the team's are not loaded`);
    console.log('If the team file changes later, its accounts stop loading until you review it here again.');
  });

team
  .command('leave')
  .description('stop using the team file')
  .action(() => {
    const cfg = loadConfig();
    const state = cfg.settings.team ? loadTeam(cfg.settings.team) : undefined;
    if (!state) {
      console.log('You are not in a team.');
      return;
    }
    updateConfig((latest) => {
      latest.settings.team = undefined;
    });
    console.log(`left ${state.team?.name ?? 'the team'}`);
  });

team
  .command('status', { isDefault: true })
  .description('show the team, who you are and what you have spent')
  .action(() => {
    const cfg = loadConfig();
    if (!cfg.settings.team) {
      console.log('You are not in a team. Join one with: omnitrix team join <file>');
      return;
    }
    const state = loadTeam(cfg.settings.team);
    if (!state.team) {
      console.log(`Team accounts are not loaded: ${state.error}`);
      return;
    }
    const { user } = state.membership;
    const s = personSpend(state.team, user, readLedger(periodStart(Date.now(), 'month')));
    const b = budgetFor(state.team, user);
    console.log(`${state.team.name}, as ${user} (${state.membership.file})`);
    console.log(`  today: ${money(s.day)}${b.day !== undefined ? ` of ${money(b.day)}` : ''}`);
    console.log(`  this month: ${money(s.month)}${b.month !== undefined ? ` of ${money(b.month)}` : ''}`);
    console.log(`  accounts: ${state.accounts.map((a) => a.id).join(', ')}`);
  });

program
  .command('usage')
  .description('requests, tokens and cost, grouped by person, account, model or day')
  .addOption(new Option('--by <what>', 'how to group; by day, --days counts whole local days, today included, oldest first').choices(['person', 'account', 'model', 'day']).default('account'))
  .option('--days <n>', 'how far back', int, 30)
  .option('--team', "everyone's usage from the team's shared folder instead of this computer's")
  .action((o) => {
    let since = Date.now() - o.days * 24 * 3600_000;
    // by day, whole local days: today and the days before it, so the first row is not part of a day
    if (o.by === 'day') {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      start.setDate(start.getDate() - (o.days - 1));
      since = start.getTime();
    }
    let records: UsageRecord[];
    if (o.team) {
      const cfg = loadConfig();
      const state = cfg.settings.team ? loadTeam(cfg.settings.team) : undefined;
      if (!state?.team?.auditDir) die('the team file names no shared folder (auditDir), so there is no team-wide log to read');
      records = readShared(state.team.auditDir, since);
    } else {
      records = readLedger(since);
    }
    const day = (ts: number) => {
      const d = new Date(ts);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${d.toLocaleDateString('en-US', { weekday: 'short' })}`;
    };
    const groups = new Map<string, { n: number; failed: number; tokens: number; cost: number }>();
    for (const r of records) {
      const key = o.by === 'person' ? r.user ?? '(you, outside a team)' : o.by === 'model' ? `${r.accountId}/${r.model}` : o.by === 'day' ? day(r.ts) : r.accountId;
      const g = groups.get(key) ?? { n: 0, failed: 0, tokens: 0, cost: 0 };
      g.n++;
      if (!r.ok) g.failed++;
      // a hand-edited or damaged line adds nothing rather than turning the total into NaN or text
      g.tokens += amount(r.inputTokens) + amount(r.outputTokens);
      g.cost += amount(r.costUsd);
      groups.set(key, g);
    }
    if (!groups.size) {
      console.log(`no requests in the last ${dayCount(o.days)}`);
      return;
    }
    const rows = [...groups.entries()].sort((a, b) => (o.by === 'day' ? a[0].localeCompare(b[0]) : b[1].cost - a[1].cost || b[1].n - a[1].n));
    const width = Math.max(...rows.map(([k]) => k.length)) + 2;
    for (const [key, g] of rows) {
      // shared records come from colleagues' machines; never print control characters from them
      const k = key.replace(/[\p{Cc}\p{Cf}]/gu, '?');
      console.log(`${k.padEnd(width)}${`${g.n} requests`.padEnd(14)}${`${formatTokens(g.tokens)} tokens`.padEnd(16)}${money(g.cost).padEnd(10)}${g.failed ? `${g.failed} failed` : ''}`);
    }
    // the work other accounts did instead of Claude; the team's shared log has no job verdicts
    if (!o.team) {
      const d = new Engine().delegated(o.days);
      if (d.jobs) console.log(`\n${describeDelegated(d)}.`);
    }
    console.log('\nCosts are those reported by the provider, or estimated from model prices where they are known.');
  });

program
  .command('rebase <job>')
  .description("move a finished code job's branch onto the repository's current HEAD and check it again")
  .option('--json', 'machine-readable output')
  .action(async (id: string, o: { json?: boolean }) => {
    if (!JOB_ID.test(id)) die(`"${id}" is not a job id`);
    const engine = new Engine();
    const out = await engine.rebase(id);
    // a save that failed is otherwise tried again only by a server that keeps running
    if (!(await engine.flushSaves())) {
      process.stderr.write(`omnitrix: the record of job ${id} could not be saved after the rebase; it may show its state from before the rebase, or its test as interrupted\n`);
      process.exitCode = 1;
    }
    if (o.json) console.log(JSON.stringify(out, null, 2));
    else if (out.status === 'rebased') console.log(`rebased onto ${out.onto.slice(0, 10)}; ${verifySummary(out.verify)}${out.detached ? '\nnote  git could not put the job\'s checkout on its branch, so a commit made there is on no branch until you run git switch there' : ''}`);
    else if (out.status === 'up_to_date') console.log(out.verify ? `already starts from the current HEAD; its test ran again: ${verifySummary(out.verify)}` : 'already starts from the current HEAD; nothing to do');
    else if (out.status === 'conflict') console.log(`conflict in ${sayNames(out.files)}; nothing was changed. Merge this job by hand, or retry it from the current HEAD.`);
    else console.log(`cannot rebase: ${out.reason}`);
    if (out.status === 'conflict' || out.status === 'not_possible') process.exitCode = 1;
    process.exit();
  });

program
  .command('apply <jobs...>')
  .description('put the changes of finished code jobs into the repository as one staged change, without a commit; changes nothing when they do not fit together')
  .option('--dry-run', 'only show what would happen')
  .option('--json', 'machine-readable output')
  .action((ids: string[], o: { dryRun?: boolean; json?: boolean }) => {
    const engine = new Engine();
    const jobs = [...new Set(ids)].map((id) => (JOB_ID.test(id) ? engine.getJob(id) : undefined) ?? die(`no job "${id}"`));
    const out = applyJobs(jobs, (job) => engine.changedSinceCheck(job), o.dryRun);
    console.log(o.json ? JSON.stringify(out, null, 2) : describeApply(out));
    process.exit(out.status === 'conflict' || out.status === 'not_possible' ? 1 : 0);
  });

program
  .command('jobs')
  .description('the jobs that run or wait now, with the last steps of each worker that reports them')
  .action(() => {
    const engine = new Engine();
    const open = engine.listJobs(200).filter((j) => j.status === 'running' || j.status === 'queued');
    if (!open.length) console.log('no job is running or waiting');
    for (const j of open) {
      console.log(`${j.id}  ${j.accountId ? `${j.accountId}/${j.model}` : '-'}  ${shortName(j.task.title)}`);
      const progress = progressLine(j, engine.attemptLimitMs(j));
      console.log(`  ${progress ?? (j.waitingFor ? `waiting: ${shortName(j.waitingFor)}` : 'waiting')}`);
      for (const s of readSteps(j)) console.log(`  ${new Date(s.at).toLocaleTimeString()}  ${s.text}`);
      if (progress && j.lastOutputAt && stepsHidden(j, engine.config().accounts)) console.log('  its steps are not shown, because the task is private');
    }
  });

program
  .command('rate <job> <yes|no> [note]')
  .description("say whether a finished job was good enough, as Claude's rate_result does; the router learns from it. Put -- before a note that starts with a dash")
  .action(async (id: string, verdict: string, note?: string) => {
    if (verdict !== 'yes' && verdict !== 'no') die(`say yes or no, not "${verdict}"`);
    if ((note?.length ?? 0) > 500) die('a note has at most 500 characters');
    if (!JOB_ID.test(id)) die(`"${id}" is not a job id`);
    const engine = new Engine();
    const job = engine.getJob(id);
    const why = unratable(job, id);
    if (!job || why) return die(why ?? `no job with id ${id}`);
    const before = job.verdict;
    const word = verdict === 'yes' ? 'accepted' : 'rejected';
    // a verdict without a note would also remove the note of the first one
    if (before === word && (note === undefined || note === job.verdictNote)) {
      console.log(`job ${id} was already ${word}; nothing changed`);
      process.exit();
    }
    const out = rate(engine, job, verdict === 'yes', note);
    if ('error' in out) return die(out.error);
    // a save that failed is otherwise tried again only by a server that keeps running
    if (!(await engine.flushSaves())) die(`the verdict on job ${id} could not be saved; try again`);
    console.log(before === word ? `job ${id} was already ${word}; its note was replaced` : `${out.said}${before ? ` (it was ${before} before)` : ''}`);
    process.exit();
  });

program
  .command('report')
  .description('what the workers did: jobs, acceptance by Claude, time and tokens per model and task type')
  .option('--days <n>', 'how far back', int, 30)
  .option('--json', 'machine-readable output')
  .action((o: { days: number; json?: boolean }) => {
    const since = Date.now() - o.days * 24 * 3600_000;
    const jobs = jobsSince(since);
    const r = buildReport(jobs, since, new Engine().jobSpend(jobs));
    console.log(o.json ? JSON.stringify(r, null, 2) : formatReport(r, o.days));
  });

program
  .command('overhead')
  .description("how much of Claude's own work went into running omnitrix, read from Claude Code's session files on this computer")
  .option('--days <n>', 'how far back', int, 30)
  .option('--json', 'machine-readable output')
  .action(async (o: { days: number; json?: boolean }) => {
    const since = Date.now() - o.days * 24 * 3600_000;
    const claude = await measureOverhead(claudeProjectsDir(), since);
    claude.nudges = countNudges(files.nudges(), since);
    const { tokens, acceptedTokens } = buildReport(jobsSince(since), since).totals;
    const workers = { tokens, acceptedTokens };
    if (o.json) console.log(JSON.stringify({ days: o.days, claude: { ...claude, resultTokens: resultTokens(claude) }, workers }, null, 2));
    else console.log(formatOverhead(claude, workers, o.days));
  });

program
  .command('handover')
  .description("when Claude's limit is used up, carry the current Claude Code task on in Codex, Gemini or Qwen, from a brief of the session; an account flagged as possibly training on prompts, as Gemini is by default, is not used")
  .option('--print', 'print the brief and start nothing')
  .option('--use <account>', 'the worker account to start (default: the installed Codex, Gemini or Qwen account that ranks first for private code work)')
  .option('--session <id>', 'a Claude Code session id or .jsonl file (default: the newest session of this folder or a folder above it)')
  .action(async (o: { print?: boolean; use?: string; session?: string }) => {
    const cwd = process.cwd();
    const cfg = loadConfig();
    // every key omnitrix keeps is known to redact() before any text is read, so a key pasted into the chat
    // is masked even when it has no recognizable shape
    for (const a of cfg.accounts) {
      try {
        resolveKey(a);
      } catch {
        // an account whose key cannot be read has nothing to mask
      }
    }
    // the newest session with a request in it; a session file of another folder whose name happens to look the
    // same is passed over by the folder it records
    let session: SessionBrief | undefined;
    let file: string | undefined;
    for (const f of findSessions(claudeProjectsDir(), cwd, o.session)) {
      const s = await readSession(f);
      if (s.firstRequest === undefined || (!o.session && s.cwd && !inside(cwd, s.cwd))) continue;
      [session, file] = [s, f];
      break;
    }
    if (!session || !file) return die(o.session ? `no Claude Code session "${o.session}" with a request in it for this folder or a folder above it` : 'no Claude Code session found for this folder or a folder above it; run this in the folder Claude Code was working in, or pass --session');
    const engine = new Engine();
    const git = gitState(cwd);
    const brief = writeBrief(session, cwd, git, openJobs(engine.listJobs(), git?.root ?? cwd));
    if (o.print) {
      console.log(brief);
      return;
    }
    let pick: { account: Account; model?: string } | undefined;
    let kept: string | undefined;
    if (o.use) {
      const a = findAccount(cfg, o.use);
      if (!a) return die(noAccount(o.use));
      if (!canTakeOver(a)) return die(`${a.id} cannot take over a task: use an enabled Codex, Gemini or Qwen account`);
      // the brief holds private work, so the rules that keep it from such accounts apply when one is named too
      if (a.trainsOnData) return die(`${a.id} may train on prompts, and the brief is private work; if its terms rule that out, say so with "omnitrix set ${a.id} --no-trains-on-data"`);
      if (cfg.settings.bannedProviders.includes(a.provider)) return die(`${a.provider} is banned in your settings`);
      pick = { account: a };
    } else {
      // the router's own order for private code work, so quota, rests, bans and past verdicts all count
      const { candidates } = engine.preview({ title: 'Hand-over', type: 'code', prompt: brief, privacy: 'private' });
      for (const c of candidates) {
        const a = findAccount(cfg, c.accountId);
        if (a && canTakeOver(a) && installed(a)) {
          // the router lets these through once private protection is off, but nobody chose this account
          if (a.trainsOnData) {
            kept ??= `${a.id} may train on prompts, and the brief is private work`;
            continue;
          }
          pick = { account: a, model: c.model };
          break;
        }
      }
    }
    if (!pick) return die(`no Codex, Gemini or Qwen account is ready to take over${kept ? ` (${kept})` : ''}. Run "omnitrix handover --print" and paste the brief into any assistant, or add an account with "omnitrix add codex --login"`);
    const saved = saveBrief(brief, path.basename(file, '.jsonl'));
    process.stderr.write(`Brief saved to ${saved}\nStarting ${pick.account.id}${pick.model && pick.model !== 'default' ? ` (${pick.model})` : ''} in ${cwd}. When Claude is back, ask it to read the brief and check the changes.\n`);
    try {
      process.exitCode = startWorker(pick.account, interactiveArgs(pick.account, saved, pick.model), cwd);
    } catch (err) {
      die((err as Error).message);
    }
  });

program
  .command('mcp-config')
  .description('print the MCP server entry for other apps that run local MCP servers, with the paths on this computer')
  .action(() => {
    // the full paths of node and of this file, so the app needs neither PATH nor the npm shim
    const entry = { type: 'stdio', command: process.execPath, args: [fileURLToPath(import.meta.url), 'mcp'] };
    console.log(JSON.stringify({ mcpServers: { omnitrix: entry } }, null, 2));
  });

/**
 * Takes the server out of Claude Code with its own command, from every scope it is in, and says what happened. False
 * when it may still be there. An entry of that name that does not start omnitrix's cli.js was not made by setup-claude.
 */
function unregister(dryRun: boolean): boolean {
  const byHand = 'run "claude mcp remove omnitrix" in a terminal where the "claude" command works';
  const claude = resolveCommand('claude');
  if (!claude) {
    console.log(`1. the omnitrix server: the "claude" command was not found, so Claude Code could not be asked; ${byHand}`);
    return dryRun;
  }
  const ask = (...args: string[]) => {
    const start = launch(claude, ['mcp', ...args]);
    if (start.error) return { ok: false, out: '' };
    const r = spawnSync(start.file, start.args, { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...start.env }, windowsVerbatimArguments: start.verbatim });
    return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  };
  let removed = 0;
  // one entry for each of the three scopes at most
  for (let i = 0; i < 3; i++) {
    const found = ask('get', 'omnitrix');
    if (!found.ok) break;
    if (!/cli\.js/.test(found.out)) {
      console.log(`1. the omnitrix server: left alone, because its entry was not made by setup-claude; to remove it, ${byHand}`);
      return true;
    }
    if (dryRun) {
      console.log('1. the omnitrix server: would be removed from Claude Code');
      return true;
    }
    const scope = /scope:\s*(user|project|local)\b/i.exec(found.out)?.[1]?.toLowerCase();
    const gone = ask('remove', ...(scope ? ['--scope', scope] : []), 'omnitrix');
    if (!gone.ok) {
      console.log(`1. the omnitrix server: Claude Code did not remove it${gone.out.trim() ? ` (${redact(gone.out.trim()).slice(0, 200)})` : ''}; ${byHand}`);
      return false;
    }
    removed++;
  }
  console.log(`1. the omnitrix server: ${removed ? 'removed from Claude Code' : 'not registered in Claude Code, seen from this folder'}`);
  return true;
}

/** Undoes setup-claude: only what it wrote, with a copy of the settings made before the first change. */
function removeFromClaude(o: { statusline: boolean; hook: boolean; skill: boolean; dryRun?: boolean }, script: string): void {
  const dry = !!o.dryRun;
  const would = dry ? 'would be removed' : 'removed';
  const file = path.join(claudeDir(), 'settings.json');
  const old = fs.existsSync(file) ? readClaudeSettings(file) : {};
  let settings = old ?? {};
  const line = o.statusline && isOurStatusLine(settings.statusLine, script);
  if (line) {
    const { statusLine: _ours, ...rest } = settings;
    settings = rest;
  }
  const unhooked = o.hook ? removeNudgeHook(settings, path.resolve(path.dirname(script), '..', 'hooks', 'nudge.mjs')) : undefined;
  if (unhooked) settings = unhooked;
  const copy = `${file}.bak-omnitrix-remove`;
  const changed = line || !!unhooked;
  if (changed && !dry) {
    fs.copyFileSync(file, copy);
    console.log(`A copy of your Claude Code settings as they were is in ${copy}`);
  }
  let clean = unregister(dry);
  if (changed && !dry) fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  if (!old) {
    console.log(`2. and 3. ${file} does not hold valid JSON settings, so it was left alone; take out the entries that name omnitrix yourself`);
    clean = false;
  } else {
    if (o.statusline) console.log(`2. the status line: ${line ? would : settings.statusLine ? 'left alone, because it is your own' : 'there is none'}`);
    if (o.hook) console.log(`3. the reminder hook: ${unhooked ? would : 'there is none'}`);
  }
  if (o.skill) {
    const gone = removeSkill(claudeDir(), path.resolve(path.dirname(script), '..', 'skills', 'delegation'), dry);
    console.log(`4. the delegation skill: ${gone ? `${would}${gone.kept.length ? `, but the folder ${gone.dir} stays, because it holds files of your own (${sayNames(gone.kept)})` : ''}` : 'there is none'}`);
  }
  if (dry) return console.log('Nothing was changed.');
  console.log('Nothing else in Claude Code was changed. Restart Claude Code. If you installed the omnitrix plugin as well, run "claude plugin uninstall omnitrix@omnitrix".');
  console.log(`To remove omnitrix itself, run "omnitrix dashboard --stop" and then "npm uninstall -g omnitrix". Your accounts, saved keys and job history stay in ${homeDir()} until you delete that folder.`);
  if (!clean) fail('something of omnitrix is still in Claude Code; the lines above say what to do');
}

interface SetupClaude { scope: string; statusline: boolean; hook: boolean; skill: boolean; dryRun?: boolean; short?: boolean }

/** Connects omnitrix to Claude Code: the server, the status line, the reminder hook and the skill. `short` tells only what went wrong. True when it is connected. */
function setupClaude(o: SetupClaude): boolean {
  const detail = (line: string) => void (o.short || console.log(line));
  const script = fileURLToPath(import.meta.url);
  const node = process.execPath;
  const mcpArgs = ['mcp', 'add', '--scope', o.scope, 'omnitrix', '--', node, script, 'mcp'];
  const byHand = `claude ${mcpArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
  detail(`1. ${byHand}`);
  // the other steps are of no use without the server, so the end of the command says so when this one failed
  let registered = !!o.dryRun;
  if (!o.dryRun) {
    const claude = resolveCommand('claude');
    if (!claude) {
      console.log('   the "claude" command was not found. The Claude app works without it, but this step needs it: run "npm install -g @anthropic-ai/claude-code", then this command again.');
    } else {
      // a .cmd program goes through cmd.exe with every argument quoted, so a path with a space or & stays one argument
      const start = launch(claude, mcpArgs);
      const run = (s: typeof start, stdio: 'inherit' | 'ignore', timeout?: number) => spawnSync(s.file, s.args, { stdio, timeout, env: { ...process.env, ...s.env }, windowsVerbatimArguments: s.verbatim }).status === 0;
      if (start.error) console.log(`   could not start Claude Code safely (${start.error}); run the line above yourself.`);
      else if (run(start, 'inherit')) registered = true;
      else {
        // Claude Code refuses to add a name it has, which is what happens on every later run
        const look = launch(claude, ['mcp', 'get', 'omnitrix']);
        registered = !look.error && run(look, 'ignore', 60_000);
        console.log(registered
          ? '   omnitrix is already registered, perhaps in another scope, so nothing was added. To replace that entry, run "claude mcp remove omnitrix" and then this command again.'
          : '   that did not work; the message above, if there is one, comes from Claude Code.');
      }
    }
  }
  const settingsFile = path.join(claudeDir(), 'settings.json');
  const before = `${settingsFile}.bak-omnitrix`;
  const hook = path.resolve(path.dirname(script), '..', 'hooks', 'nudge.mjs');
  let settings: Record<string, any> = {};
  let changed = false;
  let ownLine = false;
  if (!o.dryRun && (o.statusline || o.hook) && fs.existsSync(settingsFile)) {
    const now = readClaudeSettings(settingsFile);
    if (!now) return fail(`${settingsFile} is not valid JSON; fix it first`), false;
    settings = now;
    // keep a copy so the user can always get their old settings back
    // only the first time, and never settings that omnitrix has already changed, also when there were none before
    if (!fs.existsSync(before) && !isOurStatusLine(settings.statusLine, script) && !hasNudgeHook(settings, hook)) fs.copyFileSync(settingsFile, before);
  }
  if (o.statusline) {
    const command = `"${node}" "${script}" statusline`;
    detail(`2. statusLine in ${settingsFile}: ${command}`);
    if (!o.dryRun) {
      // never replace a status line someone set up themselves: Claude Code names its own script for one
      // statusline-command.sh, so only a command naming omnitrix, or a cli.js run with "statusline", is ours
      const current = String(settings.statusLine?.command ?? '');
      if (settings.statusLine && !current.includes('omnitrix') && !/cli\.js"?\s+statusline\s*$/.test(current)) {
        ownLine = true;
        console.log(`   you already have a status line (${settings.statusLine.command}); left it alone. To show omnitrix in it too, let your own command pass its input on to "omnitrix statusline" and print the line that comes back.`);
      } else {
        // Claude Code stops redrawing while it waits on tools, so refresh on a timer as well
        settings.statusLine = { type: 'command', command, refreshInterval: 15 };
        changed = true;
      }
    }
  }
  if (o.hook) {
    detail(`3. a hook in ${settingsFile} that reminds Claude to hand runs of reading to omnitrix: "${node}" "${hook}"`);
    if (!o.dryRun) {
      settings = addNudgeHook(settings, node, hook);
      changed = true;
    }
  }
  if (changed) {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
    detail(`   settings saved${fs.existsSync(before) ? `; a copy from before the first setup is in ${before}` : ''}. To take this out again, run "omnitrix setup-claude --remove".`);
  }
  if (o.skill) {
    let put: ReturnType<typeof installSkill>;
    try {
      put = installSkill(claudeDir(), path.resolve(path.dirname(script), '..', 'skills', 'delegation'), !!o.dryRun);
    } catch (e) {
      return fail((e as Error).message), false;
    }
    detail(`4. the delegation skill in ${put.dir}${o.dryRun ? '' : ': done'}`);
    if (put.kept.length) console.log(o.dryRun ? `   you changed ${sayNames(put.kept)} there; a copy of your text would be kept beside it` : `   you had changed it; your text is kept beside it as ${sayNames(put.kept)}`);
  }
  if (!registered && o.short) console.log(`1. ${byHand}`);
  if (registered) console.log(o.short ? `Connected: the server, ${ownLine ? '' : 'a status line, '}a reminder hook and a skill.` : 'Restart Claude Code, then ask it to "use omnitrix" for big jobs.');
  else fail('omnitrix is not registered in Claude Code yet, so Claude has no omnitrix tools: run the line of step 1 in a terminal where the "claude" command works, then restart Claude Code. For another app, "omnitrix mcp-config" prints the entry to put into its settings.');
  return registered;
}

program
  .command('setup-claude')
  .description('register omnitrix in Claude Code, add the status line, the delegation reminder and the delegation skill')
  .addOption(new Option('--scope <scope>', 'where to register the MCP server').choices(['user', 'project', 'local']).default('user'))
  .option('--no-statusline', 'do not touch the status line')
  .option('--no-skill', 'do not install the skill that teaches Claude when and how to delegate')
  .option('--no-hook', 'do not add the hook that reminds Claude to hand long reading to omnitrix')
  .option('--remove', 'take out again what this command added to Claude Code, and nothing else')
  .option('--dry-run', 'only print what would be done')
  .action((o) => void (o.remove ? removeFromClaude(o, fileURLToPath(import.meta.url)) : setupClaude(o)));

program
  .command('lockcheck [files...]')
  .description('after regenerating a lockfile, show which packages were added, changed or removed compared with a git revision; formats it cannot read are flagged')
  .option('--base <rev>', 'the revision to compare with', 'HEAD')
  .option('--repo <dir>', 'the repository folder', '.')
  .option('--json', 'print the full result as JSON')
  .action((names: string[], o) => {
    let results;
    try {
      results = checkLockfiles(path.resolve(o.repo), o.base, names);
    } catch (e) {
      fail((e as Error).message);
      return;
    }
    if (o.json) console.log(JSON.stringify(results, null, 2));
    else if (!results.length) console.log(`no lockfile differs from ${o.base}`);
    else for (const r of results) console.log(describeLock(r));
    // exit code 1 when anything needs a person's review: a changed or removed package, or a file that could not be checked
    if (results.some((r) => r.additiveOnly !== true)) process.exitCode = 1;
  });

program
  .command('git-settings [folder]')
  .description('show which changed git settings of a repository omnitrix does not use, because they changed while a job ran')
  .option('--allow', 'use them again, once you have looked at them')
  .action((folder: string | undefined, o: { allow?: boolean }) => {
    // a job that still runs may have changed one that no git command of omnitrix has met yet
    compareRunning([], path.resolve(folder ?? '.'));
    const common = sharedFolder(path.resolve(folder ?? '.'));
    if (!common) return die(`${folder ?? 'this folder'} is not in a git repository`);
    const held = heldSettings(common);
    if (!held) return console.log('omnitrix uses all git settings of this repository, apart from hooks and the file monitor, which it never runs');
    // a submodule has a hold of its own, which goes with that of the repository around it
    const own = held.modules.map((m) => [path.join(common, 'modules', m), `.git/modules/${m}/config`] as const);
    const all = [[common, ''] as const, ...own].flatMap(([dir, as]) => {
      const its = as ? heldSettings(dir) : held;
      return its ? [{ dir, as, its, now: asTheyAre(dir, its) }] : [];
    });
    // a worker can change one between the user's look and this command, so only what a list has shown is allowed
    const unseen = all.flatMap(({ as, its, now }) => notSeen(its, now).map((name) => as || name));
    const refused = !!o.allow && unseen.length > 0;
    for (const { dir, its, now } of all) {
      if (o.allow && !refused) allowHeld(dir, now, its);
      else showHeld(dir, now);
    }
    if (refused) process.exitCode = 1;
    const look = `Look at them in ${path.join(common, 'config')}, then run this again with --allow if they are yours:`;
    console.log(refused ? `nothing was allowed, because some of these settings are new or changed since this command last listed them. ${look}` : o.allow ? 'omnitrix uses these git settings again:' : `these git settings changed while a job ran, and omnitrix does not use them. ${look}`);
    const line = (name: string, key: string) => console.log(`  ${sayName(name)}${refused && unseen.includes(key) ? '  (new or changed)' : ''}`);
    for (const key of Object.keys(held.keys)) line(settingName(key), key);
    for (const m of held.modules) line(`the settings of submodule ${m}`, `.git/modules/${m}/config`);
  });

program
  .command('clean')
  .description('delete old job records, outputs and worktrees; --branches also deletes branches no longer needed')
  .option('--days <n>', 'only things older than this many days', int, 14)
  .option('--branches', 'also delete the branches of rejected, failed or cancelled jobs, and of other jobs once merged')
  .option('--dry-run', 'only report what would be deleted')
  .action((o) => {
    const { jobs, trees, held, deleted, kept, stuck, temps, damaged } = cleanOld(o);
    const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
    console.log(`${o.dryRun ? 'would remove' : 'removed'} ${count(jobs, 'old job', 'old jobs')} and ${count(trees, 'worktree', 'worktrees')}${temps ? `, and ${count(temps, 'leftover temp file', 'leftover temp files')}` : ''}`);
    const work = held.filter((h) => !h.busy);
    const busy = held.filter((h) => h.busy);
    if (work.length) {
      console.log(`${o.dryRun ? 'would keep' : 'kept'} ${count(work.length, 'worktree that holds', 'worktrees that hold')} work that is not part of its job; once you have saved or discarded it, run clean again:`);
      for (const h of work) console.log(`  ${h.path}: ${h.reason}`);
    }
    if (busy.length) {
      console.log(`kept ${count(busy.length, 'worktree', 'worktrees')} that could not be deleted, with the job; run clean again later:`);
      for (const h of busy) console.log(`  ${h.path}: ${h.reason}`);
    }
    if (damaged.length) {
      console.log(`${o.dryRun ? 'would leave' : 'left'} ${count(damaged.length, 'old job', 'old jobs')} alone because the record is damaged; look at the checkout and the branch of the job yourself, then delete the file:`);
      for (const d of damaged) console.log(`  ${d.path}: ${d.parts.join(', ')}`);
    }
    if (o.branches) {
      console.log(`${o.dryRun ? 'would delete' : 'deleted'} ${count(deleted.length, 'branch', 'branches')}, ${o.dryRun ? 'would keep' : 'kept'} ${kept.length} that are not merged${stuck ? `, could not delete ${stuck}` : ''}`);
      // Work copied with "git checkout <branch> -- <file>" never counts as merged, so a kept branch is named, under its
      // repository: only the user knows whether it is still needed.
      for (const repo of [...new Set([...deleted, ...kept].map((b) => b.repo))].sort()) {
        const names = (list: typeof kept) => list.filter((b) => b.repo === repo).map((b) => `${b.name}${b.added ? ' (has a commit omnitrix did not make)' : ''}`).sort().join(', ');
        console.log(`  ${repo}`);
        if (names(deleted)) console.log(`    ${o.dryRun ? 'would delete' : 'deleted'} ${names(deleted)}`);
        if (names(kept)) console.log(`    ${o.dryRun ? 'would keep' : 'kept'} ${names(kept)}`);
      }
      if (kept.length) console.log('Once a kept branch is no longer needed, delete it with "git branch -D <name>" in its repository.');
    }
  });

program
  .command('doctor')
  .description('check the setup and every account')
  .action(() => {
    // a failed check sets the exit code, so a scheduled doctor run can report it
    const ok = (b: boolean, msg: string) => {
      console.log(`${b ? ' ok ' : 'FAIL'}  ${msg}`);
      if (!b) process.exitCode = 1;
    };
    // Reads the key itself: the config only says where a key should be, and a secrets.json left behind on another
    // computer, or a damaged one, still leaves apiKey "secret". The key is never printed.
    const keyCheck = (a: Account) => {
      const found = !!resolveKey(a);
      const name = keyVariable(a);
      // the key itself, saved by an earlier version, is never shown here
      if (keyAsName(a)) ok(false, `${a.id}: what was saved as the name of its key variable may be the key itself, so it is not shown here. Save the key in a variable, then run "omnitrix set ${a.id} --key-env NAME" with the name of that variable; this also takes the old text out of config.json. If it was the key, make a new one at the provider, because this one was saved and shown as plain text`);
      else if (name) ok(found, `${a.id}: API key from ${name}${found ? '' : `, which is not set in this terminal. Run: ${setKeyCommand(name)}. Then open a new terminal and restart Claude Code`}`);
      else if (a.apiKey === 'secret') ok(found, found ? `${a.id}: API key saved` : `${a.id}: no key saved for ${a.id} in secrets.json`);
      else ok(a.local, `${a.id}: API key ${a.local ? 'not needed' : 'missing'}`);
    };
    const major = Number(process.versions.node.split('.')[0]);
    ok(major >= 20, `node ${process.versions.node} (needs 20+)`);
    ensureHome();
    ok(fs.existsSync(homeDir()), `data folder ${homeDir()}`);
    if (homeMayBeShared()) console.log('note  the data folder is outside your user folder, so other people who use this computer may be able to read the keys in it; check its permissions, or unset OMNITRIX_HOME');
    const cfg = loadConfig();
    ok(cfg.accounts.length > 0, cfg.accounts.length ? `${cfg.accounts.length} account${cfg.accounts.length === 1 ? '' : 's'}` : `0 accounts: ${NO_ACCOUNTS.replace('no accounts yet. Run', 'run')}`);
    // resolveKey reads a damaged secrets file as "no key", so its own error is shown once here
    if (cfg.accounts.some((a) => a.apiKey === 'secret')) {
      try {
        readSecrets();
      } catch (err) {
        ok(false, (err as Error).message);
      }
    }
    const held = heldEverywhere();
    if (held) console.log(`note  ${held}`);
    const health = loadHealth();
    const ledger = readLedger(Date.now() - 32 * 24 * 3600_000);
    const answered = new Set(ledger.filter((r) => r.ok).map((r) => r.accountId));
    for (const a of cfg.accounts) {
      // the router never uses it, so nothing about it is wrong
      if (!a.enabled) {
        console.log(`note  ${a.id}: disabled, so not checked; "omnitrix enable ${a.id}" switches it on`);
        continue;
      }
      if (a.driver === 'cli') {
        const tool = CLI_TOOLS[providerTool(a.provider)];
        const absent = missingProgram(a);
        ok(!!tool && !absent, `${a.id}: ${absent ?? `${tool?.command ?? a.provider} installed`}`);
        // add records a key variable that happened to be set, but most agent CLIs can sign in instead, so a missing one is a note
        const name = keyVariable(a);
        if (name && !resolveKey(a)) console.log(`note  ${a.id}: ${name} is not set; this is fine if ${a.id} signs in instead`);
        else if (a.apiKey) keyCheck(a);
      } else keyCheck(a);
      const inAddress = secretsInAddress(a.baseUrl ?? '');
      if (inAddress.login || inAddress.params.length) console.log(`note  ${a.id}: its saved address holds a password or a key as plain text, so it is not shown here. If the service also takes the key by itself, run "omnitrix set ${a.id} --base-url <the address without it> --key-env NAME"`);
      ok(a.models.length > 0, `${a.id}: ${a.models.length} model${a.models.length === 1 ? '' : 's'}`);
      // A key and a model list do not prove that requests work, so the last real request counts too.
      // doctor itself sends nothing, so it never spends anyone's quota.
      const h = refusalIsOver(a, health[a.id]) ? undefined : health[a.id];
      // A used-up quota, a rate limit or a short network rest ends by itself, so it is a note and leaves the exit code alone;
      // a rest with no end needs a person, like a refused sign-in.
      const resting = h && (h.state === 'offline' || h.state === 'exhausted' || h.state === 'cooling') && h.until !== undefined && h.until > Date.now();
      const broken = h && (h.state === 'auth_error' || h.state === 'disabled' || ((h.state === 'offline' || h.state === 'exhausted') && h.until === undefined));
      const why = h ? redact(h.reason ?? h.state).slice(0, 160) : '';
      if (resting) console.log(`note  ${a.id}: resting until ${new Date(h.until!).toLocaleString()}: ${why}`);
      else if (broken) ok(false, `${a.id}: last request failed: ${why}`);
      // the same test as in the list of accounts; a sign-in that omnitrix knows nothing of is recorded by the test
      if (!missingProgram(a) && neverSignedIn(a, h)) {
        ok(false, `${a.id}: not signed in yet; run "${signInCommand(a)}", or "omnitrix test ${a.id}" if it is signed in already`);
        continue;
      }
      const drift = driftHint(a.id, ledger.filter((r) => r.accountId === a.id));
      if (drift) console.log(`note  ${drift}`);
      else if (!answered.has(a.id) && !missingProgram(a)) console.log(`note  ${a.id}: no answered request is recorded in the last 32 days; "omnitrix test ${a.id}" sends one`);
    }
    const setup = describeSetup(readSetup());
    if (setup) console.log(`note  ${setup}`);
    const oldSkill = oldSkillNote();
    if (oldSkill) console.log(`note  ${oldSkill}`);
    if (cfg.accounts.some((a) => a.apiKey?.startsWith('env:'))) {
      console.log('note  Claude Code passes on only the key variables that existed when it started; restart it after setting one');
    }
  });

program.parseAsync().catch((err) => fail(err instanceof Error ? err.message : String(err)));
