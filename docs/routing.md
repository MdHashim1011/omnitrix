# How omnitrix picks an account

[All pages](README.md)

Every task has a type, such as code, review or bulk work, and a privacy level. omnitrix first leaves out the accounts that cannot take the task, then scores the models that remain. The highest score gets the task. Accuracy comes first: quota, price and timing decide mostly between models of about the same strength.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/routing-v3-dark.svg">
  <img alt="An example: a review task marked private. Kimi is skipped because it is cooling down, and Mistral because it may train on prompts. The rest are scored on fit, quota left, cost and past results. DeepSeek scores highest and gets the task, with GLM and Codex as fallbacks." src="../assets/routing-v3-light.svg" width="100%">
</picture>

To see the choice without running anything:

```bash
omnitrix route --type review "check this diff for auth bugs"
```

It lists the top eight candidates with the reasons, and the accounts it skipped. Claude has the same as `route_preview`, with the top three.

## Accounts that are left out

- disabled, signed out or banned in settings
- an agent CLI whose program is not installed
- cooling down after a rate limit, offline, out of quota for the current window, or below the [reserve](quotas.md#keep-part-of-a-limit-for-yourself) that you set
- not permitted to receive the task: private work never goes to an account that may train on prompts while private protection is on, and secret work goes only to local models at an address on this computer (`localhost`, `127.x.x.x` or `::1`), never to a model whose name ends in `-cloud` or `:cloud`
- unable to do the task, such as a model that cannot read images, or an API account or local model when a task other than `code` names a repository but no files

A single model that is resting after errors is skipped too, while the other models of its account stay available. [Quotas and waiting](quotas.md) explains the rests.

## How a model is scored

The score is based on four things:

1. How well the model fits the type of task. See [Models](models.md#scores).
2. How much quota the account has left.
3. What the model costs.
4. How often its past work was accepted.

About the quota:

- While an account has at least 25% of its quota left, the amount left changes a score by about 2% at most. Below 25%, the account gives way step by step.
- An account without a known limit, such as a local model or an API key with no limits set, counts as having 80% left. It ranks just below a fresh account whose quota is known. `omnitrix route` shows this as "no known limit".
- An account on which this omnitrix process already runs as many jobs as its concurrency limit allows has its score halved.

### Three small adjustments

| When | Score |
|---|---|
| A window that the provider reports with a reset time resets within the next hour, and the account has at least 20% left in its tightest window | x 1.05, so that the quota is used before it is lost |
| An account is [forecast](quotas.md#forecasts) to run out of a window before it resets. This goes before the first row | x 0.97, so that some quota stays in reserve |
| The task is public, the account may train on prompts, and the model has no price set | x 1.03 |

- Windows that omnitrix counts itself have no reset time, so the first row applies only to providers that report their own windows, such as ChatGPT through Codex.
- The third row exists because, while private protection is on, such an account can only take public work. Giving it that work first leaves the quota of the others for private tasks. It does not apply in quality mode.

Together they can raise a score by about 8% or lower it by 3%. They change the order only of models that are about equally strong, and never send hard work to a clearly weaker model. Each one that applies is listed in the reasons.

## Mode and pins

| Setting | Effect |
|---|---|
| `omnitrix settings --mode balanced` | The normal way, as described above |
| `omnitrix settings --mode saver` | Prefers free and low-cost models |
| `omnitrix settings --mode quality` | Prefers the strongest models |
| `omnitrix settings --pin code=codex-main` | Tries that account first for code tasks when it can take the task and has a free slot |

A pin adds a large fixed amount. In practice pinned accounts rank above all others, normally in the order in which you list them. The exception is an account on your own Claude subscription, which stays last even when it is pinned.

## Named routes

A task can name a route, which changes how that one task is routed without changing your settings.

| Route | What it does |
|---|---|
| `fast` | Ranks as a fast task does |
| `deep` | Ranks as quality mode does |
| `cheap` | Ranks as saver mode does |
| `local` | Uses only models on this computer |
| `claude` | Uses only a Claude Code account on your own Claude subscription |

You can add your own, which uses only the accounts and models that it names:

```bash
omnitrix routes add review --description "second opinions" --use deepseek,home/qwen3 --mode quality
omnitrix run --route review "..."
omnitrix route --route review "..."
```

A route of your own with the name of a built-in route replaces it. `pool_status` lists every route with its description, so Claude can choose one by what it is for.

A route never loosens privacy: while private protection is on, a private task still skips providers that train on prompts. An unknown route name is refused instead of being ignored.

## Fast tasks

omnitrix notes how long each answer took. The typical time of a model is the median of its last 20 successful answers in the last 30 days, once it has at least 3. `omnitrix models <id>` shows it in the "typical" column.

A task with `fast` set to `true`, or `omnitrix run --fast` and `omnitrix route --fast`, prefers quick models. The model with the quickest typical time keeps its score, and one ten times slower loses about half of it. A model without a typical time yet is judged by its speed score, a little below the quickest measured model, so that a guess does not beat a measurement. Without `fast`, answer times do not affect routing.

## Cheap first, strong when it fails

A task with `escalate` set to `true` tries the cheap route first. omnitrix runs it once more on the deep route when:

- its check by a second model returns FAIL
- its answer does not match its `output_schema`
- the answer stops at the length limit of the model
- the test of a code task fails, unless it [failed in the same way before the job](code-jobs.md#did-the-test-fail-before-the-job)

The second attempt avoids the model that failed, on every account that offers it, unless no other model can take the task. The new worker is told why the first attempt failed, but does not see the failed answer. A check that is unclear or could not run, and a test that could not start, do not count as a failure.

The task needs `check` with an acceptance line, an `output_schema`, or `test` for a code task. It cannot be combined with `use`, `route`, `copies` or `follow_up_of`.

`get_results` for the first job waits for the second and returns both, with `escalated_to` on the first and `escalated_from` on the second. omnitrix records no verdict on the failed attempt by itself, because a check is advice. Claude rates both jobs, once the check and the test have ended: a verdict given earlier settles the job, and no stronger attempt follows.

Privacy: an escalating task can leave this computer even when its first attempt is local, because the check and the second attempt may go to a cloud account. Mark the task `secret`, or send it on the `local` route without `escalate`, to prevent that.

## Forcing an account

`use` names an account or a model for one task. When that account or model cannot serve, the task goes to the best other account at once. This happens when it is resting, out of quota, signed out or over a team budget, when the prompt is too long for it, or when it fails during the job.

- When `use` names only an account, its other models are tried first.
- `get_results` names what it left under `moved`, with the reason. `omnitrix run --use` prints a similar line, even with `--quiet`.
- The account or model that it left is avoided. A task moves once.
- With `strict` set to `true`, or `omnitrix run --strict`, the task stays with the forced account and waits or fails.

When the forced account could never take the task, the task itself is wrong. Examples are a model that the account does not have, or a cloud account forced for a secret task. The task then fails, because another account would hide the mistake.

## Waiting for a stronger account

When an account ranked above is full, and every account with a free slot has less than 90% of its strength at the task, the job waits for a slot on the stronger one. It waits only until 10 minutes after the job was created. `get_results` names that account under `waiting`.

- Strength here is the fit of the model for the type of task, lowered when Claude rejected more of its work of that type than it accepted. Accepted work does not raise it, so of two models with the same fit, the one without verdicts is not taken for the weaker one.
- An account that has already failed the job with a server error or a timeout is not waited for.
- Bulk tasks, fast tasks, the fast and cheap routes, escalating tasks and saver mode do not wait this way.

Otherwise the job goes to the next account that can take it and has a free slot. When every such account is full, it waits in the queue. It also waits, without a time limit, rather than use an account on your own Claude subscription while another account is busy or is back within two minutes.

## How many jobs an account runs at once

An account's concurrency limit applies to all omnitrix processes that share the same data folder, such as the MCP server, the dashboard and the command line.

- The default is 1 for agent CLIs and local models and 2 for APIs. `omnitrix set <id> --concurrency` changes it.
- An account whose configuration has no valid limit runs one job at a time.
- The limit does not apply across different computers, and `omnitrix test` does not count towards it.
