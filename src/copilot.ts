import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact } from './store.js';

// Without a sign-in of its own, Copilot takes one from the GitHub CLI (`gh auth token`), which the user never gave to
// omnitrix. GitHub documents that order and no switch against its last step alone:
// https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli
// So gh is hidden from Copilot, and Copilot is asked before every task which account it would use.

export interface CopilotAccount {
  host: string;
  login: string;
}

/** Which account Copilot would use; `type` is "user" for a sign-in with `copilot login`, and "gh-cli" for one of gh. */
export interface CopilotStatus extends Partial<CopilotAccount> {
  signedIn: boolean;
  type?: string;
  message?: string;
}

/** In the account's profile folder: which GitHub account the user signed in there, no secret. */
export const COPILOT_ACCOUNT_FILE = 'omnitrix-account.json';

/**
 * The environment without what would steer Copilot from outside: its permissions (COPILOT_ALLOW_ALL), another provider,
 * folders with skills and instructions, and GITHUB_ASKPASS, a program that hands it a token. The address of a company's
 * GitHub stays. Other programs, such as a project's tests, keep these variables.
 */
export const withoutCopilotSettings = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !/^(COPILOT_(?!GH_HOST$).*|GITHUB_COPILOT_.*|GITHUB_ASKPASS)$/i.test(name)));

const EXTENSIONS = ['.exe', '.cmd', '.bat', '.com'];
const holds = (dir: string, name: string) => EXTENSIONS.some((ext) => fs.existsSync(path.join(dir.replace(/"/g, ''), name + ext)));

/** A PATH on which Copilot does not find gh. Windows: without gh's folders. Elsewhere those hold much more, so a program that only fails stands in front. */
export function pathWithoutGh(profileDir: string, searched = process.env.PATH ?? ''): string {
  if (process.platform === 'win32') {
    return searched.split(path.delimiter).filter((dir) => dir && !holds(dir, 'gh')).join(path.delimiter);
  }
  const bin = path.join(profileDir, 'no-gh');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return bin + path.delimiter + searched;
}

/** What to tell the user when git or node leaves Copilot's PATH together with gh: Scoop and Chocolatey keep all programs in one folder. */
export function hiddenWithGh(searched = process.env.PATH ?? ''): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const all = searched.split(path.delimiter).filter(Boolean);
  const left = all.filter((dir) => !holds(dir, 'gh'));
  const lost = ['git', 'node'].filter((name) => all.some((dir) => holds(dir, name)) && !left.some((dir) => holds(dir, name)));
  return lost.length ? `omnitrix hides gh from Copilot, and with it ${lost.join(' and ')}, in the same folder. If tasks fail because of that, install ${lost.length > 1 ? 'them' : 'it'} in another folder on PATH` : undefined;
}

const word = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

/**
 * Asks Copilot for its account the way GitHub's own SDK does (getAuthStatus): JSON-RPC over standard input and output
 * of `copilot --headless --stdio`. It starts no session and sends no prompt. Undefined when no answer comes.
 */
export function askCopilotAccount(
  start: { file: string; args: string[]; verbatim: boolean },
  env: Record<string, string>,
  stop: (child: ReturnType<typeof spawn>) => void,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<CopilotStatus | undefined> {
  return new Promise((resolve) => {
    // from the temp folder, so that nothing in a project counts
    const child = spawn(start.file, start.args, { cwd: os.tmpdir(), env, windowsHide: true, windowsVerbatimArguments: start.verbatim, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'] });
    let finished = false;
    const finish = (status?: CopilotStatus) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', end);
      stop(child);
      resolve(status);
    };
    const end = () => finish();
    const timer = setTimeout(end, options.timeoutMs ?? 30_000);
    options.signal?.addEventListener('abort', end, { once: true });
    child.on('error', end);
    child.on('close', end);
    child.stdin!.on('error', end);
    const send = (id: number, method: string) => {
      const text = JSON.stringify({ jsonrpc: '2.0', id, method, params: {} });
      child.stdin!.write(`Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
    };
    let got = Buffer.alloc(0);
    child.stdout!.on('data', (d: Buffer) => {
      if (finished) return;
      got = Buffer.concat([got, d]);
      if (got.length > 1024 * 1024) return finish();
      for (;;) {
        const head = got.indexOf('\r\n\r\n');
        if (head < 0) return;
        const length = Number(/content-length:\s*(\d+)/i.exec(got.toString('latin1', 0, head))?.[1] ?? NaN);
        if (!Number.isFinite(length)) return finish();
        if (got.length < head + 4 + length) return;
        const text = got.toString('utf8', head + 4, head + 4 + length);
        got = got.subarray(head + 4 + length);
        let message: any;
        try {
          message = JSON.parse(text);
        } catch {
          return finish();
        }
        // an older version does not know "connect", and answers the question all the same
        if (message?.id === 1 && !message.method) send(2, 'auth.getStatus');
        if (message?.id === 2 && !message.method) {
          const r = message.result;
          return finish(r && typeof r === 'object' ? { signedIn: r.isAuthenticated === true, type: word(r.authType), host: word(r.host), login: word(r.login), message: word(r.statusMessage) } : undefined);
        }
      }
    });
    send(1, 'connect');
  });
}

/** The account that the user signed in with `omnitrix login`, as saved in the profile folder. */
export function savedAccount(profileDir: string): CopilotAccount | undefined {
  try {
    const { host, login } = JSON.parse(fs.readFileSync(path.join(profileDir, COPILOT_ACCOUNT_FILE), 'utf8'));
    return word(host) && word(login) ? { host, login } : undefined;
  } catch {
    return undefined;
  }
}

/** Why Copilot would not use the account's own sign-in, or undefined when it would. Without `own`, any sign-in with `copilot login` counts. */
export function notOwnAccount(status: CopilotStatus, own?: CopilotAccount): string | undefined {
  if (!status.signedIn) return `Copilot is not signed in${status.message ? ` (${redact(status.message).slice(0, 200)})` : ''}`;
  if (status.type === 'gh-cli') return 'Copilot would use the sign-in of the GitHub CLI (gh), which this account was not given';
  if (status.type !== 'user' || !status.login || !status.host) return 'Copilot would use a sign-in that was not made for this account';
  if (own && (status.login !== own.login || status.host !== own.host)) return `Copilot would use the GitHub account ${status.login}, but this account was signed in as ${own.login}`;
  return undefined;
}
