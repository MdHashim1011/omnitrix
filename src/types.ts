import type { LockDiff } from './lockfile.js';
import type { AccountQuota } from './quota.js';

export type DriverKind = 'openai' | 'anthropic' | 'cli';

/** What a piece of work is about. The router uses this to pick a model. */
export const TASK_TYPES = [
  'code',        // edit files in a repo (needs an agent CLI: codex, claude, qwen...)
  'code_snippet',// write code as text, no repo access
  'review',      // check someone else's work
  'reasoning',   // hard thinking, planning, math, debugging logic
  'long_context',// read a lot of input and answer about it
  'bulk',        // cheap work: summarize, translate, extract, format
  'writing',     // docs, prose, messages
  'vision',      // the input includes images
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/**
 * public  - any provider is fine
 * private - only providers that do not train on your data
 * secret  - only models running on this machine
 */
export type Privacy = 'public' | 'private' | 'secret';

export interface Skills {
  coding: number;
  reasoning: number;
  writing: number;
  longContext: number;
  vision: number;
  speed: number;
}

export interface ModelInfo {
  id: string;
  skills: Skills;
  /** USD per million tokens, if known. 0 for local or included in a plan. */
  inputPrice?: number;
  outputPrice?: number;
  /** true when the user set the scores by hand */
  pinned?: boolean;
  /** where the scores come from: no information, a guess from the name or the server's report, or set by hand */
  basis?: 'untested' | 'estimated' | 'manual';
  /** true when the server itself reported whether the model reads images */
  visionChecked?: boolean;
  /** false when the server reported that the model cannot call tools, so it cannot work as an agent */
  tools?: boolean;
  /** the exact version the server reported (Ollama), so feedback on an old version is not carried over */
  digest?: string;
}

export interface Limits {
  requestsPerMinute?: number;
  requestsPer5h?: number;
  requestsPerDay?: number;
  requestsPerWeek?: number;
  tokensPerDay?: number;
  tokensPerMonth?: number;
}

export interface Account {
  id: string;
  label: string;
  /** who owns this account, e.g. "me" or a friend's name */
  owner: string;
  provider: string;
  driver: DriverKind;
  baseUrl?: string;
  /** "env:NAME" reads the key from an environment variable, "secret" reads it from the secrets file */
  apiKey?: string;
  /** isolated config folder for CLI accounts */
  profileDir?: string;
  /**
   * Codex accounts: the user's own Codex folder, when they chose the sign-in that is already there. profileDir stays the
   * account's own, empty one, so an omnitrix too old to know this field finds nobody signed in and runs nothing.
   */
  existingSignIn?: string;
  /** how hard this account's reasoning models think when a task does not say; the model's own default otherwise */
  effort?: Effort;
  /** Claude Code subscription accounts: the model Claude Code consults as its advisor on review and reasoning tasks */
  advisor?: string;
  models: ModelInfo[];
  limits: Limits;
  /**
   * The share of each limit, in percent (0 to 90), that the user keeps: with less than that left, omnitrix starts no
   * new job here (see reserveOf). Set only in the user's own config, never by a team file.
   */
  reserve?: number;
  /** max jobs at the same time on this account */
  concurrency: number;
  enabled: boolean;
  /** this provider may train on prompts (common on free tiers) */
  trainsOnData: boolean;
  /** the user said themselves that the provider does not train on this account's prompts */
  saidNoTraining?: boolean;
  /** an older omnitrix saved the account as one that does not train, without asking; it counts as one that may until the user says */
  askTraining?: boolean;
  /** keep only the provider's free models; OpenRouter marks them with a ":free" ending */
  freeOnly?: boolean;
  /**
   * Models a refresh of the list leaves out, with when they went: 0 for one the user removed (until added again),
   * a time for one the provider said is gone. Providers keep listing retired models, so those stay out a while.
   */
  skipModels?: Record<string, number>;
  /** when omnitrix last asked the provider for its model list, so that starting several sessions asks once */
  modelsReadAt?: number;
  local: boolean;
  /** lower number = preferred when scores tie */
  priority: number;
  addedAt: string;
  /** comes from the team file the developer joined; rebuilt on every load and never saved locally */
  team?: boolean;
}

/**
 * A named way to route a task. It only steers omnitrix's own router: quota, privacy, health and past verdicts
 * still apply to every task that uses it.
 */
export interface JobStructured {
  status: 'valid' | 'invalid' | 'not_json';
  /** what is wrong, as "path: problem", at most 10 */
  errors?: string[];
}

export interface RouteDef {
  description: string;
  /** only these accounts ("accountId") or models ("accountId/modelId") */
  use?: string[];
  /** how to rank: quality ranks by strength alone, saver puts cost first */
  mode?: 'balanced' | 'quality' | 'saver';
  /** prefer models that answered quickly before */
  fast?: boolean;
  /** only models on this computer */
  local?: boolean;
  /** only Claude Code accounts on the user's own Claude subscription */
  claude?: boolean;
}

export interface Settings {
  /** never send private/secret work to providers that train on data */
  protectPrivate: boolean;
  /** how many characters of a result Claude sees by default */
  resultPreviewChars: number;
  /** jobs time out after this many seconds */
  jobTimeoutSec: number;
  /** "quality" prefers the best model, "saver" prefers cheap/free */
  mode: 'balanced' | 'quality' | 'saver';
  bannedProviders: string[];
  /** task type -> list of "accountId/modelId" to always try first */
  pins: Partial<Record<TaskType, string[]>>;
  /** routes of the user's own, by name; a name of a built-in route replaces it */
  routes?: Record<string, RouteDef>;
  /** "off" keeps code tasks away from API accounts; otherwise they run through OpenCode when it is installed */
  apiCodeAgent?: 'opencode' | 'off';
  /**
   * whether the first dispatch of a Claude session shows the dashboard; on unless set to off. "on" uses
   * Claude's browser pane inside the Claude desktop app and the default browser elsewhere; "browser" always
   * uses the default browser.
   */
  openDashboard?: 'on' | 'off' | 'browser';
  /** whether omnitrix picks the reasoning effort of a Codex task from its type when nobody chose one; on unless set to off */
  autoEffort?: 'on' | 'off';
  /** "all" keeps every Codex tool, such as browser and computer use; otherwise those a worker never needs are left out */
  codexTools?: 'lean' | 'all';
  /** the team file this developer joined, if any */
  team?: { file: string; user: string; sha256: string };
}

export interface Config {
  version: 1;
  accounts: Account[];
  settings: Settings;
}

export type HealthState = 'ready' | 'busy' | 'cooling' | 'exhausted' | 'auth_error' | 'disabled' | 'offline';

export interface AccountHealth {
  state: HealthState;
  /** set by hand, as after a new key: the account may take tasks, but nothing has been answered since */
  unchecked?: boolean;
  until?: number;
  reason?: string;
  /** the folder whose sign-in was refused; an omnitrix up to 0.9.0 does not say */
  signIn?: string;
  /** latest rate-limit numbers the provider told us */
  measured?: { remainingRequests?: number; remainingTokens?: number; resetAt?: number; at: number; source: string };
  /** how many prompt tokens this model really reads, learned when it cut a longer prompt (key from contextLimitKey) */
  contextTokens?: number;
  /** the model's token limit for a minute, learned when a request was bigger than all of it (key from minuteLimitKey) */
  minuteTokens?: number;
  /** whether that limit counts only the answer, not the prompt */
  minuteOutputOnly?: boolean;
  /** when this entry was written */
  at?: number;
}

export interface UsageRecord {
  ts: number;
  accountId: string;
  model: string;
  jobId?: string;
  inputTokens: number;
  outputTokens: number;
  ok: boolean;
  status?: number;
  errorKind?: ErrorKind;
  latencyMs: number;
  /** reported by the provider, or estimated from the model's price */
  costUsd?: number;
  /** costUsd is the estimate from the model's price */
  costEstimated?: boolean;
  /** the request was a second model's check of another job */
  check?: boolean;
  /** who sent it, and for which team, when the request used a team account */
  user?: string;
  team?: string;
}

export const EFFORTS = ['low', 'medium', 'high'] as const;
export type Effort = (typeof EFFORTS)[number];

export type ErrorKind = 'rate_limit' | 'quota' | 'model_quota' | 'paid_model' | 'auth' | 'bad_request' | 'server' | 'network' | 'timeout' | 'cancelled' | 'model_gone' | 'too_long' | 'unknown';

export interface TaskSpec {
  title: string;
  type: TaskType;
  prompt: string;
  privacy?: Privacy;
  /** files whose contents are added to the prompt (for HTTP models) */
  files?: string[];
  /** git repo to work in (for 'code' tasks); a separate worktree is created */
  repo?: string;
  /** for code tasks: a test command (program and arguments) that omnitrix runs in the job's worktree afterwards */
  test?: string[];
  /** what "done" means; added to the prompt and used by the reviewer */
  acceptance?: string;
  /** force a model: "accountId" or "accountId/modelId" */
  use?: string;
  /** with use: never move the task to another account, even when the forced one cannot serve */
  strict?: boolean;
  /** small, medium or large; used to estimate tokens */
  size?: 'small' | 'medium' | 'large';
  effort?: Effort;
  /** accounts ("accountId") or models ("accountId/modelId") not to use, such as ones whose result was rejected */
  avoid?: string[];
  /** when the job is done, a different account checks the result against `acceptance` */
  check?: boolean;
  /** 2 to 5: send the task to that many different models, for independent answers to compare (not for code) */
  copies?: number;
  /** a finished job to continue: the same model gets that task, its own answer and this prompt (not for code) */
  followUpOf?: string;
  /** prefer models that answered quickly before, for tasks where waiting matters more than depth */
  fast?: boolean;
  /** the name of one of the user's Claude skills, whose instructions the worker gets with the prompt */
  skill?: string;
  /** the task needs web pages: only accounts whose program can search the web and open pages (not for code) */
  web?: boolean;
  /** a named route: fast, deep, cheap, local, or one the user defined in settings.routes */
  route?: string;
  /** try the cheap route first; when the check fails, or the test of a code task fails, run the task once more on the deep route */
  escalate?: boolean;
  /** a JSON Schema the answer must match; the worker is asked for that JSON only, and omnitrix checks it */
  outputSchema?: Record<string, unknown>;
  /** the answer is a text for a file: Claude gets a preview and where the whole answer is saved, not all of it (not for code) */
  toFile?: boolean;
  /** only models without tools (API drivers); set on checks, whose prompt holds another worker's output */
  textOnly?: boolean;
  /** models whose fit for this task type is lower are not used; set on checks, so a checker is not much weaker than the worker */
  minFit?: number;
  /** set by omnitrix on each copy of a task with `copies`, the same for all of them, so their answers can be compared */
  copyGroup?: string;
}

export interface JobCheck {
  status: 'pending' | 'pass' | 'fail' | 'unclear' | 'unavailable';
  /** the job that does the checking */
  jobId?: string;
  /** "accountId/modelId" of the checker */
  by?: string;
  /** the checker's one-sentence reason, or why no check could run */
  note?: string;
}

/** What omnitrix itself found in a finished code job, for Claude's review. */
export interface JobVerify {
  /** files the worker changed, relative to the repository */
  files: string[];
  /** the branch's commit that these findings and the test are about; unset on jobs from before 0.8.6 */
  commit?: string;
  /** changed files that the task did not name; unset when the task named no files */
  outside?: string[];
  /** whether the changed files hold a value from a sign-in file, or not all could be looked at; unset when they hold none */
  signIn?: 'found' | 'not_checked';
  /** for each changed lockfile, which packages the job added, changed or removed */
  lockfiles?: LockDiff[];
  /** what changed, while the job or its test ran, in the parts of the repository's git folder that change what git shows */
  shared?: string[];
  /** folders of submodules in the job's checkout with work that the job's commit does not hold */
  inside?: string[];
  test?: {
    command: string;
    status: 'running' | 'passed' | 'failed' | 'error' | 'interrupted' | 'cancelled';
    exitCode?: number;
    /** the end of what the test printed, with keys hidden */
    output?: string;
    durationMs?: number;
    /** while running: the owner token of the process running it, when that is not the job's owner (a rebase) */
    runner?: string;
    /** when a test run again by `omnitrix rebase` on a branch it did not move was saved, so other processes take it in */
    at?: number;
    /** the files git does not track that were in the checkout when the test ended; a rebase removes only these */
    left?: string[];
    /** when that list was taken; a file git does not track that is newer than this was put there afterwards */
    leftAt?: number;
    /** while the status is running: the job's own test has failed with this result, and the same command now runs on the commit the job started from */
    found?: NonNullable<JobVerify['test']>;
    /** for a failed test: how the same command did on the commit the job started from; unset on older jobs */
    before?: TestBefore;
  };
}

/** How a job's failed test did before the worker changed anything. */
export interface TestBefore {
  /** the commit the job started from */
  commit?: string;
  status: 'passed' | 'failed' | 'unknown';
  /** for unknown: why */
  reason?: string;
  /** for failed: nothing shows that the failure is another one now */
  same?: boolean;
  /** what that rests on: the names of the failing tests, or only the exit code */
  by?: 'tests' | 'exit_code';
  /** the first tests that fail now and did not fail before, and how many there are */
  newFailures?: string[];
  newCount?: number;
  exitCode?: number;
  output?: string;
  /** when the command ended there, and how long it took */
  at?: number;
  durationMs?: number;
  /** the run was made for another job with the same starting commit and command */
  reused?: boolean;
}

export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface Attempt {
  accountId: string;
  model: string;
  startedAt: number;
  endedAt?: number;
  ok?: boolean;
  error?: string;
  errorKind?: ErrorKind;
  /** the model spent its whole answer allowance before it wrote anything */
  noRoom?: boolean;
  /** the shorter answer, in tokens, that the model's refusal leaves room for; the job's next attempt on it asks for that */
  fits?: number;
}

export interface Job {
  id: string;
  task: TaskSpec;
  status: JobStatus;
  createdAt: number;
  updatedAt: number;
  attempts: Attempt[];
  /** while running: when the agent program last printed something; written at most twice a minute */
  lastOutputAt?: number;
  /** process that runs this job */
  pid?: number;
  /** owner token of the process that runs the job (see owner.ts) */
  owner?: string;
  accountId?: string;
  model?: string;
  /** the model with its version, under which Claude's verdict on this job is counted */
  modelKey?: string;
  /** how good that model is at reviews, from 0 to 1, as its account said when the attempt started */
  reviewFit?: number;
  /** omnitrix's own check of a code job */
  verify?: JobVerify;
  /** for each of the task's files, the version the worker read, or null when none may be shown; see source-lines.ts */
  seen?: (string | null)[];
  outputFile?: string;
  outputChars?: number;
  preview?: string;
  /** the model stopped at a length limit, so the end of the answer is missing */
  cut?: boolean;
  /** the accounts whose sign-in values omnitrix found in what the worker printed, answered, changed or tested; not_checked when it could not look */
  signIn?: string[] | 'not_checked';
  /** how many commands of the worker were refused, when not one ran, so that it saw only its prompt */
  refused?: number;
  /** what the task named and its worker did not get, each with the reason */
  notSeen?: string[];
  error?: string;
  /** while queued: every account that can take the job is resting, and it is tried again at this time */
  waitingUntil?: number;
  /** while the job waits for accounts that rest for a short while: when that wait began */
  restWaitSince?: number;
  /** how long the job waited for such rests before, in earlier waits */
  restWaitedMs?: number;
  /** while queued: the account the job waits for, and why, such as every account being busy or held back by its reserve */
  waitingFor?: string;
  /** what verify.shared says, for a job that has no verify: one that failed, was cancelled or only reads */
  shared?: string[];
  /** the task forced an account or model that could not serve, so it went to another one */
  /** attempts: how many attempts the job had made when it moved */
  movedFrom?: { use: string; reason: string; attempts: number };
  /** gitDir is the checkout's git folder, recorded before the worker ran */
  worktree?: { path: string; branch: string; diffStat?: string; gitDir?: string };
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
  verdict?: 'accepted' | 'rejected';
  /** why Claude accepted or rejected the result, as it said in rate_result */
  verdictNote?: string;
  /** when the verdict was given, so that a process keeps the newest one when another changes it */
  verdictAt?: number;
  /** the rejected job this one retries */
  retryOf?: string;
  /** the job that retried this one, after Claude rejected it */
  retriedAs?: string;
  /** the cheap attempt whose failed check or test sent this task to a stronger model */
  escalatedFrom?: string;
  /** the stronger attempt that omnitrix started after this job's check or test failed */
  escalatedTo?: string;
  /** removed from the dashboard's job list by the user; the record and output stay */
  hidden?: boolean;
  /** the reasoning effort that the last attempt asked for, from the task, the account or omnitrix */
  effort?: Effort;
  /** omnitrix chose that effort from the kind of task, because neither the task nor the account set one */
  effortAuto?: boolean;
  /** whether the answer matched the task's outputSchema */
  structured?: JobStructured;
  check?: JobCheck;
  /** when omnitrix last moved the branch onto a newer HEAD, and which commit that was */
  rebased?: { at: number; onto: string };
  /** the job whose result this job checks */
  checkOf?: string;
  /** parts of the record that were damaged and left out when it was read (see job-file.ts) */
  damaged?: string[];
  /** those parts as they were found, by name, to put back when the job is saved; never in the file itself */
  lost?: Record<string, unknown>;
}

/** One step an agent program reported, such as a command. A later step with the same id takes its place. */
export interface WorkerStep {
  id?: string;
  text: string;
}

export interface DriverRequest {
  account: Account;
  model: string;
  system?: string;
  prompt: string;
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maxOutputTokens?: number;
  /** how hard a reasoning model should think; unset leaves the provider's default */
  effort?: Effort;
  /** leave out Codex's tools that a worker never needs; see settings.codexTools */
  lean?: boolean;
  /** the worker may search the web and open pages */
  web?: boolean;
  /** Claude Code only: the model to consult as the advisor during this run */
  advisor?: string;
  /** called when an agent program prints something, which shows that it is at work, and once more for each step in it */
  onOutput?: (step?: WorkerStep) => void;
  /** pictures sent with the prompt, for drivers that can send them */
  images?: { mime: string; data: string }[];
}

export interface DriverResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  rate?: { remainingRequests?: number; remainingTokens?: number; resetAt?: number };
  /** the provider or the program said that the model stopped at a length limit, so the end of the text is missing */
  cut?: boolean;
  /** as in Job */
  refused?: number;
  /** what the account's plan has left, when the program reports it with its answer */
  quota?: AccountQuota;
  /** the accounts whose sign-in values were in what the program printed */
  signIn?: string[] | 'not_checked';
}

export class DriverError extends Error {
  /** as in DriverResult */
  signIn?: string[] | 'not_checked';
  /** the model spent its whole answer allowance, on thinking for one, and wrote no answer; more room may help */
  noRoom?: boolean;
  constructor(
    message: string,
    public kind: ErrorKind,
    public status?: number,
    public retryAfterMs?: number,
    /** for too_long: how many prompt tokens the model reported reading */
    public readTokens?: number,
    /** for too_long: the model's token limit for a minute, when one request is bigger than all of it */
    public minuteLimit?: { tokens: number; outputOnly: boolean },
    /** for too_long: the shorter answer to ask for, in tokens, after a refusal of the answer size */
    public sizeLimit?: number,
  ) {
    super(message);
    this.name = 'DriverError';
  }

  static outOfRoom(): DriverError {
    const err = new DriverError('the model used its whole answer allowance before it wrote any answer; a lower effort or a smaller task leaves it more room', 'unknown');
    err.noRoom = true;
    return err;
  }
}
