# How omnitrix compares

[All pages](README.md)

Several projects connect Claude Code to other models or agents. They solve different problems, so the right choice depends on what you need.

Some smaller projects come closer to omnitrix than those in the table. [smart-subagents](https://github.com/m-esm/smart-subagents) also chooses by the quota left and checks the result. [claude-architect](https://github.com/PyModel/claude-architect) also tests the work in a clean worktree. [cc-multi-cli-plugin](https://github.com/greenpolo/cc-multi-cli-plugin) shows the models of other companies as subagents of Claude Code.

The columns on the other projects were checked on 24 December 2026 against each project's own README and documentation at its latest stable release. "Not described" means that the pages read do not mention the feature, not that it cannot exist. The omnitrix column describes the version that these pages ship with. No project here was measured against another.

| | omnitrix | [Codex plugin](https://github.com/openai/codex-plugin-cc) (OpenAI) | [oh-my-claudecode](https://github.com/Yeachan-Heo/oh-my-claudecode) | [OmniRoute](https://github.com/cheaper-inference/OmniRoute) | [T3 Code](https://github.com/pingdotgg/t3code) |
|---|---|---|---|---|---|
| What it is | MCP server and Claude Code plugin: Claude plans, other models do typed tasks, Claude reviews | Claude Code plugin that hands tasks and reviews to Codex | Claude Code plugin that runs teams of agents, with optional workers in Codex, Gemini and other agent CLIs | Self-hosted gateway: one endpoint in front of many providers | Desktop, web and phone app for running coding agents side by side |
| Claude stays the lead | Yes; when Claude's limit is used up, `omnitrix handover` opens Codex, Qwen, or a Gemini account that you marked as not training on prompts, on a brief of the session | Yes, with Codex as the only worker; `/codex:transfer` continues the session in Codex | Yes; an optional provider profile can also run Claude Code itself on another endpoint | No: Claude Code itself can run on other models | Optional: a Claude thread can delegate to other providers, and another provider can lead instead |
| ChatGPT plan through Codex, API keys and local models | All three in one pool | A ChatGPT plan or an API key, as the local Codex CLI is set up; local models not described | Codex, Gemini, Antigravity, Grok and Cursor CLI workers, and any endpoint that speaks the Anthropic API, including one on your own computer | All three | ChatGPT plan and API keys, each through its own agent; its FAQ says that local models are not supported |
| Chooses where work goes by the quota left | Yes: measured for ChatGPT plans, providers that send rate-limit headers and, experimental, Google plans, otherwise counted against limits you set | Not described | Partly: optional settings hold provider workers near a limit, or move to the next account of a provider when one is used up; it can also wait for Claude's 5-hour reset | Yes, including 5-hour and weekly subscription windows | Shows subscription limits; no automatic switching between accounts, by design |
| Code changes in their own git worktree | Every code task; `omnitrix apply` stages the changes in your checkout without a commit | No: the same checkout as Claude | Optional | No: the client applies the changes | Optional, for threads and delegated agents |
| Checks the result itself | Lists the changed files, runs the test command given with a code task on the worker's branch, and can have another model check the result | Codex reviews, including an optional review when Claude stops | Build and test checks and a verifier stage | Optional review of tool results by a planner model | Can run a project's own scripts when a worktree is created or a thread settles, and delegate reviews |
| Learns from the results that Claude accepts or rejects | Yes | Not described | Not described; it can save lessons from sessions as skills | Adapts to errors and response times; user verdicts not described | Not described |
| Keeps a task on local models, or away from providers that train on prompts | Yes, per task | Not described | A security setting blocks external model workers, and a role can be sent to an endpoint on your own computer; no rule about training described | A request can name a local model; its free-tier list records which providers disclose training, but no filter by it is described | Administrators can restrict providers; no rule about training described |
| Installation | npm package with one setup command, or the plugin; native Windows | Plugin, with the Codex CLI; Windows support not stated, though release notes list Windows fixes | Plugin and a CLI; native Windows is experimental | npm, Docker or a desktop app; Windows supported | Desktop app, `winget` on Windows, or `npx t3@latest` |
| Where prompts go | From your computer straight to each provider | Through the local Codex CLI to its provider | From Claude Code and the local worker CLIs to their providers | Through the OmniRoute proxy that you run | From the computer that runs the agents to each provider |
| Latest stable release, GitHub stars | See [releases](https://github.com/MdHashim1011/omnitrix/releases); far fewer stars than the others | 1.0.6 (8 July 2026), 36.1k | 5.29.0 (21 December 2026), 41.4k | 3.8.55 (6 December 2026), 95.9k | 0.1.17 (19 December 2026), 109.8k |

## Google Antigravity

[Google Antigravity](https://antigravity.google/docs/overview/) is not in the table because it is Google's own agent app, with its own lead agent, and not an addition to Claude Code. Its command line tool can also work for another agent, and omnitrix can use it as [one of its workers](accounts.md#your-google-plan-through-the-antigravity-cli), which is experimental. The app has things that omnitrix does not have, such as a built-in browser, agents that run in Google's cloud, and subagents that need no second account. Its paid individual plans include some models of other companies, but individual plans [take no key from a model provider other than Google](https://antigravity.google/docs/plans), while omnitrix pools the accounts you have with several companies.

## Which one to choose

- You only want Claude to hand work to Codex: the official Codex plugin is the simpler choice.
- You need one OpenAI-compatible endpoint for other applications, or want Claude Code itself to run on other models when its limit is spent: a gateway such as OmniRoute, FreeLLMAPI or OpenRouter fits better.
- You want to drive several agents by hand in one window, or follow them from your phone: T3 Code does that well, and [omnitrix works inside it](installation.md#inside-t3-code).
- You want Claude to stay in charge while your other accounts do the parts that they handle well, with Claude asked to check each result before you rely on it: omnitrix.

## Claude Code's own subagents

Claude Code can already split work across subagents, including cheaper ones such as Haiku. Without an extra plugin, every subagent is still Claude, so all of that work comes out of the same Claude usage limit. omnitrix sends the work to accounts outside that limit: a ChatGPT plan through Codex, API keys from other providers and models on your own computer.

It also does the bookkeeping that subagents leave to you:

- It reads the remaining quota where the provider reports it (a ChatGPT plan through Codex, rate-limit headers or, still experimental, a Google plan through the Antigravity CLI), and counts requests and tokens against the limits that you set for the others.
- It skips accounts that are out of quota, and slightly lowers the rank of accounts that are forecast to run out.
- It runs your tests on code changes itself when the task names a test command.
- It can have a second model check a result, and it learns from the results that Claude accepts or rejects.

Subagents remain the better choice for work that needs Claude itself.
