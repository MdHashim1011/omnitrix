import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CLI_TOOLS } from '../src/drivers/cli.js';

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-answer-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const events = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'the short answer' } });
const answer = (size: number) => {
  const file = path.join(dir, 'out.txt');
  fs.writeFileSync(file, Buffer.alloc(size, 'x'));
  return CLI_TOOLS.codex!.parse(events, file).text;
};

it('does not load an answer file of Codex larger than the output omnitrix keeps, and uses the answer in the output', () => {
  expect(answer(20 * 1024 * 1024 + 1)).toBe('the short answer');
});

it('reads an answer file up to that size', () => {
  expect(answer(20 * 1024 * 1024)).toHaveLength(20 * 1024 * 1024);
});
