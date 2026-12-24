// Providers add, rename and retire models, and free ones come and go, so every account's model list is read
// again when omnitrix starts, which happens each time Claude starts it. A failed or empty answer keeps the old list.
import { codexModelInfo, discoverModels } from './drivers/index.js';
import { localModels } from './drivers/ollama.js';
import { isChatModel, makeModel } from './models.js';
import { loadConfig, updateConfig } from './store.js';
import type { Account, ModelInfo } from './types.js';

/** Several Claude sessions each start omnitrix; within this time the list is not asked for again. */
export const REFRESH_EVERY_MS = 15 * 60_000;
/** How long a model the provider called gone stays out of a refreshed list. */
export const GONE_FOR_MS = 30 * 24 * 3600_000;
/** OpenRouter lists hundreds of models; more than this makes the router and pool_status slow to read. */
export const MAX_MODELS = 200;

/** Only OpenRouter names its free models in a way omnitrix can read, so free-only is offered there only. */
export const FREE_ENDING = ':free';
export function freeIds(account: Pick<Account, 'freeOnly'>, ids: string[]): string[] {
  return account.freeOnly ? ids.filter((m) => m.endsWith(FREE_ENDING)) : ids;
}

/** Model entries for an account: local servers describe their own models, others are scored from the name. */
export async function modelsFor(account: Account, ids: string[]): Promise<ModelInfo[]> {
  if (account.provider === 'ollama' && account.baseUrl) return localModels(account.baseUrl, ids);
  if (account.driver === 'cli' && account.provider === 'codex') return codexModelInfo(ids);
  return ids.map((m) => makeModel(m, {}, { local: account.local }));
}

/** Whether a listed model stays out: removed by the user, or called gone by the provider within GONE_FOR_MS. */
export function skipped(account: Pick<Account, 'skipModels'>, id: string, now = Date.now()): boolean {
  const at = account.skipModels?.[id];
  return at !== undefined && (at === 0 || now - at < GONE_FOR_MS);
}

/** The ids a provider listed that this account should have, in the provider's order. */
export function wanted(account: Pick<Account, 'freeOnly' | 'skipModels'>, listed: string[], now = Date.now()): string[] {
  return [...new Set(freeIds(account, listed.filter(isChatModel)))].filter((id) => !skipped(account, id, now));
}

/**
 * At most MAX_MODELS of them, plus any still listed that the user gave scores or prices, so that a provider
 * listing a new model first never pushes out one the user set up by hand.
 */
export function capped(account: Pick<Account, 'models'>, ids: string[]): string[] {
  const own = new Set(account.models.filter((m) => m.pinned || m.inputPrice !== undefined || m.outputPrice !== undefined).map((m) => m.id));
  return ids.filter((id, i) => i < MAX_MODELS || own.has(id));
}

/** Whether the list is due: never read, read REFRESH_EVERY_MS ago, or stamped in the future by a clock since corrected. */
function due(a: Account, t: number): boolean {
  const at = a.modelsReadAt ?? 0;
  return t - at >= REFRESH_EVERY_MS || at > t;
}

/** What must not change while the provider answers; if it does, the refresh is dropped and the next start tries again. */
function shape(a: Account): string {
  return JSON.stringify([a.addedAt, a.provider, a.baseUrl, a.freeOnly, a.modelsReadAt, a.skipModels ?? {}, a.models.map((m) => m.id)]);
}

/**
 * The account's new list from freshly described models. Scores set by hand stay; guesses are made again with
 * what the provider now reports, and prices typed in by the user are kept.
 */
export function mergeModels(old: ModelInfo[], fresh: ModelInfo[]): ModelInfo[] {
  const before = new Map(old.map((m) => [m.id, m]));
  const listed = new Set(fresh.map((m) => m.id));
  return [
    ...fresh.map((m) => {
      const was = before.get(m.id);
      if (was?.pinned) return { ...was, digest: m.digest ?? was.digest };
      return { ...m, inputPrice: was?.inputPrice, outputPrice: was?.outputPrice };
    }),
    // a model the user pinned stays when the list leaves it out, as a gateway's own models often are; if it is
    // really gone, its first failed request pauses it, and the user decides whether to remove it
    ...old.filter((m) => m.pinned && !listed.has(m.id)),
  ];
}

export interface Refreshed {
  id: string;
  added: string[];
  removed: string[];
  error?: string;
}

interface Deps {
  discover?: (a: Account) => Promise<string[]>;
  describe?: (a: Account, ids: string[]) => Promise<ModelInfo[]>;
  now?: () => number;
}

/** Whether omnitrix can read this account's list: API accounts, local servers, Codex and the Antigravity CLI, never team accounts. */
function refreshable(a: Account): boolean {
  return !a.team && a.enabled && (a.driver === 'openai' || a.driver === 'anthropic' || (a.driver === 'cli' && (a.provider === 'codex' || a.provider === 'antigravity')));
}

/**
 * Reads the model list of every account not read in the last REFRESH_EVERY_MS and saves what changed.
 * Each account is claimed under the config lock first, so two omnitrix processes starting together ask once.
 */
export async function refreshModelLists(deps: Deps = {}): Promise<Refreshed[]> {
  const now = deps.now ?? Date.now;
  const discover = deps.discover ?? discoverModels;
  const describe = deps.describe ?? modelsFor;
  if (!loadConfig().accounts.some((a) => refreshable(a) && due(a, now()))) return [];
  const claimed = updateConfig((cfg) => {
    const t = now();
    const out: Account[] = [];
    for (const a of cfg.accounts) {
      if (!refreshable(a) || !due(a, t)) continue;
      a.modelsReadAt = t;
      out.push(structuredClone(a));
    }
    return out;
  });
  return Promise.all(claimed.map(async (a): Promise<Refreshed> => {
    try {
      const ids = capped(a, wanted(a, await discover(a), now()));
      // an empty answer is more likely a fault than a provider with no models, so the old list stays
      const fresh = ids.length ? await describe(a, ids) : [];
      if (!fresh.length) return { id: a.id, added: [], removed: [] };
      return updateConfig((cfg) => {
        const latest = cfg.accounts.find((x) => x.id === a.id);
        // a model added or removed, a manual refresh, or a new account under the same name: their change wins
        if (!latest || latest.team || shape(latest) !== shape(a)) return { id: a.id, added: [], removed: [] };
        const next = mergeModels(latest.models, fresh);
        const had = new Set(latest.models.map((m) => m.id));
        const has = new Set(next.map((m) => m.id));
        latest.models = next;
        return { id: a.id, added: [...has].filter((m) => !had.has(m)), removed: [...had].filter((m) => !has.has(m)) };
      });
    } catch (err) {
      return { id: a.id, added: [], removed: [], error: err instanceof Error ? err.message : String(err) };
    }
  }));
}
