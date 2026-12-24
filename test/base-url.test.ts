import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempHome } from './helpers.js';

const cli = path.resolve(__dirname, '..', 'dist', 'cli.js');

function setup() {
  const home = tempHome();
  const env = { ...process.env, OMNITRIX_HOME: home, OMNITRIX_NO_BROWSER: '1', BASE_URL_TEST_KEY: 'demo-key-0123456789' };
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 20_000 });
  const accounts = (): { id: string; baseUrl?: string }[] => {
    const file = path.join(home, 'config.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).accounts : [];
  };
  const add = (url: string, id = 'c') => run('add', 'custom-openai', '--id', id, '--base-url', url, '--model', 'm', '--key-env', 'BASE_URL_TEST_KEY');
  return { run, accounts, add };
}

describe('the --base-url of add and set', () => {
  it('refuses an address without a scheme, and saves nothing', () => {
    const { add, accounts } = setup();
    const r = add('api.example.com/v1');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/https:\/\//);
    expect(accounts()).toEqual([]);
  });

  it('refuses plain http to a remote host, which would send the key in clear text', () => {
    const { add, accounts } = setup();
    const r = add('http://example.com/v1');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/use an https:\/\/ address; a key sent over http can be read on the way/);
    expect(accounts()).toEqual([]);
  });

  it('accepts https anywhere, and plain http on this computer or the local network', () => {
    const { add, accounts } = setup();
    const ok = ['https://api.example.com/v1', 'http://127.0.0.1:11434/v1', 'http://localhost:8080/v1', 'http://[::1]:8080/v1', 'http://192.168.1.20:11434/v1', 'http://10.0.0.5/v1', 'http://172.20.1.1/v1', 'http://gpu-box.local:8000/v1', 'http://gpu_box:8000/v1', 'http://app.localhost/v1', 'http://[fd12:3456::1]:8000/v1'];
    ok.forEach((url, i) => expect(add(url, `c${i}`).status, url).toBe(0));
    expect(accounts().map((a) => a.baseUrl)).toEqual(ok);
  });

  it('refuses a password or a key in the address, and never repeats it', () => {
    const { add, run, accounts } = setup();
    const secret = 'Zq7xPlk29mVt';
    const urls = [`https://me:${secret}@h.example.com/v1`, `https://${secret}@h.example.com/v1`, `https://h.example.com/v1?api_key=${secret}`, `https://h.example.com/v1?subscription-key=${secret}`, `https://h.example.com/v1?x=sk-${secret}`, `me:${secret}@h.example.com/v1`, `https//me:${secret}@h.example.com`, `ftp://me:${secret}@h.example.com`];
    for (const url of urls) {
      const r = add(url);
      expect(r.status, url).toBe(1);
      expect(r.stderr, url).toMatch(/^error: /);
      expect(r.stdout + r.stderr, url).not.toContain(secret);
    }
    expect(accounts()).toEqual([]);
    expect(add('https://h.example.com/v1?api-version=2024-10-21').status).toBe(0);
    expect(run('set', 'c', '--base-url', urls[0]!).stdout).not.toContain(secret);
    expect(accounts()[0]!.baseUrl).toBe('https://h.example.com/v1?api-version=2024-10-21');
  }, 120_000);

  it('refuses hosts that only look local', () => {
    const { add } = setup();
    for (const url of ['http://172.32.0.1/v1', 'http://127.0.0.1.example.com/v1', 'http://192.168.example.com/v1', 'http://localhost.example.com/v1', 'http://[2001:db8::1]/v1', 'http://8.8.8.8/v1', 'http://localhost@example.com/v1', 'http://134744072/v1', 'http://[::ffff:8.8.8.8]/v1']) {
      expect(add(url).status, url).toBe(1);
    }
  });

  it('refuses another scheme in set, and keeps the old address', () => {
    const { add, run, accounts } = setup();
    expect(add('https://api.example.com/v1').status).toBe(0);
    for (const url of ['ftp://x', 'http://example.com/v1', 'nonsense']) {
      expect(run('set', 'c', '--base-url', url).status, url).toBe(1);
    }
    expect(accounts()[0]!.baseUrl).toBe('https://api.example.com/v1');
    expect(run('set', 'c', '--base-url', 'https://other.example.com/v1').status).toBe(0);
    expect(accounts()[0]!.baseUrl).toBe('https://other.example.com/v1');
  });
});
