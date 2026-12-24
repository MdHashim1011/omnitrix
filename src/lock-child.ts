// Compares lockfiles in a process of its own. A worker writes these files, and reading one can take seconds and a lot
// of memory; the server goes on meanwhile, and only this process ends when a file is too much (see lockrun.ts).
import fs from 'node:fs';
import { diffLock, forRecord, MAX_LOCKFILE } from './lockfile.js';
import { fileText } from './worktree.js';

const { dir, gitDir, files } = JSON.parse(fs.readFileSync(0, 'utf8')) as { dir: string; gitDir?: string; files: string[] };
for (const f of files) {
  const text = (rev: string) => fileText(dir, rev, f, gitDir, MAX_LOCKFILE);
  // one line for each file, written before the next one is read
  fs.writeSync(1, JSON.stringify(forRecord(diffLock(f, text('HEAD~1'), text('HEAD')))) + '\n');
}
