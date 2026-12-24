import { afterEach, describe, expect, it } from 'vitest';
import { detect, type DetectDeps } from '../src/init.js';
import { PROVIDERS } from '../src/providers.js';
import { defaultSettings } from '../src/store.js';
import type { Account, Config } from '../src/types.js';
import { account, mockProvider } from './helpers.js';

const config = (accounts: Account[] = []): Config => ({ version: 1, accounts, settings: { ...defaultSettings } });
const nothing: DetectDeps = { env: {}, has: () => false, reachable: async () => false, providers: PROVIDERS };

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

describe('omnitrix init: detect', () => {
  it('finds installed agent CLIs, keys in the environment and local servers that answer', async () => {
    const found = await detect(config(), {
      ...nothing,
      env: { DEEPSEEK_API_KEY: 'sk-secretvalue1234567890', GROQ_API_KEY: '' },
      has: (cmd) => cmd === 'codex' || cmd === 'qwen',
      reachable: async (url) => url.startsWith('http://localhost:11434'),
    });
    const byId = Object.fromEntries(found.map((f) => [f.provider, f]));
    expect(Object.keys(byId).sort()).toEqual(['codex', 'deepseek', 'ollama', 'qwen-code']);
    expect(byId.deepseek!.how).toBe('DEEPSEEK_API_KEY is set');
    expect(byId.ollama!.how).toBe('answering at http://localhost:11434/v1');
    expect(byId.codex!.how).toBe('the codex command is installed');
    // an empty variable is not a key, and no key value ever appears
    expect(JSON.stringify(found)).not.toContain('secretvalue');
    expect(found.every((f) => f.action === 'add')).toBe(true);
  });

  it('marks providers that are already connected', async () => {
    const found = await detect(config([account({ id: 'deepseek-main', provider: 'deepseek' })]), { ...nothing, env: { DEEPSEEK_API_KEY: 'x' } });
    expect(found).toEqual([expect.objectContaining({ provider: 'deepseek', action: 'connected', connectedAs: ['deepseek-main'] })]);
  });

  it('never adds Claude Code or Antigravity on its own, and says why', async () => {
    const found = await detect(config(), { ...nothing, has: (cmd) => cmd === 'claude' || cmd === 'agy' });
    expect(found.map((f) => [f.provider, f.action])).toEqual([['claude-code', 'skip'], ['antigravity', 'skip']]);
    expect(found.find((f) => f.provider === 'claude-code')!.reason).toMatch(/lead/);
    const why = found.find((f) => f.provider === 'antigravity')!.reason!;
    for (const said of [/allows other tools to start/, /suspended accounts whose sign-in/, /may train/, /omnitrix add antigravity --login/]) expect(why).toMatch(said);
  });

  it('needs the Gemini CLI to be installed, not only a Gemini key', async () => {
    const found = await detect(config(), { ...nothing, env: { GEMINI_API_KEY: 'k' } });
    expect(found.map((f) => f.provider)).toEqual(['gemini']);
  });

  it('probes a local server for real', async () => {
    const server = await mockProvider(() => ({ json: { data: [{ id: 'llama3.2:3b' }] } }));
    closers.push(server.close);
    const local = { id: 'ollama', name: 'Ollama (local)', driver: 'openai' as const, baseUrl: `${server.url}`, local: true };
    const down = { ...local, id: 'lmstudio', name: 'LM Studio (local)', baseUrl: 'http://127.0.0.1:9/v1' };
    const found = await detect(config(), { env: {}, has: () => false, providers: [local, down] });
    expect(found.map((f) => f.provider)).toEqual(['ollama']);
    expect(server.calls[0]!.path).toMatch(/\/models$/);
  });

  it('does not take a web page that answers every address for a model server', async () => {
    // a development server with a single-page fallback answers /models with 200 and its index page
    const page = await mockProvider(() => ({ status: 200, json: '<!doctype html><html></html>' }));
    const list = await mockProvider(() => ({ json: { object: 'list' } }));
    closers.push(page.close, list.close);
    const spec = (id: string, url: string) => ({ id, name: id, driver: 'openai' as const, baseUrl: url, local: true });
    const found = await detect(config(), { env: {}, has: () => false, providers: [spec('vllm', page.url), spec('llamacpp', list.url)] });
    expect(found).toEqual([]);
  });

  it('still finds a model server that has no models yet', async () => {
    // Ollama answers with "data": null before the first model is pulled
    const empty = await mockProvider(() => ({ json: { object: 'list', data: null } }));
    closers.push(empty.close);
    const found = await detect(config(), { env: {}, has: () => false, providers: [{ id: 'ollama', name: 'ollama', driver: 'openai' as const, baseUrl: empty.url, local: true }] });
    expect(found.map((f) => f.provider)).toEqual(['ollama']);
  });
});

describe('omnitrix init command', () => {
  it('lists what it found and changes nothing without --apply', async () => {
    const { spawnSync } = await import('node:child_process');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { tempHome } = await import('./helpers.js');
    const home = tempHome();
    const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
    const r = spawnSync(process.execPath, [cli, 'init'], { env: { ...process.env, OMNITRIX_HOME: home, DEEPSEEK_API_KEY: 'sk-initsecret0123456789' }, encoding: 'utf8', timeout: 20_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/\+ DeepSeek\s+DEEPSEEK_API_KEY is set/);
    expect(r.stdout).toContain('Nothing was changed');
    expect(r.stdout + r.stderr).not.toContain('initsecret');
    expect(fs.existsSync(path.join(home, 'config.json'))).toBe(false);
  }, 180_000);

  it('does not say that everything is connected when it left something out', async () => {
    const { spawnSync } = await import('node:child_process');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { tempHome } = await import('./helpers.js');
    const home = tempHome();
    const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
    // the local model servers this computer may run are connected already, so only the skipped token is new
    const local = PROVIDERS.filter((p) => p.local).map((p) => ({ id: p.id, provider: p.id, label: p.id, owner: 'me', driver: p.driver, baseUrl: p.baseUrl, models: [], local: true, concurrency: 1, priority: 0, enabled: true, createdAt: 1 }));
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ version: 1, accounts: local, settings: {} }));
    const r = spawnSync(process.execPath, [cli, 'init'], { env: { SystemRoot: process.env.SystemRoot, PATH: '', OMNITRIX_HOME: home, GITHUB_TOKEN: 'ghp_not_a_real_token' }, encoding: 'utf8', timeout: 20_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/- GitHub Models .*not added: GITHUB_TOKEN/);
    expect(r.stdout).not.toContain('Everything found is already connected');
    expect(r.stdout).toContain('Nothing was changed. The lines marked with -');
  }, 180_000);
});

describe('omnitrix init: CLIs that need a key or a login', () => {
  it('lists the Gemini CLI without adding it when its key is missing', async () => {
    const found = await detect(config(), { ...nothing, has: (cmd) => cmd === 'gemini' });
    expect(found).toEqual([expect.objectContaining({ provider: 'gemini-cli', action: 'skip', reason: expect.stringMatching(/GEMINI_API_KEY/) })]);
    const withKey = await detect(config(), { ...nothing, has: (cmd) => cmd === 'gemini', env: { GEMINI_API_KEY: 'k' } });
    expect(withKey.find((f) => f.provider === 'gemini-cli')!.action).toBe('add');
  });

  it('connects a CLI that needs a key with a reference to its variable, and tells you to sign in otherwise', async () => {
    const { spawnSync } = await import('node:child_process');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { tempHome } = await import('./helpers.js');
    const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
    const home = tempHome();
    const env = { ...process.env, OMNITRIX_HOME: home, GEMINI_API_KEY: 'gm-initsecret0123456789' };
    const gem = spawnSync(process.execPath, [cli, 'add', 'gemini-cli'], { env, encoding: 'utf8', timeout: 20_000 });
    expect(gem.status).toBe(0);
    const qwen = spawnSync(process.execPath, [cli, 'add', 'qwen-code'], { env, encoding: 'utf8', timeout: 20_000 });
    expect(qwen.stdout).toMatch(/(next|Then run): omnitrix login qwen-code/);
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    expect(saved.accounts.find((a: { provider: string }) => a.provider === 'gemini-cli').apiKey).toBe('env:GEMINI_API_KEY');
    expect(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).not.toContain('initsecret');
  }, 180_000);

  it('creates nothing without --apply', async () => {
    const { spawnSync } = await import('node:child_process');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-test-')), 'not-yet');
    const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');
    const r = spawnSync(process.execPath, [cli, 'init'], { env: { ...process.env, OMNITRIX_HOME: home }, encoding: 'utf8', timeout: 20_000 });
    expect(r.status).toBe(0);
    expect(fs.existsSync(home)).toBe(false);
  }, 180_000);
});

describe('more free and open-model providers', () => {
  it('knows the official addresses and key variables of SambaNova, Hugging Face, Cohere, DeepInfra, GitHub Models and Cloudflare', () => {
    const byId = Object.fromEntries(PROVIDERS.map((p) => [p.id, p]));
    expect(byId.sambanova).toMatchObject({ baseUrl: 'https://api.sambanova.ai/v1', keyEnv: 'SAMBANOVA_API_KEY' });
    expect(byId.huggingface).toMatchObject({ baseUrl: 'https://router.huggingface.co/v1', keyEnv: 'HF_TOKEN' });
    expect(byId.cohere).toMatchObject({ baseUrl: 'https://api.cohere.ai/compatibility/v1', keyEnv: 'COHERE_API_KEY' });
    expect(byId.deepinfra).toMatchObject({ baseUrl: 'https://api.deepinfra.com/v1/openai', keyEnv: 'DEEPINFRA_API_KEY' });
    expect(byId['github-models']).toMatchObject({ baseUrl: 'https://models.github.ai/inference', keyEnv: 'GITHUB_TOKEN' });
    // its address holds the user's own account id, so it has no fixed one
    expect(byId.cloudflare).toMatchObject({ keyEnv: 'CLOUDFLARE_API_TOKEN', baseUrlHint: expect.stringContaining('/accounts/') });
  });

  it('finds a key for a new provider, but never adds GitHub Models or Cloudflare on its own', async () => {
    // GITHUB_TOKEN and CLOUDFLARE_API_TOKEN are often set for other tools and may lack the needed permission
    const found = await detect(config(), { ...nothing, env: { SAMBANOVA_API_KEY: 'x', GITHUB_TOKEN: 'x', CLOUDFLARE_API_TOKEN: 'x' } });
    const byId = Object.fromEntries(found.map((f) => [f.provider, f]));
    expect(byId.sambanova!.action).toBe('add');
    expect(byId['github-models']).toMatchObject({ action: 'skip', reason: expect.stringMatching(/omnitrix add github-models/) });
    expect(byId.cloudflare).toMatchObject({ action: 'skip', reason: expect.stringMatching(/--base-url/) });
  });
});

describe('omnitrix providers --free', () => {
  it('lists only providers with a free tier or allowance, and local ones', async () => {
    const { spawnSync } = await import('node:child_process');
    const path = await import('node:path');
    const out = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'dist', 'cli.js'), 'providers', '--free'], { encoding: 'utf8' }).stdout;
    for (const id of ['gemini', 'groq', 'openrouter', 'cerebras', 'sambanova', 'github-models', 'cloudflare', 'ollama']) expect(out).toMatch(new RegExp(`^  ${id} `, 'm'));
    for (const id of ['openai', 'anthropic', 'deepinfra', 'codex']) expect(out).not.toMatch(new RegExp(`^  ${id} `, 'm'));
  }, 180_000);
});

describe('the Claude Code plugin', () => {
  it('has the same version as the package and starts exactly that version from npm', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const root = path.resolve(__dirname, '..');
    const plugin = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(plugin.version).toBe(pkg.version);
    // pinned, so that the server matches the skill and hook of this plugin version, and because plugin directories
    // refuse a launcher that runs whatever version npm has at the time
    expect(plugin.mcpServers.omnitrix).toEqual({ command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/hooks/start.mjs', `omnitrix@${pkg.version}`, 'mcp'] });
    const market = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'marketplace.json'), 'utf8'));
    // taken from the release's tag: the skill and commands on main may already describe options that this version lacks
    const source = { source: 'url', url: 'https://github.com/MdHashim1011/omnitrix.git', ref: `v${pkg.version}` };
    expect(market.plugins).toEqual([expect.objectContaining({ name: 'omnitrix', source })]);
  });

  it('describes the same package and version to the MCP Registry', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const root = path.resolve(__dirname, '..');
    const server = JSON.parse(fs.readFileSync(path.join(root, 'server.json'), 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    // the registry accepts the npm package only when its mcpName is the server's name
    expect(server.name).toBe('io.github.MdHashim1011/omnitrix');
    expect(pkg.mcpName).toBe(server.name);
    expect(server.version).toBe(pkg.version);
    expect(server.packages).toEqual([expect.objectContaining({ registryType: 'npm', identifier: pkg.name, version: pkg.version, transport: { type: 'stdio' } })]);
    expect(server.packages[0].packageArguments).toEqual([{ type: 'positional', value: 'mcp' }]);
    expect(server.description.length).toBeGreaterThan(0);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
