import { beforeEach, describe, expect, it } from 'vitest';
import { redact } from '../src/store.js';
import { tempHome, writeConfig } from './helpers.js';

describe('secrets that only their name gives away', () => {
  beforeEach(() => {
    tempHome();
    writeConfig([]);
  });
  const value = 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLE';

  it.each([
    `aws_secret_access_key = ${value}`,
    `AWS_SECRET_ACCESS_KEY=${value}`,
    `export AWS_SECRET_ACCESS_KEY="${value}"`,
    `"SecretAccessKey": "${value}"`,
    `'secretAccessKey': '${value}'`,
    `secret_key: ${value}`,
    `api_key='${value}'`,
  ])('masks %s', (text) => {
    expect(redact(text)).not.toContain(value.slice(8));
    expect(redact(text)).toContain('***');
  });

  it('leaves a sentence about such a key alone', () => {
    const text = 'Set aws_secret_access_key in the profile, then read the secret key from there.';
    expect(redact(text)).toBe(text);
  });
});
