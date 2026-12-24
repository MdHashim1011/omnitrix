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

  // the example secret key of the AWS documentation, which has the length and the characters of a real one
  const aws = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  it.each([
    `aws configure set aws_secret_access_key ${aws}`,
    `<SecretAccessKey>${aws}</SecretAccessKey>`,
    `{\\"secret_key\\": \\"${aws}\\"}`,
    `{\\"SecretAccessKey\\":\\"${aws}\\"}`,
  ])('masks %s', (text) => {
    expect(redact(text)).not.toContain('K7MDENG');
  });

  it.each(['const secretKey = process.env.STRIPE_SECRET_KEY;', 'api_key = os.environ["SERVICE_KEY"]', 'token: process.env.SERVICE_TOKEN,', "password = process.env['DB_PASSWORD']", 'token = os.environ.get("SERVICE_TOKEN")', '{ password: process.env.DB_PASSWORD! }'])('leaves code that names a variable alone: %s', (text) => {
    expect(redact(text)).toBe(text);
  });

  it.each(['password=process.env.X||hunter2hunter2', 'password=process.env.X??hunter2hunter2;', 'secret: process.env.X+hunter2hunter2', "token=os.environ.get('X')or'hunter2hunter2'", 'password=process.environment-hunter2'])('masks a value that only starts with a variable: %s', (text) => {
    expect(redact(text)).not.toContain('hunter2');
  });

  it('masks the tokens of GitLab and npm, not the names npm gives its variables', () => {
    expect(redact(`glpat-${'a1B2'.repeat(5)} npm_${'a1B2'.repeat(9)}`)).toBe('glpat-*** npm_***');
    expect(redact('npm_config_registry npm_package_dependencies_typescript')).toBe('npm_config_registry npm_package_dependencies_typescript');
  });

  // put together here, so that no scanner takes them for real ones
  it.each([['GitLab', 'glpat', '-'], ['SendGrid', 'SG', '.']])('masks a token of %s by its form alone', (_who, start, dot) => {
    const token = [start, 'aB3'.repeat(7)].join(dot) + (dot === '.' ? `.${'cD4'.repeat(14)}` : '');
    expect(redact(`use ${token} here`)).toBe(`use ${start}${dot}*** here`);
  });

  it('leaves a sentence about such a key alone', () => {
    const text = 'Set aws_secret_access_key in the profile, then read the secret key from there.';
    expect(redact(text)).toBe(text);
  });
});
