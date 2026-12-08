import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach } from 'vitest';

// Every folder a test file makes in the temp folder, through os.tmpdir() in the test or in the code it runs,
// and in the programs it starts, goes into one folder of its own, deleted when the file is done. Vitest ends
// its workers without an exit event, so cleanup left to the end of the process never ran, and test runs had
// left tens of thousands of folders behind. omnitrix processes the user runs keep the real temp folder.
const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
// A folder a program still held when its file ended stays behind; one left by an earlier run, over an hour old,
// is deleted now. Only test runs use this name.
const realTemp = os.tmpdir();
for (const name of fs.readdirSync(realTemp)) {
  if (!name.startsWith('omnitrix-run-')) continue;
  try {
    const dir = path.join(realTemp, name);
    if (Date.now() - fs.statSync(dir).mtimeMs > 3600_000) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // still held, or removed by another test process at the same moment
  }
}
const scratch = fs.mkdtempSync(path.join(realTemp, 'omnitrix-run-'));
for (const name of Object.keys(saved)) process.env[name] = scratch;

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // a file still held open on Windows, for example by a program a test left running; the rest is gone
  }
});

// Every test makes its own engines in its own data folder. An engine left open keeps ticking after its test,
// and the data folder it reads is whichever one the current test set, so it would start its leftover jobs on
// a later test's accounts and take their seats. Close them all before the next test begins.
afterEach(async () => {
  // Imported here, not at the top: a setup file runs before the test file, and loading the engine that early
  // would load its real modules before a test file's vi.mock could replace them.
  const { Engine } = await import('../src/engine.js');
  await Engine.closeAll();
});
