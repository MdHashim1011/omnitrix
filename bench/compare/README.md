# Does omnitrix save Claude usage? A comparison you can repeat

This script gives Claude Code the same six tasks in three ways and measures what each way uses of the Claude limit:

- `alone`: Claude does all the work itself
- `subagents`: Claude hands the main part to its own subagents
- `omnitrix`: Claude hands the main part to your other accounts with omnitrix

**No real run has been made yet.** The script was tested with stand-ins for Claude and for the other accounts, which show that it counts correctly. They say nothing about whether omnitrix saves anything.

## The tasks

| Task | What Claude gets | What decides the score |
|---|---|---|
| `read-manual` | the 107,000 character manual of omnitrix 0.8.44 and 20 questions | a key with 20 numbers |
| `read-code` | 12 source files of the same release, 132,000 characters, and 20 questions | a key with 20 numbers |
| `write-scheduler` | a specification of one page | 26 tests that Claude does not see |
| `many-files` | 12 modules that all need the same kind of change, with small differences | 36 tests that compare each function with the original |
| `review-seats` | two source files with six planted faults | how many of the six are among the first ten findings |
| `review-verify` | two other files with six planted faults | the same |

No model judges anything. The texts come from this repository at one fixed commit, so they never change. Every answer in the key stands next to the passage that proves it, in [tasks/questions.mjs](tasks/questions.mjs), and the planted faults are in [tasks/faults.mjs](tasks/faults.mjs).

A finding in a review that matches no planted fault is counted but does not lower the score, because it may be a real fault.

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

Do not use Claude Code or omnitrix for other work during a run if you also want to compare the figures with your plan usage page.

## What it costs

These are estimates from earlier trials with one run each, and they can be wrong by half. Code tasks were never measured, so their share is a guess.

| Round | Runs | Claude, weighted tokens | Share of a 5-hour window, Claude Pro | Other accounts |
|---|---|---|---|---|
| Small first round, as above | 12 | about 2.3 million | about 12% | about 0.4 million tokens |
| All tasks and ways once | 18 | about 2.8 million | about 14% | about 0.6 million tokens |
| All tasks and ways, five runs each | 90 | about 14 million | about 72% | about 2.8 million tokens |

The share rests on one Pro account: six 5-hour windows between 22 and 24 December 2026 ended at the limit after 18 to 21 million weighted tokens. Anthropic publishes no such figure and can change it. For the other accounts, two earlier Codex jobs with 467,000 tokens together showed as 2% of the 5-hour window of a ChatGPT Plus plan, so the small round would be about 2% and the full one about 12% there.

`--budget` counts weighted Claude tokens, and every run in the folder counts, also those that failed or were broken off. Before each run the script adds what that run will probably use, and stops when the sum is over the budget. A single run can still use more than expected. `--worker-budget` sets the same kind of limit for the other accounts.

## How it counts

- **Tokens** come from the session files that Claude Code writes, those of the subagents included. Each reply counts once, although the files repeat it.
- **Weights:** plain input counts 1, writing to the cache 1.25, reading from it 0.1, and output 5. This follows the usual price differences. It is an assumption, because Anthropic does not publish how the plan limits count.
- **Cold start:** Claude Code's own instructions stay in the cache for some minutes, so a run that starts soon after another is cheaper by chance. The table counts every run as if its cache had been empty. The list of runs shows both figures, and the budget uses the real one.
- **Order:** each round holds every task and way once, in a random order that the seed decides.
- **Same conditions:** every run is a new session in a new folder, without your own instructions, skills, hooks and MCP servers, and without web access. The task text is the same for all ways; only one sentence at the end says how to work. An API key in the environment is not passed on, so that the runs use your plan.

## What the table shows

It gives the median and the lowest and highest figure for every task and way, never the best run alone. The saving is worked out from the medians, and its spread compares the worst run of one way with the best run of the other. "Not clear" means that this spread includes zero.

Nothing is left out silently:

- A run that failed or took too long stays in the table with score 0.
- A run that was broken off by the usage limit, a missing sign-in, an interruption or a `claude` that did not start says nothing about the way of working. It is run again, but it is listed and its tokens count against the budget.
- Runs without readable figures, and runs in which Claude did not work in the way it was told to, are named under the table.

"Tokens per good result" divides the tokens of all runs by the number of good ones, so a cheap way that often fails looks as expensive as it is.

## When the main promise changes

This rule was written on 25 December 2026, before the first real run. The script applies it.

The two reading tasks decide, because large reading is where omnitrix should help most. If omnitrix does not save at least 25% of the Claude tokens on them at equal quality, its main promise changes from saving Claude usage to review and privacy.

- The saving compares the sum of the medians of both tasks.
- Quality is equal when the mean score with omnitrix is at most 0.05 lower on each task.
- With five runs or more for each task and way, the result decides.
- With three or four runs it decides only when even the best or the worst case is on the same side of 25%.
- With fewer runs, or if Claude alone uses less than 100,000 weighted tokens on a task, nothing is decided.

The small first round holds both reading tasks, so it can already decide when the result is clear. If it is not, `--runs 5` goes on from there.

## What it does not show

- **Long sessions.** Each run is one task in a new session. In real work, everything Claude reads stays in the conversation and is read again with each later step. Handing reading over may save more there than this comparison shows.
- **Other models and plans.** The result holds for the Claude model, the other accounts and the versions that were used.
- **Free choice.** Claude is told how to work. Whether it hands work over by itself is another question.
- **Small differences.** With five runs, a difference below about 15% means little.

The session files are not a documented format. If Claude Code changes them, the script says that figures are missing or too low; it compares them with the total that Claude Code prints itself.
