// Picks the account and model for a task. Hard rules go first (privacy, health, quota, what the driver
// can do); whatever is left gets a score, and the highest score gets the task.
import { refusalIsOver, MIN_ANSWER } from './drivers/http.js';
import { basisOf, statsKey } from './models.js';
import { acceptanceFactor } from './stats.js';
import { accountHold, describeHold, forFamily, headroom, modelFamily, opensAt, reserveHold, roughSpan, type UsageSummary } from './usage.js';
import type { Account, AccountHealth, Config, ModelInfo, Privacy, RouteDef, Settings, Skills, TaskSpec, TaskType } from './types.js';
import { workerSkill } from './worker-skill.js';

/** Why a private task passes over an account; the job's error adds what the user can do about it. */
export const MAY_TRAIN = 'private task: this provider may train on prompts';

/** Why a task that leaves the look into its repository to the worker passes over an account. */
export const CANNOT_OPEN_REPO = 'this account cannot open "repo", and the task names no "files"';

/** Whether a task names its repository only for a skill that is kept there. */
export function repoForSkill(task: TaskSpec): boolean {
  return !!task.repo && !!task.skill && !task.files?.length && workerSkill(task.skill, undefined).error !== undefined;
}

/** Whether the worker has to look into the repository itself: it is named, and no files of it are. */
export function leftToWorker(task: TaskSpec): boolean {
  return !!task.repo && task.type !== 'code' && !task.files?.length && !repoForSkill(task);
}

/** Only an agent program gets a copy of the repository. Claude Code has no tool that reads files in a web task. */
function opensRepo(account: Account, task: TaskSpec): boolean {
  return account.driver === 'cli' && !(task.web && account.provider === 'claude-code');
}

/** How much each skill matters for each kind of task. Each row adds up to 1. */
const WEIGHTS: Record<TaskType, Partial<Record<keyof Skills, number>>> = {
  code: { coding: 0.7, reasoning: 0.2, speed: 0.1 },
  code_snippet: { coding: 0.7, reasoning: 0.2, speed: 0.1 },
  review: { reasoning: 0.5, coding: 0.4, longContext: 0.1 },
  reasoning: { reasoning: 0.8, coding: 0.1, writing: 0.1 },
  long_context: { longContext: 0.6, reasoning: 0.3, speed: 0.1 },
  bulk: { speed: 0.5, writing: 0.3, reasoning: 0.2 },
  writing: { writing: 0.7, reasoning: 0.2, speed: 0.1 },
  vision: { vision: 0.7, reasoning: 0.3 },
};

export interface Candidate {
  accountId: string;
  model: string;
  score: number;
  /** how well this model does this kind of task, from its skills and Claude's past verdicts, without quota,
   * timing, cost or pins; the queue compares it to decide whether a job waits for a stronger account. Verdicts
   * only lower it, when most work was rejected: if accepted work raised it, the first account to have a result
   * accepted would count as clearly stronger than an equal one, which then got no work and could never catch up */
  strength: number;
  /** the score before a busy account is halved, so the queue can tell which busy account would rank first */
  rank: number;
  /** a Claude subscription account, which takes a task only when no other account can */
  lastResort?: boolean;
  why: string[];
}

export interface Rejected {
  accountId: string;
  model?: string;
  reason: string;
  /** when the account or model stops resting, for a reason that passes by itself */
  until?: number;
  /** the account has quota, but the user keeps it (see reserveHold) */
  reserved?: boolean;
}

export interface RouteContext {
  config: Config;
  health: Record<string, AccountHealth>;
  usage: Record<string, UsageSummary>;
  /** running jobs per account */
  running: Record<string, number>;
  stats: Record<string, { ok: number; bad: number; at: number }>;
  now?: number;
  /** accounts that must not be used right now, with the reason (team budgets) */
  blocked?: Record<string, string>;
  /** accounts whose agent program is not on this computer, with what to do about it (missingProgram) */
  notInstalled?: Record<string, string>;
  /** typical answer time in ms per "account/model", from usage (see typicalLatency) */
  latency?: Record<string, number>;
  /** memory of this computer's graphics card in bytes, when known (NVIDIA only) */
  gpuBytes?: number;
  /** size in bytes of local models per "account/model", as the local server reports it */
  localSizes?: Record<string, number>;
  /** OpenCode is installed, so an API account can do code tasks through it */
  apiAgent?: boolean;
  /** characters that the attached files add to this account's prompt (none for an agent, which opens them itself) */
  attachedChars?: (task: TaskSpec, account: Account) => number;
}

// a local model larger than the graphics card's memory runs mostly on the processor, many times slower
const TOO_BIG_FOR_GPU = 0.4;

/** True when the address is this computer, so a "local" account really keeps prompts here. */
export function loopback(baseUrl: string | undefined): boolean {
  try {
    const host = new URL(baseUrl ?? '').hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

export function fit(skills: Skills, type: TaskType): number {
  let total = 0;
  for (const [skill, w] of Object.entries(WEIGHTS[type])) total += (skills[skill as keyof Skills] ?? 0) * (w ?? 0);
  return total / 10;
}

function costFactor(model: ModelInfo, account: Account, mode: Config['settings']['mode'], type: TaskType): number {
  if (mode === 'quality') return 1;
  const price = (model.inputPrice ?? 0) + (model.outputPrice ?? 0) * 3;
  if (account.local || price === 0) return 1; // free, local, or already paid for by a plan
  // bulk work is where paying per token adds up, so cost counts for more there
  const strength = mode === 'saver' ? 1 : type === 'bulk' ? 0.6 : 0.25;
  return 1 / (1 + (price / 20) * strength);
}

// Accuracy comes first: quota left changes the order only once an account runs low. Above this share left,
// a weaker model never wins on quota alone; below it, the account gives way step by step.
const QUOTA_EASY = 0.25;
// These multiply the score after the quota factor. They reorder accounts of about the same strength and
// cannot overturn a real difference in strength; a pin still outranks them.
const RESET_SOON_MS = 60 * 60_000;
const RESET_SOON_MIN_LEFT = 0.2;
const RESET_SOON_BONUS = 1.05;
// A big run makes the plan's window look as if it runs out before it resets; that alone must not send hard
// work to a weaker model.
const RUNNING_OUT_PENALTY = 0.97;
const PUBLIC_ONLY_BONUS = 1.03;
// Taken off the score and rank of a Claude subscription account. Every other score stays below this, pins
// included, so such an account always ranks after all the others.
const LAST_RESORT = 100;

/**
 * Claude Code signed in to the user's own Claude plan. It spends the same 5-hour and weekly limits as the
 * Claude session that leads omnitrix, so it is the last account to get work. With a base URL, Claude Code
 * drives another provider's coding plan instead, which is ranked like any other account.
 */
export function subscriptionClaude(account: Pick<Account, 'provider' | 'driver' | 'baseUrl'>): boolean {
  return account.provider === 'claude-code' && account.driver === 'cli' && !account.baseUrl;
}

/** Whether the account's program can search the web and open pages: Codex, and Claude Code on Anthropic's own servers. */
export function opensPages(account: Pick<Account, 'provider' | 'driver' | 'baseUrl'>): boolean {
  return subscriptionClaude(account) || (account.provider === 'codex' && account.driver === 'cli');
}

/**
 * Priority only orders accounts whose scores tie. Team accounts start at 1000, and a plain multiple of the
 * number took 0.1 off their score, enough to send work to a clearly weaker model of the developer's own.
 */
function tieBreak(priority: number): number {
  return priority * 1e-9;
}

/** No price is known. Prices are only set by hand, so this does not prove the model is free. */
function unpriced(model: ModelInfo): boolean {
  return !model.inputPrice && !model.outputPrice;
}

/**
 * An account forecast to run dry is spared; otherwise quota that resets soon is used before it is lost.
 * `room` is the account's tightest window, so a nearly spent weekly window blocks the bonus of a
 * 5-hour window: spending the 5-hour quota would spend the weekly quota too.
 */
function timing(usage: UsageSummary | undefined, room: number, now: number): { factor: number; why: string[] } {
  const windows = usage?.windows ?? [];
  const dry = windows.filter((w) => w.runsOutAt && w.runsOutAt > now).sort((a, b) => a.runsOutAt! - b.runsOutAt!)[0];
  if (dry) return { factor: RUNNING_OUT_PENALTY, why: [`${dry.name} runs out in about ${roughSpan(dry.runsOutAt! - now)} at this pace`] };
  const soon = room >= RESET_SOON_MIN_LEFT && windows.find((w) => w.resetsAt && w.resetsAt > now && w.resetsAt - now <= RESET_SOON_MS);
  if (soon) return { factor: RESET_SOON_BONUS, why: [`${soon.name} resets in ${roughSpan(soon.resetsAt! - now)} with ${Math.round(room * 100)}% left`] };
  return { factor: 1, why: [] };
}

/** The routes everyone has. A route of the user's own with the same name replaces one of these. */
export const BUILTIN_ROUTES: Record<string, RouteDef> = {
  fast: { description: 'models that answered quickly before; for small lookups and quick drafts', fast: true },
  deep: { description: 'the strongest models, whatever they cost; for hard reviews, reasoning and tricky code', mode: 'quality' },
  cheap: { description: 'free, local and plan-included models first; for bulk work and first drafts', mode: 'saver' },
  local: { description: 'models on this computer only; nothing leaves the machine', local: true },
  claude: { description: 'the user\'s own Claude subscription through Claude Code, when added; it spends the same Claude limit as you, so only when the user asks for it', claude: true },
};

export function routeDef(name: string, settings: Settings): RouteDef | undefined {
  return Object.hasOwn(settings.routes ?? {}, name) ? settings.routes![name] : Object.hasOwn(BUILTIN_ROUTES, name) ? BUILTIN_ROUTES[name] : undefined;
}

/** Every route Claude may name, built-in ones first, each with the description Claude chooses by. */
export function routeList(settings: Settings): { name: string; description: string }[] {
  const names = [...Object.keys(BUILTIN_ROUTES), ...Object.keys(settings.routes ?? {}).filter((n) => !Object.hasOwn(BUILTIN_ROUTES, n))];
  return names.map((name) => ({ name, description: routeDef(name, settings)!.description }));
}

export function effectivePrivacy(task: TaskSpec): Privacy {
  // a value from a job file or a library caller that is not one of the three is held to the default
  return task.privacy === 'public' || task.privacy === 'secret' ? task.privacy : 'private';
}

/** Rank every account+model that can do this task. Best first. */
export function route(task: TaskSpec, ctx: RouteContext, fastest?: number): { candidates: Candidate[]; rejected: Rejected[] } {
  const now = ctx.now ?? Date.now();
  const { settings } = ctx.config;
  const privacy = effectivePrivacy(task);
  const pins = settings.pins[task.type] ?? [];
  const [forcedAccount, forcedModel] = task.use ? splitUse(task.use) : [undefined, undefined];
  // a route changes how this task is ranked; it never loosens privacy or quota
  // an escalating task tries the cheap route first, and its stronger attempt names the deep route
  const routeName = task.route ?? (task.escalate ? 'cheap' : undefined);
  const via = routeName ? routeDef(routeName, settings) : undefined;
  const mode = via?.mode ?? settings.mode;
  const fast = !!(task.fast || via?.fast);

  // The quickest typical time among the models this task may use, which a model's own typical time is
  // compared with. A model it may not use, such as one that may train on a private prompt, is no yardstick.
  if (fast && fastest === undefined) {
    fastest = Math.min(...route(task, ctx, Infinity).candidates.map((c) => ctx.latency?.[`${c.accountId}/${c.model}`] ?? Infinity));
  }
  const candidates: Candidate[] = [];
  const rejected: Rejected[] = [];
  // the engine starts a candidate through findAccount, which takes the first account with that id, so a
  // later one must not be judged on its own settings: its privacy could differ from the one that would run
  const seen = new Set<string>();
  const mustOpen = leftToWorker(task);

  for (const account of ctx.config.accounts) {
    const reject = (reason: string, model?: string, until?: number) => rejected.push({ accountId: account.id, model, reason, ...(until ? { until } : {}) });
    if (seen.has(account.id)) { reject('another account has the same id, and only the first is used'); continue; }
    seen.add(account.id);
    if (forcedAccount && account.id !== forcedAccount) continue;
    // a route deleted from the settings while the task waited: without it, its limits (local only, for one) would be gone
    if (routeName && !via) { reject(`route "${routeName}" no longer exists`); continue; }
    let attached: number | undefined;
    if (task.avoid?.includes(account.id)) { reject('avoided for this task'); continue; }
    // only a team account is held to the team's budgets, even when the developer has an account with the same id
    if (account.team && ctx.blocked && Object.hasOwn(ctx.blocked, account.id)) { reject(ctx.blocked[account.id]!); continue; }
    if (task.textOnly && account.driver === 'cli') { reject('this task runs without tools, so agent CLIs are not used'); continue; }
    if (!account.enabled) { reject('disabled'); continue; }
    if (task.web && !opensPages(account)) { reject('this account cannot open web pages'); continue; }
    if (mustOpen && !opensRepo(account, task)) { reject(CANNOT_OPEN_REPO); continue; }
    if (via?.use && !via.use.some((u) => u === account.id || u.startsWith(`${account.id}/`))) { reject(`not in route "${routeName}"`); continue; }
    if (via?.local && !(account.local && loopback(account.baseUrl))) { reject(`route "${routeName}": models on this computer only`); continue; }
    if (via?.claude && !subscriptionClaude(account)) { reject(`route "${routeName}": the Claude subscription account only`); continue; }
    if (settings.bannedProviders.includes(account.provider)) { reject('provider is banned in settings'); continue; }

    // before a rest or a missing sign-in, which nobody can end without the program
    const absent = ctx.notInstalled?.[account.id];
    if (absent) { reject(absent); continue; }

    const known = ctx.health[account.id];
    const h = refusalIsOver(account, known) ? undefined : known;
    if (h && (h.state === 'auth_error' || h.state === 'disabled')) { reject(`${h.state}: ${h.reason ?? ''}`.trim()); continue; }
    if (h && (h.state === 'cooling' || h.state === 'exhausted' || h.state === 'offline') && (h.until ?? 0) > now) {
      reject(`${h.state} until ${new Date(h.until!).toLocaleTimeString()}${h.reason ? ` (${h.reason})` : ''}`, undefined, h.until);
      continue;
    }

    if (task.type === 'code' && account.driver !== 'cli') {
      // an API model edits files through OpenCode, which omnitrix runs with this account's key and model
      if (account.driver !== 'openai') { reject('code tasks need an agent CLI that can edit files'); continue; }
      if (settings.apiCodeAgent === 'off') { reject('code tasks on API accounts are turned off (settings apiCodeAgent)'); continue; }
      if (!ctx.apiAgent) { reject('code tasks on an API account need OpenCode: install OpenCode (npm install -g opencode-ai) to let this account edit files'); continue; }
    }
    if (privacy === 'secret' && !(account.local && loopback(account.baseUrl))) { reject('secret task: local models only'); continue; }
    if (privacy === 'private' && settings.protectPrivate && account.trainsOnData) { reject(MAY_TRAIN); continue; }

    const whole = ctx.usage[account.id];
    // A full window names the time it has room again, so a job waits for it rather than fail when no other account
    // can take it. Asked about a later time (see lastingReasons), the window has opened by then.
    const roomIn = (usage: UsageSummary | undefined) => {
      const opens = usage ? opensAt(usage) : undefined;
      return { opens, room: opens !== undefined && opens <= now ? 0.01 : usage ? headroom(usage) : 0.8 };
    };
    const all = roomIn(whole);
    if (all.room <= 0) { reject('no quota left in the current window', undefined, all.opens); continue; }
    // what the user keeps for themselves counts as used up, for as long as the window lasts
    const hold = whole && accountHold(account, whole, now);
    if (hold) {
      rejected.push({ accountId: account.id, reason: describeHold(hold, whole.reserve!), reserved: true, ...(hold.freeAt ? { until: hold.freeAt } : {}) });
      continue;
    }

    const models = forcedModel ? account.models.filter((m) => m.id === forcedModel) : account.models;
    if (models.length === 0) { reject(forcedModel ? `model ${forcedModel} not on this account` : 'no models configured'); continue; }

    const busy = (ctx.running[account.id] ?? 0) >= account.concurrency;
    // only the API drivers attach pictures; an agent CLI would get the file name and nothing else
    if (task.type === 'vision' && account.driver !== 'openai' && account.driver !== 'anthropic') { reject('this account cannot send images'); continue; }

    for (const model of models) {
      if (task.avoid?.includes(`${account.id}/${model.id}`)) { reject('avoided for this task', model.id); continue; }
      if (via?.use && !via.use.includes(account.id) && !via.use.includes(`${account.id}/${model.id}`)) { reject(`not in route "${routeName}"`, model.id); continue; }
      // an agent edits files through tool calls, which this model cannot make
      if (task.type === 'code' && account.driver === 'openai' && model.tools === false) { reject('this model cannot call tools, so it cannot edit files', model.id); continue; }
      // a plan can have allowances apart for some of its models
      const usage = whole && forFamily(whole, modelFamily(account, model.id));
      const { opens, room } = usage === whole ? all : roomIn(usage);
      if (room <= 0) { reject('no quota left for this model in the current window', model.id, opens); continue; }
      const kept = usage && usage !== whole && reserveHold(usage, now);
      if (kept) {
        rejected.push({ accountId: account.id, model: model.id, reason: describeHold(kept, usage.reserve!), reserved: true, ...(kept.freeAt ? { until: kept.freeAt } : {}) });
        continue;
      }
      const paused = ctx.health[modelHealthKey(account.id, model.id)];
      if (paused && paused.state === 'cooling' && (paused.until ?? 0) > now) {
        reject(`paused until ${new Date(paused.until!).toLocaleTimeString()} (${paused.reason ?? 'not answering'})`, model.id, paused.until);
        continue;
      }
      // a model that cut a long prompt before gets only prompts that fit what it read then
      const cut = ctx.health[contextLimitKey(account.id, model.id)];
      if (cut?.contextTokens && (cut.until ?? 0) > now && Math.round((task.prompt.length + (attached ??= ctx.attachedChars?.(task, account) ?? 0)) / 4) > cut.contextTokens) {
        reject(`this model reads only about ${cut.contextTokens.toLocaleString('en-US')} tokens of a prompt, and this task is longer${account.provider === 'ollama' ? ' (start Ollama with OLLAMA_CONTEXT_LENGTH set higher to give it more room)' : ''}`, model.id);
        continue;
      }
      // a model whose limit for a minute leaves no room for a useful answer cannot take the task
      const minute = ctx.health[minuteLimitKey(account.id, model.id)];
      if (answerRoom(minute, task.prompt.length + (attached ??= ctx.attachedChars?.(task, account) ?? 0) + PROMPT_EXTRA_CHARS, answerTokens(task.size), now) < Math.min(MIN_ANSWER, answerTokens(task.size))) {
        reject(`this task is too large for this model's per-minute limit of ${minute!.minuteTokens!.toLocaleString('en-US')} tokens on this key`, model.id);
        continue;
      }
      // Ollama's "-cloud" models run on Ollama's servers, even through a local Ollama
      if ((privacy === 'secret' || via?.local) && /[-:]cloud$/i.test(model.id)) { reject(`${privacy === 'secret' ? 'secret task' : `route "${routeName}"`}: this model runs in the cloud`, model.id); continue; }
      if (task.type === 'vision' && account.local && !model.visionChecked && !model.pinned) { reject('the server has not reported that this model reads images', model.id); continue; }
      if (task.type === 'vision' && model.skills.vision < 5) { reject('model cannot read images', model.id); continue; }
      const why: string[] = [];
      const f = fit(model.skills, task.type);
      if (task.minFit !== undefined && f < task.minFit) { reject(`weaker at ${task.type} (fit ${f.toFixed(2)}) than the worker it would check`, model.id); continue; }
      // verdicts saved before versions were recorded still count until the version has its own
      const exact = acceptanceFactor(ctx.stats, statsKey(model), task.type, now);
      const acc = exact.samples || !model.digest ? exact : acceptanceFactor(ctx.stats, model.id, task.type, now);
      const strength = f * Math.min(1, acc.factor);
      let score = mode === 'quality' ? f * f : f;
      const basis = basisOf(model);
      why.push(`fit ${f.toFixed(2)}${basis === 'untested' ? ' (untested scores)' : basis === 'estimated' ? ' (estimated scores)' : ''}`);

      // an account with little quota left still qualifies, it just stops being the first pick; above that,
      // a little more quota left only breaks ties between accounts of the same strength
      const q = (room >= QUOTA_EASY ? 1 : 0.4 + 0.6 * (room / QUOTA_EASY)) * (0.97 + 0.03 * room);
      score *= q;
      // without a known limit, the share is an assumption (see headroom), not a reading
      why.push(usage?.percentUsed === undefined
        ? `no known limit (counted as ${(room * 100).toFixed(0)}% left)`
        : `quota ${(room * 100).toFixed(0)}% left${usage.source === 'measured' ? ' (measured)' : usage.source === 'estimated' ? ' (estimated)' : ''}`);

      const t = timing(usage, room, now);
      score *= t.factor;
      why.push(...t.why);

      // An account that may train on prompts can only take public work, so it gets public work first and
      // the other accounts keep their quota for private work. A known price leaves this to the cost factor.
      if (privacy === 'public' && account.trainsOnData && !account.local && unpriced(model) && mode !== 'quality') {
        score *= PUBLIC_ONLY_BONUS;
        why.push('takes public work only, so it goes first');
      }

      const c = costFactor(model, account, mode, task.type);
      score *= c;
      if (c < 1) why.push(`cost x${c.toFixed(2)}`);

      score *= acc.factor;
      if (acc.samples) why.push(`past results x${acc.factor.toFixed(2)} (${acc.samples} rated)`);

      const size = account.local ? ctx.localSizes?.[`${account.id}/${model.id}`] : undefined;
      if (size && ctx.gpuBytes && size > ctx.gpuBytes) {
        score *= TOO_BIG_FOR_GPU;
        why.push(`about ${Math.round(size / 1024 ** 3)} GB, more than this computer's ${Math.round(ctx.gpuBytes / 1024 ** 3)} GB of GPU memory, so it runs mostly on the processor and slowly`);
      }

      // A fast task prefers models that answered quickly before: the quickest keeps its score and one ten
      // times slower loses about half. Without a typical time, the speed score stands in, a little below
      // the quickest measured model, since a guess should not beat a measurement.
      if (fast) {
        const typical = ctx.latency?.[`${account.id}/${model.id}`];
        const known = typical !== undefined && fastest !== undefined && Number.isFinite(fastest);
        score *= known ? 0.5 + 0.5 * Math.min(1, fastest! / typical) : 0.5 + 0.05 * Math.min(9, model.skills.speed);
        why.push(known ? `typical ${(typical / 1000).toFixed(typical < 10_000 ? 1 : 0).replace(/\.0$/, '')} s` : 'speed not measured yet');
      }

      const rank = score - tieBreak(account.priority);
      if (busy) { score *= 0.5; why.push('busy, will queue'); }

      const pinIndex = pins.findIndex((p) => p === account.id || p === `${account.id}/${model.id}`);
      // a pin far down a long list still lifts its account above every unpinned one
      const pinBonus = pinIndex >= 0 ? Math.max(1, 10 - pinIndex) : 0;
      if (pinIndex >= 0) { score += pinBonus; why.push('pinned'); }

      // tiny tie-breaker so the order is stable
      score -= tieBreak(account.priority);
      let ranked = rank + pinBonus;
      // named with "use" or the claude route, it is what the task asked for; otherwise it goes after every other account
      // a route of the user's own may take the name "claude"; naming it still asks for this account
      const lastResort = subscriptionClaude(account) && !forcedAccount && !via?.claude && routeName !== 'claude';
      if (lastResort) {
        score -= LAST_RESORT;
        ranked -= LAST_RESORT;
        why.push('spends the same Claude plan limit as the lead, so it goes last');
      }
      candidates.push({ accountId: account.id, model: model.id, score, strength, rank: ranked, ...(lastResort ? { lastResort } : {}), why });
    }
  }

  // a task forced onto an account that was removed or never existed would otherwise fail without saying why
  if (forcedAccount && !seen.has(forcedAccount)) rejected.push({ accountId: forcedAccount, reason: 'no account has this id' });
  // last whatever the scores, so no setting such as a large priority number can lift it above another account
  candidates.sort((a, b) => Number(!!a.lastResort) - Number(!!b.lastResort) || b.score - a.score);
  return { candidates, rejected };
}

/** The longest answer omnitrix asks an API model for, by task size. */
export function answerTokens(size: TaskSpec['size']): number {
  return size === 'small' ? 4000 : size === 'large' ? 32000 : 16000;
}

/** What omnitrix adds to a task's prompt before sending it, such as its rules and the acceptance line, counted high. */
const PROMPT_EXTRA_CHARS = 2000;

/**
 * The longest answer that fits a model's token limit for a minute, once one is known: the limit itself when it
 * counts only the answer, else what the prompt leaves of it. Prompt tokens are counted high (three characters
 * each) and a tenth is kept free, so the request stays under the limit. It can be below MIN_ANSWER, or below 1.
 */
export function answerRoom(limit: AccountHealth | undefined, promptChars: number, wanted: number, now = Date.now()): number {
  if (!limit?.minuteTokens || (limit.until ?? 0) <= now) return wanted;
  const room = limit.minuteOutputOnly ? limit.minuteTokens : limit.minuteTokens - Math.ceil(promptChars / 3);
  return Math.min(wanted, Math.floor(room * 0.9));
}

/** Where the learned token limit for a minute of one model is kept in health.json, apart from its prompt size. */
export function minuteLimitKey(accountId: string, modelId: string): string {
  return `${modelHealthKey(accountId, modelId)}#minute`;
}

/** Where the learned prompt size of one model is kept in health.json. */
export function contextLimitKey(accountId: string, modelId: string): string {
  return `${modelHealthKey(accountId, modelId)}#context`;
}

/** Health entries for one model sit next to the account entries, keyed "account/model". */
export function modelHealthKey(accountId: string, modelId: string): string {
  return `${accountId}/${modelId}`;
}

export function splitUse(use: string): [string, string | undefined] {
  const i = use.indexOf('/');
  return i < 0 ? [use, undefined] : [use.slice(0, i), use.slice(i + 1)];
}
