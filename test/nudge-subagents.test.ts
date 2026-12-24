import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handle, LONG_FILE, STEPS } from '../hooks/nudge.mjs';

// hooks/subagents.ts sets OMNITRIX_SUBAGENTS while it looks after subagents, so the reminder does not mention them.
let home = '';
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-nudge-test-'));
  vi.stubEnv('OMNITRIX_HOME', home);
  vi.stubEnv('OMNITRIX_NUDGE', undefined);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ accounts: [{ id: 'a', enabled: true }] }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const step = (tool_name: string, more = {}, now = 0) => handle({ session_id: 's', tool_name, ...more }, { stateDir: path.join(home, 'nudge'), now });
const PREVIEW = 'mcp__plugin_omnitrix_omnitrix__route_preview';
const said = (r: ReturnType<typeof handle>) => r?.hookSpecificOutput.additionalContext;

it('says nothing about a subagent while the mod looks after them', () => {
  vi.stubEnv('OMNITRIX_SUBAGENTS', 'on');
  expect(step('Agent')).toBeUndefined();
  expect(step('Task')).toBeUndefined();
  vi.stubEnv('OMNITRIX_SUBAGENTS', undefined);
  expect(said(step('Agent'))).toMatch(/^omnitrix: that subagent/);
});

it('still speaks about reading, which the mod does not see', () => {
  vi.stubEnv('OMNITRIX_SUBAGENTS', 'on');
  expect(said(step('Read', { tool_response: { file: { numLines: LONG_FILE + 1 } } }))).toMatch(/^omnitrix: you read/);
});

it('does not take the look of the mod at the accounts for a step of Claude', () => {
  vi.stubEnv('OMNITRIX_SUBAGENTS', 'on');
  for (let i = 1; i < STEPS; i++) step('Read');
  step(PREVIEW);
  expect(said(step('Read'))).toMatch(new RegExp(`${STEPS} reading steps`));
  vi.stubEnv('OMNITRIX_SUBAGENTS', undefined);
  for (let i = 1; i < STEPS; i++) step('Read', {}, 1e9);
  step(PREVIEW, {}, 1e9);
  expect(step('Read', {}, 1e9)).toBeUndefined();
});
