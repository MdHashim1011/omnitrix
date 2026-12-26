# Installation

[All pages](README.md)

## What you need

- Node.js 20 or later.
- Claude Code, with its `claude` command on your PATH.
- At least one other AI account: an agent CLI such as Codex, an API key, or a local model server that is running.
- For tasks that edit code: Git and an agent CLI such as Codex. An API account in the OpenAI format edits code through [OpenCode](https://opencode.ai), so it needs that installed.

An agent CLI is a program in the terminal that can read and edit files with an AI model, such as Codex or Gemini CLI. A ChatGPT plan is used through Codex. If you do not have it yet, install both at once: `npm install -g omnitrix @openai/codex`.

## Install from npm

```bash
npm install -g omnitrix
omnitrix init --apply
```

1. `npm install -g omnitrix` installs the command.
2. `omnitrix init --apply` connects the AI tools, API keys and local models that it finds. In a terminal it asks up to three questions, and only `y` or `yes` means yes:
   - whether omnitrix may use the sign-in of your own Codex, if there is one
   - whether to connect omnitrix to Claude Code, as `omnitrix setup-claude` does
   - whether to sign in to Codex now, if omnitrix has no sign-in for it yet
3. Restart Claude Code, because it reads the omnitrix tools when it starts. Then ask it, for example: "Use omnitrix to review src/cart.js".

If something is still missing, the last lines of `init --apply` say what to do, such as `omnitrix login codex`. If it finds nothing that can work for omnitrix, they name two ways to start. Until an account is signed in, `pool_status`, `omnitrix list`, the dashboard and the status line show it as not signed in.

On Windows, use Command Prompt, because PowerShell blocks `npm` and `omnitrix` with its default settings. For more on this, or for `EACCES`, see [Troubleshooting](troubleshooting.md).

### Connecting Claude Code

`init --apply` changes your Claude Code settings only when you say so:

- In a terminal it asks once: `Connect omnitrix to Claude Code? [y/N]`. Only `y` or `yes` means yes. It does not ask again when that is done, when Claude Code has the omnitrix plugin, or when there is no `claude` command.
- `omnitrix init --apply --setup-claude` does it without the question, for example in a script. `--no-setup-claude` leaves it out.
- Where nobody can answer, it changes nothing and names the command: `omnitrix setup-claude`.
- When you start omnitrix with `npx`, it does not connect it, because the folder that `npx` uses may be deleted.

### What `setup-claude` does

- It registers omnitrix with Claude Code as an MCP server. MCP is the way in which Claude Code talks to other programs.
- It adds a status line. If you already have one of your own, it leaves that alone.
- It adds the [reminder hook](delegating.md#the-reminder-hook).
- It installs the [delegation skill](delegating.md#the-delegation-skill) as `omnitrix-delegation` in Claude Code's personal skills folder. Every run replaces that copy, so run it again [after an update](#update).

`--no-statusline`, `--no-hook` and `--no-skill` skip a step. `--scope user|project|local` chooses where the server is registered. `--dry-run` only prints what would be done. If you already had a settings file for Claude Code, the first run keeps a copy of it next to it, as `settings.json.bak-omnitrix`. `--remove` takes everything out again: see [Remove omnitrix](#remove-omnitrix).

### Update

```bash
npm install -g omnitrix@latest
omnitrix doctor
```

Close Claude Code before the first command and start it again at the end. npm replaces omnitrix, but not the copy of the skill in Claude Code's folder. If doctor says that the skill is from another version, run the command that it prints. It leaves out the parts that you do not use.

When you forget it, Claude tells you once after each start of omnitrix. If you changed the skill yourself, `setup-claude` keeps your text beside the new file, as `SKILL.md.bak-omnitrix`.

The [plugin](#install-as-a-claude-code-plugin) brings its own skill and does not need this.

## Install as a Claude Code plugin

In Claude Code 2.1.275 or later, this installs the plugin in one step:

```
/plugin install omnitrix --marketplace MdHashim1011/omnitrix
```

From a terminal, these two commands do the same:

```bash
claude plugin marketplace add MdHashim1011/omnitrix
claude plugin install omnitrix@omnitrix
```

Then connect your accounts:

```bash
npx omnitrix init --apply
```

Know this about the plugin:

- It starts omnitrix from npm with `npx`, so it needs Node.js 20 or later as well.
- It brings the MCP server, [four commands](delegating.md#plugin-commands), the skill and the reminder hook, but no accounts. An [experimental part](delegating.md#handing-over-subagents-experimental) that offers the subagents of Claude to your other accounts is off until you turn it on.
- Each plugin version starts exactly the omnitrix version that it was released with. A new release reaches you when Claude Code updates the plugin.
- The `omnitrix` command itself comes only with the npm installation. Without it, put `npx` before every `omnitrix` command in these pages. The messages of `init`, `add` and `login` already do so.
- Run such an `npx` command in your home folder, not in a project that you do not trust. npx starts a package named omnitrix from the project's own `node_modules` when there is one, and downloads from the registry that the project's `.npmrc` names. For the commands that work on the current folder, such as `omnitrix handover`, use the npm installation.
- Do not run `omnitrix setup-claude` next to the plugin. It would add the server, the skill and the hook a second time.
- The plugin does not add the status line. Only `setup-claude` does.

## What `omnitrix init` does

`omnitrix init` looks for three things:

- the agent CLIs that omnitrix supports, on your PATH
- the API keys in the usual environment variable of each provider, for example `DEEPSEEK_API_KEY`
- the local model servers that answer at their default addresses

It also shows which of them are already connected. Without `--apply`, it does not create, change or start anything.

With `--apply`, it connects each new one in the same way as `omnitrix add <provider>` with no other options. It does not add an API account when the provider refuses the key or cannot be reached. It shows only the names of environment variables, never their values. It stores a reference to the variable rather than the key, so the variable must also be set where Claude Code starts omnitrix.

### Tools that it lists but does not add

| Found | Why it is not added |
|---|---|
| Google Antigravity CLI (`agy`) | You should decide after reading [its terms and what happens to prompts](accounts.md#your-google-plan-through-the-antigravity-cli). The Antigravity app or IDE alone is not listed, because neither contains `agy` |
| GitHub Copilot CLI (`copilot`) | Experimental and never tried with a real account. Every task spends credits of your plan, and GitHub may train on prompts: read [what to know first](accounts.md#your-github-copilot-plan). The `copilot` launcher of VS Code alone is not listed |
| GitHub Models | `GITHUB_TOKEN` is often set for other tools |
| Cloudflare | Its address needs your account id |
| Gemini CLI while `GEMINI_API_KEY` is not set | It cannot run without a key |

You can add each of them yourself: see [Accounts](accounts.md).

Claude Code is not listed, because it leads the work. As a worker it would spend the same Claude quota.

### Sign-ins

CLI accounts that do not use an API key, such as Codex, OpenCode and Qwen Code, need `omnitrix login <id>` once before they can run jobs. For Codex, `init --apply` offers to do that at once, with the official `codex` program. Its last lines name each account that is still not signed in.

When your own Codex is already signed in with a ChatGPT plan, `init --apply` first asks whether to use that:

```
Use that sign-in for omnitrix, without your Codex settings? [y/N]
```

- `y` connects Codex at once, and no other sign-in is needed.
- `n` or Enter keeps the two apart. Then omnitrix needs a sign-in of its own, which it offers at the end.
- `omnitrix init --apply --existing-signin` answers yes and `--no-existing-signin` answers no, without the question.
- Where nobody can answer, such as in a script or when Claude runs the command, omnitrix does not take the sign-in. It prints the command that does: `omnitrix login codex --existing-signin`.

[Accounts](accounts.md#use-the-codex-sign-in-you-already-have) explains what omnitrix does with it, and when it cannot use it.

### The dashboard after setup

When `init --apply` finishes, it opens the [dashboard](dashboard.md) in your default browser, even if nothing is connected yet.

- `--no-open` skips this.
- In the terminal of the Claude desktop app, it prints the address instead.
- It does not open a second tab when one is already open.
- It does not start the dashboard when `CI` or `OMNITRIX_NO_BROWSER=1` is set.

### The setup time

When `init --apply` connects the first accounts on a computer, it records in `setup.json`, in the data folder of omnitrix, when it started and finished. The first time Claude then accepts a job that was sent after setup began, omnitrix adds that time and the id of the job. So the time from setup to the first useful result can be measured. `omnitrix doctor` shows both on one line. The record is never replaced and does not leave your computer.

## Setting an API key

`omnitrix providers` names the environment variable of each provider. On Windows, this saves a key for your user account, in Command Prompt and in PowerShell:

```bash
setx DEEPSEEK_API_KEY "your-key"
```

On macOS and Linux, add this line to the file that your shell reads when it starts: `~/.zshrc` for zsh, `~/.bashrc` for bash.

```bash
export DEEPSEEK_API_KEY="your-key"
```

A terminal that is already open does not see the new variable. Open a new one, run `omnitrix init --apply` there, and start Claude Code from it, because omnitrix reads the key from the variable each time.

A key typed into a command can stay in the history of your shell, and a line in a startup file is plain text. Keep both private.

## Install from GitHub

The same package is attached to each GitHub release:

```bash
npm install -g https://github.com/MdHashim1011/omnitrix/releases/latest/download/omnitrix.tgz
```

### Check the download first

Each release from version 0.1.21 on also has `omnitrix.tgz.sha256`, the SHA-256 checksum of the package. Download both files from the release page and let your computer calculate the checksum:

```bash
certutil -hashfile omnitrix.tgz SHA256
shasum -a 256 omnitrix.tgz
```

The first command is for Windows, the second for macOS and Linux. The value must match the one in `omnitrix.tgz.sha256`. Then install the file that you checked:

```bash
npm install -g ./omnitrix.tgz
```

## Remove omnitrix

```bash
omnitrix setup-claude --remove
omnitrix dashboard --stop
npm uninstall -g omnitrix
```

Run the first command before the others. It takes out of Claude Code what `omnitrix setup-claude` added: the MCP server, the status line, the reminder hook and the delegation skill. Your own status line, hooks and files stay as they are. It first copies your settings to `settings.json.bak-omnitrix-remove` in the same folder, and it says what it removed. Add `--dry-run` to see what it would do.

If you installed the plugin, run `claude plugin uninstall omnitrix@omnitrix` instead of the first and the last command.

These stay in the folder `.omnitrix` in your user folder, or in the folder that `OMNITRIX_HOME` names:

- your accounts
- the keys that omnitrix saved
- the sign-ins of the agent programs
- the job history

Delete that folder yourself if you no longer need them.

## Inside T3 Code

[T3 Code](https://github.com/pingdotgg/t3code) runs Claude Code with its normal configuration. Once omnitrix is registered with Claude Code, Claude threads in T3 Code can use it with no extra setup.

This was checked on Windows in November 2026:

- With T3 Code 0.1.11 and Claude Code 2.1.328, a Claude thread found all eight omnitrix tools, read the pool, sent a task that omnitrix routed to a free Gemini key, and collected and rated the result.
- On 23 November 2026, with Claude Code 2.1.330, a Claude thread sent a change to a CSV parser with a test command. Codex wrote it on its own branch. omnitrix reported that only the two named files had changed and that all 20 tests passed. Claude read the change and accepted it.

Codex as the lead in T3 Code has not been tested yet.

## In other MCP apps

omnitrix is an ordinary MCP server, so other apps that run local MCP servers can use it as well. This prints the entry to add:

```bash
omnitrix mcp-config
```

The entry holds the full paths of Node.js and omnitrix on your computer, so the app can start omnitrix without your PATH or the npm command shim. omnitrix itself still looks up git and your agent CLIs on the PATH that the app gives it.

On a Mac with Node.js from nodejs.org, the entry looks like this:

```json
{
  "mcpServers": {
    "omnitrix": {
      "type": "stdio",
      "command": "/usr/local/bin/node",
      "args": ["/usr/local/lib/node_modules/omnitrix/dist/cli.js", "mcp"]
    }
  }
}
```

- Cursor reads it from `~/.cursor/mcp.json`, or from `.cursor/mcp.json` inside a project.
- The GitHub Copilot agent in VS Code reads the same shape from `~/.copilot/mcp-config.json`. The older `.vscode/mcp.json` file uses the key `servers` instead of `mcpServers`.
- Other apps keep the file elsewhere, so check their MCP documentation.

Cursor and VS Code have not been tested yet.

### OpenCode

[OpenCode](https://opencode.ai) uses a different shape. Add omnitrix under `mcp` in `opencode.json`, in the project or in `~/.config/opencode/`, with the command and its arguments in one list:

```json
{
  "mcp": {
    "omnitrix": {
      "type": "local",
      "command": ["/usr/local/bin/node", "/usr/local/lib/node_modules/omnitrix/dist/cli.js", "mcp"],
      "enabled": true
    }
  }
}
```

This was checked on 24 November 2026 with OpenCode 1.19.6 on Windows. `opencode mcp list` showed omnitrix as connected. With OpenCode's free DeepSeek V4.1 Flash model as the lead, `opencode run` read the pool, sent a task that omnitrix routed to a local Ollama model, collected the answer and rated it. The rating was saved in the job record of omnitrix.

### Limits in other apps

- The model of that app takes Claude's place as the lead. It has to handle tool calls well. In the check above, a 3B local model as the lead printed its tool calls as text instead of making them.
- The app does not update the figures for Claude's own limit, because they come from the Claude Code status line or the Claude app. `pool_status` shows the last ones that were saved.
