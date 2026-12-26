# Privacy and security

[All pages](README.md)

omnitrix sends prompts from your computer straight to the providers that you connect, and only to those. It collects no telemetry. The agent CLIs that it starts follow their own telemetry settings.

[SECURITY.md](../SECURITY.md) describes the security measures in detail and says how to report a vulnerability.

## Three privacy levels

| Level | Who may receive the task |
|---|---|
| `public` | Every account |
| `private`, the default | Not the accounts flagged as possibly training on prompts |
| `secret` | Only local models, such as Ollama, at an address on this computer (`localhost`, `127.x.x.x` or `::1`). Not Ollama's cloud models, which omnitrix knows by the ending `-cloud` or `:cloud` of their names |

`omnitrix settings --protect-private off` turns the protection of private tasks off.

## Providers that may train on prompts

omnitrix flags Mistral, the Gemini API, the Gemini CLI, the Antigravity CLI, GitHub Copilot and OpenCode accounts by default. These accounts take only tasks marked public.

An OpenCode account is flagged because you sign in to any provider or plan inside OpenCode, and omnitrix cannot see which. Some of them train on prompts. This does not concern API accounts that do their code tasks through OpenCode: for them the flag of their own provider counts.

For the Antigravity CLI, the setting "Enable Telemetry" of your Google account decides whether prompts are used. omnitrix cannot see it and assumes that it is on. See [Accounts](accounts.md#your-google-plan-through-the-antigravity-cli). For Copilot, it is a [setting of your GitHub account](accounts.md#your-github-copilot-plan). omnitrix also tells Copilot not to copy its sessions to your GitHub account; they stay in the account's folder on this computer.

- `omnitrix set <id> --trains-on-data` flags any other account.
- `omnitrix set <id> --no-trains-on-data` opens an account to private tasks. Use it when your terms with that provider rule out training on your prompts.

The flags are fixed defaults that are not checked against the current terms of each provider. OpenRouter, NVIDIA and custom providers are not flagged, so flag them yourself when their terms allow training.

A Gemini CLI account added before version 0.1.18, an Antigravity account added before version 0.8.39, or an OpenCode account added before version 0.10.0 was saved as open to private tasks without asking you. Such an account now takes only public tasks until you answer once with one of the two commands above. If you opened an account of these kinds yourself with an older version, give the command again: older versions did not note who decided. `omnitrix list` names the accounts that wait for your answer.

If one of these accounts is your only one, ordinary tasks have nowhere to go. See [Troubleshooting](troubleshooting.md#only-tasks-marked-public).

## What stays on your computer

- Job records and results stay in `~/.omnitrix` until `omnitrix clean` deletes them.
- API keys: see [Where keys are stored](accounts.md#where-keys-are-stored).
- The dashboard page keeps the last state that it showed, including account names and job titles, in the local storage of your browser until the next state replaces it or you clear the site data of its address.
- While Codex or OpenCode works on a task, its last steps are kept and shown on this computer only, and deleted when the job ends. This includes tasks without a privacy level, but not those marked `private` or `secret`.
- In [team mode](team.md), omnitrix also writes usage records, without prompts or results, to the shared `auditDir`.

## Code that runs on your computer

omnitrix has no sandbox of its own. The [test command](code-jobs.md#the-test-command) of a code task and [`omnitrix bench`](benchmarks.md#the-benchmark) run code that a worker wrote. Name a test only for repositories whose tests you would run yourself.

## What a worker can see of your home folder

A profile folder keeps the settings and the sign-in of an agent CLI apart from your own. It is not a wall around the rest of your home folder.

- **Commands.** Codex, Claude Code and Gemini CLI run with your real home folder. The commands that they run use your git name and email, your npm and pip settings and your SSH keys, as they would when you type them. omnitrix leaves it so, because private packages, private repositories and commits need them. The home folder of Qwen Code, OpenCode and the Antigravity CLI is set to the profile folder, so most commands do not find these files by themselves there, but a command that names the full path can still open them.
- **Sign-in files.** A worker that runs commands can read the sign-in files of your agent CLIs, such as `~/.codex/auth.json`, and those in the profile folders. The read-only sandbox of Codex stops writing, not reading. On Windows it also kept commands off the network when tried with Codex 0.167.1. Codex can deny single files too, but omnitrix does not use that: in the same trial on Windows, tasks then started about 20 seconds later, and some did not end. A Claude Code worker gets a rule against reading these files, those of all your accounts and the keys that omnitrix saves. For a GitHub Copilot account the rule names `config.json` in its profile folder, which may hold the token. With Claude Code 2.1.353 on Windows 11, its Read and Grep tools printed a planted sign-in file without the rule and refused it with the rule. For all agent CLIs, omnitrix looks for the tokens in what a worker sends back: see [When a worker reads a sign-in file](#when-a-worker-reads-a-sign-in-file).
- **Skills in `~/.agents/skills`.** Codex offers them to every task, whatever its profile folder is. omnitrix turns each of them off for its tasks. Skills in the repository stay. When there are too many for one command line, or Codex starts through a batch file that omnitrix cannot bypass, omnitrix hides the list of all skills instead, and a prompt that holds the name of a skill after a dollar sign can still load it.
- **Files above the worker's folder.** The working copies of omnitrix are in `~/.omnitrix/worktrees`, inside your home folder, and some tools look in every folder above the one they work in.
  - Claude Code reads `CLAUDE.md`, `CLAUDE.local.md` and `.claude/rules` there, and starts the MCP servers in a `.mcp.json`. omnitrix tells it to leave all of these out. The `CLAUDE.md` of the repository still counts. So a worker has no MCP servers at all, not even ones that you add to its profile.
  - OpenCode reads `opencode.json`, `.opencode`, `AGENTS.md` and the skills in `.claude` and `.agents` there, and starts the MCP servers that these name. According to its source, it loads their plugins too. Version 1.19.6 did this in tasks without a repository. In a repository it stops at the top folder, but according to its source, version 2.6.7 does not. omnitrix turns this off in every task, also for the `opencode.json` and `.opencode` of the repository, and names the `AGENTS.md` at the top of the repository, or else its `CLAUDE.md`, to OpenCode itself. This was tested with 1.19.6 only. With version 2, the skills of the repository are not loaded, according to its source.
  - A task without a repository runs in an empty folder inside the temporary folder of your computer. When your home folder is itself a git repository, Codex took the `AGENTS.md` and the skills from there, and Claude Code put the names of changed files in its prompt. By its source, Qwen Code takes `QWEN.md` and `AGENTS.md` from every folder above, with or without git. omnitrix now puts an empty `.git` folder in the folder of the task, where that search ends.
  - Gemini CLI and Qwen Code, by their source, load the first `.env` file that they find on the way up, which can be the one in your home folder. omnitrix puts an empty `.env` in the folder of the task, or in `~/.omnitrix/worktrees` for a working copy, so they find that one first.
- **The `.env` of the repository.** Gemini CLI and Qwen Code also load the `.env` of the folder they work in. One that names another address for the API received the key of the account, and one can replace the system prompt. Both were seen with Gemini CLI 0.74.1 and Qwen Code 0.31.1. omnitrix puts an empty `.env` into the `.gemini` or `.qwen` folder of the working copy, which these programs load instead. It is never part of the work of the task.

What still reaches a worker from your home folder and from the folders above it, apart from the profile folder of the account:

| Program | Instructions, skills, settings, hooks, extensions and MCP servers | How this was checked |
|---|---|---|
| Codex | Nothing, except skills when their list does not fit (see above) | Run with 0.167.1 |
| Claude Code | Nothing | Run with 2.1.322 |
| OpenCode | Nothing | Run with 1.19.6. Version 2.6.7: source only |
| Gemini CLI | Nothing | Run with 0.74.1 |
| Qwen Code | Nothing | Run with 0.31.1 |
| Antigravity CLI | Nothing | Documentation of December 2026, not run |

The runs were on Windows. Settings that an administrator installed for the whole computer still count.

## When a worker reads a sign-in file

A text in a repository can ask a worker to open the sign-in file of an account. omnitrix cannot stop this for every tool, but it looks for the tokens in what comes back.

Before and after each task of an agent CLI, and around each test of a job, omnitrix reads the tokens in the sign-in files of your CLI accounts into memory. It also does so before a rebase, and in `omnitrix clean` when a test left a file whose name was hidden. It never saves, logs or uploads them. If it finds one in the output of the program, in the answer, in a changed file or in the output of the test:

- It hides the token in the answer, the error, the test output, the live steps and the names of files. When a file is named after a token, the result gives only the number of changed files in place of the list that git makes.
- The result says which account it was, under `sign_in`. If omnitrix could not look through the output, it says that there. Sign out and in again there, because the provider of the worker can have received the token.
- If a changed file holds the token, omnitrix leaves the file as it is and says so in the check of the job. `omnitrix apply` refuses the job. The token is in the commit on the branch of the job, so do not merge or push that branch. Delete it after you have looked at it.

omnitrix finds a token as it is, in base64, in hexadecimal and wrapped over several lines. This is a net for accidents and simple tricks, not a wall. It does not find:

- a token that is cut in pieces, compressed, encrypted or sent away by a command
- what Claude Code, Gemini CLI and Qwen Code read without showing it in the answer, because their output holds only the answer
- a token that a test printed before the last 16,000 characters of its output. When the cut goes through a token, omnitrix hides the rest of it, but does not report it.
- a token in the live steps when the program renewed its sign-in during the same task. The answer, which comes after the task, is covered.
- tokens in the keychain or another store of the operating system, which is where the Antigravity CLI keeps its sign-in, and Claude Code on macOS
- the token of a GitHub Copilot account, which may be in a store of the operating system or in its profile folder. omnitrix does not read it.
- your own sign-in files that no omnitrix account uses

omnitrix looks through 20 MB of changed files for each job. When there is more, or a file cannot be read, the check of the job says so. From one sign-in file it takes about 20 tokens, each with at least 20 characters, and it remembers the last two versions of the file until it restarts.

## Programs left running by a worker

An agent CLI or a test command may start helpers in the background, such as a server or a file watcher, and exit without stopping them. omnitrix stops them when the tool exits, unless a helper has left the process group or the Windows job object of the tool.

- On macOS and Linux, it stops the process group of the tool.
- On Windows, it runs the tool through a small helper program that places it in a Windows job object, which Windows closes when the tool exits.

### The Windows helper program

No program file ships in the package. omnitrix builds the helper with the C# compiler that comes with .NET Framework 4 on Windows 10 and 11. The source is in [`src/contain.ts`](../src/contain.ts). The helper is kept in `%LOCALAPPDATA%\omnitrix`, or in `bin` under the data folder of omnitrix when that variable is not set.

- The MCP server starts the build in the background when it starts, so the compiler does not hold up other tool calls. A tool that runs before that build ends starts a build of its own, which holds up the server until it ends.
- If the helper cannot be built, or Windows will not run it, for example because of an AppLocker policy, omnitrix says so once per run, when a tool first needs it. Tools then run without it, and their helpers keep running until omnitrix exits.
- Tools also run without it, and without a message, when Windows refuses to create the job object.
- Inside the job, MSBuild and the C# compiler would keep build servers that another job could connect to and then lose. So these are turned off for those runs, unless you set `MSBUILDDISABLENODEREUSE` or `UseSharedCompilation` yourself.
