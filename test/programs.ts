import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Puts programs with these names on PATH, which only end with an error. omnitrix leaves out an account whose agent
 * program is not installed, so a test about anything else needs one, also on a computer without any. Returns the undo.
 */
export function installPrograms(...names: string[]): () => void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitrix-programs-'));
  for (const name of names) {
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, `${name}.cmd`), '@exit /b 1\r\n');
    else fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
  const old = process.env.PATH;
  process.env.PATH = bin + path.delimiter + old;
  return () => {
    process.env.PATH = old;
    // Windows can hold a program for a moment after it was started or looked at
    fs.rmSync(bin, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
}
