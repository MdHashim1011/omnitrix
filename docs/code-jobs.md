# Code jobs

[All pages](README.md)

omnitrix never merges anything. Claude reviews the work, and you decide what to keep.

## Where the work happens

Each code task runs on a new branch in its own git worktree, a separate checkout of your repository. Two workers never share a checkout, and none of them works in yours. The branch starts from the commit that was current when the job began. When the task names a file that has changes since then, or that is not in the commit, the result says so under `not_seen`.

Other tasks that name a repository and go to an agent CLI run in a temporary copy that is removed afterwards. The copy is taken at the last commit. The files that the task lists are copied into the prompt from your working tree, including changes that are not committed.

## Who can take a code task

- Agent CLIs that can edit files, such as Codex.
- Accounts with an API in the OpenAI format, Gemini included, when [OpenCode](https://opencode.ai) is installed: `npm install -g opencode-ai`. Examples are DeepSeek, GLM, Kimi, Qwen, Groq, OpenRouter and a local Ollama server.

API accounts in the Anthropic format cannot take code tasks. `omnitrix settings --api-code-agent off` keeps code tasks away from API accounts.

### Code tasks through OpenCode

omnitrix runs OpenCode as the agent, with a configuration that names only the endpoint of that account and the chosen model. So no other provider receives the task, and titles and summaries go to the same model.

- The key reaches OpenCode in an environment variable of its own and is not written into the configuration.
- OpenCode runs with a home folder of its own inside the data folder of omnitrix, so it does not find your own OpenCode settings and keys in their usual place. See [what a worker can see of your home folder](privacy-and-security.md#what-a-worker-can-see-of-your-home-folder).
- Each job gets a new home folder, which is removed when the job ends, because OpenCode keeps every session in it, prompt included. A folder left behind by a crash is removed by a code task that runs more than 24 hours later. Only the packages that OpenCode downloads for a provider are kept between jobs.
- A Gemini key goes through Google's own adapter, because Gemini 3 needs it for tool calls.
- The model has to make tool calls. omnitrix skips a local model whose server reports that it cannot. Small local models often fail at it even when their server says they can.

This was checked on 24 November 2026 with OpenCode 1.19.6 on Windows, where a free Gemini key created a file in the branch of a job.

## What omnitrix checks

omnitrix checks the branch itself rather than relying on the report of the worker. It lists the files that changed and, when the task named its files, the changed files that the task did not name. When the worker changed or committed something inside a submodule, omnitrix names that folder too: such work is in the checkout only, not in the commit of the job.

### The test command

When the task gives a `test` command, such as `["npm", "test"]`, omnitrix runs it in the worktree of the job after the worker finishes. It reports whether the test passed, its exit code and the end of its output, without terminal color codes. `get_results` waits for the test, and the dashboard shows the result as "Checked by omnitrix".

The worktree is a fresh copy without installed packages. For a Node.js project use `["npm", "install-test"]`, which installs them first.

The test runs the code of the worker on your computer, without a sandbox. omnitrix leaves out the environment variables that it recognizes as keys or passwords, gives the test an empty home folder of its own, and sets a time limit equal to the job limit but at most one hour. `cancel_job` stops it, also when it runs in another omnitrix process on this computer. Name a test only for repositories whose tests you would run yourself.

### Did the test fail before the job?

When the test fails, omnitrix runs the same command once more on the commit that the job started from. It uses a clean checkout of its own, with the same time limit, environment and empty home folder, and removes that checkout afterwards. The answer is in the summary and under `test.before`:

| `status` | Meaning |
|---|---|
| `passed` | The command passed there, so the change of the worker most likely broke it. A test that fails only now and then can give the same picture. |
| `failed` | It failed there too. `same_failure` says whether omnitrix found a difference. |
| `unknown` | It could not be checked, and `reason` says why. The job is then treated as before: a failed test is a failed test. |

How much `same_failure` tells you depends on `compared`:

- `tests`: omnitrix could read the names of the failing tests from both outputs. Tests that fail only now are listed under `new_failures`, and then `same_failure` is false. This works for Vitest and pytest, and only when the names in the output match the total that the program prints.
- `exit_code`: only the exit codes were compared. Many programs give the same code for one broken test and for a hundred, so the worker can still have broken something. The end of the earlier output is shown next to the new one, so compare the two.

A failure that was there before does not make `apply` refuse the job, and it does not send a task with `escalate` to a stronger model. This matters when the task is to repair that very test: if the worker does not manage it, the failure is the same as before and no stronger model tries. Use `check` with an acceptance line for such a task.

Packages are not installed for you there either. If the worker installed packages in its own checkout and the test command does not install them, the command fails in the clean checkout for want of them. omnitrix notices files that the worker left and that the clean checkout lacks, and answers `unknown`. With `["npm", "install-test"]` both runs install their own.

The second run takes about as long as the first, and `get_results` waits for it. Its result is used again for ten minutes for jobs with the same starting commit, command and time limit, and `reused` marks that. `cancel_job` stops it and keeps the failed result. If omnitrix itself stops meanwhile, the failed result is kept as well, `omnitrix clean` removes the leftover checkout, and `omnitrix rebase` runs the test again when the branch already starts from the current `HEAD`.

### Two jobs that changed the same file

When two finished jobs in the same repository changed the same file, and neither started from the result of the other, `get_results` lists the other job under `also_changed` for each of them. Copying the files of one job over the other's would lose work without a warning, so the two changes have to be combined, for example with a merge.

Rejected jobs, jobs whose branch was deleted, and files that both jobs left with the same content are not listed. A job is compared with at most the 50 newest finished code jobs of the same repository. omnitrix looks for them among the 50 newest jobs of any kind and all other jobs of the last week.

### Changes after the check

omnitrix records the commit that it checked and tested. `get_results` warns under `changed_since_check` when the branch later gets a commit that omnitrix did not check, or when a tracked file in the checkout is changed and not committed. A merge takes only the commits of the branch, while the test ran in the checkout, so the test result may not describe the code that you would merge.

New files that nobody added to git, such as the build output of a test, are not counted. The dashboard shows the same warning. Jobs that finished before version 0.8.6 have no recorded commit and show no such warning.

## Take the work

There are two ways: `git merge omnitrix/<job id>`, or `omnitrix apply`.

```bash
omnitrix apply <job> [<job> ...]
omnitrix apply <job> --dry-run     # only show what would happen
```

`apply` brings the work of one or more finished code jobs into the repository folder that the tasks named. It combines the jobs inside git's own storage first, together with what you have already staged, and touches your files only when everything fits. It takes only the commit of each job, and two jobs may change different parts of one file.

When it succeeds, the changes are staged and not committed, so you choose the commit message. On a conflict it changes nothing, names the job and the files, and exits with code 1.

It does not run your tests. Each job was tested alone on its own branch, which says nothing about the combination, so run them afterwards. It needs Git 2.40 or later.

### Limits of `apply` that you should know first

- **Do not save files in that folder while the command runs.** Git checks all files first and then writes them, and an edit saved between the two is replaced without a word. In a test with 300 files that moment lasted a few tenths of a second; it is longer with more files or on a busy computer. `git checkout` has the same gap.
- **If git stops part of the way**, for example because another program holds a file open on Windows, the command puts back what was written. It puts back only files that are missing or hold exactly what the change brings. Every other file stays as it is, and the command names it. This includes a file whose git filter does not give the same content back, which may then still hold the change.
- **If the computer or the command stops during the write**, nothing is put back. `git status` shows what is left, and git's `index.lock` stays until you delete it, which is safe only when no git program is running.
- **To take the changes out again**, use the git command that `apply` prints, but only before you commit, edit or create any file, because git replaces an ignored file without a word.
- **Other git commands are refused meanwhile.** `apply` holds git's own lock on the index, and a second call or another git command that changes the index fails. Git does not hold that lock while a `pre-commit` hook runs, so work that you apply at that moment goes into the commit being made.
- **In a sparse checkout**, changes to files outside the chosen folders are staged, but the files do not appear in the folder.

### What `apply` refuses

It refuses a job:

- that was rejected, whose test did not pass, or whose branch or checkout changed after omnitrix checked it. A test that failed in the same way before the job is no reason to refuse
- that would replace an edit that you have not staged or a file that git does not track
- that would write through a link that leads out of the folder, or bring back a file that you deleted without telling git
- that has names that differ only in letter case, where git is set to ignore case, as on Windows and macOS
- that changes a file on which git or a coding agent acts without being asked

The last group is: `.gitattributes` or `.mcp.json`, anything in a `.claude`, `.cursor` or `.husky` folder, the settings of pre-commit and lefthook, and anything in the folder of the repository that `core.hooksPath` names, among others. A name that Windows reads as one of these, such as the short name `CLAUDE~1`, is refused too. So is any name with `~` and a number in that place, such as `a~1.txt`. Read such a change and merge the branch yourself.

Files that ordinary work changes, although agents take them as instructions or programs run what they say, are only named in the result. Examples are `CLAUDE.md`, `package.json` and `.github/workflows`. Neither list is complete, so this does not replace a review.

A job without a test is accepted, and the result mentions it. So is a job whose test [failed before the job too](#did-the-test-fail-before-the-job), because such a test says as little about the work as no test. There is no option for this: the note in the result names the job and tells you to read the change. A job that Claude has not rated is accepted as well.

`omnitrix clean --branches` does not recognize work brought in with `apply` as merged, so it keeps those branches until you delete them.

## When your repository has moved on

When the repository has newer commits than the job started from, `get_results` says so under `behind`: how many there are, and which of the job's own files they changed. If any did, the code that Claude would review and test is not the code that a merge would produce.

```bash
omnitrix rebase <job>
```

This replays the commit of the job onto the current `HEAD` in a separate checkout and moves the branch only when that succeeds. It then lists the changed files and runs the test of the job again. A check by another model is dropped, because it looked at the code before the rebase.

On a conflict it changes nothing, lists the conflicting files and exits with code 1. Merge the job by hand then, or try it again from the current `HEAD`. When the branch already starts from the current `HEAD`, the command moves nothing. If the last test of the job was interrupted or cancelled, or the look at the starting commit was, it runs that test again.

The dashboard shows the same warning on the job, with the command to run, and looks again at most every 30 seconds. Rejected jobs are left out, since nobody will merge them.

### When `rebase` refuses

It exits with code 1 and changes nothing when the job cannot be rebased, for example because its branch is gone or already merged, or because its test or check is still running. The new checkout replaces the old one, so it also refuses while the old checkout holds:

- changes that are not committed
- files that git does not track and that the last test of the job did not leave there
- any file that git does not track or ignores and that was put there after that test, such as a file of your own or a `.env` file. It looks at every depth, also inside a folder that git does not track at all, such as `node_modules`

It refuses as well when the branch holds more than the one commit of the job, because only that commit is replayed. Put a later change into the same commit with `git commit --amend`.

The command never uses the `.git` file in the checkout of the worker, because the worker could have changed it. It reads that checkout through the git folder that omnitrix recorded when it made it, with git hooks turned off.

## Changes in the shared git folder

The checkout of a job shares the git folder of your repository, and some of what is written there makes git show something else than is there. omnitrix does not use replaced objects (`refs/replace`) or grafts (`info/grafts`), so a worker cannot hide a changed file from the check with them.

Your own git does use them. `get_results` therefore names what changed there while the job or its test ran: `refs/replace`, `info/grafts`, `shallow`, `info/attributes`, `info/exclude` and `info/sparse-checkout`. omnitrix does not say who changed it, since another program can write there too, and it removes nothing. Look at these before you read a diff or merge. `git replace -d <id>` removes a replacement. A file whose name is in `info/exclude` is not in the commit of the job.

In a repository that keeps its references in the reftable format, replaced objects are not named.

### Git settings and hooks

Git runs programs that the settings of a repository name, such as filters, hooks and merge drivers. All checkouts share these settings. So a worker that can run commands without a sandbox can plant a program there, and your next git command would start it as you. An OpenCode worker in a code task can do that, and so can the test command, because it runs code that the worker wrote. Codex can do it when its reviewer model lets a command run outside the sandbox. On Windows this holds for every command of a code task that it allows, because there is no sandbox for it.

omnitrix compares them before and after every job that runs in a checkout, whether the job is done, failed or cancelled, and also for jobs that only read:

- `.git/config`, `config.worktree` and the files that they include
- the hooks folder, and another folder inside `.git` that `core.hooksPath` names
- the settings and hooks of submodules, in `.git/modules`, and the settings of submodules in other checkouts

When a hook changed, or a setting that can make git run a program, `get_results`, the dashboard and the summary start with a warning. It names the files, settings and hooks, and never a value, because a value can hold a password. The change may be your own, for example a `git config` you ran meanwhile, so the warning says only that it was made while the job ran. If you did not make it:

1. use no git command in the repository yet
2. open the named files in an editor and take out what you did not put there
3. look at your own `~/.gitconfig` too, which omnitrix does not compare

For other settings, such as `user.email` or `branch.main.remote`, there is one line without a warning. When a worker fetches a submodule in its checkout, git also writes the address of the submodule into `.git/config`. That gives no warning as long as it is the address that `.gitmodules` in the checkout names. A change to `.gitmodules` itself is among the changed files of the job.

After a code job that is done, omnitrix also looks where the `.git` file of each submodule in the checkout leads. When that is a folder where git does not keep a submodule, the warning names the submodule and the folder, because a `git status` of yours in the checkout would read the settings there. The same goes for the `.git` file of the checkout itself, also after the test, and when the job failed or was cancelled: the warning says where it leads, or that it is gone.

omnitrix never changes these files. Its own git commands run no hooks and no file monitor. While a job runs, omnitrix compares the settings again before each of its git commands in the same repository, so another job, `omnitrix apply` or a rebase does not start a program that the worker names meanwhile. They do not use a filter, merge driver, signing program or network program that changed during a job, and go on with the filter or merge driver from before. This holds until you allow the new settings: `omnitrix git-settings` lists them, and `omnitrix git-settings --allow` lets omnitrix use them again, also while the job still runs. `--allow` takes only settings that the command has listed as they are now. When one is new or changed since then, or was never listed, it allows nothing, lists them and ends with an error, so look at them and run it again. Hooks are not in this list, because omnitrix never runs them. A submodule is a repository of its own here: its settings are held for tasks and commands in the submodule, and allowing them in the outer repository allows them there too. omnitrix never lets git look for edits inside a submodule, since git then starts another git that reads the settings there. Until you allow them, every later job in the repository, `pool_status` and `omnitrix doctor` say so in one line.

omnitrix never stores or writes files without a filter that it leaves out for this reason. When files in the repository ask for such a filter in their attributes, a code job there is not started, or fails and keeps its checkout, and `apply` and rebase change nothing. Each names the filter and the way out. A filter that had a program before the change goes on with that one. Git LFS is left out in this way only after a change to one of its settings that name a program: `lfs.customtransfer.<name>.path` and `.args`, `lfs.extension.<name>.clean` and `.smudge`, and `lfs.standalonetransferagent`, also with an address, as in `lfs.<address>.standalonetransferagent`. What Git LFS writes by itself, such as `lfs.<address>.access` after a sign-in, changes nothing. While a credential helper, `core.askPass` or `core.sshCommand` is left out, Git LFS cannot sign in for omnitrix, so a file that it still has to download is missing.

omnitrix looks at up to 1,000 folders below `.git/modules`, 1,000 included files and 64 MB of settings from one file. When a job goes past one of these limits, the warning says that not all settings could be read, and omnitrix starts no git in the repository until you run `omnitrix git-settings` and then `omnitrix git-settings --allow`. A repository that is past a limit before a task starts cannot be used in one. The same goes for a pipe or a device in place of a settings file. In a submodule whose `.git` file, or the folder it names, has one, or leads to a network folder, omnitrix starts no git, and the commit of the job keeps the commit of the submodule from before.

Not covered:

- A setting that is written in the very moment a git command of omnitrix starts, after the look at the settings and before git reads them, counts for that one command. The next command leaves it out.
- omnitrix compares settings, not the program behind one. When a setting that you had already names a script that the worker can write to, a change to that script is not noticed.
- A job whose omnitrix process was stopped has no comparison.
- omnitrix compares the settings of the repository of the task, of all its checkouts and of its submodules. It does not compare those of another repository, such as the outer one when the task is in a submodule, or one that keeps its `.git` folder inside your files.
- With a git older than 2.31, omnitrix still warns, but its own commands use a changed filter.
- A worker without a sandbox can do anything that you can, so it can also run `omnitrix git-settings --allow`. When the list of settings that are left out is deleted or shortened without this command while omnitrix runs, omnitrix puts it back and says so. After a restart it cannot notice that.

If you use replacements or grafts yourself, they stay as they are. omnitrix then sees the real history and files instead, so a branch that is merged only through a replacement or graft counts as not merged. A job cannot start where the current commit needs a replacement because the real object is missing.

## Lockfiles

Lockfiles such as `package-lock.json`, `Cargo.lock` or `go.sum` get their own check. Two jobs that each add a package both change the lockfile, and combining lockfiles by hand rarely works.

For up to 20 lockfiles that a job changed, `get_results` lists under `lockfiles` up to 20 packages each that the job added, changed and removed, counts the rest, and says whether it only added. "Changed" means that an existing version was replaced by another, or that a version was kept but with another source or hash, or without the hash that it had. It also means that a folder or a dependent package got another of the versions that were there already, and for Composer that a package kept its version with other `autoload`, `bin`, plugin or download settings, because Composer takes these from the lockfile.

omnitrix reads `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml` (versions 6 and 9 of the format, which pnpm 8 and later write), `Cargo.lock`, `poetry.lock`, `uv.lock`, `go.sum`, `composer.lock` and `Pipfile.lock`. Others, such as `bun.lock` or `Gemfile.lock`, are flagged for review by hand.

A worker writes these files, so a job's lockfiles are compared in a process of their own, with a limit of 1 GB of memory, one minute for each file and three minutes for all files of a job. The server goes on meanwhile. A file that goes over a limit, is larger than 32 MB (8 MB for `Cargo.lock`, `poetry.lock` and `uv.lock`) or is written in a way that the package manager does not use is reported as not checked, never as unchanged.

When two jobs changed the same lockfile, omnitrix asks Claude to:

1. merge the other files, and not combine the lockfile
2. run the package manager once to regenerate the lockfile
3. run `omnitrix lockcheck`

`omnitrix lockcheck` compares each changed lockfile with `HEAD`, or with the revision given by `--base`, and prints what was added, changed or removed. It exits with code 1 when an existing package changed or was removed, or when a lockfile was deleted or could not be checked. A regenerated lockfile should normally only add packages, so look at any change it lists before you commit.
