// Finds what can be connected on this computer, so a new user does not need to know provider ids first.
import { CLI_TOOLS, providerTool, resolveCommand } from './drivers/cli.js';
import { COPILOT_TASK_CREDITS, PROVIDERS, type ProviderSpec } from './providers.js';
import type { Config } from './types.js';

export interface Found {
  provider: string;
  name: string;
  /** how it was found; names an environment variable, never its value */
  how: string;
  action: 'add' | 'connected' | 'skip';
  connectedAs?: string[];
  reason?: string;
}

export interface DetectDeps {
  env: Record<string, string | undefined>;
  has: (command: string) => boolean;
  reachable?: (baseUrl: string) => Promise<boolean>;
  providers: ProviderSpec[];
}

// Found but never added by init: the lead itself, and what the user should decide on after reading why.
const NOT_AUTOMATIC: Record<string, string> = {
  'claude-code': 'Claude Code is the lead; as a worker it spends the same Claude plan limit, so it is added only by hand: omnitrix add claude-code --model sonnet,haiku',
  // Google's terms: https://antigravity.google/terms, read on 24 December 2026
  antigravity: 'your choice: Google allows other tools to start its unchanged agy program, but has suspended accounts whose sign-in was used inside other software. omnitrix only starts agy and never reads its sign-in. Google may train on your prompts, so it gets public tasks only. To use it: omnitrix add antigravity --login',
  // GitHub's documentation offers the program to other tools: https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-cli
  copilot: `your choice: GitHub allows other tools to start its Copilot program, but omnitrix has tried that only with a stand-in, never with a real account. Every task spends AI credits of your plan, up to about ${COPILOT_TASK_CREDITS} (Copilot Pro includes 1,500 a month), and GitHub may train on your prompts, so it gets public tasks only. To use it: omnitrix add copilot --login`,
  // these variables are often set for other tools, with tokens that may lack the permission needed here
  'github-models': 'GITHUB_TOKEN is often set for other tools; if yours has the models:read permission, run "omnitrix add github-models"',
  cloudflare: 'its address needs your account id: run "omnitrix add cloudflare --base-url https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1"',
};

async function askModels(baseUrl: string): Promise<Response | undefined> {
  try {
    return await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
  } catch {
    return undefined;
  }
}

/** A local server that an account names is up when its OpenAI-style model list answers within a moment. */
export async function reachable(baseUrl: string): Promise<boolean> {
  return !!(await askModels(baseUrl))?.ok;
}

/**
 * Whether a model server answers at an address nobody has named yet. A web page or another server can answer
 * any address, so the answer must list models under "data", which Ollama sends as null until the first model
 * is pulled.
 */
export async function servesModels(baseUrl: string): Promise<boolean> {
  const res = await askModels(baseUrl);
  if (!res?.ok) return false;
  try {
    const body = (await res.json()) as unknown;
    return !!body && typeof body === 'object' && 'data' in body && (Array.isArray(body.data) || body.data === null);
  } catch {
    return false;
  }
}

export const realDeps: DetectDeps = { env: process.env, has: (command) => !!resolveCommand(command), reachable: servesModels, providers: PROVIDERS };

export async function detect(cfg: Config, deps: DetectDeps = realDeps): Promise<Found[]> {
  const check = deps.reachable ?? servesModels;
  const local = await Promise.all(deps.providers.map((p) => (p.local && p.baseUrl ? check(p.baseUrl) : Promise.resolve(false))));
  const found: Found[] = [];
  deps.providers.forEach((spec, i) => {
    let how: string | undefined;
    if (spec.driver === 'cli') {
      const command = CLI_TOOLS[providerTool(spec.id)]?.command ?? spec.cli;
      if (command && deps.has(command)) how = `the ${command} command is installed`;
    } else if (spec.local) {
      if (local[i]) how = `answering at ${spec.baseUrl}`;
    } else if (spec.keyEnv && deps.env[spec.keyEnv]?.trim()) {
      how = `${spec.keyEnv} is set`;
    }
    if (!how) return;
    const connectedAs = cfg.accounts.filter((a) => a.provider === spec.id).map((a) => a.id);
    // a CLI that signs in with an API key (the Gemini CLI) would fail every job without one
    const needsKey = spec.driver === 'cli' && spec.keyEnv && !deps.env[spec.keyEnv]?.trim() ? `it needs ${spec.keyEnv} to be set first` : undefined;
    const reason = NOT_AUTOMATIC[spec.id] ?? needsKey;
    found.push({
      provider: spec.id,
      name: spec.name,
      how,
      action: connectedAs.length ? 'connected' : reason ? 'skip' : 'add',
      ...(connectedAs.length ? { connectedAs } : {}),
      ...(reason && !connectedAs.length ? { reason } : {}),
    });
  });
  return found;
}
