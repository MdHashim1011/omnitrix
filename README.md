<h1 align="center">omnitrix</h1>

<p align="center">Claude plans the work, and your other AI accounts carry it out.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/omnitrix"><img src="https://img.shields.io/npm/v/omnitrix?style=flat-square&color=c62841&label=npm" alt="Version on npm"></a>
  <a href="https://github.com/MdHashim1011/omnitrix/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/MdHashim1011/omnitrix/ci.yml?branch=main&style=flat-square&label=tests" alt="Tests on Linux, macOS and Windows"></a>
  <a href="https://github.com/MdHashim1011/omnitrix/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-0b8299?style=flat-square" alt="Apache 2.0 license"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#see-it-run">See it run</a> ·
  <a href="https://github.com/MdHashim1011/omnitrix/blob/main/docs/README.md">Docs</a> ·
  <a href="https://github.com/MdHashim1011/omnitrix/blob/main/docs/comparison.md">Compare</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/MdHashim1011/omnitrix/main/assets/hero-dark.svg">
    <img src="https://raw.githubusercontent.com/MdHashim1011/omnitrix/main/assets/hero-light.svg" width="100%" alt="A recorded run. Claude sends three tasks to three accounts. Codex on a ChatGPT Plus plan adds two coupon codes in 56 seconds and the tests pass. Gemini reviews cart.js in 9 seconds and finds a real bug. A local Ollama model drafts the changelog in 10 seconds.">
  </picture>
</p>

I kept running out of Claude credits while my ChatGPT plan and my Gemini key sat there unused. With omnitrix, Claude Code hands work to them. You talk to Claude as before.

## Install

```bash
npm install -g omnitrix
omnitrix init --apply
```

It asks before it uses a sign-in or changes Claude Code. Answer `y`, restart Claude Code and ask:

> Use omnitrix to review src/cart.js

You need [Node.js](https://nodejs.org) 20 or later, Claude Code and one other AI account. For a ChatGPT plan without Codex on this computer, make the first line `npm install -g omnitrix @openai/codex`. On Windows, use Command Prompt. There is also a [plugin](https://github.com/MdHashim1011/omnitrix/blob/main/docs/installation.md#install-as-a-claude-code-plugin), and `omnitrix doctor` tells you what is wrong when something fails.

## What you get

- Each task goes to an account that suits it and still has quota.
- Code is written on its own git branch. omnitrix never merges it.
- Claude checks the results, and omnitrix learns which account does which work well.
- Tasks marked `secret` stay on the models on your own computer.
- When your Claude limit runs out, `omnitrix handover` lets another account go on.
- `omnitrix dashboard` shows [every account and job](https://github.com/MdHashim1011/omnitrix/blob/main/docs/dashboard.md) on one live page.

## Works with

| Your plans | Your API keys | Your computer |
|---|---|---|
| ChatGPT, through Codex | Gemini, DeepSeek, Kimi, GLM, Qwen, Groq, Mistral, Grok, OpenRouter | Ollama |
| GLM, Kimi and MiniMax coding plans | Most other OpenAI- or Anthropic-compatible services | LM Studio, llama.cpp, vLLM |

I have used Codex, Gemini, Ollama and OpenCode with real accounts. The others are covered by automated tests only. [All accounts](https://github.com/MdHashim1011/omnitrix/blob/main/docs/accounts.md)

## See it run

<img src="https://raw.githubusercontent.com/MdHashim1011/omnitrix/main/assets/demo.gif" width="100%" alt="The recording of the run in the picture above. Claude sends the three tasks, Gemini checks the code and reports PASS, Claude accepts all three results and merges the branch, and the four tests pass.">

The waiting is shown six times faster. The three workers used 137,597 tokens on their own accounts, and Claude read fewer than 3,000 characters of their results.

## Know before you start

- Large tasks pay, small ones do not. On 370 KB of source code, handing over with the coming version used 39% less of Claude's tokens (five runs each way) and took two minutes longer. The answers were equally good. In an earlier round the ChatGPT plan ran out halfway, and the saving fell to 15%. With about 100 KB the result went from 27% less to 8% more. On code, the same change in 12 files used 27% less and took more than twice as long; for one new module the saving is not certain. How much longer your limit lasts has not been measured. [All figures](https://github.com/MdHashim1011/omnitrix/blob/main/docs/benchmarks.md)
- Prompts go from your computer straight to the providers that you connect. omnitrix has no telemetry.
- Tasks are private by default, so accounts that may train on prompts do not get them. A Gemini key counts as one of these [until you change it](https://github.com/MdHashim1011/omnitrix/blob/main/docs/troubleshooting.md#only-tasks-marked-public).
- Workers and tests run on your computer. Use it on projects whose code you trust. [Privacy and security](https://github.com/MdHashim1011/omnitrix/blob/main/docs/privacy-and-security.md)

## More

[Commands](https://github.com/MdHashim1011/omnitrix/blob/main/docs/commands.md) · [Handing work over](https://github.com/MdHashim1011/omnitrix/blob/main/docs/delegating.md) · [Code jobs](https://github.com/MdHashim1011/omnitrix/blob/main/docs/code-jobs.md) · [Quotas](https://github.com/MdHashim1011/omnitrix/blob/main/docs/quotas.md) · [Team mode](https://github.com/MdHashim1011/omnitrix/blob/main/docs/team.md) · [Troubleshooting](https://github.com/MdHashim1011/omnitrix/blob/main/docs/troubleshooting.md) · [Contributing](https://github.com/MdHashim1011/omnitrix/blob/main/CONTRIBUTING.md) · [Report a security problem](https://github.com/MdHashim1011/omnitrix/blob/main/SECURITY.md)

Made by Mohamed Hashim. Apache-2.0. An independent project, not affiliated with OpenAI, Google, Anthropic, any other AI provider, or Cartoon Network and Warner Bros. Discovery.
