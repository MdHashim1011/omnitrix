<img src="https://raw.githubusercontent.com/MdHashim1011/omnitrix/main/assets/omnitrix-icon.svg" width="96" alt="The omnitrix icon: three coloured arcs, one for each AI connection, around a white core">

# omnitrix

[![MdHashim1011/omnitrix MCP server](https://glama.ai/mcp/servers/MdHashim1011/omnitrix/badges/score.svg)](https://glama.ai/mcp/servers/MdHashim1011/omnitrix)

Claude plans the work, and your other AI accounts carry it out.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/MdHashim1011/omnitrix/main/assets/job-v3-dark.svg">
  <img alt="An example job, 'add rate limiting to the public API', split by Claude into six tasks in two rounds. First, Gemini reads the exported issues, Codex writes the middleware on its own git branch, Groq drafts the changelog and a local Ollama model checks the .env file for leaked keys. Then DeepSeek reviews the middleware diff, and the edge-case task moves to GLM because Kimi is rate limited. Claude checks each result and merges the accepted branch." src="https://raw.githubusercontent.com/MdHashim1011/omnitrix/main/assets/job-v3-light.svg" width="100%">
</picture>

I built omnitrix because I repeatedly ran out of Claude credits while my ChatGPT Plus plan and my Gemini key remained largely unused.

omnitrix runs inside your normal Claude Code session. Claude splits a job into tasks. omnitrix sends each task to an account that suits it and still has quota: Codex on your ChatGPT plan, an API key such as Gemini, DeepSeek or Kimi, or a model on your own computer. Claude then reads the results and checks them. The planning and the checks still use your Claude limit. The work of the other accounts does not.

## Is it for you?

It fits if you work in Claude Code, often reach your Claude limit, and have at least one other AI account that sits idle.

It does not fit if:

- You have only a Claude plan. Claude Code's own subagents are simpler, although they use the same limit.
- Your tasks are small. Handing over one small task can use more of your Claude limit than doing it. See [the trials](https://github.com/MdHashim1011/omnitrix/blob/main/docs/benchmarks.md#when-handing-over-pays).
- You want to drive several agents by hand in one window. [T3 Code](https://github.com/pingdotgg/t3code) does that well.
- You need one API address for other applications. Use a gateway such as OpenRouter.

## Quick start

You need [Node.js](https://nodejs.org) 20 or later, Claude Code with its `claude` command, and one other AI account. Tasks that edit code also need Git and a coding tool such as Codex (`npm install -g @openai/codex`).

1. Install omnitrix in a terminal. On Windows, use Command Prompt, because PowerShell blocks `npm` with its default settings:

   ```bash
   npm install -g omnitrix
   ```

2. Connect your AI tools, API keys and local models, and Claude Code:

   ```bash
   omnitrix init --apply
   ```

   It asks at most two questions, and only `y` means yes: whether to use the ChatGPT sign-in that your own Codex already has ([what this means](https://github.com/MdHashim1011/omnitrix/blob/main/docs/accounts.md#use-the-codex-sign-in-you-already-have)), and whether to [connect itself to Claude Code](https://github.com/MdHashim1011/omnitrix/blob/main/docs/installation.md#what-setup-claude-does). If it names a sign-in command at the end, such as `omnitrix login codex`, run that too.

3. Open Claude Code, or restart it if it was open, and ask for your first task, with a file of your own project:

   > Use omnitrix to review src/cart.js

Good to know:

- An API key must be in its usual environment variable, such as `DEEPSEEK_API_KEY`. See [how to set it](https://github.com/MdHashim1011/omnitrix/blob/main/docs/installation.md#setting-an-api-key).
- A Gemini, Mistral, Antigravity or OpenCode account takes only tasks marked public, because the provider may train on prompts. If it is your only account, read [this](https://github.com/MdHashim1011/omnitrix/blob/main/docs/troubleshooting.md#only-tasks-marked-public) first.
- Something fails? Run `omnitrix doctor`, or see [Troubleshooting](https://github.com/MdHashim1011/omnitrix/blob/main/docs/troubleshooting.md).

You can also install omnitrix as a [Claude Code plugin](https://github.com/MdHashim1011/omnitrix/blob/main/docs/installation.md#install-as-a-claude-code-plugin). Use either the plugin or `setup-claude`, not both. To take omnitrix out again, see [Remove omnitrix](https://github.com/MdHashim1011/omnitrix/blob/main/docs/installation.md#remove-omnitrix).

## Every day

Ask Claude in your own words. omnitrix also asks Claude to hand over long reading, first drafts, repeated changes and reviews by itself, but Claude does not always do so. Name omnitrix in your request when you want to be sure. These commands are for you:

| Command | What it does |
|---|---|
| `omnitrix list` | Shows your accounts and what is left |
| `omnitrix dashboard` | Opens a live page with accounts and jobs |
| `omnitrix report` | Shows what the other accounts did, and how much Claude accepted |
| `omnitrix apply <job>` | Stages the work of a finished code job in your project, without a commit |
| `omnitrix handover` | Lets another account go on when Claude's limit runs out |

[All commands and settings](https://github.com/MdHashim1011/omnitrix/blob/main/docs/commands.md)

## A real run

<img src="https://raw.githubusercontent.com/MdHashim1011/omnitrix/main/assets/demo.gif" width="100%" alt="A recorded run in Claude Code. The request is to add two coupon codes to a small shop project, review cart.js for bugs and draft a changelog entry. Claude sends three tasks to omnitrix: Codex on a ChatGPT Plus plan writes the coupon code in 56 seconds, Gemini reviews the cart in 9 seconds and a local Ollama model drafts the changelog in 10 seconds. Gemini then checks the code and reports PASS. The results show that the tests passed and that Gemini found a real bug on line 11, where removing a missing item deletes the last one. Claude accepts all three results, merges the branch, and the four tests pass.">

This recording shows the waiting six times faster. The three workers used 137,597 tokens on their own accounts, while Claude read fewer than 3,000 characters of their results.

## What it saved, and what it did not

These are small samples from my own use.

- In 30 days to 24 November 2026, other accounts used 2.7 million tokens on work that Claude accepted. For this, Claude wrote 58,000 tokens and read about 22,000 tokens of results.
- In 30 days to 23 November 2026, Claude accepted all 8 Codex code jobs that it rated, but only 6 of 13 reviews by Gemini's free models.
- In one week, only 3% of Claude's requests called omnitrix. Most of the limit still went into Claude's own work in long sessions.
- In a trial with a large reading task, handing it over cost Claude about a quarter to a third less. In two small trials, handing over the only task of a session cost Claude more than doing it alone. Each was run once.

How much longer a Claude limit lasts with omnitrix has not been measured. `omnitrix report` and `omnitrix overhead` show your own figures. [More measurements](https://github.com/MdHashim1011/omnitrix/blob/main/docs/benchmarks.md)

## Safety and privacy

- Prompts go from your computer straight to the providers that you connect. omnitrix collects no telemetry.
- Tasks are private by default, which keeps them away from accounts flagged as possibly training on prompts. The flags are defaults, so check the terms of your providers. A task marked `secret` stays on local models.
- Code tasks run on their own git branch, in a separate checkout. omnitrix never merges anything.
- Workers and test commands run on your computer, and omnitrix does not sandbox the tests. Use it only on repositories whose tests you would run yourself.
- Use only accounts that you own. Saved keys are plain text in `~/.omnitrix/secrets.json`. Keys in environment variables are not stored.

[Privacy and security](https://github.com/MdHashim1011/omnitrix/blob/main/docs/privacy-and-security.md), [provider terms](https://github.com/MdHashim1011/omnitrix/blob/main/docs/accounts.md#provider-terms)

## How it compares

Checked on 24 December 2026 against the documentation of each project. "Not described" means that the pages read do not mention it. The [full comparison](https://github.com/MdHashim1011/omnitrix/blob/main/docs/comparison.md) has more rows and versions.

| | omnitrix | [Codex plugin](https://github.com/openai/codex-plugin-cc) | [oh-my-claudecode](https://github.com/Yeachan-Heo/oh-my-claudecode) | [OmniRoute](https://github.com/cheaper-inference/OmniRoute) | [T3 Code](https://github.com/pingdotgg/t3code) |
|---|---|---|---|---|---|
| What it is | Claude hands tasks to your other accounts | Claude hands tasks to Codex | Teams of agents in Claude Code | A gateway in front of many providers | An app for running agents side by side |
| Claude leads | Yes | Yes | Yes | No | Optional |
| Chooses by the quota left | Yes | Not described | Partly, optional | Yes | No, but it shows the limits |
| Own git worktree for code | Always | No | Optional | No | Optional |
| Learns from what Claude accepts | Yes | Not described | Not described | Not described | Not described |

If you only want Claude to hand work to Codex, the official Codex plugin is the simpler choice.

## Limits

- Quota is measured for ChatGPT plans, where it includes what you use in ChatGPT itself, for providers that send rate-limit headers and, still experimental, for Google plans through the Antigravity CLI. For other accounts it is an estimate against the limits that you set.
- Only Codex, Gemini, Ollama and OpenCode have been used with real accounts. Other providers and agent CLIs are covered by automated tests only.

Planned next: friend nodes, where a friend lends capacity from their own computer, with a local model or an API key that is billed to them, and with a daily cap that they can pause at any time. ChatGPT, Claude and Google plans cannot be lent, because the terms of their providers do not allow it.

## Documentation

[All pages](https://github.com/MdHashim1011/omnitrix/blob/main/docs/README.md), among them [Accounts](https://github.com/MdHashim1011/omnitrix/blob/main/docs/accounts.md), [Handing work over](https://github.com/MdHashim1011/omnitrix/blob/main/docs/delegating.md), [Code jobs](https://github.com/MdHashim1011/omnitrix/blob/main/docs/code-jobs.md), [Quotas and waiting](https://github.com/MdHashim1011/omnitrix/blob/main/docs/quotas.md) and [Team mode](https://github.com/MdHashim1011/omnitrix/blob/main/docs/team.md).

To work on omnitrix itself, see [CONTRIBUTING.md](https://github.com/MdHashim1011/omnitrix/blob/main/CONTRIBUTING.md). To report a security problem, see [SECURITY.md](https://github.com/MdHashim1011/omnitrix/blob/main/SECURITY.md).

## License

Apache-2.0. Copyright 2026 Mohamed Hashim.

omnitrix is an independent project. It is not affiliated with OpenAI, Google, Anthropic or any other AI provider, or with Cartoon Network and Warner Bros. Discovery. Product names and trademarks belong to their respective owners.
