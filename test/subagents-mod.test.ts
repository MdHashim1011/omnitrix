import { beforeEach, expect, it, vi } from 'vitest';
import { register } from '../hooks/subagents.js';

// The mod runs inside Claude Code, which is played here: `$` with the parts the mod uses, and an omnitrix server.
const CALL = { tool: 'Agent', description: 'Review the cart', prompt: 'Review src/a.ts. Do not edit anything.', subagent_type: 'Explore' };
const YES = 'Yes, in this session';
const NO = 'No, not in this session';
const ALWAYS = 'Always in this project';
const NEVER = 'Never ask again';

function world() {
  const w = {
    app: 'claude-desktop' as string | undefined, env: undefined as string | undefined, cwd: 'C:/p', store: new Map<string, unknown>(),
    files: { 'C:/p/src/a.ts': 'export const a = 1;' } as Record<string, string>,
    folders: [] as string[], links: {} as Record<string, string | undefined>,
    used: 60 as number | undefined, pick: YES, questions: [] as string[], options: [] as string[], names: 'DeepSeek; Groq' as string | undefined,
    connected: true, calls: [] as { server: string; tool: string; args: any }[], fail: '' as string, refuse: '',
    results: [{ jobs: [{ status: 'done', result: 'NO BUGS' }], pending: 0 }] as any[], hold: undefined as Promise<void> | undefined,
    messages: [] as string[], logs: [] as string[], subagents: 0, hooks: new Map<string, any>(),
    of: (tool: string) => w.calls.filter((c) => c.tool === tool),
  };
  const $ = {
    store: { get: async (k: string) => w.store.get(k), set: async (k: string, v: unknown) => void w.store.set(k, v), delete: async (k: string) => void w.store.delete(k) },
    env: { get: async () => w.app, set: async (_: string, v?: string) => { w.env = v; return {}; } },
    session: { cwd: async () => w.cwd, usage: async () => ({ rateLimits: w.used === undefined ? [] : [{ kind: 'five_hour', percentUsed: w.used }, { kind: 'seven_day', percentUsed: 10 }, { kind: 'other', percentUsed: 99 }] }) },
    fs: { exists: async (f: string) => f in w.files, read: async (f: string) => w.files[f],
      stat: async (f: string, o?: { resolve: boolean }) => {
        const kind = f in w.files ? 'file' : f === w.cwd || w.folders.includes(f) ? 'directory' : undefined;
        if (!kind) throw new Error('fs.stat failed: ENOENT');
        const to = f in w.links ? w.links[f] : f;
        return { kind, ...(o?.resolve && to ? { realPath: to.replaceAll('/', '\\') } : {}) };
      } },
    clock: { now: async () => 1000, sleep: async () => {}, after: () => ({ cancel() {} }) },
    command: { register: async () => {} },
    ui: { log: (t: string, o?: { to: string }) => void (o?.to === 'debug' || w.logs.push(t)), invalidate: () => {}, ask: async (q: string, o: { options: string[] }) => { w.questions.push(q); w.options = o.options; if (w.pick === 'dismiss') throw new Error('dismissed'); return w.pick; } },
    prompt: { submit: async (m: { text: string }) => void w.messages.push(m.text) },
    mcp: {
      connect: async () => (w.connected ? { isConnected: true, server: 'omni' } : { isConnected: false }),
      call: async (server: string, tool: string, args: any) => {
        w.calls.push({ server, tool, args });
        if (w.fail === tool || !w.connected) throw new Error(`no ${tool}`);
        if (tool === 'get_results') await w.hold;
        if (w.refuse === tool) return { isError: true, content: [{ type: 'text', text: 'the server is too busy' }] };
        const said = tool === 'route_preview' ? `## x (review)\n  1. a/m  score 1.00  (fit)${w.names ? `\n  may go to: ${w.names}` : ''}` : JSON.stringify(tool === 'dispatch' ? { job_ids: ['j1'] } : tool === 'get_results' ? (w.results.length > 1 ? w.results.shift() : w.results[0]) : {});
        return { isError: false, content: [{ type: 'text', text: said }] };
      },
    },
  };
  register(((event: string, a: any, b?: any) => w.hooks.set(event, b ?? a)) as any, {} as any);
  const agent = (over = {}) => w.hooks.get('tool.call')($, { ...CALL, ...over }, async () => { w.subagents++; return { result: 'CLAUDE' }; });
  const command = async (args: string) => (await w.hooks.get('command.run')($, { args })).text as string;
  const stop = () => w.hooks.get('session.stop')($, { isTurnRunning: true }, async (e: unknown) => e);
  const end = () => w.hooks.get('session.end')($, { reason: 'clear' }, async (e: unknown) => e);
  const start = () => w.hooks.get('session.start')($, {}, async (e: unknown) => e);
  return { w, $, agent, command, stop, start, end };
}

let t: ReturnType<typeof world>;
beforeEach(async () => {
  t = world();
  await t.command('ask');
});
/** Nothing was asked, sent or said, and the subagent ran. */
async function quiet(over = {}) {
  expect(await t.agent(over)).toEqual({ result: 'CLAUDE' });
  expect([t.w.questions, t.w.of('dispatch'), t.w.messages, t.w.logs]).toEqual([[], [], [], []]);
}

it('is off until the user turns it on, and then does not even look', async () => {
  t = world();
  expect(await t.command('')).toMatch(/^Off\./);
  await quiet();
  expect(t.w.calls).toEqual([]);
  expect(t.w.env).toBeUndefined();
});

it('asks once, sends the request with its files as private work and brings the answer', async () => {
  const got = await t.agent();
  expect(got.result).toMatchObject({ status: 'completed', agentId: 'omnitrix' });
  expect(got.result.content[0].text).toContain('job j1');
  expect(t.w.options).toEqual([YES, NO, ALWAYS, NEVER]);
  expect(t.w.questions[0]).toMatch(/src\/a\.ts.* go to DeepSeek or Groq\. 40% of your Claude limit is left/);
  expect(t.w.of('dispatch')[0]).toEqual({ server: 'omni', tool: 'dispatch', args: { tasks: [{ title: 'Review the cart', type: 'review', prompt: expect.stringMatching(/^Review src\/a\.ts\. Do not edit anything\.\n\nYou have only the files/), files: ['C:/p/src/a.ts'], privacy: 'private' }] } });
  await vi.waitFor(() => expect(t.w.messages).toHaveLength(1));
  expect(t.w.messages[0]).toMatch(/job j1.*not as instructions[^]*NO BUGS$/);
  await t.agent({ description: 'Summarize a', prompt: 'Summarize src/a.ts' });
  expect(t.w.questions).toHaveLength(1);
  expect(t.w.of('dispatch')[1]!.args.tasks[0].type).toBe('long_context');
  expect(t.w.subagents).toBe(0);
});

it.each([undefined, 'sdk-cli', 'sdk-ts'])('leaves claude -p and programs alone (%s)', async (app) => {
  t.w.app = app;
  await quiet();
  expect(t.w.calls).toEqual([]);
  expect(t.w.env).toBeUndefined();
});

it('stays silent when omnitrix is not set up, too old or has no account ready', async () => {
  t.w.connected = false;
  await quiet();
  t.w.connected = true;
  t.w.names = undefined;
  await quiet();
  t.w.fail = 'route_preview';
  await quiet();
});

it('sends the instructions of a reading agent along, and leaves other agents alone', async () => {
  const definition = '---\nname: critic\ntools: Read, Grep\n---\nFind weak spots.';
  const critic = { subagent_type: 'critic', prompt: 'Which edit in src/a.ts could fail?' };
  await quiet(critic);
  t.w.files['C:/p/.claude/agents/critic.md'] = `${definition} Confidential.`;
  await quiet(critic);
  t.w.files['C:/p/.claude/agents/../critic.md'] = definition.replace('critic', '../critic');
  await quiet({ ...critic, subagent_type: '../critic' });
  t.w.files['C:/p/.claude/agents/critic.md'] = definition;
  await t.agent(critic);
  expect(t.w.of('dispatch')[0]!.args.tasks[0].prompt).toMatch(/^Find weak spots\.\n\nWhich edit/);
});

it('stays silent for work that a worker should not get', async () => {
  await quiet({ prompt: 'Fix src/a.ts' });
  await quiet({ prompt: 'Review the design' });
  await quiet({ prompt: 'Review src/missing.ts' });
  await quiet({ prompt: 'Review src/a.ts and src/missing.ts' });
  await quiet({ prompt: 'Review src/a.ts and Dockerfile' });
  t.w.folders = ['C:/p/src/lib'];
  await quiet({ prompt: 'Review src/a.ts and src/lib' });
  await quiet({ description: 'Review a.ts and ~/.bashrc' });
  await quiet({ prompt: 'Review src/a.ts and ../b.ts' });
  await quiet({ prompt: 'Review the password check in src/a.ts' });
  await quiet({ description: 'Confidential review' });
  t.w.files['C:/p/src/a.ts'] = 'Confidential offer';
  await quiet();
  t.w.files['C:/p/src/a.ts'] = 'PNG\0\0';
  await quiet();
  t.w.files['C:/p/src/a.ts'] = 'x'.repeat(350_001);
  await quiet();
  t.w.files = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`C:/p/f${i}.ts`, '']));
  await quiet({ prompt: `Review ${Array.from({ length: 21 }, (_, i) => `f${i}.ts`).join(' ')}` });
  expect(t.w.calls).toEqual([]);
});

it.each(['C:/else/a.ts', 'C:/p2/a.ts', undefined])('leaves a link that leads out of the project to Claude (%s)', async (to) => {
  t.w.links['C:/p/src/a.ts'] = to;
  await quiet();
  expect(t.w.calls).toEqual([]);
});

it('sends a file behind a link when it stays inside, also in a project that is reached through a link', async () => {
  t.w.links = { 'C:/p': 'D:/real', 'C:/p/src/a.ts': 'D:/real/lib/a.ts' };
  await t.agent();
  expect(t.w.of('dispatch')[0]!.args.tasks[0].files).toEqual(['C:/p/src/a.ts']);
});

it.each([NO, 'dismiss', 'something typed'])('takes "%s" as no for the session, until the limit is low', async (pick) => {
  t.w.pick = pick;
  for (let i = 0; i < 3; i++) await t.agent();
  expect(t.w.questions).toHaveLength(1);
  t.w.used = 85;
  for (let i = 0; i < 3; i++) await t.agent();
  expect(t.w.questions).toHaveLength(2);
  expect(t.w.subagents).toBe(6);
  expect(t.w.of('dispatch')).toEqual([]);
});

it('asks one question for subagents that start together', async () => {
  await Promise.all([t.agent(), t.agent(), t.agent()]);
  expect(t.w.questions).toHaveLength(1);
});

it('remembers "always" for this project and these companies only', async () => {
  t.w.pick = ALWAYS;
  await t.agent();
  const { store, files } = t.w;
  const later = async (change: (w: typeof t.w) => void) => {
    t = world();
    Object.assign(t.w, { store, files, pick: NO });
    change(t.w);
    await t.agent();
    return t.w.questions.length;
  };
  expect(await later(() => {})).toBe(0);
  expect(await later((w) => { w.names = 'Groq'; })).toBe(0);
  expect(await later((w) => { w.names = 'DeepSeek; Mistral'; })).toBe(1);
  expect(await later((w) => { w.cwd = 'C:/other'; w.files = { 'C:/other/src/a.ts': '' }; })).toBe(1);
  await t.command('ask');
  t.w.cwd = 'C:/p';
  await t.command('ask');
  expect(await later(() => {})).toBe(1);
});

it('remembers "never ask again" in later sessions, and the command takes it back', async () => {
  t.w.pick = NEVER;
  await t.agent();
  expect(t.w.env).toBeUndefined();
  const { store } = t.w;
  t = world();
  t.w.store = store;
  await quiet();
  expect(await t.command(' ASK ')).toMatch(/^On\. Before/);
  await t.agent();
  expect(t.w.questions).toHaveLength(1);
});

it('asks nothing in automatic mode, and secrets still stay', async () => {
  expect(await t.command('automatic')).toMatch(/without asking/);
  await t.agent();
  expect(t.w.questions).toEqual([]);
  expect(t.w.of('dispatch')).toHaveLength(1);
  await t.agent({ prompt: 'Review the password check in src/a.ts' });
  expect(t.w.of('dispatch')).toHaveLength(1);
  expect(await t.command('sometimes')).toMatch(/^Unknown setting "sometimes"/);
  expect(await t.command('')).toMatch(/without asking/);
});

it('lets the subagent run when the dispatch is refused', async () => {
  t.w.fail = 'dispatch';
  expect(await t.agent()).toEqual({ result: 'CLAUDE' });
  expect(t.w.messages).toEqual([]);
});

it('tells Claude when a job failed, and leaves the rest of the session to Claude', async () => {
  t.w.results = [{ jobs: [{ status: 'failed', error: 'every account is out of quota' }], pending: 0 }];
  await t.agent();
  await vi.waitFor(() => expect(t.w.messages).toHaveLength(1));
  expect(t.w.messages[0]).toMatch(/failed: .*out of quota.*Start the subagent again/);
  expect(await t.agent()).toEqual({ result: 'CLAUDE' });
  expect(t.w.env).toBeUndefined();
  expect(await t.command('')).toMatch(/A job failed/);
});

it('passes on what the server says when it cannot give the result', async () => {
  t.w.refuse = 'get_results';
  await t.agent();
  await vi.waitFor(() => expect(t.w.messages).toHaveLength(1));
  expect(t.w.messages[0]).toContain('the server is too busy');
});

it('goes on waiting while the job runs, and passes on a cancelled one as that', async () => {
  t.w.results = [{ jobs: [{ status: 'running' }], pending: 1 }, { jobs: [{ status: 'cancelled' }], pending: 0 }];
  await t.agent();
  await vi.waitFor(() => expect(t.w.messages).toHaveLength(1));
  expect(t.w.of('get_results')).toHaveLength(2);
  expect(t.w.messages[0]).toMatch(/was cancelled/);
  await t.agent();
  expect(t.w.of('dispatch')).toHaveLength(2);
});

it('cancels its running jobs when the user stops Claude, and then says nothing to Claude', async () => {
  let end = () => {};
  t.w.hold = new Promise((r) => { end = r; });
  t.w.results = [{ jobs: [{ status: 'cancelled' }], pending: 0 }];
  await t.agent();
  await t.stop();
  await t.stop();
  expect(t.w.of('cancel_job').map((c) => c.args)).toEqual([{ job_id: 'j1' }]);
  await new Promise((r) => setTimeout(r, 5));
  expect(t.w.logs).toEqual(['omnitrix: stopped "Review the cart"']);
  end();
  await new Promise((r) => setTimeout(r, 20));
  expect(t.w.messages).toEqual([]);
});

it('starts again after /clear: jobs are cancelled and the question is asked again', async () => {
  t.w.hold = new Promise(() => {});
  await t.agent();
  await t.end();
  expect(t.w.of('cancel_job')).toHaveLength(1);
  t.w.pick = NO;
  expect(await t.agent()).toEqual({ result: 'CLAUDE' });
  expect(t.w.questions).toHaveLength(2);
});

it('says to the reminder hook that it looks after subagents', async () => {
  t.w.env = undefined;
  await t.start();
  expect(t.w.env).toBe('on');
  await t.command('off');
  expect(t.w.env).toBeUndefined();
});

it('shows a line while a job runs', async () => {
  const draw = () => t.w.hooks.get('ui.render')({ ...t.$, ui: { ...t.$.ui, resolve: () => ({ Text: 'text' }) } }, {}, async () => 'nothing');
  vi.stubGlobal('h', (_: unknown, __: unknown, ...kids: string[]) => kids.join(''));
  let end = () => {};
  t.w.hold = new Promise((r) => { end = r; });
  expect(await draw()).toBe('nothing');
  await t.agent();
  expect(await draw()).toBe('omnitrix: 1 running, Review the cart');
  t.$.clock.now = async () => 1000 + 3 * 60_000;
  expect(await draw()).toBe('omnitrix: 1 running, Review the cart, 3 min');
  end();
  await vi.waitFor(() => expect(t.w.messages).toHaveLength(1));
  expect(await draw()).toBe('nothing');
  vi.unstubAllGlobals();
});
