# When Claude's limit runs out

[All pages](README.md)

Claude leads omnitrix, so when your Claude plan limit is used up in the middle of a task, Claude stops. `omnitrix handover` lets another account carry the task on without retyping it.

Run it in a terminal, in the folder where Claude Code was working or in a subfolder of it:

```bash
omnitrix handover
```

It does three things:

1. It reads the most recent Claude Code session of that folder or of a folder above it.
2. It writes a brief of the task to a new folder of its own under `~/.omnitrix/handover` (or under `OMNITRIX_HOME`).
3. It opens the best installed Codex, Gemini or Qwen account with quota left, in the same terminal and folder, with a first message that points it to the brief.

When Claude is available again, ask it to read the brief and review the changes that the worker made.

## Options

| Option | Effect |
|---|---|
| `--print` | Prints the brief without saving it and starts no worker, so that you can read it first or paste it into another assistant |
| `--use <account>` | Chooses the account, with the same privacy and ban checks |
| `--session <id or file>` | Chooses a session by its id or by the path of its `.jsonl` file |

## Which account takes over

The account is chosen in the order that the router would use for private code work. Banned providers are left out. So are accounts flagged as possibly training on prompts, even when you turned private protection off or name one with `--use`.

The Gemini CLI has this flag by default, so a Gemini account takes over only after `omnitrix set <id> --no-trains-on-data`. That is right only when the terms of your key rule out training.

The worker runs under the profile of that account, as it does for a job. Gemini and Qwen are allowed to read the folder of the brief. A Claude Code account is never chosen, because it draws on the same limit that has run out.

## What the brief contains

- the first request that you gave Claude, and your three latest requests
- Claude's last message, and its latest plan or task list
- the notice that Claude Code showed when it stopped Claude
- the names of the files that Claude edited or tried to edit
- the current branch, the five latest commits, and the uncommitted files with a summary of the changes (for a submodule only a new commit, not edits inside it)
- the omnitrix jobs of this project that are still running, or that finished in the last day without being checked

It contains no tool output and no file contents. Each list holds at most 40 entries. The brief marks the repository and job sections as reference data, and asks the worker not to commit, push, publish or delete anything unless you ask.

Secrets: every secret pattern that omnitrix recognizes is masked before the text is shortened, and so is every key of at least 12 characters that omnitrix stores or reads from an environment variable. Other text that you or Claude quoted in the conversation stays in the brief, so do not paste secrets into the chat. `omnitrix clean` does not delete the briefs.

## Why it runs interactively

The worker runs in your terminal rather than as an omnitrix job, for two reasons:

- Claude's work in progress is usually uncommitted, and the branch of a job starts from the last commit without it.
- You see each step, and the worker's own approval rules apply, instead of unattended edits on a branch that would have to be merged later.

## How it finds the session

It looks in `~/.claude/projects`, or in `CLAUDE_CONFIG_DIR`. It passes over sessions that contain no request and sessions that Claude Code recorded for another folder.

It looks for the folder name that Claude Code gives a project, with every character other than a letter or a digit turned into a hyphen. If Claude Code stored a session under another name, for example for a very long path, pass `--session` with the path of the file.
