import { afterEach, beforeEach, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { account, tempHome, writeConfig } from './helpers.js';
import { installPrograms } from './programs.js';

let uninstall = () => {};
beforeEach(() => {
  tempHome();
  uninstall = installPrograms('codex', 'gemini');
});
afterEach(() => uninstall());
const copies = (n: number) => new Engine().dispatch([{ title: 'r', type: 'review', prompt: 'p', copies: n }]);
const api = (id: string, ...models: string[]) => account({ id, models: models.map((m) => makeModel(m, { skills: { coding: 8, reasoning: 8, writing: 8, longContext: 8, vision: 8, speed: 8 } })) });

// two answers of one model are not independent, whichever accounts gave them
it('gives each copy a model of its own when two accounts offer the same one', () => {
  writeConfig([api('a', 'qwen3'), api('b', 'qwen/Qwen3:free', 'glm-5'), api('c', 'qwen3:latest', 'kimi-k3')]);
  const jobs = copies(3);
  expect(jobs).toHaveLength(3);
  // every copy avoids the other two models on every account, so none can move to one of them either
  const names = ['qwen3', 'glm-5', 'kimi-k3'];
  const all = ['a/qwen3', 'b/qwen/Qwen3:free', 'c/qwen3:latest', 'b/glm-5', 'c/kimi-k3'];
  const left = jobs.map((j) => all.filter((k) => !j.task.avoid!.includes(k)));
  expect(left.map((l) => names.findIndex((n) => l.every((k) => k.toLowerCase().includes(n)))).sort()).toEqual([0, 1, 2]);
  expect(left.map((l) => l.length).sort()).toEqual([1, 1, 3]);
});

it('sends one job when every account offers the same model', () => {
  writeConfig([api('a', 'qwen3'), api('b', 'qwen3')]);
  expect(copies(2)).toHaveLength(1);
});

it('does not take the default models of two different agent programs for one model', () => {
  const agent = (id: string, provider: string) => account({ id, provider, driver: 'cli', baseUrl: undefined, models: [makeModel('default')] });
  writeConfig([agent('cx', 'codex'), { ...agent('gm', 'gemini-cli'), saidNoTraining: true }]);
  expect(copies(2)).toHaveLength(2);
  writeConfig([agent('cx', 'codex'), agent('cx2', 'codex')]);
  expect(copies(2)).toHaveLength(1);
});
