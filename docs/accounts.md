# Accounts and providers

[All pages](README.md)

`omnitrix init --apply` connects what it finds. This page is for adding accounts one at a time and changing them later.

## Add an account

```bash
omnitrix providers
omnitrix add ollama
omnitrix add deepseek --key-env DEEPSEEK_API_KEY
omnitrix add codex --label "My ChatGPT Plus" --login
omnitrix test deepseek
omnitrix setup-claude
```

These commands:

1. list the available providers
2. add your local Ollama models
3. add a DeepSeek key
4. sign in to Codex with your ChatGPT plan
5. confirm that DeepSeek responds
6. connect omnitrix to Claude Code, which you need only once

`omnitrix providers --free` lists only the providers with a free tier, free credits or a free allowance, plus local servers.

Did `omnitrix init --apply` already add Codex? Then only sign in, with `omnitrix login codex`, unless it uses [the sign-in you already have](#use-the-codex-sign-in-you-already-have). Do not add it again for the same plan, because a second account shares the limits of the first.

`--key-env` takes the name of the variable, such as `DEEPSEEK_API_KEY`, never the key itself.

## Commands by account type

| Account type | Command |
|---|---|
| ChatGPT plan through Codex | `omnitrix add codex --login` |
| Your own Claude subscription, as a last resort (see below) | `omnitrix add claude-code --model sonnet,haiku --login` |
| An API key | `omnitrix add kimi --key-env MOONSHOT_API_KEY` |
| Gemini | `omnitrix add gemini --key-env GEMINI_API_KEY` with a key from Google AI Studio |
| A Google plan, free or paid, through the Antigravity CLI (see below) | `omnitrix add antigravity --login` |
| A GitHub Copilot plan, free or paid (see below) | `omnitrix add copilot --login` |
| A coding plan (GLM, Kimi, MiniMax) | `omnitrix add claude-code --base-url https://api.z.ai/api/anthropic --key-env ZAI_API_KEY` |
| A free tier | `omnitrix add groq`, `sambanova`, `cerebras`, `huggingface`, `cohere` and others, each with the key in its usual environment variable |
| GitHub Models | `omnitrix add github-models` with a GitHub token that has the `models:read` permission in `GITHUB_TOKEN`; name models as `publisher/model`, such as `openai/gpt-4.1` |
| Cloudflare Workers AI | `omnitrix add cloudflare --base-url https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1` with the token in `CLOUDFLARE_API_TOKEN` |
| A local model | `omnitrix add ollama` (LM Studio, llama.cpp and vLLM are also supported) |
| Any other service | `omnitrix add custom-openai --base-url https://host/v1 --key-env MY_KEY --model my-model` |
| One more model on an account | `omnitrix model <account> <model> --add`, or `omnitrix models <account> --refresh` to read the provider's current list |

For services that are not in the list, `custom-openai` takes any service that uses the OpenAI Chat Completions format and an API key, and `custom-anthropic` takes any that uses the Anthropic Messages format.

`omnitrix init` does not add GitHub Models or Cloudflare on its own, because `GITHUB_TOKEN` and `CLOUDFLARE_API_TOKEN` are often set for other tools.

Each CLI account has its own profile folder, so two Codex logins never mix.

## Use the Codex sign-in you already have

If you use Codex on this computer with a ChatGPT plan, omnitrix can use that sign-in, so you do not sign in a second time:

```bash
omnitrix add codex --existing-signin
omnitrix login codex --existing-signin
omnitrix login codex
```

1. The first command adds a Codex account that uses your sign-in.
2. The second one switches an account that you already have to it.
3. The third one gives the account a sign-in of its own again. Your own Codex stays signed in.

omnitrix never takes this sign-in without your answer or the flag, and `omnitrix list` shows which account uses it. The tasks count toward the same ChatGPT plan as your own work in Codex. If you sign your own Codex in to another account or with an API key later, the tasks use that one.

What omnitrix does with it:

- It starts the official `codex` program in your Codex folder, which is `~/.codex` or the folder in `CODEX_HOME`. It does not copy or save the sign-in file. Around each task and each test, omnitrix reads the tokens in it into memory, only to [notice and hide them](privacy-and-security.md#when-a-worker-reads-a-sign-in-file) if a worker prints them. If you do not want that, give omnitrix a sign-in of its own with `omnitrix login codex`. Then it reads the tokens of that one instead. Codex renews the sign-in itself, as it does when you use it.
- It starts each task with `--ignore-user-config` and `--ignore-rules`, and with plugins, memories and helper agents off. So your Codex settings, MCP servers, plugins, rules and your own agents in its `agents` folder, and the hooks in your settings, do not reach a task.
- It turns off each of your own skills for the task. Skills in the repository stay.
- It runs one task at a time on this account, and `omnitrix test` and the reading of the limits wait for it. OpenAI advises [not to share one sign-in file between concurrent jobs](https://learn.chatgpt.com/docs/auth/ci-cd-auth). If your own Codex renews the sign-in at the same moment as a task, one of the two can fail. Then try again. If this happens often, use a sign-in of its own.

Codex has no safe switch for some files. If your Codex folder holds one of these, omnitrix does not use the sign-in, and says so:

- `AGENTS.md` or `AGENTS.override.md`
- `.env`
- `hooks.json` or `managed_config.toml`
- skills of your own in the `skills` folder, but only when omnitrix cannot turn them off: when they are too many for one command line, or when Codex starts through a batch file that omnitrix cannot bypass

omnitrix looks again before every task. If you add such a file later, the account stops until you remove the file or run `omnitrix login codex`.

It also cannot use a Codex that is signed in with an API key, that keeps its sign-in in the keychain of the operating system, or that is too old to know the two flags. In each case, `omnitrix login codex` works as before.

A worker can read the sign-in file. In tasks that only read, the sandbox of Codex stops a command from writing, but not from reading: with Codex 0.167.1 on Windows 11, a command in the read-only sandbox printed a planted `auth.json`. In code tasks on Windows, a command that the reviewer model of Codex allows runs without a sandbox. omnitrix hides tokens in the answers that it shows, but the text has reached the model by then. A sign-in of its own does not change what a worker can read, because it can open `~/.codex` by its full path as well. It changes this: the tasks renew a file of their own, so a renewal that goes wrong does not sign your own Codex out. See [What a worker can see of your home folder](privacy-and-security.md#what-a-worker-can-see-of-your-home-folder).

`omnitrix handover` is different: it opens Codex for you to work in, so with this sign-in it is your own Codex with your own settings.

A second ChatGPT plan of yours needs a sign-in of its own: `omnitrix add codex --label "My second plan" --login`. Only one account can use the sign-in of your own Codex.

## Where keys are stored

- With `--key-env`, omnitrix does not store the key at all. It reads the variable each time.
- When you give neither `--key` nor `--key-env`, `omnitrix add` uses the provider's usual environment variable if it is set.
- Avoid `--key <value>`, because the key then appears in your shell history.
- Stored keys are plain text in `~/.omnitrix/secrets.json`, not in the keychain of the operating system. On macOS and Linux only your user account can read the file. On Windows, omnitrix leaves its permissions as Windows sets them.
- `OMNITRIX_HOME` keeps the data of omnitrix in another folder.

A `--base-url` must start with `https://`, because the key is sent with every request. `http://` is accepted only for this computer or the local network: `localhost`, `127.0.0.1`, a name without dots or ending in `.local` or `.localhost`, or a private address such as `192.168.1.20`.

## OpenRouter without credits

An OpenRouter key without credits can use only the models whose id ends in `:free`.

```bash
omnitrix add openrouter --key-env OPENROUTER_API_KEY --free-only
omnitrix set <id> --free-only
omnitrix set <id> --no-free-only
omnitrix models <id> --refresh
```

With `--free-only`, omnitrix keeps only the free models, also when it refreshes the list. `--no-free-only` turns this off, and the refresh afterwards brings the paid models back. Other providers do not mark which of their models are free, so the setting is refused for them.

## The same key twice

Adding the same provider again with the same key variable is refused, because a second account on the same key shares its limits. Pass `--id` to add one on purpose.

Free tiers are often limited per organization, so more keys from the same organization give no extra quota.

## Rename an account

The name is what the dashboard, `pool_status` and the command line show. The id stays the same.

```bash
omnitrix rename <id> "<name>"
```

You can also do it on the dashboard: open the menu at the top right of the account card (the ⋯ button) and choose Rename. Enter, Done or leaving the box saves the name. Escape or Cancel keeps the old one. With the keyboard, Enter, Space or the Down arrow opens the menu, the arrow keys move between its items, and Escape closes it.

- A name can use any language and emoji, also emoji built from several characters, such as families, skin tones and flags.
- It can have up to 48 characters. Each emoji counts as one.
- omnitrix removes control characters and the invisible characters that reverse or hide text, joins runs of spaces, and refuses a name with nothing visible in it.
- Some systems, such as Windows, show a flag as its two letters. The name keeps the flag.
- A team account takes its name from the team file.

## Your Claude subscription as a worker

A Claude Code account on your own Claude subscription uses the same 5-hour and weekly limits as the Claude session that leads omnitrix, whichever model it runs. So it is not free. Anthropic does not document whether Sonnet or Haiku use those limits more slowly than Opus.

For these reasons `omnitrix init` never adds it, and `omnitrix add claude-code` prints a warning. `--model sonnet,haiku` gives it Claude Code's model aliases.

omnitrix gives such an account a task only when no other account can take it:

- While any other account could take the job, even a busy one, the job waits for that account.
- When the others rest for a short while, the job waits for them.
- A copy of a task with `copies` goes to it only when the other accounts have no further model to offer.
- A task that names the account with `use`, or names the route `claude`, goes to it directly.

`omnitrix disable <id>` stops it from taking work, and `omnitrix enable <id>` turns it on again.

A Claude Code account with a base URL drives the coding plan of another provider instead, and is ranked like any other account.

### The advisor

`omnitrix set <id> --advisor opus` turns on Claude Code's advisor for that account. On review and reasoning tasks, omnitrix passes `--advisor opus` to Claude Code, whose main model then consults Opus at decision points.

- The advisor is an experimental Claude Code feature, and every consultation also counts toward your plan limits.
- Claude Code expects the advisor to be at least as capable as the main model. omnitrix does not compare the two, so choose one that is. Haiku cannot act as an advisor.
- On every other task, and after `--advisor off`, omnitrix starts Claude Code with `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1`. So an advisor saved in the account's own Claude Code settings does not run either.
- `pool_status`, `omnitrix list` and the dashboard mark the account as using your Claude limit and show its advisor.

### Check the terms

Anthropic's help center says that `claude -p`, signed in with a Claude plan, draws from the plan's limits ([Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)). Anthropic's Consumer Terms do not allow automated access to its services except where Anthropic permits it. Read both and decide whether this use fits your plan.

## Your Google plan through the Antigravity CLI

`omnitrix add antigravity --login` gives public tasks to `agy`, the command line program of Google Antigravity, on your own Google plan. This is experimental: it was built from Google's documentation and tested with a stand-in, not yet with the real program and a real account.

1. Install `agy`. It is a separate program: the Antigravity app and the Antigravity IDE do not contain it. Google's [installation page](https://antigravity.google/docs/install) gives the command, on Windows `irm https://antigravity.google/cli/install.ps1 | iex` in PowerShell, on macOS and Linux `curl -fsSL https://antigravity.google/cli/install.sh | bash`.
2. Open a new terminal and run `omnitrix add antigravity --login`. This starts Google's own `agy login`, which opens your browser.
3. Run `omnitrix test antigravity`, which sends one small request.

What to know before you decide:

- **Terms.** Google's [terms for Antigravity](https://antigravity.google/terms), read on 24 December 2026, allow another tool to start the unchanged program, also without a person at the terminal. They forbid the use of its sign-in inside other software, sharing or pooling plans between people, and use as a bare model connection. omnitrix only starts the program and never looks for its sign-in. Google has suspended accounts for breaking these rules, and users have reported suspensions that they consider mistaken.
- **Training.** On personal accounts Google uses prompts to improve its products and models, and people may read them, unless you turn this off with "Enable Telemetry" in the `/config` of `agy`. omnitrix cannot see that setting, so the account takes only public tasks. If you turned it off, `omnitrix set antigravity --no-trains-on-data` opens it to private tasks.
- **One account.** `agy` keeps its sign-in in the system's store for secrets, once for each user of the computer and shared with the Antigravity app. A second Antigravity account in omnitrix on the same computer would use the same plan.
- **What a worker may do.** Reviews and text tasks may only read. Code tasks may also change files in their own worktree. Commands, web pages and MCP servers are refused in both, and paid AI credits stay unused.

## A Grok, Copilot or Google AI Ultra plan through OpenCode

OpenCode can sign in to some plans itself, so omnitrix can use them through an OpenCode account. This has not been tried with a real plan yet; the steps come from the documentation of OpenCode and the providers, read on 25 December 2026.

1. Install OpenCode with `npm install -g opencode-ai` and run `omnitrix add opencode --login`. OpenCode then asks for the provider. If it does not offer your plan there, its documentation describes the command `/connect` inside OpenCode.
2. Name the model for omnitrix, as OpenCode writes it: `omnitrix model opencode <provider/model> --add`. Take out `default` with `omnitrix model opencode default --remove` if OpenCode should never choose by itself.
3. Run `omnitrix test opencode`.

| Plan | What the providers say |
|---|---|
| SuperGrok or X Premium | [xAI offers its plans inside OpenCode](https://grok.com/news/grok-opencode). You can choose in your account whether your content is used for training |
| GitHub Copilot | [OpenCode signs in to Copilot](https://opencode.ai/docs/providers/) with a GitHub account that has access to Copilot Chat. GitHub may train on prompts of individual plans unless you turn that off |
| Google AI Ultra | [A pilot by Google](https://blog.google/innovation-and-ai/technology/developers-tools/google-ai-ultra-eligible-coding-agents/) until 9 January 2027, with an allowance of its own. Google uses these prompts to improve its models, also through human review. The announcement names OpenCode, but not other tools that start OpenCode |

- **Privacy.** An OpenCode account takes only tasks marked public. If none of the plans and models it uses trains on your prompts, `omnitrix set opencode --no-trains-on-data` opens it to private tasks. Do not do that with Google AI Ultra or with free models.
- **Rights.** Reviews and text tasks can only read and search the task's folder. They cannot change files, run commands, open web pages or use MCP servers, whatever your settings in OpenCode allow. Code tasks keep OpenCode's usual tools in their own worktree.
- **Secrets in the repository.** A review gets a copy of the last commit, so a `.env` file that git ignores is not in it. If a `.env` file is committed, OpenCode cannot open it in a review, but its search can still show lines of it, and OpenCode has no setting against that. Keep such files out of git.
- **Your own account only.** The providers do not allow sharing a sign-in.

## Your GitHub Copilot plan

`omnitrix add copilot --login` gives public tasks to `copilot`, GitHub's own command line program, on your Copilot plan. This is experimental: it was built from GitHub's documentation and tried only with a stand-in, never with the real program or a real Copilot account.

1. Install the program with `npm install -g @github/copilot` (Node.js 22 or later) or, on Windows, `winget install GitHub.Copilot`. The `copilot` command that VS Code adds is only a launcher, and omnitrix passes over it.
2. In GitHub's billing settings, look at the budget for AI credits. With a budget of $0 that stops usage at the limit, GitHub charges nothing beyond the plan.
3. Open a new terminal and run `omnitrix add copilot --login`. This starts GitHub's own `copilot login`, which opens your browser. Afterwards omnitrix shows the name of the GitHub account that signed in.
4. Run `omnitrix test copilot`, which sends one small request.

What to know before you decide:

- **Cost.** Every task spends AI credits of your plan, by the model and the number of tokens. One credit is worth $0.01. omnitrix tells Copilot to stop a task at 200 credits, or $2; the answer in progress still finishes, so a task can use a little more. Copilot Pro includes 1,500 credits a month, which is seven tasks that reach the limit. Most tasks should need less, but this has not been measured. A task that gets near the limit has to finish early, so split large tasks. The limit counts for each job: a check, every copy and a second try on a stronger model are jobs of their own, each with up to 200 credits.
- **Models.** Without a chosen model, GitHub picks one, the only way that the free and the student plan offer. On a paid plan you can add one with `omnitrix model copilot claude-haiku-5.5 --add`; `/model` inside `copilot` lists those of your plan.
- **Terms.** GitHub's documentation, read on 24 December 2026, offers the program for [scripts and automation](https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/run-cli-programmatically), which is how omnitrix starts it, and as an agent inside [third-party tools](https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-cli#use-copilot-cli-via-acp). Its [Terms of Service](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) allow one person per login and one free account per person, and its Acceptable Use Policies forbid reselling access and excessive automated use. With a plan from your employer, the rules of your organization apply too, and it can switch the program off.
- **Training.** On the individual plans GitHub may train on prompts and answers unless you turn that off in your [Copilot settings](https://github.com/settings/copilot). omnitrix cannot see that setting, so the account takes only public tasks. If you turned it off, or have a Business or Enterprise plan, `omnitrix set copilot --no-trains-on-data` opens it to private tasks.
- **What a worker may do.** Reviews and text tasks may only read the task's folder. Code tasks may also change files in their own worktree. Commands, web pages, MCP servers, skills and sub-agents are off in both. omnitrix sets this with the options that GitHub documents; whether the real program keeps to them has not been checked. Hooks that an administrator installed for the whole computer still run; Copilot has no way to switch them off.
- **Which account.** Only the one you signed in with `omnitrix login`. By itself, Copilot [looks further](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli): first for a token in `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`, then for its own sign-in, and last for the one of the GitHub CLI (`gh`). omnitrix removes those variables and hides `gh` from Copilot. On Windows it does that by leaving out the folder of `gh`; if `git` or `node` is only there, as with Scoop or Chocolatey, omnitrix says so at the sign-in and in a failure. Before every task it also asks Copilot which account it would use, which spends no credits. If that is not the account you signed in, or Copilot does not say, the task does not start and the message tells you why. Your own Copilot settings do not apply either, because each account has its own folder.

## Provider terms

omnitrix uses the providers' own CLIs and the API addresses that you choose, with credentials that you enter yourself or that are already set in your environment variables. It has no way to import the login of another person.

- OpenAI, Google, Anthropic and GitHub all prohibit sharing a consumer account, so connect only accounts that you own. A friend who wants to contribute should use an API key billed to them.
- Anthropic permits Claude subscriptions for ordinary individual use only.
- Google allows other tools to start its unchanged Antigravity CLI, and has suspended accounts whose Antigravity sign-in was used inside other software. omnitrix does only the first. A Gemini API key does not depend on these terms.

## Agent CLIs: what was checked

omnitrix starts each agent CLI with flags taken from the documentation of that tool. This table shows how each one was last checked, in November 2026.

| CLI | How it was checked | Not yet confirmed |
|---|---|---|
| Codex | Every flag confirmed with the `--help` of codex-cli 0.167.1 on Windows, and used in real jobs and quota readings | |
| Claude Code | Every flag confirmed with the `--help` of Claude Code 2.1.325; `--permission-prompts` needs 2.1.259 or later. `--advisor`, used only when you set an advisor, was seen in 2.1.330 | the exact names of the token counts in its JSON output |
| Gemini CLI | Version 0.74.1 run on Windows against a stand-in for the API, not on a real account | Google now offers it mainly with Code Assist licences. It refuses to run without a terminal in a folder that it does not trust, so omnitrix tells it to trust the working copy, from which the settings of the repository are removed. Up to omnitrix 0.9.0, tasks failed with exit code 55 |
| Qwen Code | Version 0.31.1 run on Windows against a stand-in for the API, not on a real account | |
| OpenCode | `opencode run --format json --model` with the task on standard input, checked with OpenCode 1.19.6 on Windows in real code jobs | |
| Antigravity CLI | Flags, JSON input and output, settings, `agy login`, `agy models` and `agy usage --json` taken from the official documentation and release notes up to 1.6.4 in December 2026, and tested with a stand-in | everything with the real program and a real account |
| GitHub Copilot CLI | Flags, tool names, events and `copilot login` taken from the official documentation and release notes up to 1.0.129 in December 2026, and tested with a stand-in | everything with the real program and a real account |

The tests check the flags of every driver and how it reads the documented answer format. They also run the Codex, OpenCode and Claude Code drivers against fake CLIs. Only Codex and OpenCode have been run in real jobs, so treat the others as less tested. When a CLI fails, report it with the output of `omnitrix test <id>`.

The drivers depend on the current flags of those tools and may need an update when the flags change.
