import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Puts a script first on PATH under the name of an agent program. The script can call `note(object)` to write down
 * how it was started, which `notes()` gives back.
 */
export function fakeProgram(name: string, source: string): { notes(): any[]; remove(): void } {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), `fake-${name}-`));
  const script = path.join(bin, `fake-${name}.js`);
  const log = path.join(bin, 'starts.jsonl');
  fs.writeFileSync(script, `const fs = require('fs');\nconst note = (o) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(o) + '\\n');\n${source}`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, `${name}.cmd`), `@ECHO off\r\nnode "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  return {
    notes: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    remove: () => {
      process.env.PATH = oldPath;
      try {
        fs.rmSync(bin, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch {
        // still held open on Windows by a start in the background; it goes with the temporary folder of the test run
      }
    },
  };
}
