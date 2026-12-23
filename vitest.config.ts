import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // each file sets OMNITRIX_HOME; run files one by one so they never share a data folder
    fileParallelism: false,
    // most tests start git or omnitrix several times, which takes long on a busy computer
    testTimeout: 60_000,
    // closes the engines each test made, so none of them acts on a later test's data folder
    setupFiles: ['test/setup.ts'],
  },
});
