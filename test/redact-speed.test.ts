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
