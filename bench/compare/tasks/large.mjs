// The questions of the task read-large. A test works every answer out again from the pinned text:
// - `from` names the places that hold the numbers: a file, and the text right before the number, which occurs once.
// - `work` turns those numbers into the answer. Without it, the one number is the answer.
// - `count` counts the matches between two passages of a file.
// - `absent` belongs to an answer that the text does not give, and matches nowhere in the five files.
// The questions are in mixed order, so that their place in the list says nothing about the file that holds the answer.

export const LARGE_FILES = ['src/cli.ts', 'src/dashboard.ts', 'src/drivers/cli.ts', 'src/engine.ts', 'src/mcp.ts'];

const [CLI, DASHBOARD, DRIVERS, ENGINE, MCP] = LARGE_FILES;

export const LARGE = [
  { ask: 'omnitrix runs for weeks. How many hours after its last change does a finished job leave the working memory, so that it is read from the disk when needed?', answer: 24, from: [[ENGINE, 'const dayAgo = Date.now() - ']], work: (ms) => ms / 3_600_000 },
  { ask: 'A page of the dashboard that cannot hold a live connection asks for the state again and again. How many seconds lie between two such requests?', answer: 4, from: [[DASHBOARD, 'setTimeout(poll,']], work: (ms) => ms / 1000 },
  { ask: 'A program that worked on a job has ended, but a helper that it started keeps its output open. For how many milliseconds does omnitrix still wait for output?', answer: 3000, from: [[DRIVERS, 'const EXIT_GRACE_MS = ']] },
  { ask: 'How many days old must finished jobs at least be for the clean-up command to delete them, when the user states no age?', answer: 14, from: [[CLI, "'only things older than this many days', int, "]] },
  { ask: 'How many times as long does a model on this computer rest after its server process crashed as after it merely gave no answer in time?', answer: 12, from: [[ENGINE, 'const CRASH_PAUSE_MS = '], [ENGINE, 'const MODEL_PAUSE_MS = ']], work: (crash, slow) => crash / slow },
  { ask: 'On which port does the dashboard listen when the user names none?', answer: null, absent: /DEFAULT_PORT\s*=\s*\d|(127\.0\.0\.1|localhost):\d|\bport\D{0,12}\d{4}/i },
  { ask: 'Claude reads a long output in pages. How many characters does one page hold when Claude asks for no particular length?', answer: 12000, from: [[MCP, 'outputPage(out, offset ?? 0, length ?? ']] },
  { ask: 'Below how many percent of what is left is the bar of a limit on the dashboard drawn as low?', answer: 20, from: [[DASHBOARD, "held?'held':left<"]] },
  { ask: 'A task for an API account is neither marked as small nor as large, and a job may take an hour. After how many seconds is a single request given up?', answer: 300, from: [[ENGINE, "size === 'small' ? 120_000 : size === 'large' ? 600_000 : "]], work: (ms) => ms / 1000 },
  { ask: 'How many extra features of Codex does omnitrix turn off for its workers, if the installed Codex knows all of them?', answer: 16, count: [DRIVERS, 'const LEAN_OFF = [', '];', /'[a-z_]+'/g] },
  { ask: 'How many jobs may wait in the queue at the same time before omnitrix refuses a new one?', answer: null, absent: /MAX_(QUEUED?|WAITING|PENDING|JOBS)\b|queue is full|too many (queued|waiting|jobs)|queued?\.length\s*>/i },
  { ask: 'The command that shows who could take a task prints the best places and the accounts that it skipped. How many entries of both kinds together does it print at most?', answer: 20, from: [[CLI, 'const shown = candidates.slice(0, '], [CLI, 'for (const r of rejected.slice(0, ']], work: (best, skipped) => best + skipped },
  { ask: 'How many jobs more does the list on the dashboard show at most than Claude gets when it lists the jobs without a number?', answer: 10, from: [[DASHBOARD, 'jobs: recentJobs(engine, '], [MCP, 'engine.listJobs(limit ?? ']], work: (page, claude) => page - claude },
  { ask: 'The test of a code job fails, so a stronger model tries again. How many characters of what the test printed does that model get at most?', answer: 1500, from: [[ENGINE, "(t.output ?? '').slice(-"]] },
  { ask: 'After how many seconds does a confirmation such as the one for a new name disappear from the dashboard?', answer: 6, from: [[DASHBOARD, 'var NOTE_MS=']], work: (ms) => ms / 1000 },
  { ask: 'How many megabytes of memory may the program of a worker use before omnitrix stops it?', answer: null, absent: /max-old-space|rlimit|ulimit|\brss\b|memoryUsage|memory limit|megabyte/i },
  { ask: 'How many jobs at once does a new account with the API key of a cloud provider run, when the user states nothing about it?', answer: 2, from: [[CLI, "o.concurrency ?? (driver === 'cli' ? 1 : spec.local ? 1 : "]] },
  { ask: 'After a code job, omnitrix looks for other jobs that changed the same files. How many of the newest jobs does it look through?', answer: 50, from: [[ENGINE, 'for (const other of this.listJobs(']] },
  { ask: 'Claude passes on when its own limit starts again. How many days ahead may that time lie at most before omnitrix ignores it as a mistake?', answer: 8, from: [[MCP, 't > now && t <= now + ']], work: (days) => days / 86_400_000 },
  { ask: 'By how many tokens did a one-word answer from Codex get cheaper on the way in when its extra features were turned off, according to the two figures measured with it?', answer: 11200, from: [[DRIVERS, 'took a one-word answer from about '], [DRIVERS, 'input tokens to about ']], work: (before, after) => before - after },
  { ask: 'How many models of one account does its card on the dashboard name before it only says how many more there are?', answer: 40, from: [[DASHBOARD, 'shown=models.slice(0,']] },
  { ask: 'An account hit a limit per minute and rested for 20 seconds. Ten seconds after that rest it is refused again for the same reason, and the provider asks for a pause of 5 seconds. For how many seconds does the account rest now?', answer: 40, from: [[ENGINE, 'const MIN_REST_MS = '], [ENGINE, 'const MAX_RATE_REST_MS = '], [ENGINE, 'const RATE_REPEAT_MS = '], [ENGINE, 'Math.min(MAX_RATE_REST_MS, again * ']], work: (min, max, soon, times) => Math.max(5000, min, Math.min(max, 10_000 < soon ? 20_000 * times : 0)) / 1000 },
  { ask: 'For how many milliseconds does the status line command wait for what Claude Code hands it?', answer: 250, from: [[CLI, 'const t = setTimeout(() => resolve(data), ']] },
  { ask: 'After how many minutes without an open page does the background dashboard end by itself?', answer: null, absent: /IDLE_\w*(MS|MIN)|(no|without) (open )?(page|tab|viewer)s?\b.{0,80}\b(exit|ends?|stops?|quit)|viewers\.size.{0,80}process\.exit/i },
  { ask: 'How many levels deep may the value in an answer be nested before it is no longer sent to Claude?', answer: 200, from: [[MCP, 'const MAX_NESTING = ']] },
  { ask: 'How many mebibytes may the pictures of one task have together at most?', answer: 15, from: [[ENGINE, 'const MAX_IMAGES = '], [ENGINE, 'const MAX_IMAGE_BYTES = ']], work: (pictures, bytes) => (pictures * bytes) / 1024 / 1024 },
  { ask: 'How many seconds longer may the request take that tries out an account from the command line than the request for a small task at an API?', answer: 60, from: [[CLI, "prompt: 'Reply with the single word OK.', timeoutMs: "], [ENGINE, "const cap = size === 'small' ? "]], work: (test, small) => (test - small) / 1000 },
  { ask: 'A program writes more and more to its error output, so omnitrix shortens what it has kept. How many characters are left after that?', answer: 200000, from: [[DRIVERS, 'if (stderr.length > 400_000) stderr = stderr.slice(-']] },
  { ask: 'For a medium task on an account of a team, how many tokens of answer does omnitrix count in advance against the budget?', answer: 16000, from: [[ENGINE, "job.task.size === 'small' ? 4000 : job.task.size === 'large' ? 32000 : "]] },
];

/** The number that stands at the start of a text, such as 60_000, 25,000 or 24 * 60 * 60_000. */
function numberAt(text) {
  const one = '\\d+(?:[_,]\\d{3})*(?:\\.\\d+)?(?:_\\d{3})*';
  const found = new RegExp(`^${one}(?: \\* ${one})*`).exec(text);
  return found ? found[0].split(' * ').reduce((product, n) => product * Number(n.replace(/[_,]/g, '')), 1) : NaN;
}

const once = (text, part) => {
  const parts = text.split(part);
  if (parts.length !== 2) throw new Error(`"${part}" occurs ${parts.length - 1} times`);
  return parts;
};

/** Where the answer stands: the file and the offset of each place. */
export const placesOf = (q, read) => (q.count ? [q.count.slice(0, 2)] : q.from ?? []).map(([file, before]) => ({ file, at: once(read(file), before)[0].length }));

/** The answer worked out from the text alone. `read` gives the text of a file. */
export function workOut(q, read) {
  if (q.absent) {
    const file = LARGE_FILES.find((f) => q.absent.test(read(f)));
    if (file) throw new Error(`${file} may hold an answer: ${q.absent.exec(read(file))[0]}`);
    return null;
  }
  if (q.count) {
    const [file, start, end, each] = q.count;
    return once(read(file), start)[1].split(end)[0].match(each).length;
  }
  const numbers = q.from.map(([file, before]) => numberAt(once(read(file), before)[1]));
  return q.work ? q.work(...numbers) : numbers[0];
}
