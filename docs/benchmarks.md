# Benchmarks and measurements

[All pages](README.md)

All figures on this page come from one person's accounts and are small samples. They show what the tools report, not how these models compare in general. How much longer a Claude limit lasts with omnitrix has not been measured.

## One recorded run

The recording in the [README](../README.md#see-it-run) replays one real run in Claude Code, with the waiting shown six times faster.

1. Claude splits a request into three tasks.
2. Codex writes the code on its own git branch, and omnitrix runs the tests of the project on it.
3. Gemini reviews a file and then checks the work of Codex.
4. A local Ollama model drafts the changelog.
5. Claude reviews each result before it merges the branch.

The three workers used 137,597 tokens on their own accounts, while Claude read fewer than 3,000 characters of their results. One run proves little, so there are three commands that measure more.

## What the workers did

`omnitrix report` adds up the finished and failed jobs of the last 30 days, or of the days given with `--days`. For each model and type of task it shows how many jobs finished or failed, how many Claude accepted or rejected, the median time and the tokens used.

It also splits the tokens by outcome: accepted work, rejected work, failed jobs, and work not rated yet.

- A finished job counts the tokens of its answer. A failed job counts those that the usage log of the last 32 days holds for its attempts. Most failed attempts report none.
- Failed jobs that were pinned to one account or model with `use` are counted apart. omnitrix ranks no other account for them until the pinned one cannot serve or fails, and never with `strict`.
- The report adds a note when any rate rests on fewer than five rated jobs.
- It reads the job records on your computer. `omnitrix clean` deletes records older than 14 days by default, so after a clean, a longer report covers only the jobs since then and those from the 14 days before it.

In my own use over the 30 days to 23 November 2026:

- Codex on a ChatGPT Plus plan finished 10 code jobs. Claude accepted all 8 of those that it rated. The median time was 1.2 minutes per job.
- Gemini's free models usually answered reviews and drafts within seconds, but Claude accepted only 6 of the 13 Gemini reviews that it rated.

## What running omnitrix costs Claude

`omnitrix overhead` measures how much of Claude's own limit goes into running omnitrix, from the session files that Claude Code keeps on your computer. It counts:

- Claude's calls to the tools of omnitrix
- the output tokens of the replies that made them, thinking included
- the size of the results that Claude read back

It shows them next to the accepted tokens of the workers. The two are not the same cost, since one comes out of the Claude limit and the other out of other accounts, so the command does not convert one into the other.

In my own use over the 30 days to 24 November 2026:

| | |
|---|---|
| Claude's omnitrix tool calls | 127, in 9 sessions |
| Tokens that Claude wrote in those replies | 58,000 |
| Tokens of results that Claude read | about 22,000 |
| Tokens that the workers used on work that Claude accepted | 2.7 million |

It leaves out planning that Claude did before it called omnitrix, and results that it reads again on later turns, which are usually cached.

### All of Claude's work

These figures are much smaller than the share of the Claude plan limit that a day of work uses. The limit also counts everything else Claude does: every step of a session reads the whole conversation again, and subagents and other sessions draw on the same limit.

So the command also counts all requests that Claude Code sent to Claude in the same period, how many of them called omnitrix, the tokens that Claude wrote and read, and the average read per request.

In my own use over the 7 days to 26 November 2026, Claude Code sent Claude 4,342 requests, of which 149 (3%) called omnitrix. Each request read about 293,000 tokens of conversation on average. Most of the limit went into Claude's own work in long sessions, not into omnitrix.

### The reminders

The command also shows how many of Claude's requests only read files or searched, and how much of the conversation they read again. For the [reminder hook](delegating.md#the-reminder-hook) it shows how many reminders it gave, after how many of them Claude called omnitrix within its next five steps, and after how many it edited a file within the same five steps, in total and for each kind of reminder. It counts the reminders from a log that the hook keeps in the data folder of omnitrix, finds what followed them in the session files, and reports only counts.

### Limits of these figures

- The command does not turn them into a share of the plan limit, because the session files do not say how the limit weighs each kind of token.
- The command and the dashboard keep only the totals.
- The file format of Claude Code is not documented. Lines in a form that omnitrix does not know are left out rather than guessed. When it finds omnitrix calls, it also reports how many files it could not read.

## When handing over pays

Three trials on 23 and 24 December 2026 compared Claude doing a task alone with Claude handing it over. All jobs ran on Codex.

The unit is weighted tokens: input, plus 1.25 times cache writes, 0.1 times cache reads and 5 times output. That is an assumption about cost, not a published rule for the plan limit. The figures for the review and the draft are adjusted to a conversation of 60,000 tokens and partly estimated. For the reading task, the first two figures are as measured. A script called omnitrix there, so the cost of loading its tools and skill is not in them; the last figure adds it.

| Task | Claude alone | Handed over | Handed over, first use in a session |
|---|---|---|---|
| Review of about 15,000 characters of code, with 2 copies | 61,500 | 69,700 (13% more) | about 81,000 (about 33% more) |
| First draft of a test file for about 90 lines of code | 32,800 | 23,200 (29% less) | about 41,000 (about 24% more) |
| Reference of 58 functions from 6 files (1,933 lines), written to a file | 218,305 | 146,648 (33% less) | about 164,000 (about 25% less) |

What this suggests:

- One small task alone in a session does not save any of Claude's limit. In these trials the first use cost about 17,500 weighted tokens, because Claude had to load the tools and the skill.
- The tool descriptions and the skill have been shortened since, and a plain hand-over no longer needs the skill. I estimate the first use at about 10,500 weighted tokens now, and about 3,000 when Claude loads the tools in the same message as another step. No trial has measured this yet. The estimate counts the characters of the texts and uses 3 characters per token, the ratio in my own session files.
- Large reading should save even as the first use, because the files stay out of Claude's conversation. Both references named all 58 functions. In the one that was handed over, Claude checked 15 entries against the source and found no error, but its sentences were long.
- Several drafts in one session can save some.
- A review buys quality rather than limit. Claude has to read the source again to check the findings. In this trial the two copies found ten different points in two files. Nine held up, and each copy missed two that the other one had.
- Every request reads the conversation again, so handing over in one call matters more than the size of the answer.

Limits: one run each, by one person, with different files for each way. Differences below about 15% mean nothing here. In the reading task, a fault in the script of the trial made Claude send three jobs twice, and this is part of its figure.

## Two reading tasks, repeated

On 27 December 2026 Claude Code 2.1.358 with Opus 5.6 did two reading tasks three times alone and three times with omnitrix 0.10.0, in a random order and each time in a new session. One was a manual of 107,000 characters, the other 12 source files with 132,000 characters. Each had 20 questions with a number as the answer, and all 12 runs answered all 20 correctly. The unit is the same as above, here with the tools and the skill of omnitrix, and as if nothing had been in the cache.

| Task | Claude alone, median (lowest to highest) | With omnitrix | Less | Time |
|---|---|---|---|---|
| Manual | 88,000 (85,000 to 91,000) | 75,000 (73,000 to 77,000) | 15% | 0.3 and 1.6 minutes |
| Source files | 105,000 (81,000 to 109,000) | 76,000 (75,000 to 92,000) | 27% | 0.5 and 1.7 minutes |

The figure for the source files is not certain: the worst run with omnitrix used more than the best run without it. The other accounts used 118,000 and 52,000 tokens. Both tasks were small enough for Claude to read at once. Three runs by one person on one computer do not say how much longer your limit lasts.

### A larger task, and what happens when the other account runs out

Later that day the same two tasks ran five times each way, together with a larger one: five source files with 370,000 characters and 29 questions. omnitrix was a development version after 0.11.0. One ChatGPT Plus account did all the work that was handed over. All 30 runs answered everything correctly.

| Task | Claude alone, median (lowest to highest) | With omnitrix | Difference | Time |
|---|---|---|---|---|
| Large source files | 210,000 (167,000 to 245,000) | 178,000 (107,000 to 218,000) | 15% less | 0.8 and 6.3 minutes |
| Source files | 92,000 (89,000 to 120,000) | 83,000 (78,000 to 113,000) | 10% less | 0.5 and 2.3 minutes |
| Manual | 90,000 (85,000 to 94,000) | 97,000 (70,000 to 115,000) | 8% more | 0.3 and 1.8 minutes |

None of these three differences is certain. Halfway through, the ChatGPT plan reached its own 5-hour limit. Every job after that failed, and Claude did the work itself.

The round showed two faults. A job waited five minutes for a local server that was not running, which is fixed. Claude also split questions about the same files over several jobs, so each worker read them all again. The instructions now ask for one job.

With both changes, and with a new 5-hour window on the ChatGPT plan, the large task ran again, five times each way:

| Task | Claude alone, median (lowest to highest) | With omnitrix | Difference | Time |
|---|---|---|---|---|
| Large source files | 205,000 (179,000 to 209,000) | 125,000 (122,000 to 131,000) | 39% less | 0.8 and 2.8 minutes |

All ten runs were correct and no job failed. The worst run with omnitrix used 26% less than the best run without it. The five hand-overs used about a third of the 5-hour window of the ChatGPT plan. So the saving on large reading depends on room in your other accounts, and it costs time.

### Two code tasks

On 27 December 2026 the same comparison ran with two code tasks: changing 12 similar modules from callbacks to promises (`many-files`), and writing one module from a specification (`write-scheduler`). Hidden tests scored every result. All 52 results passed all of them, and no job failed.

| Round | Task | Claude alone, median | With omnitrix, median | Saving (spread) | Minutes, alone and with omnitrix |
|---|---|---|---|---|---|
| 1, three runs | 12 files | 185,000 | 133,000 | 28% (5% to 41%) | 2.1 and 4.5 |
| | new module | 129,000 | 108,000 | 16% (-11% to 22%) | 1.9 and 2.8 |
| 2, five runs | 12 files | 176,000 | 144,000 | 18% (-14% to 29%) | 2.1 and 5.0 |
| | new module | 107,000 | 99,000 | 7% (-31% to 36%) | 1.5 and 2.7 |
| 3, five runs | 12 files | 185,000 | 136,000 | 27% (14% to 59%) | 2.2 and 5.1 |
| | new module | 109,000 | 87,000 | 21% (-1% to 40%) | 1.6 and 3.3 |

A spread that goes below zero means that the direction is not certain. omnitrix took 1.5 to 2.3 times as long.

Each round led to a change in omnitrix before the next one:

- After round 1: Claude had opened every finished change by itself, so a result now brings the change along. For the new module, Claude did not open the code again. For the 12 files, a third of them did not fit.
- After round 2: Claude had written its own check of every change, so the instructions now ask the worker for that check. The room for changes grew as well. In round 3, Claude wrote no check in four of five runs with the new module. With the 12 files it still did in four of five.

The goal of 25% was met for the 12 files in rounds 1 and 3, and never for the new module. Both changes of round 3 were measured together, so the figures do not say how much each one adds.

### Repeat the comparison with your own accounts

Three trials with one run each cannot show how much omnitrix saves. The repository therefore holds a script that gives Claude Code seven fixed tasks in three ways: alone, with its own subagents, and with omnitrix. Answers are compared with a key and code runs against hidden tests, so no model judges the result. The script stops at a budget that you set, goes on after an interruption, and shows every run with the spread, failed ones included.

By the rule written before it, the second round did not reach the goal of 25% less, and the third does not replace that result. [The rounds and the rule, how to start it and what it costs](../bench/compare/README.md)

## The benchmark

Reports and ratings depend on the tasks that one person happened to send. `omnitrix bench` runs the same 20 tasks on each route or account that you name, so results can be compared between models and between releases.

```bash
omnitrix bench --preview              # show which model would get each task, run nothing
omnitrix bench --route cheap deep
omnitrix bench --use gemini-main      # run every task on that account alone
```

A program scores every result, never a model:

| Tasks | Passes when |
|---|---|
| 8 code tasks, each with a test that fails at first | the worker changed only the file it was given, and the test that omnitrix runs on its branch passes and reports its assertions |
| 6 reviews of a file with one planted bug each | the JSON answer names the function that holds the bug, with a line and a description |
| 6 drafts with rules that a program can check, such as a word limit or a required heading | the draft meets every rule |

Before you run it:

- It uses the quota of the accounts that take the tasks.
- As with the `test` option of a code task, omnitrix runs the code of the workers on your computer without a sandbox.
- The content of the tasks is public, so they may also go to providers that train on prompts.
- Each route or account gets its own copy of a sample repository in your temporary folder. The file to review is sent inside the prompt under its name in the sample, so a review sends no local path.

The command prints the number of tasks passed of each kind, the median time from the start of the first attempt of a task to the end of its last, and the tokens that the providers reported. It saves the run in `~/.omnitrix/bench` together with the omnitrix and Node.js versions. It does not rate the jobs, so a benchmark does not change the acceptance record that the router uses. Its requests do count towards quota and typical answer times.

A task that no account on its route can take, such as a code task for an account without a coding tool, is reported as skipped and left out of the count. When the only accounts that could take a task are resting, the task waits if one of them is back within two minutes, for up to five minutes in all. Otherwise it counts as an error, since the outage says nothing about whether the account could take the task.

### First runs

These ran on 3 December 2026 with omnitrix 0.8.28 on Windows, on one ChatGPT Plus plan through Codex and one free Gemini API key. They are single runs.

| Route or account | Passed | Code | Reviews | Drafts | Median time | Tokens |
|---|---|---|---|---|---|---|
| `deep` | 18/20 | 8/8 | 6/6 | 4/6 | 17.5 s | 1,069,414 |
| `cheap` | 19/20 | 8/8 | 6/6 | 5/6 | 35.8 s | 1,238,687 |
| `--use gemini-main` | 11/12 | not run | 6/6 | 5/6 | 8.4 s | 3,598 |

- Codex (`gpt-6.2-sol`) took every code task on both routes. On `deep`, Gemini's Flash models took the 6 reviews and 2 of the drafts. On `cheap`, Codex took the reviews and 1 draft, and Gemini took the other 5 drafts.
- In the `deep` row, one summary had 42 words where the task allowed 40, and one draft ended with an error because Gemini's free tier was overloaded.
- The failed draft in the `cheap` row was correct. It said "renaming", which the check in 0.8.28 did not accept. Version 0.8.29 fixes the check.
- The Gemini account has no coding tool on this computer, so its code tasks were skipped. Its one missing draft also ended with the overload error.
- Most tokens in the first two rows are Codex reading the sample repository for the code tasks.

## Tested with real accounts

Version 0.2.0 was checked in real use on Windows with three kinds of account: a ChatGPT Plus plan through Codex, a free Gemini API key, and Ollama with two small local models. On a sample project, omnitrix ran:

- code jobs on Codex in their own worktrees, with its own test run
- reviews on Gemini
- a retry that went to another model with the reason attached
- a cancelled code job that freed its slot
- a secret task and a picture-reading task that stayed on the local models
- a check by a second model that reported itself unavailable when no account was strong enough

The live dashboard, quota readings, `omnitrix clean` and the other commands that existed in 0.2.0 were used on the same accounts. The same three were checked again in November 2026 with `omnitrix test --all`, and `omnitrix providers` marks them as tested with a real account. OpenCode was also used in real code jobs in November 2026.

Commands added since then, such as `rebase`, `lockcheck`, `report` and `mcp-config`, are covered by the automated tests, and a code task through `rebase` was also checked by hand on a sample project. Other providers and agent CLIs are covered by the automated tests only.
