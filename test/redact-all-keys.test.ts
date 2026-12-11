import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { redact, setSecret } from '../src/store.js';
import { runTest } from '../src/verify.js';
import { account, tempHome, writeConfig } from './helpers.js';

beforeEach(() => {
  tempHome();
});

// a key with no familiar prefix, as GLM, Mistral or Together give out
const KEY_B = 'q7Rk2Lm9Xw4Tz8Vb3Nc6Hp1Jd5Fs0Ga';
const KEY_C = 'u2Yh8Kq4Wm7Rt1Lz9Xc3Vb6Nd5Fp0Sj';
const KEY_D = 'm5Tg1Wq8Zr3Ky7Hb2Lx6Vn9Cd4Jf0Ps';

describe('redact', () => {
  // The worker on account A, or the code it wrote, can print the key of account B, which this process has not used yet.
  it('hides the keys of every account, not only those this process has used', () => {
    writeConfig([account({ id: 'a' }), account({ id: 'b', apiKey: 'secret' }), account({ id: 'c', apiKey: 'env:OMNITRIX_TEST_KEY_C' })]);
    setSecret('b', KEY_B);
    process.env.OMNITRIX_TEST_KEY_C = KEY_C;
    try {
      const out = redact(`b=${KEY_B} c=${KEY_C}`);
      expect(out).not.toContain(KEY_B);
      expect(out).not.toContain(KEY_C);
    } finally {
      delete process.env.OMNITRIX_TEST_KEY_C;
    }
  });

  it('hides a key added after it first ran', () => {
    writeConfig([account({ id: 'a' })]);
    expect(redact('nothing to hide')).toBe('nothing to hide');
    writeConfig([account({ id: 'a' }), account({ id: 'd', apiKey: 'secret' })]);
    // a key no earlier test has made known, since redact remembers every key for the life of the process
    setSecret('d', KEY_D);
    expect(redact(`key ${KEY_D}`)).not.toContain(KEY_D);
  });

  it('hides passwords and secrets in the usual forms', () => {
    const out = redact('password=hunter2hunter2 "client_secret": "abcdefghijkl" https://me:pa55w0rdpa55@example.com/x');
    expect(out).not.toContain('hunter2hunter2');
    expect(out).not.toContain('abcdefghijkl');
    expect(out).not.toContain('pa55w0rdpa55');
    expect(out).toContain('example.com/x');
  });
});

describe('a test command', () => {
  // OMNITRIX_HOME points straight at the file that holds every saved key.
  it('is not told where omnitrix keeps its files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-testenv-'));
    fs.writeFileSync(path.join(dir, 'show.js'), 'console.log("home=" + (process.env.OMNITRIX_HOME ?? "none"))');
    const r = await runTest([process.execPath, 'show.js'], dir, 30_000);
    expect(r.output).toContain('home=none');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
