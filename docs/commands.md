# Commands and settings

[All pages](README.md)

Run `omnitrix <command> --help` for every option of a command. With the plugin and without the npm installation, put `npx` in front, and [run it in your home folder](installation.md).

## All commands

```
omnitrix init                   list what can be connected on this computer (--apply connects it, --existing-signin uses the sign-in of your own Codex, --setup-claude also connects Claude Code, --no-open skips the dashboard)
omnitrix providers              list the providers you can connect (--free for free ones)
omnitrix add <provider>         connect an account (--label, --owner, --id, --key-env, --base-url, --model, --concurrency, limits)
omnitrix login <id>             sign in a CLI account in its own profile (--existing-signin uses the sign-in that your own Codex already has)
omnitrix list                   show accounts, usage and remaining quota (also "status"; --json for machine-readable output)
omnitrix test <id>              send a small request to check an account (--model picks one); a model that gives an empty answer, or that the provider has retired, counts as failed and the next model is tried, unless --model names one
omnitrix test --all             check every enabled account in turn; exits with 1 when any fails, so it suits a weekly scheduled check
omnitrix rename <id> <name>     give an account the name shown everywhere, such as "🚀 Fast Gemini"
omnitrix set <id>               change limits, --reserve, label, owner, key, base URL, priority, concurrency, --effort, --trains-on-data, --free-only or --advisor
omnitrix enable|disable <id>    enable or disable an account
omnitrix remove <id>            remove an account (--purge also deletes its login)
omnitrix models <id>            show model scores and rated jobs (--refresh queries the provider again)
omnitrix model <id> <model>     set scores or prices, or --add or --remove a model
omnitrix route <prompt>         show which model would receive a task (--type, --privacy, --fast, --route)
omnitrix run <prompt>           run one task and print the answer (--type, --privacy, --use, --strict, --repo, --effort, --fast, --route, --quiet)
omnitrix routes                 list the named routes; "routes add <name>" and "routes remove <name>" manage your own
omnitrix settings               set the mode, private protection, pins, bans, the job time limit, the preview length, --open-dashboard, --auto-effort and --codex-tools
omnitrix dashboard              open the live dashboard on 127.0.0.1:4590, which runs in the background (--stop, --port, --no-open, --serve)
omnitrix setup-claude           register with Claude Code, add the reminder hook and install the delegation skill (--scope user|project|local, --no-statusline, --no-hook, --no-skill, --dry-run); --remove takes all of it out again
omnitrix mcp-config             print the MCP server entry for other apps, such as Cursor or VS Code
omnitrix team                   join, review or leave a team file, and show your spending (join --as, --yes; leave; status)
omnitrix usage                  requests, tokens and cost for the last 30 days (--by person|account|model|day, --days, --team)
omnitrix report                 what the workers did: jobs, how many Claude accepted, median time and tokens per model and task type (--days, --json)
omnitrix rebase <job>           replay a finished code job onto the current HEAD and check it again (--json)
omnitrix jobs                   the jobs that run or wait now, with the last steps of a Codex or OpenCode worker
omnitrix rate <job> yes|no [note]  accept or reject a finished job, as rate_result does; Claude can chain it after the test that decides
omnitrix apply <jobs...>        stage the changes of finished code jobs in your checkout, all of them or none, without a commit (--dry-run, --json)
omnitrix lockcheck [files]      show which packages a regenerated lockfile added, changed or removed (--base, --repo, --json)
omnitrix git-settings [folder]  list the git settings of a repository that omnitrix does not use because they changed while a job ran (--allow)
omnitrix overhead               Claude's own tokens spent on omnitrix tool calls, from Claude Code's session files, next to the workers' accepted tokens and all of Claude's work (--days, --json)
omnitrix handover               when Claude's limit is used up, open Codex, Qwen, or a Gemini account marked as not training on prompts, in this terminal on a brief of the current Claude Code session (--print, --use, --session)
omnitrix bench                  run 20 fixed tasks on routes or accounts and score each result by code; uses quota (--route, --use, --only, --list, --preview, --wait)
omnitrix clean                  delete finished jobs and worktrees older than 14 days (--days, --dry-run, --branches)
omnitrix doctor                 check the setup, including whether an account is stopped by a sign-in problem or resting, and whether its key is there; it does not check disabled accounts, sends nothing, and exits with 1 when any check fails
omnitrix mcp                    run the MCP server (Claude Code starts this itself)
omnitrix statusline             print the status line (Claude Code runs this itself)
```

`omnitrix set <id> --reserve 40` keeps 40% of each limit of the account for your own use: with less than that left, omnitrix starts no new job there. `--no-reserve` removes it. See [Keep part of a limit for yourself](quotas.md#keep-part-of-a-limit-for-yourself).

`omnitrix run` takes no `check`, `test`, `files` or `size`. Claude sets those through `dispatch`. A task with `--repo` that is not of type `code` needs an agent program, such as Codex, because other accounts cannot open the repository.

## Settings

`omnitrix settings` without an option prints the current settings.

| Option | Effect |
|---|---|
| `--mode balanced`, `saver` or `quality` | How models are ranked. See [Routing](routing.md#mode-and-pins) |
| `--pin code=codex-main`, `--unpin code` | Try an account first for one type of task |
| `--ban <provider>`, `--unban <provider>` | Never send tasks to a provider |
| `--protect-private on` or `off` | Keep private tasks away from providers that may train on prompts. See [Privacy](privacy-and-security.md) |
| `--timeout <seconds>` | The time limit for each attempt of a job, 900 unless changed |
| `--preview-chars <n>` | The length of a preview, 1,500 unless changed, at least 100 |
| `--open-dashboard on`, `off` or `browser` | See [Dashboard](dashboard.md#when-it-opens-by-itself) |
| `--api-code-agent opencode` or `off` | Whether API accounts may take code tasks. See [Code jobs](code-jobs.md#who-can-take-a-code-task) |
| `--auto-effort on` or `off` | See [Reasoning effort](models.md#reasoning-effort) |
| `--codex-tools lean` or `all` | See [What a Codex request costs](models.md#what-a-codex-request-costs) |

## Environment variables

| Variable | Effect |
|---|---|
| `OMNITRIX_HOME` | Keeps the data of omnitrix in another folder than `~/.omnitrix` |
| `OMNITRIX_NUDGE=off` | Turns the [reminder hook](delegating.md#the-reminder-hook) off |
| `OMNITRIX_NO_BROWSER=1` | Never opens the dashboard in a browser |
| `OMNITRIX_CLI_START_SEC` | How long Codex may take to report that it started, 120 seconds unless changed |

## Cleaning up

`omnitrix clean` deletes finished jobs and worktrees older than 14 days. `--days` changes the age. `--dry-run` shows what would be deleted and changes nothing.

It leaves alone any job that is still queued or running, and a finished job whose test or check by a second model is still running in a live omnitrix process, whatever `--days` says.

It also removes temp files that an interrupted save left in the omnitrix folder, once they are older than the cutoff and at least ten minutes old. omnitrix flushes each record to disk before it replaces the old one, so a power cut leaves either the old record or the new one.

### Worktrees with your own work in them

`clean` keeps an old worktree in which you have worked, together with its job record and branch, and names it with the reason:

- a change that is not committed
- a file that neither the worker nor the test of the job left there, also in the folder of a submodule
- a commit that is on no branch

When the job record does not say what the test left, the output of the test counts as such a file too. This happens after an interrupted test, or one that a version before 0.8.46 ran. Look into the worktree and delete it yourself if nothing in it is yours.

Do not put files of your own into a worktree while the test of the job is running. omnitrix cannot tell them from the output of the test, and `omnitrix clean` and `omnitrix rebase` remove them with it.

A worktree that cannot be deleted, as on Windows while a terminal is open in it, also stays with its job and is named. The other jobs are still cleaned.

### Branches

`omnitrix clean --branches` also deletes git branches of old jobs:

- The branch of a job that was rejected, failed or cancelled goes, unless it holds a commit that omnitrix did not make and that no other branch or tag has, such as your repair of rejected work.
- The branch of any other old job goes once its work is in the current branch of the repository.

A branch with work that has not been merged is kept together with its job record, so that a later `clean --branches` can still remove it. Work taken by copying files, or with `omnitrix apply`, does not count as merged. The command names each unmerged branch that it keeps, under its repository. Delete one with `git branch -D <name>` once you no longer need it.

Only branches that omnitrix created for its jobs are deleted. A branch stays when git refuses to delete it, or when its repository is missing or on a network path.
