# Handing work over

[All pages](README.md)

Claude plans the work, sends tasks to your other accounts and checks what comes back. You ask in your own words, for example: "Use omnitrix to review src/cart.js".

## When Claude hands work over

Claude receives the omnitrix tools together with short instructions. They ask Claude to hand over a step, without being asked, when it means:

- reading or summarizing more than about 5 files or 500 lines that Claude will not edit itself
- reading a log longer than about 200 lines
- writing a first draft longer than about 100 lines
- making the same change in many files
- getting a review or a second opinion

Claude keeps small changes that take three requests or fewer, work that needs the context of the conversation, the plan and the final review.

In small trials, one small task alone in a session cost Claude more when it was handed over. See [When handing over pays](benchmarks.md#when-handing-over-pays).

Claude Code keeps only the first 4,096 characters of the instructions of a server, so they are shorter than that. They cover a plain hand-over, such as reading, a draft or a review. The details are in the [skill](#the-delegation-skill).

## Plugin commands

The [plugin](installation.md#install-as-a-claude-code-plugin) adds four commands that you can type in Claude Code:

| Command | What Claude does |
|---|---|
| `/omnitrix:delegate <work>` | Splits the work into tasks, sends them to your other accounts, checks every result and merges what it accepts |
| `/omnitrix:review [files or range]` | Has up to three different models review the code independently, checks each finding against the code and reports the ones that hold up, noting which reviewers found them |
| `/omnitrix:second-opinion [question]` | Asks another model to find what is wrong with an answer or plan, by default Claude's last one, and reports where it agrees and disagrees |
| `/omnitrix:pool` | Shows each account's state, remaining quota and reset times |

Without the plugin, you can ask Claude for the same things in your own words.

## The delegation skill

The plugin brings the skill as `/omnitrix:delegation`. `omnitrix setup-claude` installs the same skill as `omnitrix-delegation`.

Claude loads it by itself when a task changes files, needs an option such as `check` or `to_file`, or went wrong, and when its own usage is high. A plain hand-over does not need it. Until then, only its short description is in context.

The skill covers:

- when to delegate and when not to
- a lean mode for when Claude's 5-hour or weekly limit is above about 70% used
- the privacy levels
- how to check and rate results
- what to do when a task cannot run

Three more files are read only when Claude needs them. One says which options fit which situation, and one what to do with code jobs, failures and the pool. The third holds task templates for summaries, log triage, tests, repeated changes, reviews, second opinions, structured data, web research and first drafts. A test checks the tools, task fields, types and routes that the skill names against the definitions in omnitrix, and checks that `dispatch` accepts every template.

## The reminder hook

A hook is a small script that Claude Code runs at a certain moment. This one runs after Claude's own tool calls and speaks when handing work over would have paid off. The plugin and `omnitrix setup-claude` both add it.

### Why it exists

Instructions and skills are read at the start of a session. In my own use they were not enough. On 3 December 2026, 6% of Claude's requests in a day called omnitrix, while 28% of its requests over the previous 7 days only read files or searched. In 45 days of my own use to 22 December 2026, Claude started 258 subagents and sent 73 dispatches.

Each step that Claude takes reads the whole conversation again. Ten steps of opening files in a session of 150,000 tokens read 1.5 million tokens, far more than the files themselves.

### When it speaks

It adds one line to Claude's context, which names the cost and suggests sending the rest to omnitrix:

- after six steps in a row that only looked at the project, in a conversation of more than 30,000 tokens or of unknown size
- after a single result of more than 500 lines of files, read with the Read tool or with a shell command that only reads
- after a single result of more than 200 lines from a search or another shell command, such as a test run
- after Claude starts a subagent of its own, because a subagent spends the same Claude limit. Subagents that need the conversation, Claude Code itself or web pages are left out

A step that only looks is a read, a search, or a shell command such as `cat`, `grep`, `sed -n` or `git log`. A shell command counts only when every part of it is a known reading program without an option that writes, so a test run or a build never counts. Any other step, such as editing a file, running another command or calling omnitrix, starts the count again.

After a run of reading steps, the line names up to three of the last files or folders that Claude gave to its Read, Grep and Glob tools, ready to pass on. It also tells Claude to carry on when it is reading them in order to edit them. In the first week of reminders, about half of such runs ended in an edit of a file that had just been read.

### When it stays silent

- It never blocks a tool.
- It adds at most one line in each fixed 10-minute block of clock time in a session.
- After two lines in a row that Claude passed over, it gives up until Claude uses omnitrix again.
- It says nothing inside subagents, or when omnitrix has no enabled account.
- `OMNITRIX_NUDGE=off` turns it off. `omnitrix setup-claude --no-hook` does not install it.

For an npm installation, the hook is written to Claude Code's settings with Node.js and the script as separate words, so that no shell has to parse the paths. [`omnitrix overhead`](benchmarks.md#what-running-omnitrix-costs-claude) shows whether the reminders have any effect.

## Handing over subagents (experimental)

Claude often starts subagents of its own, and they spend the same Claude limit. The plugin can offer such work to your other accounts at the moment it starts. This is off until you turn it on, because so far I have tested it only with a simulated Claude, not in a real session of the Claude app.

Type this in Claude Code:

| Command | Effect |
|---|---|
| `/omnitrix-subagents ask` | omnitrix asks you before it sends anything |
| `/omnitrix-subagents automatic` | It sends suitable work without asking, in every project |
| `/omnitrix-subagents off` | Claude uses its own subagents again |
| `/omnitrix-subagents` | Shows the current setting |

It needs the [plugin](installation.md#install-as-a-claude-code-plugin) and a Claude Code that can load modules of a plugin: 2.1.287 in a terminal, 2.1.286 in the desktop app, 2.1.299 in VS Code. Older versions ignore it. `omnitrix setup-claude` does not install it.

### The question

The question names the task, the files that would leave your computer, every company that could get them and how much of your Claude limit is left, when Claude Code knows it.

| Answer | Effect |
|---|---|
| Yes, in this session | Similar work goes to these companies until the session ends |
| No, not in this session | Claude does it |
| Always in this project | You are not asked again in this folder, unless the work could go to a company that you have not agreed to |
| Never ask again | The same as `/omnitrix-subagents off` |

You get one question in a session. After a no there is one more when 85% of your 5-hour or weekly limit is used. Closing the question counts as no.

### What happens to the work

Claude is told that the job has started and goes on working. The answer reaches Claude as a message, marked as the work of another model, and Claude is asked to check and rate it. A line above the prompt shows what is running.

If you stop Claude or clear the conversation, the running jobs are cancelled, because their answers could no longer reach Claude. An answer that is not ready when you close the session does not reach Claude either. If a job fails, Claude is asked to start its own subagent, and the rest of the session is left to Claude.

### What is sent

The prompt has to name the files, at most 20, all of them inside the project. The worker gets the prompt and those files, nothing else. Two kinds of subagent count:

- a general or Explore subagent whose prompt asks for reading or a review, and for no edit, command or web page
- an agent from the `.claude/agents` folder of your project whose `tools` are only Read, Grep and Glob. The worker gets its instructions too

Work stays with Claude when the prompt

- asks for a search through the project
- refers to your conversation
- names anything outside the project, such as `~/.bashrc`, `/etc/hosts`, `C:/other/notes.md`, `../shop` or `$HOME`, or a link in the project that leads out of it
- names a file or folder that omnitrix does not find, or only something that looks like a file, such as `cart.total`
- speaks of passwords, keys, secrets or confidential work

It also stays with Claude when one of the files holds a key of a known form or is marked as confidential, or when the files are longer than 350,000 characters together.

Every task is sent as `private`, so it does not go to a provider that may train on prompts, unless you turned that protection off. The question says so if you did. An agent program such as Codex runs on your computer and can open other files there.

omnitrix cannot tell that a text is confidential when nothing in it says so. In a project with such work, answer no or leave this off.

### When it stays silent

It does nothing in `claude -p`, in programs that run Claude Code, without omnitrix, and when no other account is ready. If anything goes wrong before the work is sent, the subagent of Claude starts as usual. While it is on, the [reminder hook](#the-reminder-hook) does not mention subagents.

## The tools that Claude gets

| Tool | What it does |
|---|---|
| `pool_status` | Lists every account with its state, its owner, its first six models with the number of the others, its remaining quota where it is known, and the named routes |
| `route_preview` | Shows which account would receive each of up to 30 tasks, and why, without running anything. It also names every company that the task could go to |
| `dispatch` | Sends up to 30 tasks at once and runs independent tasks in parallel |
| `get_results` | Waits for up to 50 jobs and returns their results |
| `read_output` | Reads a full result in pages of 12,000 characters by default and at most 40,000 |
| `rate_result` | Accepts or rejects a result so that the router can learn from it, and can send a rejected task to another model |
| `cancel_job` | Cancels a job, its pending check or its running test |
| `list_jobs` | Lists the 20 most recent jobs, at most 100 |

`list_jobs` also lists jobs that other omnitrix processes started, and `cancel_job` can cancel them. `pool_status`, `dispatch` and `get_results` declare output schemas, and their structured data contains the main figures that their text shows.

## Waiting for results

With `wait` set to `true`, `dispatch` returns the results in the same call. It returns the job ids at once instead when there are more than 50 jobs or when the dashboard is still to be opened.

How long `dispatch` with `wait` and `get_results` wait:

| Where | Wait |
|---|---|
| Claude Code | until the jobs end, for up to 25 minutes |
| Claude Code with its background turned off | at most 110 seconds |
| Other clients | 45 seconds by default. `get_results` can ask for up to 110 |

- In its main conversation, Claude Code moves a call to the background after two minutes, so Claude can go on working. In a subagent and, by default, in `claude -p`, the call holds Claude until it ends.
- The background is off with `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` or `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`.
- A shorter `timeout` for omnitrix in the MCP configuration of Claude Code ends such a call early, so leave it out.
- When `MCP_TOOL_TIMEOUT` or `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` is set, a call in Claude Code ends 10 seconds before that limit.
- A dispatch returns earlier when other jobs have finished and the rest have only waited for resting accounts for two minutes. The rest come back as pending and go on running.
- Stopping the call does not stop its jobs. `cancel_job` does.

A job that still runs shows under `progress` for how long, and when its worker last printed something, to within half a minute.

`rate_result` with `retry` and `wait` set to `true` returns the new result in the same call.

## How long a result is

- `get_results` returns the shortest results whole, up to 30,000 characters in one answer, and longer ones as a preview. `full` asks for all of them.
- A preview has at most 1,500 characters, to keep Claude's token use low. `omnitrix settings --preview-chars` changes this, to no less than 100.
- For a review or a reading task, omnitrix compares the quotes in the answer with the files ([details](#quotes-that-omnitrix-checks)). It adds the source lines around the places that have no confirmed quote, up to 4,000 characters, with wrong quotes first. So Claude need not open the files for them. It does this only when the task gave those files and they have not changed since, and never for `secret` tasks.
- A finished code job brings the change that omnitrix checked under `diff`, with two lines around each edit, so Claude need not open the branch for it. One answer holds up to 38,000 characters of changes, whole files only, and names what it leaves out, such as a large, binary, generated or lock file. When there are many of those, it names some and counts the rest. A deleted file is only named, and a `secret` task or one that stays on this computer brings no `diff`.
- Full outputs stay on disk until `omnitrix clean` deletes them.
- When the worker opened a sign-in file of an account and omnitrix noticed it, the result says so under `sign_in`, with what to do ([details](privacy-and-security.md#when-a-worker-reads-a-sign-in-file)).
- When the model stopped at its length limit, the result says so under `cut`, because the end of the answer is missing. The job still counts as done. A retry or an escalation after such an answer asks for the size `large`, whatever the task said. omnitrix can see this for API accounts, Claude Code and OpenCode. The other agent programs do not report it.
- When the worker did not get something that the task named, the result lists it under `not_seen`: a file that could not be read or did not fit, changes that are not committed, or the files of the earlier task in a follow-up.
- When Codex refused every command of the worker, the result says so under `commands_refused`. The worker then saw only its prompt and the files that the task named, even if its answer reads like a full review. See [Codex refuses every command](troubleshooting.md#codex-refuses-every-command).

While a finished job is not rated and its check and test have ended, the `next` field reminds Claude to rate it.

### Quotes that omnitrix checks

When an answer names a place such as `src/clean.ts:46` with a quote beside it, omnitrix looks for the quote in that file. It uses no model and sends no request. The result says what it found in the field `quotes`:

```
18 of 20 quotes beside a place stand there; not in the file (wrong, or a suggestion): src/store.ts:9; src/clean.ts:46 stands at line 52; too short to check: src/clean.ts:80; 3 other places have no checked quote
```

The numbers count only quotes that omnitrix found beside a place and could check. It names up to ten exceptions and quotes that it could not check. The last part counts the places that the answer names without a checked quote, so look at those yourself.

- A quote can stand in backticks or quotation marks, in the next column of a table, or in a field such as `quote` beside `file` and `line`. When the task gave one file, a line number in a column next to the quote is enough. A quote on a line of its own, under the place, is not found. When a line holds more quoted text than the quote beside its place, the result says how many of these texts were not compared. Names and texts with fewer than 12 characters are not counted there.
- The quote may be two lines off. Of a range with more than 51 lines, only the first line counts as the place.
- White space does not matter, and a line break in the file counts as a space. A quote that joins a comment with the code on the next line is not checked, because on one line that code looks like a part of the comment.
- `...` can stand for a part left out. omnitrix does not say what is missing there, so `...` can hide words that change the meaning.
- A quote that leaves out a word such as "not" or "never", or a `!` or `-`, right before it is an exception: `starts after "not" at line 12`. A `!` or such a word also counts before the start of the name that the quote begins in, and a `!` before an open bracket around it. At the end of the line before, only such a word counts, and not as a value after `:` or `=`.
- Code that follows `//`, `/*`, `<!--`, `#` or `--` on its line, and is quoted without that mark, is an exception too. A mark inside a string or an address does not count, nor does a comment that ends before the quote. A comment that is a sentence and ends with a full stop may be quoted without its mark. A comment that began on an earlier line is not noticed.
- Other words that a quote leaves out before or after it are not noticed.
- These quotes are not checked: one with fewer than 12 characters, not counting spaces, because such text often stands in a file more than once; one with more than 2,000 characters; one whose end is not clear, for example because the code in it holds the same quotation mark, or because a table cell without marks ends where the file goes on with `|`; one with more than ten parts between `...`; and one that holds `***`, where a key may be hidden.
- omnitrix checks up to 200 quotes of an answer, for at most one second in all, and says when it left some out.
- Other marks count as a difference: a quote of a formatted text without its `**`, or with other quotation marks, is reported as not in the file.

A quote that stands in the file does not prove that the answer follows from it. The worker can quote the right line and draw the wrong conclusion, or leave out the line that matters.

## What a task can say

| Field | Meaning |
|---|---|
| `title` | Short name, at most 200 characters |
| `type` | `code`, `code_snippet`, `review`, `reasoning`, `long_context`, `bulk`, `writing` or `vision` |
| `prompt` | The full instructions, at most 200,000 characters. The worker sees nothing else of the conversation |
| `acceptance` | One line that says what a correct result must contain or pass |
| `privacy` | `public`, `private` (the default) or `secret`. See [Privacy](privacy-and-security.md) |
| `files` | Up to 50 files that the worker needs |
| `repo` | The git repository, required for `code`. Other tasks should name `files` too. See [Files](#files) |
| `size` | `small`, `medium` (the default) or `large`. See [time and size](quotas.md#time-limits) |
| `use`, `strict` | Force an account or model, and keep the task there. See [Routing](routing.md#forcing-an-account) |
| `route`, `fast`, `escalate` | See [Routing](routing.md#named-routes) |
| `effort` | How hard the model thinks. See [Models](models.md#reasoning-effort) |
| `check`, `copies`, `follow_up_of` | See below |
| `output_schema`, `to_file` | See below. Not for code tasks |
| `skill`, `web` | See below. `web` is not for code tasks |
| `test` | For code tasks only: the test command. See [Code jobs](code-jobs.md) |

`copies` and `follow_up_of` are not for code tasks either.

### Files

Text files that a task lists are copied into the prompt, up to 400,000 characters in total. For `review` and `reasoning` tasks each line starts with its line number, so that a finding can name the line. Other types get the text unchanged, so that numbers do not end up in a translation or in code.

Name the files whenever you can. An API account or a local model sees nothing else of a repository. A task other than `code` that gives only `repo` therefore goes to an agent program, which can open files in its copy of the last commit. When no account that may take the task can do that, `dispatch` refuses it and tells Claude to send it again with `files`, which needs nothing from you. It also refuses a task when none of its files can be sent, for example because the paths are wrong. When `files` holds only folders of the repository, the task goes to an agent program, which is told to look in them. A code task may name files that do not exist yet.

## Have another model check a result

A task can set `check` to `true` together with an `acceptance` line. When the result is ready, omnitrix sends a short review task to a different account and asks for PASS or FAIL with a one-sentence reason. `get_results` waits for this verdict and shows it next to the result. The dashboard shows it on the row of the job.

What the checking model gets:

- the instructions (their first 4,000 characters), the acceptance line and the result, with recognized secrets removed from all three
- the result marked as data rather than instructions
- at most 20,000 characters of the result. Of a longer one, it reads the first and the last 10,000 and is told how much was left out

Who may check:

- only models without tools, never an agent CLI that can read files or run commands
- only an account that may receive work of that privacy level. A task on the `local` route is checked only by a model on this computer
- only a model about as good at review as the one that did the work. Its estimated review fit may be at most 0.15 lower, so that a small model does not pass work that it cannot judge

If no account in the pool could ever check the task, `dispatch` refuses it. If the suitable accounts only cannot serve at that moment, the check is reported as unavailable, with the reasons.

The check uses the quota of the checking account. For a code task it reads the report of the worker, not the changed files. It is advice for Claude's own review and does not replace it.

## Rate a result from the command line

`omnitrix rate <job> yes|no [note]` records what `rate_result` does. Claude can chain it after a test that decides whether the work is good, which saves a request:

```bash
npx vitest run test/cart.test.ts && omnitrix rate <job> yes
```

## Retry a rejected result

When Claude rejects a result, it can call `rate_result` with `retry` set to `true` and a note of up to 500 characters that says what was wrong. omnitrix sends the same task to a model that has not been rejected for it. When no other model can take the task, it goes to the same model on another account.

- The new worker sees the note but not the rejected answer.
- A job is retried only once. To try again, rate the new job.
- A check job cannot be retried.
- A retry does not keep a forced `use` or `strict`. A retried follow-up keeps the earlier task and answer once. A task with `check` is checked again.

## Ask several models the same question

For an important review or question, a task can set `copies` to a number from 2 to 5. omnitrix sends it to that many different models, choosing different accounts first, and returns one job per copy. The titles end in `[1/3]`, `[2/3]` and so on.

- Each copy avoids the models picked for the others, on every account that offers them, so the answers are independent. A finding that several models report is more likely to be real. One that only one model reports needs checking.
- Copies go only to models whose estimated fit is at most 0.15 below that of the best candidate, because a much weaker model adds noise. When fewer suitable models are available, fewer copies are made.
- Each copy uses quota of the account that it runs on.
- Code tasks cannot have copies, because they would change the same files.

### Comparing the copies

When the copies also have an `output_schema` whose answer lists findings, each with a `file`, a `function` or a `line`, `get_results` compares them. It adds an `agreement` entry that groups the findings by place, with the places reported by the most copies first. This needs the job ids of all the copies in one call, every copy finished, and at least two with a valid list.

- Two findings are at the same place when they name the same function, or lines at most 3 apart, and do not name different files or functions. Names are compared exactly. The same file alone is not enough, because one file can hold several problems.
- A finding joins a group only when it is at the same place as every finding already there. The closest findings are paired first.
- Only answers that match their schema count, and each model counts once. A copy that Claude rejected or that was retried is left out.
- A copy that found nothing still counts, so a finding that only one copy reports stays marked as such.

The grouping compares places, not what the findings say. Claude still reads what each copy says before acting on a shared place.

## Ask the same worker more

A task can set `follow_up_of` to the id of a finished job. omnitrix sends it to the same model, with the task of that job (at most 8,000 characters) and the model's own answer (at most 20,000 characters, or the first and last 10,000 of a longer one) before the new prompt. Claude does not need to repeat them.

- A follow-up without a `privacy` level keeps the level of the earlier task. One with a level gets the stricter of the two.
- After a task on the `local` route, or on a route of your own that uses only models on this computer, the follow-up stays on this computer too, whatever route or model it names.
- If the model cannot serve, for example because its account is resting, the follow-up moves once to the best other model that the task allows. That model receives the same earlier task and answer, and `get_results` says so under `moved`. If the task itself rules the model out, for example through a stricter privacy level, the job fails.
- With `strict` set to `true`, the follow-up waits for its model or fails instead.
- Code jobs cannot be followed up, because their work is on their branch, not in their answer.

## Get data instead of prose

A task other than a code task can give an `output_schema`, a JSON Schema for the answer, such as a list of findings with line numbers. The worker is asked, at the end of its prompt, to answer with only that JSON. omnitrix reads the answer, also when the model wraps the JSON in a code fence or a sentence, and checks it against the schema.

`get_results` shows under `structured`:

- whether the answer matched
- up to 10 problems when it did not
- the parsed value when it fits in a preview. With `full`, the value may have up to 40,000 characters, must fit in what is left of the 100,000 that one answer holds, and may be nested at most 200 levels deep

An answer that is only this JSON is not repeated as text under `result`. `read_output` returns it as the worker wrote it.

A schema that omnitrix cannot use is refused before the task runs: one with an unknown type, a `$ref` to another file, the keywords `if`, `then` and `else`, or more than 20,000 characters.

## Long texts that belong in a file

When a task sets `to_file` to `true`, the worker is asked for the content of that file alone. Claude gets the preview, the size and, under `file`, the path of the saved text. It can then copy the file without reading all of it. omnitrix itself writes nothing into your project for such a task.

## Give the worker a skill

A worker does not see your Claude skills. A task can name one with `skill`, such as a writing style or a review checklist, and the worker then gets the text of its `SKILL.md` with the prompt.

omnitrix looks in your own Claude skills folder first and then in `.claude/skills` of the task's `repo`. Other files of the skill are not sent, and a model that checks the result does not see the skill. Keys in the text are hidden. A skill of more than 40,000 characters is refused.

## Tasks that need web pages

A task that needs web pages sets `web` to `true`. It then goes only to an account whose program can search the web and open pages. Today that means the Codex CLI, or Claude Code with your own Claude login. Claude Code comes last, because it spends the same limit as Claude. The worker is asked to give the address of the page behind each fact.

Text on a page can try to make a worker send out what it has read. omnitrix lowers this risk but does not remove it:

- For Codex, it sets `web_search` to `indexed`, so a page opens only when the search index knows its address.
- Claude Code gets only its two web tools in such a task: no tool that reads local files and none of your MCP servers.

A follow-up of such a task can use the web too. Searches leave your computer, so `web` is refused for `secret` tasks, and it is also refused for code tasks.

## How Claude stays fair when it judges other models

Claude makes the final decision about every result, so it could favor answers that look like its own. omnitrix gives it evidence that is not its own opinion:

- The `acceptance` line is written before the work starts, so results are judged against what done means rather than against a preferred style.
- For code tasks, omnitrix lists the changed files and runs the test command itself. A passing or failing test does not depend on taste.
- A `check` asks a different account to judge the result against the acceptance line.
- `copies` asks several models the same question. A finding that several of them report counts for more than any single view, Claude's included.

This does not remove judgment from the process. It puts the test result and the views of other models beside each result, where a decision against them is visible.
