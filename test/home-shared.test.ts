import path from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { homeDir, homeMayBeShared } from '../src/store.js';
import { tempHome } from './helpers.js';

beforeEach(() => tempHome());

// file modes do nothing on Windows: a folder made under a drive root lets every user of the computer in
it.runIf(process.platform === 'win32')('tells a data folder outside the user folder on Windows', () => {
  process.env.OMNITRIX_HOME = path.join(path.parse(process.cwd()).root, 'omnitrix-data');
  expect(homeMayBeShared()).toBe(true);
  delete process.env.OMNITRIX_HOME;
  expect(homeDir()).toMatch(/\.omnitrix$/);
  expect(homeMayBeShared()).toBe(false);
});

it.skipIf(process.platform === 'win32')('says nothing elsewhere, where omnitrix makes the folder private itself', () => {
  process.env.OMNITRIX_HOME = '/srv/omnitrix-data';
  expect(homeMayBeShared()).toBe(false);
});
