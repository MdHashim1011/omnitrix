import { describe, expect, it } from 'vitest';
import { redact } from '../src/store.js';

const begin = '-----BEGIN PRIVATE KEY-----';
const end = '-----END PRIVATE KEY-----';

describe('hiding private keys in the text of a worker', () => {
  it('does not take long over many keys that begin and never end', () => {
    const text = `${begin}\n`.repeat(20_000);
    const start = performance.now();
    expect(redact(text)).toBe(text);
    // it took over ten seconds when every beginning was read to the end of the text
    expect(performance.now() - start).toBeLessThan(3_000);
  });

  it('hides each whole key, and a key without an end together with the next one', () => {
    const out = redact(`${begin}\nfirst\n${begin}\nc2Vjb25k\n${end}\nbetween\n-----BEGIN RSA PRIVATE KEY-----\ndGhpcmQ=\n-----END RSA PRIVATE KEY-----\nafter`);
    expect(out).toBe(`-----PRIVATE KEY***-----\nbetween\n-----PRIVATE KEY***-----\nafter`);
  });
});

describe('hiding the password of a curl command', () => {
  it('hides it in every way curl takes it, and keeps the name', () => {
    const said = ['curl -u me:hunter2 https://h', 'curl -sSu me:hunter2 https://h', 'curl -ume:hunter2 https://h', 'curl.exe --user "me:a hunter2" https://h', "curl --user='me:hunter2' https://h", 'curl --proxy-user me:hunter2 https://h', 'curl -X POST \\\n  -u me:hunter2 \\\n  https://h', 'curl https://h ^\r\n -U me:hunter2'];
    for (const text of said) {
      const out = redact(`Run this:\n${text}\nthen look`);
      expect(out, text).not.toContain('hunter2');
      expect(out, text).toContain('me:***');
      expect(out, text).toMatch(/^Run this:\ncurl[^]*\nthen look$/);
    }
  });

  it('leaves variables, placeholders and other commands as they are', () => {
    for (const text of ['curl -u "$NAME:$PASS" https://h', 'curl -u me:%PASS% https://h', 'curl -u me:<password> https://h', 'curl -u me https://h', 'docker run -u 1000:1000 image', 'curl https://h\ndocker run -u 1000:1000 image']) expect(redact(text)).toBe(text);
  });

  it('does not take long over a long command', () => {
    const start = performance.now();
    for (const part of [' -u', ' -u "a', ' -u a', 'u', ' -u "a:', 'curl ', '\\\n']) redact(`curl ${part.repeat(200_000)}`);
    expect(performance.now() - start).toBeLessThan(3_000);
  });
});

describe('hiding the password in an address', () => {
  it('does not take long over a long text of short words joined by hyphens', () => {
    const text = 'a-'.repeat(250_000);
    const start = performance.now();
    expect(redact(text)).toBe(text);
    expect(performance.now() - start).toBeLessThan(3_000);
  });

  it('hides it for any kind of address', () => {
    expect(redact('postgres://user:hunter2@db and git+https://me:x@host/a, not https://host:80/a')).toBe('postgres://user:***@db and git+https://me:***@host/a, not https://host:80/a');
  });
});
