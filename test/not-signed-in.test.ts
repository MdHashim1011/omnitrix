import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE } from '../src/dashboard.js';
import { Engine } from '../src/engine.js';
import { makeModel } from '../src/models.js';
import { renderStatusLine } from '../src/statusline.js';
import { saveHealth } from '../src/store.js';
import type { Account } from '../src/types.js';
import { account, tempHome, writeConfig } from './helpers.js';
import { installPrograms } from './programs.js';

let profile = '';
let uninstall = () => {};
beforeEach(() => {
  profile = path.join(tempHome(), 'profiles', 'cx');
  fs.mkdirSync(profile, { recursive: true });
  // the programs themselves are installed (see program-missing.test.ts for one that is not)
  uninstall = installPrograms('codex', 'claude');
});
afterEach(() => {
  uninstall();
  vi.restoreAllMocks();
});
const codex = (over: Partial<Account> = {}) => account({ id: 'cx', provider: 'codex', driver: 'cli', baseUrl: undefined, models: [makeModel('default')], profileDir: profile, ...over });
const shown = (acc = codex()) => {
  writeConfig([acc]);
  return new Engine().pool()[0]!;
};

describe('an account of an agent CLI that never signed in', () => {
  it('is not shown as ready, with the command that signs it in', () => {
    const a = shown();
    expect(a.state).toBe('auth_error');
    expect(a.reason).toBe('not signed in yet: run "omnitrix login cx" in a terminal, or "omnitrix test cx" if it is signed in already');
    expect(renderStatusLine('')).toBe('omnitrix 0/1 ready · cx login?');
  });

  it('is still tried, because omnitrix may not know of a sign-in', () => {
    writeConfig([codex()]);
    expect(new Engine().preview({ title: 't', type: 'writing', prompt: 'p' }).candidates).toHaveLength(1);
  });

  it('is ready once a sign-in or an answer is on record', () => {
    saveHealth({ cx: { state: 'ready' } });
    expect(shown().state).toBe('ready');
    expect(renderStatusLine('')).toMatch(/^omnitrix 1\/1 ready/);
  });

  it('is ready when Codex signed in without omnitrix, which opens no file to find out', () => {
    const file = path.join(profile, 'auth.json');
    fs.writeFileSync(file, '{}');
    const opened = [vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'openSync')];
    expect(shown().state).toBe('ready');
    for (const spy of opened) expect(spy.mock.calls.filter(([f]) => String(f) === file)).toEqual([]);
  });

  it('is shown for a tool whose sign-in file omnitrix does not know, and when the profile folder is gone', () => {
    fs.writeFileSync(path.join(profile, 'auth.json'), '{}');
    expect(shown(codex({ provider: 'claude-code' })).state).toBe('auth_error');
    fs.rmSync(profile, { recursive: true });
    expect(shown().state).toBe('auth_error');
  });

  it('leaves alone an account with a key, one that is switched off, and one that uses the sign-in of the user', () => {
    expect(shown(codex({ apiKey: 'env:SOME_KEY' })).state).toBe('ready');
    expect(shown(codex({ enabled: false })).state).toBe('disabled');
    expect(shown(codex({ profileDir: undefined })).state).toBe('ready');
    expect(shown(account({ id: 'api' })).state).toBe('ready');
  });

  it('gets a card that names each command once', () => {
    // the line of the page that writes the note, run on the reason above
    const line = PAGE.split('\n').find((l) => l.includes('not signed in yet: '))!;
    const note = new Function('why', 'a', 'esc', `var fix='';${line}\nreturn why+'.'+fix`)(shown().reason, { id: 'cx' }, String);
    expect(note).toBe('Not signed in yet. Run <code>omnitrix login cx</code>, or <code>omnitrix test cx</code> if it is signed in already.');
  });
});
