# Models, scores and effort

[All pages](README.md)

## Model lists refresh by themselves

Providers add, rename and retire models. Each time Claude starts omnitrix, it reads the current model list of every enabled API account, local server and Codex account of your own in the background, at most once every 15 minutes. Team accounts are left out.

- New models are added, up to 200 for an account.
- Models that are no longer listed are removed, unless you set their scores by hand.
- Scores set by hand and prices that you entered are kept.
- An OpenRouter account set to free-only keeps only free models.
- When a provider does not answer or returns an empty list, the old list is kept.
- A model that the provider reported as no longer available stays out of the list for 30 days, because providers often keep listing models that they have retired.
- A model that you removed stays out until you add it again.

```bash
omnitrix models <id>                    # show the models of an account
omnitrix models <id> --refresh          # read the list again now
omnitrix model <account> <model> --add
omnitrix model <account> <model> --remove
```

## Scores

The router picks a model by its scores. Scores are starting points, not measurements. `omnitrix models <id>` shows where each set comes from:

| Label | Meaning |
|---|---|
| `untested` | omnitrix knows nothing about the model |
| `estimated` | guessed from the name of the model or from what the server reports |
| `manual` | you set them yourself |

For a local model, only the size and a specialty such as "coder" in its name count, because a local name can be anything. Ollama models are scored from the size and capabilities that Ollama reports, and from a specialty in the name. A model that Ollama does not list gets the plain local scores.

You can set scores from 0 to 10, or prices, yourself:

```bash
omnitrix models deepseek
omnitrix model deepseek deepseek-v4-pro --coding 9 --reasoning 9
omnitrix route --type review "check this diff for auth bugs"
```

The last command shows which model would now get such a task, without running it.

## Models that read images

A hosted model counts as reading images when its name suggests it or when you set a vision score of 5 or more. A local model counts only when the server reports it or when you set its scores yourself.

A `vision` task sends the pictures among its files with the request, so it goes only to API and local models, never to agent CLIs. It sends PNG, JPEG, GIF or WebP, up to four files of at most 3.75 MB each, which is about 5 MB after encoding. Larger or additional pictures are not sent.

## Learning from accepted and rejected work

When Claude accepts or rejects a result, omnitrix updates the record of that model for that type of task. `omnitrix models` shows how many rated jobs each model has had and how many were accepted, in rounded figures.

- The weight of a verdict halves every 30 days.
- The past-results factor in the reasons of the router ranges from 0.6 to 1.4.
- A later verdict on the same job replaces the earlier one instead of counting twice.
- For Ollama models that report a version digest, the record belongs to that exact version. After `omnitrix models <id> --refresh`, a new model pulled under the same name starts without the old record. Verdicts saved without a version count until the new version has its own.

Models that the router picks more often collect verdicts sooner, so an acceptance rate based on a few jobs says little.

## Codex models

A ChatGPT account added before Codex had run once lists only the model `default`. That leaves the choice to Codex: at the time of writing, its newest model at low reasoning effort.

Once Codex has saved its model list in the account's profile folder, omnitrix replaces `default` with the listed models. This happens the next time omnitrix starts, or when you run `omnitrix models <id> --refresh`.

- Within one generation, such as the GPT-6.2 models, the model that Codex lists first, which is its default, ranks first. Models of older generations rank below it. The names alone do not show which model is stronger.
- When an update changes how these models are scored, omnitrix works the scores out again the next time Claude starts omnitrix, or when you run `omnitrix run`, `route`, `models` or `list`, unless you set any score of that account by hand.
- A model whose scores you set by hand is kept, `default` included. Any other change that you make to the list of a Codex account is replaced by the list of Codex at the next refresh.

## Reasoning effort

Effort is how hard a model thinks before it answers. On a ChatGPT (Codex) account, omnitrix chooses it from the kind of task:

| Kind of task | Effort |
|---|---|
| bulk, writing, code snippets, pictures | low |
| code changes, long documents | medium |
| reviews, reasoning | high |
| a stronger attempt after a failed check | high |

Claude can set `effort` for a task that is easier or harder than its kind suggests, and its choice comes first. To fix one level for an account:

```bash
omnitrix set <id> --effort low          # or medium, or high
omnitrix set <id> --effort auto         # back to the automatic choice
omnitrix settings --auto-effort off     # leave the choice to Codex, which uses low
omnitrix run --effort high "..."        # for one task from the command line
```

Other providers get a level only when Claude or you set one, because some of their models refuse it. omnitrix passes it to Codex and to APIs in the OpenAI format such as Gemini. It does not pass it to APIs in the Anthropic format, to other agent CLIs, or to OpenCode when it runs a code task on an API account.

The dashboard shows the effort of each job, marked "(auto)" when omnitrix chose it.

## What a Codex request costs

Each Codex request also carries Codex's own instructions and tool descriptions, even for a one-line answer. omnitrix adds about 70 tokens of its own. Group small questions into one task when you can.

Many of those tools serve features that a worker never uses: browser and computer use, apps, plugins, image generation and sub-agents. omnitrix turns those features off for its tasks. Measured with codex-cli 0.167.1, a one-word answer then took:

| Model | Before | After |
|---|---|---|
| default model | about 25,000 input tokens | about 13,800 |
| `gpt-6.2-astra` | about 21,400 | about 16,400 |

The shell, file edits and picture viewing stay on, so code tasks work as before. omnitrix turns off only features that the installed Codex lists in `codex features list`, so a renamed feature is skipped rather than breaking the request. `omnitrix settings --codex-tools all` keeps every tool.

## Thinking text in answers

Some models write their reasoning before the answer, such as Gemma 4 inside `<thought>` tags or DeepSeek R1 inside `<think>` tags. omnitrix removes such a block from the start of an answer from an API in the OpenAI format, so that Claude receives only the answer.
