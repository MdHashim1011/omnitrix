import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { notChecked, type LockDiff } from './lockfile.js';

// The second place is for omnitrix run from its source, as the tests do.
const CHILD = ['./lock-child.js', '../dist/lock-child.js'].map((p) => fileURLToPath(new URL(p, import.meta.url)));

/** Memory for the values of a file, time for one file, and time for all lockfiles of a job. */
const LIMITS = { memoryMb: 1024, fileMs: 60_000, allMs: 180_000 };

/**
 * Compares the lockfiles that the last commit of a checkout changed, without holding up this process. A file that
 * takes too much memory or time is reported as not checked, and the files after it still get their turn.
 */
export async function compareLocks(dir: string, gitDir: string | undefined, files: string[], signal?: AbortSignal, limits = LIMITS): Promise<LockDiff[]> {
  const done: LockDiff[] = [];
  const end = Date.now() + limits.allMs;
  while (done.length < files.length) {
    if (!signal?.aborted && Date.now() < end) await run({ dir, gitDir, files: files.slice(done.length) }, done, end, limits, signal);
    // the file it stopped at, or could not start with
    if (done.length < files.length) done.push(notChecked(files[done.length]!));
  }
  return done;
}

/** Starts the other process and adds each comparison it prints to the list, until it ends or is stopped. */
function run(task: { dir: string; gitDir?: string; files: string[] }, done: LockDiff[], end: number, limits: typeof LIMITS, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${limits.memoryMb}`, CHILD.find((p) => fs.existsSync(p)) ?? CHILD[0]!], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const stop = () => void child.kill('SIGKILL');
    const wait = () => setTimeout(stop, Math.max(0, Math.min(limits.fileMs, end - Date.now())));
    let timer = wait();
    signal?.addEventListener('abort', stop);
    let text = '';
    child.stdout.setEncoding('utf8').on('data', (part: string) => {
      const lines = (text + part).split('\n');
      text = lines.pop()!;
      if (!lines.length) return;
      for (const line of lines) {
        try {
          const diff = JSON.parse(line) as LockDiff | null;
          if (typeof diff?.file === 'string') done.push(diff);
        } catch {
          // printed by something else, such as a program that NODE_OPTIONS loads
        }
      }
      clearTimeout(timer);
      timer = wait();
    });
    child.stdin.on('error', () => {}); // it ended before it read the list
    child.stdin.end(JSON.stringify(task));
    const over = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve();
    };
    child.on('error', over).on('close', over);
  });
}
