# Troubleshooting

[All pages](README.md)

Start with these two commands:

```bash
omnitrix doctor        # check the setup, sends nothing
omnitrix test <id>     # send one small request to an account
```

`doctor` shows whether a request of an account was refused because of its sign-in, whether the account is resting, whether its key is there, whether its program is installed and whether anybody has signed in. It does not check disabled accounts, and it exits with code 1 when any check fails. Only `omnitrix test` proves that an account works. `omnitrix test --all` checks every enabled account in turn and also exits with code 1 when any fails, so it suits a weekly scheduled check.

## PowerShell says that running scripts is disabled

Run the commands in Command Prompt instead. The [default execution policy](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies) of Windows blocks the script files that npm installs for PowerShell.

## npm ends with `EACCES` on macOS or Linux

Follow [npm's guide](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally), which recommends installing Node.js with a version manager.

## `setup-claude` does not find Claude Code

The `claude` command is not on your PATH. Install the Claude Code CLI and run `omnitrix setup-claude` again, or use the [plugin](installation.md#install-as-a-claude-code-plugin) instead.

## `init` finds nothing

Connect one of these first, then run `omnitrix init --apply` again in a new terminal:

- a ChatGPT plan: install Codex with `npm install -g @openai/codex`
- an API key: see [Setting an API key](installation.md#setting-an-api-key). `omnitrix providers --free` lists providers with a free tier
- a local model: install and start Ollama, and pull a model

## Codex is not installed

`omnitrix list`, `pool_status` and the dashboard then show the account as not installed, and omnitrix gives it no tasks. Install the program with `npm install -g @openai/codex`, then run `omnitrix login codex`. For other agent programs, the message names the command.

## Claude does not use omnitrix

- Restart Claude Code after the setup. It reads the tools when it starts.
- Claude does not always hand work over by itself. Name omnitrix in your request: "Use omnitrix to review src/cart.js".
- Run `omnitrix list` to see whether an account is ready.
- Small tasks stay with Claude on purpose. See [When Claude hands work over](delegating.md#when-claude-hands-work-over).

## An account is shown as not signed in

Run `omnitrix login <id>`, even if you already use that tool. omnitrix keeps a separate profile for each account. For Codex, `omnitrix login codex --existing-signin` can use [the sign-in you already have](accounts.md#use-the-codex-sign-in-you-already-have) instead.

An account that already uses that sign-in is different: `omnitrix login` would give it a sign-in of its own. Run `codex login` to sign your own Codex in again, then `omnitrix test codex`. If Claude names `omnitrix login codex` right after an update, restart Claude Code first: an older omnitrix can still run in it, and it does not know about your sign-in.

## An account is shown as not checked yet

omnitrix has no answer from this account on record yet, so it does not call it ready. Run `omnitrix test <id>`, or give it a task. After an update from an older version, accounts can show this until their next answer.

## The key is not found

omnitrix reads the key from the environment variable each time, and Claude Code passes on only the variables that existed when it started. Open a new terminal and start Claude Code from it. See [Setting an API key](installation.md#setting-an-api-key).

## Only tasks marked public

A Gemini, Mistral, Antigravity, Copilot or OpenCode account takes only tasks marked public, because the provider may train on prompts, and every task is private unless it says otherwise. After an update from 0.9.0 or older, `omnitrix list` names the accounts that wait for your answer. If it is your only account, you have three choices:

- Tell Claude that the task may be public, if nothing in it is confidential.
- Run `omnitrix set <id> --no-trains-on-data`, if your terms with the provider rule out training on your prompts.
- Connect another account, such as Codex or a local model.

## A job waits, or an account rests

See [When an account cannot serve](quotas.md#when-an-account-cannot-serve) and [How long a job waits](quotas.md#how-long-a-job-waits).

- `get_results` says under `waiting` what the job waits for.
- After you add a plan or a payment method at a provider, run `omnitrix test <id>` to use the account at once.

`omnitrix test` tries the next model when one gives an empty answer or has been retired. With `--model`, it tests only that model.

## An account stopped working and nothing changed on your side

Providers change their APIs without notice. `omnitrix doctor` points this out when every request since the last success of an account has failed, at least three times, with server errors, requests that the provider rejects as invalid (such as HTTP 400) or errors that omnitrix does not recognize. It then suggests running `omnitrix test` on the account.

The drivers for agent CLIs depend on the current flags of those tools. When one fails, report it with the output of `omnitrix test <id>` and the version of the tool.

## Codex refuses every command

On Windows, Codex 0.167.1 refuses every command of a read-only task, such as a review, when it has no sandbox to run it in. The worker then cannot open a file or search the repository, and the result says so under `commands_refused`. omnitrix 0.9.0 and older did not ask for a sandbox that Codex can use there, so this happened unless the profile of Codex named one.

omnitrix asks Codex to use the process isolation that is part of Windows. It needs no setup, but [the documentation of Codex](https://learn.chatgpt.com/docs/windows/windows-sandbox.md) names Windows 11 24H2 (build 26100.9278) or 25H2 (build 26200.9278) as the oldest versions that have it, so install the Windows updates first. Until then, name the files that the worker needs in the task, because omnitrix puts those into the prompt.

Codex calls this feature under development. In trials, a command took between 3 and 11 seconds.

## A long prompt fails on a local model

See [Local models](local-models.md#long-prompts-that-a-server-cuts).

## The dashboard does not open

- In the terminal of the Claude desktop app, the command prints the address instead. Ask Claude to show the dashboard.
- Nothing opens while `CI` or `OMNITRIX_NO_BROWSER=1` is set.
- If port 4590 is taken by another program, choose another one with `omnitrix dashboard --port <n>`. Stop that one with the same `--port` and `--stop`.
