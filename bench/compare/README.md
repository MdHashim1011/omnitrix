# Does omnitrix save Claude usage? A comparison you can repeat

This script gives Claude Code the same seven tasks in three ways and measures what each way uses of the Claude limit:

- `alone`: Claude does all the work itself
- `subagents`: Claude hands the main part to its own subagents
- `omnitrix`: Claude hands the main part to your other accounts with omnitrix

**Three rounds have been made.** The [first](#the-first-round) decided nothing. The [second](#the-second-round) counts, and it missed the goal of 25%. A [third](#the-third-round), with the large task only and room in the ChatGPT plan, saved 39%.

## The tasks

| Task | What Claude gets | What decides the score |
|---|---|---|
| `read-manual` | the 107,000 character manual of omnitrix 0.8.44 and 20 questions | a key with 20 numbers |
| `read-code` | 12 source files of the same release, 132,000 characters, and 20 questions | a key with 20 numbers |
| `read-large` | 5 other source files of the same release, 370,000 characters, and 29 questions | a key with 25 numbers, and 4 questions that the text does not answer |
| `write-scheduler` | a specification of one page | 26 tests that Claude does not see |
| `many-files` | 12 modules that all need the same kind of change, with small differences | 36 tests that compare each function with the original |
| `review-seats` | two source files with six planted faults | how many of the six are among the first ten findings |
| `review-verify` | two other files with six planted faults | the same |

No model judges anything. The texts come from this repository at one fixed commit, so they never change. Every answer in the key stands next to the passage that proves it, in [tasks/questions.mjs](tasks/questions.mjs) and [tasks/large.mjs](tasks/large.mjs), and the planted faults are in [tasks/faults.mjs](tasks/faults.mjs).

A finding in a review that matches no planted fault is counted but does not lower the score, because it may be a real fault.

### How the questions of `read-large` were chosen

The five files are the largest source files of the release that no other task uses: `cli.ts`, `dashboard.ts`, `drivers/cli.ts`, `engine.ts` and `mcp.ts`. The questions follow these rules:

- Each asks for something that the program does, as a user or a new developer might ask it, and not for the name of a constant. Some words of a question also stand near the answer and some do not, so a search helps with some questions and not with others.
- Larger files have more questions, and every tenth of the material holds at least one answer. The order of the questions is mixed.
- Seven questions need two or more places, two of those in two files. One asks for a count.
- Many answers have a similar number close by, such as the limits for a small, a medium and a large task.
- Four questions have no answer in the five files. The right answer is null, and a question that is left out counts as wrong.

A test works out all 25 numbers again from the text. For the other four it searches the files for the forms that an answer would probably have. A search cannot prove that something is missing, so these four were also checked by reading the places that deal with the subject.

Whoever chose the questions knew the result of the first round, but `read-large` had not been run in any way.

## What you need

- Node.js 20 or newer, git, and this repository with its whole history (`git clone`, without `--depth`)
- Claude Code, signed in: start `claude` in a terminal once and use `/login`
- for the `omnitrix` way, at least one connected account (`omnitrix list` shows them), and the program built with `npm install` and `npm run build`

The runs use your real Claude limit and the real limits of your other accounts. They also use your normal omnitrix data folder, so the jobs appear on your dashboard.

## Start it

See first what it would do. This starts nothing:

```
node bench/compare/compare.mjs plan --tasks read-manual,read-code --ways alone,omnitrix --runs 3
```

The same choice as a real run, with the most that it may use:

```
node bench/compare/compare.mjs run --tasks read-manual,read-code --ways alone,omnitrix --runs 3 --budget 2500000
```

If the program is not found, add `--claude` with the full path of `claude` (on Windows `claude.exe`).

The table is printed at the end and saved as `bench/compare/results/report.md`. `report` writes it again at any time. The folder also keeps what Claude left behind in every run.

You can stop with Ctrl+C. The same command goes on where it stopped, also after the 5-hour limit was reached. A larger `--runs` or `--budget` extends a comparison. For other tasks, ways, models or another seed, choose another folder with `--out`.

A round with the large task, in a folder of its own so that earlier results stay:

```
node bench/compare/compare.mjs plan --tasks read-manual,read-code,read-large --ways alone,omnitrix --runs 3 --out bench/compare/results-round2
node bench/compare/compare.mjs run --tasks read-manual,read-code,read-large --ways alone,omnitrix --runs 3 --budget 3500000 --out bench/compare/results-round2
```

Do not use Claude Code or omnitrix for other work during a run if you also want to compare the figures with your plan usage page.

## What it costs

These are estimates from earlier trials with one run each, and they can be wrong by half. Code tasks were never measured, so their share is a guess.

| Round | Runs | Claude, weighted tokens | Share of a 5-hour window, Claude Pro | Other accounts |
|---|---|---|---|---|
| Small first round, as above | 12 | about 2.3 million | about 12% | about 0.4 million tokens |
| Round with the large task, as above | 18 | about 3.4 million | about 18% | about 1.2 million tokens |
| All tasks and ways once | 21 | about 3.4 million | about 18% | about 0.8 million tokens |
| All tasks and ways, five runs each | 105 | about 17 million | about 89% | about 4 million tokens |

The real rounds used less of Claude: 0.83 million for 12 runs, 3.2 million for 30 and 1.47 million for the 10 runs of the third. The other accounts can need more than estimated: in the second round one ChatGPT Plus plan was used up after about half of the hand-overs.

The share rests on one Pro account: six 5-hour windows between 22 and 24 December 2026 ended at the limit after 18 to 21 million weighted tokens. Anthropic publishes no such figure and can change it. For the other accounts, two earlier Codex jobs with 467,000 tokens together showed as 2% of the 5-hour window of a ChatGPT Plus plan, so the small round would be about 2% and the full one about 17% there.

`--budget` counts weighted Claude tokens, and every run in the folder counts, also those that failed or were broken off. Before each run the script adds what that run will probably use, and stops when the sum is over the budget. A single run can still use more than expected. `--worker-budget` sets the same kind of limit for the other accounts.

## How it counts

- **Tokens** come from the session files that Claude Code writes, those of the subagents included. Each reply counts once, although the files repeat it.
- **Weights:** plain input counts 1, writing to the cache 1.25, reading from it 0.1, and output 5. This follows the usual price differences. It is an assumption, because Anthropic does not publish how the plan limits count.
- **Cold start:** Claude Code's own instructions stay in the cache for some minutes, so a run that starts soon after another is cheaper by chance. The table counts every run as if its cache had been empty. The list of runs shows both figures, and the budget uses the real one.
- **Order:** each round holds every task and way once, in a random order that the seed decides.
- **Same conditions:** every run is a new session in a new folder, without your own instructions, skills, hooks and MCP servers, and without web access. The task text is the same for all ways; only one sentence at the end says how to work. An API key in the environment is not passed on, so that the runs use your plan.

## What the table shows

It gives the median and the lowest and highest figure for every task and way, never the best run alone. The saving is worked out from the medians, and its spread compares the worst run of one way with the best run of the other. "Not clear" means that this spread includes zero.

A second list shows what the weighted tokens of each run consist of (plain input, cache writes, cache reads and output) and how many requests the run took.

Nothing is left out silently:

- A run that failed or took too long stays in the table with score 0.
- A run that was broken off by the usage limit, a missing sign-in, an interruption or a `claude` that did not start says nothing about the way of working. It is run again, but it is listed and its tokens count against the budget.
- Runs without readable figures, and runs in which Claude did not work in the way it was told to, are named under the table.

"Tokens per good result" divides the tokens of all runs by the number of good ones, so a cheap way that often fails looks as expensive as it is.

## When the main promise changes

This rule was written on 25 December 2026, before the first real run. The script applies it. For rounds with `read-large` it was [changed later](#the-rule-for-rounds-with-read-large-changed-on-27-december-2026).

The two reading tasks, `read-manual` and `read-code`, decide, because large reading is where omnitrix should help most. If omnitrix does not save at least 25% of the Claude tokens on them at equal quality, its main promise changes from saving Claude usage to review and privacy.

- The saving compares the sum of the medians of both tasks.
- Quality is equal when the mean score with omnitrix is at most 0.05 lower on each task.
- With five runs or more for each task and way, the result decides.
- With three or four runs it decides only when even the best or the worst case is on the same side of 25%.
- With fewer runs, or if Claude alone uses less than 100,000 weighted tokens on a task, nothing is decided.

The small first round holds both reading tasks, so it can already decide when the result is clear. If it is not, `--runs 5` goes on from there.

### The first round

27 December 2026, three runs each, Claude Code 2.1.358 with Claude Opus 5.6:

| Task | Claude alone, median | With omnitrix, median | Saving (spread) | Score, both ways |
|---|---|---|---|---|
| `read-manual` | 88,000 | 75,000 | 15% (10% to 19%) | 1.00 |
| `read-code` | 105,000 | 76,000 | 27% (-14% to 31%) | 1.00 |

**Not decided:** Claude alone used less than 100,000 weighted tokens on `read-manual`, so by the rule that task was not large.

### The rule for rounds with `read-large`, changed on 27 December 2026

**The rule was changed after the first round, when its results were known, and before the first run of `read-large`.** The old rule could decide nothing as long as `read-manual` stays below 100,000 tokens. The numbers and what they mean are the same: 25%, 0.05, 100,000 tokens, and three or five runs.

- All three reading tasks are candidates. One counts when Claude alone uses at least 100,000 weighted tokens on it.
- `read-large` has to be among those that count. Otherwise nothing is decided.
- The promise holds only if **every** task that counts saves at least 25% at equal quality, each judged by itself with the conditions above. If one of them fails, the promise changes. If one is unclear or lacks runs, nothing is decided.
- A candidate that was too small does not count, but the verdict names it with its figure. A candidate that the round does not hold is named as not run.
- The first complete round with all three tasks counts. A later round in another folder does not replace it.
- Rounds without `read-large` are judged by the old rule, so the first round stays "not decided".

For the tasks that count, this version is not easier to pass. The old rule compared sums, so a large saving on one task could cover a small one on another. Now each task has to reach 25% by itself, and when all three count, with the same number of runs, a pass here would also be a pass under the old rule.

In one way it is more open: a small task no longer blocks the decision. In the first round, the small one was the task with the lower saving, 15%. A `read-code` below 100,000 tokens would also be left out, and it was close to that line with 105,000. That is why the verdict names every task that was left out.

A result covers reading tasks with short factual answers. It says nothing about summaries or about writing code.

### The second round

27 December 2026, five runs each, a development version after 0.11.0, one ChatGPT Plus plan for all jobs. The number of runs was fixed before the start.

| Task | Claude alone, median | With omnitrix, median | Saving (spread) | Score, both ways |
|---|---|---|---|---|
| `read-large` | 210,000 | 178,000 | 15% (-31% to 56%) | 1.00 |
| `read-code` | 92,000 | 83,000 | 10% (-27% to 35%) | 1.00 |
| `read-manual` | 90,000 | 97,000 | -8% (-35% to 25%) | 1.00 |

**The promise changes:** `read-large` is the only task that counts, and it saved less than 25%. The ChatGPT plan reached its limit in the third of five rounds, and all 14 jobs from then on failed. They count, because this happens in real use too.

### The third round

The same day, after two changes in omnitrix that the second round had led to: no more waiting for a local server that is not running, and one job for questions about the same files. Fixed before the start: only `read-large`, five runs each, begun with a new 5-hour window on the ChatGPT plan, and every run counts.

| Task | Claude alone, median | With omnitrix, median | Saving (spread) | Score, both ways |
|---|---|---|---|---|
| `read-large` | 205,000 | 125,000 | 39% (26% to 41%) | 1.00 |

No job failed. By the rule above, this round does not replace the second. It supports a narrower promise: large reading saves Claude usage while your other accounts have room. The round does not separate the effect of the two changes from that of the new window.

### The code tasks

`many-files` and `write-scheduler` ran three times on 27 December 2026, with a change in omnitrix between the rounds. The rules for rounds 2 and 3 were written before each start: every run counts, no runs are added, and the goal is 25% less in the middle.

| Round | Task | Claude alone, median | With omnitrix, median | Saving (spread) | Minutes, alone and with omnitrix |
|---|---|---|---|---|---|
| 1, three runs | 12 files | 185,000 | 133,000 | 28% (5% to 41%) | 2.1 and 4.5 |
| | new module | 129,000 | 108,000 | 16% (-11% to 22%) | 1.9 and 2.8 |
| 2, five runs | 12 files | 176,000 | 144,000 | 18% (-14% to 29%) | 2.1 and 5.0 |
| | new module | 107,000 | 99,000 | 7% (-31% to 36%) | 1.5 and 2.7 |
| 3, five runs | 12 files | 185,000 | 136,000 | 27% (14% to 59%) | 2.2 and 5.1 |
| | new module | 109,000 | 87,000 | 21% (-1% to 40%) | 1.6 and 3.3 |

All 52 results passed all hidden tests. Round 2 missed the goal in both tasks. Round 3 met it for `many-files` and missed it for `write-scheduler`, so there is no general promise for code. [What changed between the rounds](../../docs/benchmarks.md#two-code-tasks)

In both ways, Claude Code refused some commands in these sessions, because nobody was there to approve them. Claude then wrote some of its checks twice.

## What it does not show

- **Other kinds of reading.** `read-large` asks for numbers in source code. A search finds a part of them without reading everything, which helps Claude alone. Summaries or questions about the whole of a text may turn out differently.
- **Text beyond one hand-over.** omnitrix puts at most 400,000 characters of files into one job for an API account. The 370,000 characters of `read-large` fit, and a larger text would have to be split.
- **Long sessions.** Each run is one task in a new session. In real work, everything Claude reads stays in the conversation and is read again with each later step. Handing reading over may save more there than this comparison shows.
- **Other models and plans.** The result holds for the Claude model, the other accounts and the versions that were used.
- **Free choice.** Claude is told how to work. Whether it hands work over by itself is another question.
- **Small differences.** With five runs, a difference below about 15% means little.

The session files are not a documented format. If Claude Code changes them, the script says that figures are missing or too low; it compares them with the total that Claude Code prints itself.
