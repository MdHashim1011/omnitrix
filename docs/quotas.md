# Quotas, limits and waiting

[All pages](README.md)

## Where the numbers come from

Most subscriptions neither publish exact limits nor offer a way to ask what is left. So omnitrix states the source of each figure:

| Account | What is shown |
|---|---|
| ChatGPT plan through Codex | Measured. omnitrix asks Codex, which reports the percentage left in each window, usually 5 hours and 7 days, and when it resets |
| Google plan through the Antigravity CLI (experimental) | Measured. omnitrix asks `agy usage --json`, which reports the share left for Gemini models and, apart from them, for Claude and GPT models, each for 5 hours and 7 days where the plan has both |
| GitHub Copilot plan (experimental) | Measured, when Copilot reports it with an answer: the share of the month's AI credits that is used |
| A provider that sends rate-limit headers | Measured. The remaining requests, in the status line and in `pool_status` |
| Every other account with a limit | An estimate: the requests and tokens that omnitrix sent from this computer, counted against the limits you set. A Groq account starts with 30 requests a minute and 1,000 a day |
| An account without a limit | No figure for what is left |

- The Codex query ignores any API key exported in your environment, so the figures always belong to the plan of that account.
- Codex reports whole percents, so a window can read 100% left after a few small jobs. The dashboard then shows "under 1% used".
- When `agy` lists a limit without a figure, `omnitrix list` and `pool_status` say so. omnitrix then gives work to these models until Google refuses it.
- When only one of the two allowances of a Google plan is used up, its models rest and the others go on working. The status line shows the allowance with more left.
- Google asks other programs not to poll its figures. So omnitrix reads them at most every five minutes, and only when tasks are sent out or you ask for the status. An open dashboard shows the last reading and asks for no new one.
- omnitrix never asks GitHub for the figures of a Copilot plan, so there are none before the first task. Credits that you use elsewhere show up with the next task. When a reading shows that the month's credits are used up, the account rests until the first of the next month, 00:00 UTC, also if you set a budget for additional usage. If you change to a larger plan before that, `omnitrix test copilot` takes a new reading. When Copilot only refuses a task over used-up credits, without a reading, the account rests for an hour and then tries again.
- Answers whose provider reported no token use are counted separately rather than as zero tokens.
- A cost that omnitrix estimated from the prices you set is shown with "about".

## Set a limit

Give a limit when you add the account, or later:

```bash
omnitrix set codex-main --r5h 120
omnitrix set groq-free --rpm 30 --rpd 1000
omnitrix set deepseek --tpd 4000000
```

These allow 120 requests in 5 hours, 30 requests per minute and 1,000 per day, and 4,000,000 tokens per day.

| Option | Limit |
|---|---|
| `--rpm` | requests per minute |
| `--r5h` | requests per 5 hours |
| `--rpd` | requests per day |
| `--rpw` | requests per week |
| `--tpd` | tokens per day |
| `--tpm` | tokens per month |

- Minutes, hours, days and weeks are rolling windows. The month is the calendar month in local time.
- Only requests that omnitrix sends are counted.
- A request counts from the moment it starts, in every omnitrix process on the computer, so parallel jobs stay within a limit of requests. Tokens are counted when a request finishes.
- An attempt by an agent CLI counts as one request, although the tool may send many to its provider.
- `omnitrix test` does not wait for the limit.

## Keep part of a limit for yourself

ChatGPT and Codex [share one allowance](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits), so jobs on Codex use up what you would have in ChatGPT. A reserve keeps a part of it for you:

```bash
omnitrix set codex-main --reserve 40     # start no new job with less than 40% left
omnitrix set codex-main --no-reserve     # use the whole limit again; --reserve 0 does the same
```

The reserve is a whole number from 0 to 90. It works on every kind of account and is off until you set it.

- As soon as less than the reserve is left of any window, omnitrix starts no new job on the account. The windows are those that the provider reports and the limits per 5 hours, day, week and month that you set. A limit per minute does not count, because it is a speed and not an allowance.
- A task then goes to another account. When no other account can take it, it waits if the reserve is there again within two minutes, and otherwise fails with the reason, just as with a used-up window. A task with `strict` stays on its account and fails in the same way.
- The reason gives the numbers and the time, for example "only 35% of its quota for 7 days is left and 40% is reserved, so omnitrix starts no new job here until the window resets on Tue, Dec 29, 2:05 PM".
- A job that is already running is never stopped, so the last jobs can take some of the reserve.
- `omnitrix list`, `pool_status`, the dashboard and the status line show the reserve. While the account is held back, they do not count it as ready.

How omnitrix keeps to the reserve when it cannot know what a job will cost:

- Before each job on a Codex account with a reserve, omnitrix asks Codex for the figures again, unless it has some that are less than a minute old and newer than the last finished job. The job waits up to 30 seconds for them. If Codex cannot be read, omnitrix goes by the last figures.
- A Google plan is read at most every five minutes. Until the next reading, each job that has ended since the last one counts as 5% too. The reserve looks at the Gemini models and at the Claude and GPT models separately: when only one of the two allowances is below it, the other models go on working.
- Each job that is still running counts as 5% of a window measured in percent or tokens. This is an assumption, not a measurement. When it would reach the reserve, the next job waits until a running one has finished. Running requests count one by one against a limit of requests.
- When the size of a window is unknown, there is nothing to take a share of, so nothing is held back. `omnitrix set`, `omnitrix list`, `pool_status` and the dashboard say so. This is the case for a provider that only sends how many requests remain, and for a Codex account that could never be read. Set a limit of your own to give the reserve something to count from.

Only your own configuration sets a reserve. Team accounts have none, and one in a team file is ignored. `omnitrix test` and `omnitrix handover` do not look at it, because you start them yourself.

## Forecasts

omnitrix estimates when a window will run out if use continues at its current pace.

| Window | Pace | Needs |
|---|---|---|
| Reported by Codex, 5 hours | the share used between the opening of the window and the latest reading | a window that has been open for at least 15 minutes |
| Reported by Codex, weekly | the same | at least a day, because one large job early in a week does not show a pace |
| 5-hour and 24-hour limits that omnitrix counts | requests or tokens sent in the last hour | at least three requests in that hour |
| Weekly, monthly and one-minute limits that omnitrix counts | not estimated, because a single hour says little about them | |

An estimate is shown only when it falls before the window resets or, for a rolling window, within the length of the window. It is a straight line that does not account for older use leaving a rolling window, so it is a warning rather than a prediction.

`pool_status` says, for example, "runs out in about 1 h 7 min at this pace". The dashboard shows "At this pace it runs out in about 1 h 7 min", followed by the time.

## Claude's own limit

The status line saves how much of Claude's limit is used, so `pool_status` can show it with the reset times, and the dashboard shows it on a card of its own. Claude Code provides these figures on Pro and Max plans.

The Claude desktop app does not run the status line. There, when `pool_status` reports that no figures have been received, it asks Claude to read its plan usage with the app's usage tool and to pass the 5-hour and weekly figures back in `claude_usage`. The dashboard card says which of the two sources the figures came from. `pool_status` marks them as old after 15 minutes without an update.

- From 70% of a window used, `pool_status` asks Claude to delegate more, read less itself and start no more Claude subagents.
- From 90%, it tells Claude to mention [`omnitrix handover`](handover.md) to you while it can still reply.

Subagents draw on the same Claude limit as the main conversation, and several at once can use up a 5-hour window. So omnitrix asks Claude from the start to send reading, drafting, first passes and checks to the pool instead.

## When an account cannot serve

omnitrix then ranks the accounts again at once and passes the task on, without any action from Claude. The account or model rests for a while. Once a short rest is over, the account may take the job again.

### The whole account rests

| What happened | Rest |
|---|---|
| Rate limit (`429`) | The time the provider names, for example in `Retry-After`, or else 60 seconds |
| Quota, credit or billing used up (`429`), or an account-wide allowance such as Anthropic's spend limit or OpenRouter's daily allowance of free requests | The time the provider gives, or else one hour |
| The account needs a subscription or a payment method (`402`, as Mistral and SambaNova answer) | 24 hours, since none of its models work until the plan changes. After adding one, run `omnitrix test <id>` to use it at once |
| Two models of the account refused in one job for lack of a paid plan or credits | One hour. The account most likely has no credit |
| Network error | 60 seconds, or 30 for a local server |
| Server error on an account with only one model | 30 seconds. That model is paused for at least 5 minutes |
| Three failures in a row within ten minutes: network, server, timeout or unknown errors | Ten minutes |
| Signed out, or the key is refused | Until it is signed in or tested again |

- When the provider names a wait shorter than a minute, and the limit refuses again within a minute after that rest ended with no successful request in between, the next rest is twice as long, up to a minute.
- Rate limits, exhausted quota and sign-in problems do not count towards the three failures in a row. Neither do server errors and timeouts that all come from one model of an account that has other models.
- No wait that a provider names is followed for longer than 24 hours.

### Only one model rests

| What happened | Rest |
|---|---|
| The model needs a paid plan or credits (`402`) | A day, or as long as the provider asks. The free models of the account keep working. When OpenRouter answers that the credit left pays only for a shorter answer of at least 4,000 tokens, omnitrix first asks the same model once for an answer of that length |
| The model's own allowance is used up, such as Groq's tokens per day for a model or Gemini's per-model quota | The time the provider gives, or else an hour |
| The model is busy or overloaded, for example "under high demand", or the upstream provider of OpenRouter throttles it ("Provider returned error") | At least 5 minutes |
| Timeout, server error or empty answer from an API model. When the answer is empty because thinking used up its room, omnitrix first asks once more with more room | 5 minutes, or up to an hour when the provider asks for longer after a server error |
| The server process of a local model stopped, such as Ollama's `llama-server` | An hour, since it would most likely stop again |
| The model is not pulled in Ollama | An hour. It stays in the account |
| The provider no longer serves the model, or the plan has no allowance for it (`limit: 0`) | It is removed from the account, stays out of the list for 30 days, and also rests for 24 hours. A model of a team account rests but is not removed |

If the account has no other model, the first two rows rest the whole account instead, for the time the provider gives or else an hour.

More detail on how omnitrix reads the answers of providers:

- When an answer does not say whose allowance is used up, such as Gemini's "resource has been exhausted", it counts as the model's.
- When an agent CLI reports a used-up allowance, the whole account rests. This includes OpenCode running a code task on an API account.
- When an answer names a limit per day beside one per minute and gives a short wait only in its text, as Gemini does, the model rests for the hour, since that wait is for the minute. A wait in a response header is followed.
- A limit per minute that is merely used up is a short rate limit, even when the answer also offers a paid upgrade. Links in an answer, such as a billing page, are not read as a sign that the credit is gone.
- OpenRouter's limit on spending in flight is a short wait.

### Requests that are too large

Some free keys, such as Groq's, allow each model only a few thousand tokens a minute. When one request is larger than that whole allowance, the provider answers "Request too large". Nothing rests then. omnitrix remembers the limit for a week, and asks that model for answers short enough to fit after the prompt.

When the same model refuses a second time in one job, or the limit it names would not shorten the request, the task moves to another model. A task whose prompt alone would nearly fill the limit is not sent to that model.

## How long a job waits

- When every account that could take the task is resting and the first one is back within two minutes, the job waits for it instead of failing. This includes an account whose counted window is full and has room again within two minutes. A job waits this way for at most five minutes in all.
- `get_results` shows the time of the next try under `waiting`.
- omnitrix waits only for an account that could really take the task, so a secret task does not wait for a cloud account.
- When the job fails without having been tried, it names, for up to eight accounts or models, what would still stop them after their rest, such as "secret task: local models only".

A job can also wait for a slot: see [Waiting for a stronger account](routing.md#waiting-for-a-stronger-account).

## How many tries a job gets

- At most three attempts that fail for reasons of the model itself, such as a server error or a timeout.
- At most twelve tries in total that did not end in a rest of an account.
- At most 24 tries that did end in such a rest, so a pool that keeps refusing cannot keep a job going for ever.

A rate limit, a used-up quota, a network error or a sign-in problem does not use up one of the three attempts, since it says nothing about the task. Neither does a model that the provider no longer serves.

After a timeout or a server error, the same account stays available with its other models, but within that job the model that failed is never tried again. After an Ollama model times out, the job also skips the models of that account that are as big or bigger, once the same omnitrix process has read their sizes.

These end a job without another attempt: a request that the provider rejects as invalid, and an answer that arrived but could not be saved. When an API model refuses the `effort` value or the answer size that omnitrix sent, the job moves to another model instead. An agent CLI that exits with an error code has failed, even if it printed an answer first.

## Time limits

| `size` of the task | Longest API request | Longest API answer |
|---|---|---|
| `small` | 2 minutes | 4,000 tokens |
| `medium`, unless Claude sets another | 5 minutes | 16,000 tokens |
| `large` | 10 minutes | 32,000 tokens |

A request never takes longer than the job limit, which is 900 seconds unless you change it with `omnitrix settings --timeout`.

Agent CLIs such as Codex may use the whole job limit, because they work in many steps. A healthy Codex reports that it started within a few seconds, so a run that prints nothing for 2 minutes is stopped and treated as a timeout. Once it has started, it may think in silence until the job limit. `OMNITRIX_CLI_START_SEC` changes the 2 minutes, for example on a slow connection.

An API answer arrives only when it is complete, so a slow local model or a long reasoning answer can keep a request silent for minutes. The built-in `fetch` of Node.js gives up after 300 seconds without an answer. omnitrix therefore sends API requests through the HTTP client of Node.js, which accepts compressed answers and never follows a redirect.
