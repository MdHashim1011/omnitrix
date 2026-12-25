import { expect, it } from 'vitest';
import { keyVariable } from '../src/store.js';
import { account } from './helpers.js';

it('gives the name of the variable that holds a key, and never the key', () => {
  const of = (apiKey?: string) => keyVariable(account({ id: 'a', apiKey }));
  expect(of('env:DEEPSEEK_API_KEY')).toBe('DEEPSEEK_API_KEY');
  expect(of('secret')).toBeUndefined();
  expect(of(undefined)).toBeUndefined();
  expect(of('env:')).toBeUndefined();
  // up to 0.9.0 a key given to --key-env was saved as if it were a name
  expect(of('env:sk-0123456789abcdef0123')).toBeUndefined();
});
