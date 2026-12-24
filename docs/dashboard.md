# Dashboard and status line

[All pages](README.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/dashboard-4k-dark.png">
  <img alt="The omnitrix dashboard with example data: six accounts, with quota meters where limits are known, one resting after a rate limit and one that needs sign-in, and the latest jobs with their results, including omnitrix's own check of a code job." src="../assets/dashboard-4k-light.png" width="100%">
</picture>

<sub>The dashboard, shown with example data.</sub>

```bash
omnitrix dashboard           # open it
omnitrix dashboard --stop    # stop it
```

The dashboard runs in the background at `127.0.0.1:4590`, an address that only this computer can reach. The command starts it, or finds the one already running, and opens it in your default browser unless a dashboard tab is already open. `--port` uses another port, `--no-open` opens no tab, and `--serve` runs it in the terminal until Ctrl+C.

The page updates by itself when accounts, models, jobs, usage or quota change. If the connection drops or the dashboard restarts, the page reconnects and shows the time of the last update until it is live again. Some embedded browsers, such as the browser pane of the Claude desktop app, do not deliver live updates. When no update arrives within four seconds, the page asks for new figures every few seconds instead.

## Account cards

Each card shows the name, the owner, the use in the last 24 hours and the quota left in each tracked window. It also says whether its figures are the provider's reading, with its age, or omnitrix's own count. A card that has both labels each bar.

- When the numbers of the provider cannot be read again, the card keeps the last ones, shows when they were read, and marks them as possibly out of date.
- An account that the provider stopped with a limit of its own, while every bar still shows room, says so under its bars. The bars count only the limits set in omnitrix.
- While one limit of an account is used up, its other bars turn grey and name the limit that has to reset first. The time is shown when the provider gives one or omnitrix counts the limit itself. So a full bar for one minute does not look ready while the requests of the day are spent.
- Claude's own limit has a card of its own. See [Claude's own limit](quotas.md#claudes-own-limit).

You can put the cards in any order. Drag a card by the handle at its top left, or give the handle focus with the Tab key and use the arrow keys, Home and End. Escape cancels a drag. The order is kept in `dashboard.json` in the data folder of omnitrix, so every browser shows the same order. An account added later appears at the end. The order does not change which account omnitrix picks for a task.

To rename an account from its card, see [Rename an account](accounts.md#rename-an-account).

## Jobs

A running Codex or OpenCode task shows its last five steps, unless it is marked `private` or `secret`. `omnitrix jobs` shows the same in the terminal.

Each job in the list shows the tokens recorded for all its attempts, plus those of the check by a second model. A failed attempt usually counts as zero, because omnitrix records its tokens only when the model answered with nothing. So a job that was retried can have cost more than it shows.

The account card shows "Last 24 h, all requests". That also counts checks, successful `omnitrix test` requests and jobs no longer in the list, so its total is usually larger than the sum of the jobs shown.

A finished, failed or cancelled job has a Remove button. "Remove failed jobs" removes all failed and cancelled jobs among the newest 500 at once. This only hides them from the dashboard: Claude can still read the result, and `omnitrix clean` deletes the record later. The page accepts these requests only with a token that changes each time the dashboard starts, so other web pages cannot remove jobs or rearrange the accounts.

## What the accounts did for you

The dashboard, `pool_status` and `omnitrix usage` report the work of the connected accounts, for example "the connected accounts answered 29 jobs (13 accepted, 9 rejected by Claude) and processed 1.5M tokens". The dashboard shows only the accepted ones.

- A check by a second model is not counted as a job, but its tokens are included.
- Work on a Claude subscription account counts too.
- The dashboard and `pool_status` cover the last 7 days. `omnitrix usage` covers the last 30, or the days given with `--days`, up to 32 for this line.
- The figures are counted from the usage log, not estimated. No saving is put in money, because a Claude subscription is not billed per token.

Under "Done by connected accounts", a bar for each of the 7 days shows how many jobs were answered that day, without the checks. Pointing at a bar shows the date, the number of jobs and any known cost. A job counts on the day of its first answer, and days start at local midnight.

The same place shows Claude's own work, labelled "Claude, omnitrix calls only" and "Claude, all work". These figures are read again at most every 10 minutes while the dashboard runs. [Benchmarks and measurements](benchmarks.md#what-running-omnitrix-costs-claude) explains them.

## When it opens by itself

omnitrix shows the dashboard when Claude sends its first task in a session, unless a page already shows it.

| Where Claude runs | What happens |
|---|---|
| Claude Code in a terminal, and elsewhere | It opens in your default browser |
| Claude desktop app | At the first `pool_status`, omnitrix starts the dashboard and asks Claude to open it in the browser pane of the app |

In the desktop app only Claude can open that pane. omnitrix repeats the request in every `pool_status`, `dispatch` and `get_results` answer until a page shows the dashboard, and then stops asking for the rest of the session. The description of `dispatch` also asks Claude to open the page in the same message as its first dispatch, because a dispatch with `wait` returns without results while no page shows the dashboard.

In the terminal of the desktop app, a command cannot open the browser pane, so `omnitrix dashboard` prints the address. Ask Claude to show the dashboard, or open the address in the pane yourself.

```bash
omnitrix settings --open-dashboard off        # never open it by itself
omnitrix settings --open-dashboard browser    # always use your default browser
```

It is also skipped when `OMNITRIX_NO_BROWSER=1` or `CI` is set. `pool_status` gives the address while the dashboard runs, and says whether a page already shows it, so that Claude does not open a second one.

## Updates and restarts

- Installing an update does not stop a dashboard that is already running. When Claude Code next starts omnitrix, omnitrix replaces a background dashboard of an older version with its own, without opening a tab. Open pages reconnect by themselves. A dashboard of a newer version is left running.
- omnitrix starts a background dashboard again when its process ended without cleaning up, for example after a crash or, on Windows, a restart of the computer. One that you ran with `--serve` is not started again.
- On macOS and Linux a normal shutdown ends the dashboard cleanly, so it stays closed until something opens it again.
- On Windows the dashboard runs outside the process tree of the program that started it, so closing Claude Code does not close it.
- When a newer omnitrix is installed than the one that is running, `pool_status` asks Claude to tell you to restart the app, and the dashboard shows the installed version next to the running one.

## The status line

`omnitrix setup-claude` adds a status line to Claude Code in the terminal. It shows up to four accounts:

```
omnitrix 5/6 ready · codex-main 38% · deepseek 788 left · kimi wait · groq-free 36% +2 │ Claude 5h 34% 7d 12%
```

Each account shows one of these: the share left, the number of requests left, its state (such as `wait` while it rests) or, when no limit is known, its requests in the last 24 hours. An account with a [reserve](quotas.md#keep-part-of-a-limit-for-yourself) also shows it, such as `codex-main 72% (40% reserved)`, or `codex-main held, 35% left (40% reserved)` while no new job starts there. The Claude figures at the end show the share used, and appear when Claude Code provides them, which it does on Pro and Max plans.
