// Found by the Part 26 review of store.ts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempHome } from './helpers.js';
import { dropModel, files, inside, loadConfig, loadHealth, processAlive, resolveKey, saveHealth, setSecret } from '../src/store.js';
import { keyVariables } from '../src/drivers/cli.js';

const later = Date.now() + 3600_000;

describe('a hand-edited account in config.json', () => {
  it('does not stop the workers when its key setting is not text or it has no model list', () => {
    tempHome();
    fs.writeFileSync(files.config(), JSON.stringify({ version: 1, accounts: [{ id: 'a', label: 'a', provider: 'x', driver: 'openai', apiKey: 123 }], settings: {} }));
    const a = loadConfig().accounts[0]!;
    expect(a.apiKey).toBeUndefined();
    expect(a.models).toEqual([]);
    expect(() => resolveKey(a)).not.toThrow();
    expect(() => keyVariables()).not.toThrow();
    expect(() => dropModel('a', 'm')).not.toThrow();
  });
});

describe('an account in config.json that does not say whether its provider trains on prompts', () => {
  it('counts as what the provider is known for, so private work stays away from one that may', () => {
    tempHome();
    const accounts = [undefined, null, 'no', false].map((trainsOnData, i) => ({ id: `g${i}`, label: 'g', provider: 'gemini', driver: 'openai', models: [], limits: {}, trainsOnData }));
    accounts.push({ id: 'own', label: 'own', provider: 'custom-openai', driver: 'openai', models: [], limits: {}, trainsOnData: undefined });
    fs.writeFileSync(files.config(), JSON.stringify({ version: 1, accounts, settings: {} }));
    // only the last Gemini account says that it does not, as after "omnitrix set --no-trains-on-data"
    expect(loadConfig().accounts.map((a) => a.trainsOnData)).toEqual([true, true, true, false, false]);
  });
});

describe('a secrets file that does not hold keys', () => {
  it('is refused and left as it is, rather than rewritten as one key per character', () => {
    tempHome();
    for (const text of ['"old-key"', '["old-key"]', 'null']) {
      fs.writeFileSync(files.secrets(), text);
      expect(() => setSecret('beta', 'new-key-0123456789')).toThrow(/secrets file/);
      expect(fs.readFileSync(files.secrets(), 'utf8')).toBe(text);
    }
  });
});

describe('a damaged health file', () => {
  it('does not stop later updates', () => {
    tempHome();
    for (const text of ['{"old/model":null,"b":7,"c":{"state":"ready"}}', '[]', 'null']) {
      fs.writeFileSync(files.health(), text);
      expect(() => saveHealth({ a: { state: 'cooling', until: later } })).not.toThrow();
      expect(loadHealth().a).toMatchObject({ state: 'cooling', until: later });
      expect(loadHealth()['old/model']).toBeUndefined();
      expect(loadHealth().b).toBeUndefined();
    }
  });

  it('keeps an account whose id is __proto__ like any other', () => {
    tempHome();
    saveHealth(JSON.parse(`{"__proto__":{"state":"cooling","until":${later}}}`));
    expect(Object.hasOwn(loadHealth(), '__proto__')).toBe(true);
    expect(loadHealth()['__proto__']).toMatchObject({ state: 'cooling' });
  });
});

describe('a process id that names no single process', () => {
  it('is not alive', () => {
    expect(processAlive(-1)).toBe(false);
    expect(processAlive(-process.pid)).toBe(false);
  });
});

// Windows cannot make file links without extra rights; Linux and macOS CI prove these.
describe.skipIf(process.platform === 'win32')('inside() and links', () => {
  function tree() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-inside-')));
    const jobs = path.join(root, 'jobs');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(outside, 'child'), { recursive: true });
    fs.mkdirSync(jobs);
    fs.writeFileSync(path.join(outside, 'result'), 'x');
    fs.writeFileSync(path.join(jobs, 'result'), 'x');
    return { root, jobs, outside };
  }

  it('follows a link before the two dots that come after it, as the system does', () => {
    const { jobs, outside } = tree();
    fs.symlinkSync(path.join(outside, 'child'), path.join(jobs, 'link'));
    expect(inside(path.join(jobs, 'link') + '/../result', jobs)).toBe(false);
    expect(inside(path.join(jobs, 'link') + '/../missing', jobs)).toBe(false);
    expect(inside(path.join(jobs, 'result'), jobs)).toBe(true);
    expect(inside(path.join(jobs, 'missing', '..', 'result'), jobs)).toBe(true);
  });

  it('follows a link whose target is missing', () => {
    const { jobs, outside } = tree();
    fs.symlinkSync(path.join(outside, 'pending'), path.join(jobs, 'jabcd.json'));
    fs.symlinkSync(path.join(jobs, 'later'), path.join(jobs, 'here'));
    expect(inside(path.join(jobs, 'jabcd.json'), jobs)).toBe(false);
    expect(inside(path.join(jobs, 'here'), jobs)).toBe(true);
  });

  it('is false for links that lead round in a circle', () => {
    const { jobs } = tree();
    fs.symlinkSync(path.join(jobs, 'b'), path.join(jobs, 'a'));
    fs.symlinkSync(path.join(jobs, 'a'), path.join(jobs, 'b'));
    expect(inside(path.join(jobs, 'a'), jobs)).toBe(false);
  });
});
