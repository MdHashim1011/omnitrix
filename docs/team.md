# Team mode

[All pages](README.md)

A company that pays for API usage can share its accounts with every developer through one team file. Each developer's Claude Code can then use them without buying extra credits. The file lists the shared API accounts, the price of each model and the budgets. It never contains keys: each account names the environment variable that holds the key on the computer of each developer.

Personal subscriptions cannot be team accounts, because a seat on a plan such as ChatGPT Plus or Claude Pro belongs to one person.

## The team file

```json
{
  "version": 1,
  "name": "Acme",
  "accounts": [
    { "id": "acme-openai", "provider": "openai", "keyEnv": "ACME_OPENAI_KEY", "models": ["gpt-5.2"], "usdPerDay": 40 }
  ],
  "prices": { "gpt-5.2": { "input": 1.25, "output": 10 } },
  "budgets": { "usdPerDay": 5, "usdPerMonth": 60, "people": { "lead@acme.com": { "usdPerDay": 20 } } },
  "auditDir": "//fileserver/omnitrix-audit"
}
```

Prices are in US dollars per million tokens. On Windows, `auditDir` can be a network path such as `//fileserver/omnitrix-audit`. On macOS and Linux, use the folder where the share is mounted, such as `/Volumes/omnitrix-audit` or `/mnt/omnitrix-audit`.

## Join and leave

```bash
omnitrix team join ./omnitrix.team.json
omnitrix team join ./omnitrix.team.json --yes <review code>
omnitrix team
omnitrix usage --by person
```

The first command changes nothing. It shows:

- each shared account, and the server that its key would be sent to
- whether the environment variable of the key is set on this computer
- any team limit on the account, your budget and the shared folder
- a short review code

It warns when a server is not the provider's own address, when an account uses a variable that usually holds a personal key, such as `OPENAI_API_KEY`, and when a model has no price.

The second command joins the team. It works only with the review code of the exact contents that were shown, so a file that was edited in between is refused.

`omnitrix team` shows what you have spent today and this month. `omnitrix team leave` stops using the file.

### Your name in the team

You are identified by the email address in your global git configuration, or by your login name if none is set. `--as <name>` chooses another name. Names in the team file must match exactly, including capital letters, and omnitrix does not verify them.

## When the file changes

omnitrix records the contents of the file when you join. If the file changes later, for example when someone adds an account or changes a server address, its accounts stop loading until you review and join it again.

## What makes omnitrix refuse a file

An account in the file may not:

- have a field named like a key, such as `apiKey`, `key`, `secret`, `token`, `password` or `authorization`
- name a CLI provider such as Codex, Claude Code or Gemini CLI, or a local model server
- have a `baseUrl` that is not a valid `https://` address
- take its key from a variable for another kind of credential, for example `AWS_*`, `GITHUB_TOKEN` or a password
- send a variable that usually holds a personal key to a server other than the provider's own
- mark a provider that may train on prompts as safe for private work

omnitrix does not inspect the values of other fields, so check a team file for pasted keys yourself.

## Team accounts and your own

Team accounts are loaded from the file each time and are never saved into your own configuration. So `omnitrix set`, `enable`, `disable`, `remove`, `model` and `models --refresh` refuse to change them. If you already have an account with the same id, your own account is used, and team budgets never apply to it.

## Budgets

- `budgets` sets a daily and a monthly budget for each person. A person can have their own under `people`.
- An account can also have a limit for the whole team, `usdPerDay` or `usdPerMonth`.
- Days and months follow the local time of each computer.
- When your budget is used up, the router skips the accounts of the team. Your own accounts and local models still work. `omnitrix test` then sends nothing to the team accounts and says why.
- If budgets cannot be worked out, the team accounts are skipped rather than used.

Budgets are safeguards rather than strict enforcement. A spending limit at the provider, on the company account, remains the most reliable protection, and a team should set one as well.

### What is counted

Each answered request to a team account, including `omnitrix test`, is recorded with your name, the team, the account, the model, the tokens, the cost, the time and the job id.

- When the provider does not report the cost, omnitrix estimates it from the prices in the file. A model without a price counts as costing nothing, so every team model should have one.
- A failed attempt is recorded without a cost, although a provider may charge for one. The exception is an empty answer whose tokens the provider counted, which is recorded with its cost.
- While a request is running, an estimate of its cost, from its prompt and a fixed answer size, counts against your budget and the limit of the account in every omnitrix process on your computer. So a burst of requests cannot run far past either.
- Requests running on other computers are counted only once their records exist.
- A request can still cost more than its estimate when its prompt includes large files. A code task can cost much more, because its agent can send many requests.

The spending that `omnitrix team` and `pool_status` show is that of this computer.

## The shared folder

When the file names an `auditDir`, the records of your requests on team accounts are also copied to that folder, in one file per person. They hold no prompts or results. A record that cannot be written there at that moment is not copied later.

With the folder, omnitrix counts everyone's spending against the account limits, your personal budget also counts your records from other computers, and `omnitrix usage --team` reports on the whole team. Without it, your personal budget counts only the requests made from this computer.

- Records that are malformed, that do not belong to the file they are in, or that are dated more than five minutes in the future are ignored.
- Links and folders in the shared folder are skipped. Of a file larger than 10 MB only the last 10 MB is read, because records are added in time order and the newest spending must still count.
- The spending of other developers is read at most once a minute, or every 30 seconds while requests on team accounts are being sent. Your own spending counts at once.
- If the folder cannot be reached, account limits count only your own spending, and `pool_status` says so.
- Anyone who can write to the shared folder can affect the budgets and the account limits.
