// The questions of the two reading tasks. `proof` is the passage of the pinned text that holds the answer; a test
// checks that each passage is there, so the key can be verified without trusting whoever wrote it.
// The questions use other words than the text on purpose, so that a search for the words of a question seldom finds it.

export const MANUAL = [
  ['An account runs as many jobs as it is allowed to. By what number is its ranking multiplied?', 0.5, 'has its score halved'],
  ['How many percent of quota does omnitrix assume for an account whose limit nobody knows?', 80, 'is counted as having 80% left'],
  ['Below how many percent of remaining quota does an account begin to lose rank?', 25, 'below 25% the account gives way step by step'],
  ['How many successful answers does a model need before omnitrix states its usual speed?', 3, 'once it has at least 3'],
  ['Two reports about the same file name no function. How many lines apart may they be and still count as one place?', 3, 'or lines at most 3 apart'],
  ['How many times can one rejected job be sent again?', 1, 'A job is retried only once'],
  ['How many characters may the explanation have that goes along with a rejection?', 500, 'The note can be up to 500 characters'],
  ['What is the largest number of models that can be given the same question at once?', 5, 'a task can set `copies` to a number from 2 to 5'],
  ['How many characters of a finished answer does the second account see when it judges the work?', 20000, '20,000 characters of the result'],
  ['After how many days does an acceptance or rejection count only half?', 30, 'the weight of a verdict halves every 30 days'],
  ['How many files at most have their text pasted into the request of a worker?', 50, 'from at most 50 files'],
  ['How many pictures can go along with one task?', 4, 'up to four files of at most 3.75 MB each'],
  ['For how many days is a model hidden after its provider said that it no longer exists?', 30, 'stays out of the list for 30 days'],
  ['How many minutes must a 5-hour window have been open before omnitrix predicts when it will be used up?', 15, 'once the window has been open for at least 15 minutes'],
  ['For how many days does omnitrix remember that a local server cut a prompt short?', 7, 'omnitrix also remembers, for 7 days, how much that model reads'],
  ['How many minutes may a request for a big task take when it goes to a plain API?', 10, '2 minutes for a small task, 5 for a medium one and 10 for a large one'],
  ['A Codex process stays completely silent from the start. After how many minutes is it given up?', 2, 'a Codex run that prints nothing for 2 minutes is stopped'],
  ['At how many percent of its own limit is Claude told to mention that work can be passed on to another assistant?', 90, "When Claude's 5-hour or weekly limit reaches 90%"],
  ['What factor lowers the ranking of a local model that does not fit into the graphics card?', 0.4, 'so its score is multiplied by 0.4'],
  ['Which exit code does the command give when moving a job onto newer commits runs into conflicting changes?', 1, 'lists the conflicting files and exits with code 1'],
];

export const CODE = [
  ['How many attempts does a process make at the lock file of an account before it stops trying for a free place on that account?', 10, 'src/seats.ts', 'attempt < 10'],
  ['How many milliseconds old must the lock of an account at least be before anyone may treat its holder as crashed?', 2000, 'src/seats.ts', 'if (age <= 2000 ||'],
  ['What is the largest number of characters that the description of an answer format may have?', 20000, 'src/schema.ts', 'const MAX_SCHEMA_CHARS = 20_000'],
  ['How many complaints about an answer that does not fit its format are reported at most?', 10, 'src/schema.ts', 'const MAX_ERRORS = 10'],
  ['How many entries of a single answer are looked at when the reviews of several models are lined up?', 200, 'src/agreement.ts', 'MAX_PER_ANSWER = 200'],
  ['How many entries does the lined-up list show to Claude at most?', 30, 'src/agreement.ts', 'const MAX_FINDINGS = 30'],
  ['How many characters of the output of a test run are kept for Claude?', 4000, 'src/verify.ts', 'const MAX_OUTPUT = 4000'],
  ['A stopped test still holds its output open. After how many milliseconds is a result given regardless?', 5000, 'src/verify.ts', '}, 5000).unref()'],
  ['How many milliseconds does a change to a shared data file wait for the lock before it goes ahead without it?', 5000, 'src/store.ts', 'const LOCK_WAIT_MS = 5_000'],
  ['How many times is the renaming of a freshly written data file tried on Windows before the error is passed on?', 20, 'src/store.ts', 'if (attempt >= 20 ||'],
  ['How many symbolic links in a row are followed before the program refuses the path?', 40, 'src/store.ts', "if (links > 40) throw new Error('too many links')"],
  ['By what number is the ranking multiplied when an account will use up its quota before the reset?', 0.97, 'src/router.ts', 'const RUNNING_OUT_PENALTY = 0.97'],
  ['By what number is the ranking multiplied for accounts that may only receive public work?', 1.03, 'src/router.ts', 'const PUBLIC_ONLY_BONUS = 1.03'],
  ['How many tokens must at least be left for the answer when a per-minute limit is small?', 1000, 'src/router.ts', 'const MIN_ANSWER = 1000'],
  ['From what size in bytes on does the program shorten its record of past requests?', 5000000, 'src/usage.ts', 'maxBytes = 5_000_000'],
  ['How many requests in the last hour are needed before a prediction is made from their pace?', 3, 'src/usage.ts', 'const MIN_PACE_REQUESTS = 3'],
  ['How many of the newest answer times go into the usual speed of a model?', 20, 'src/usage.ts', 'const LATENCY_SAMPLES = 20'],
  ['How many models of one account are kept when a provider lists hundreds?', 200, 'src/refresh.ts', 'export const MAX_MODELS = 200'],
  ['After how many minutes without a sign of life does another process consider a running omnitrix dead?', 10, 'src/owner.ts', 'const STALE_MS = 10 * 60_000'],
  ['How many characters of one message are kept while a conversation is read for a brief to another assistant?', 4000, 'src/handover.ts', 'const KEEP = 4000'],
];
