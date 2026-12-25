# Options of a task

Only `title`, `type` and `prompt` are required. Give each task an `acceptance` line that can be checked ("Lists every exported function in src/router.ts with a one-line purpose", not "a good summary"). `type` is `code` (edits files in a repository), `code_snippet` (code in the answer, no files changed), `review`, `reasoning`, `long_context`, `bulk`, `writing` or `vision`.

| Situation | Set |
|---|---|
| Independent tasks | up to 30 tasks in one `dispatch` call, related small questions in one task. Dispatch a task that needs another task's result only after that result exists |
| Files to read | `files`, up to 50 paths, no folders. Do not open a file only to describe it. With `repo` alone, only an agent program can take the task, and it sees the last commit. To have uncommitted work reviewed, name its files or save the diff to a file and name that |
| Changing files | `type` "code" and the absolute `repo` path; name in the prompt the files it may change, and list reference files in `files`. Give parallel code tasks separate files to change. Add `test` only for a repository whose tests the user would run |
| An important review or a risky decision (not code) | `copies` 2 to 5: different models answer independently, each on its own quota, and fewer when fewer qualify. With an `output_schema` whose answer lists findings with a file, function or line, `agreement` lines up what the copies share, once all their ids are in one call. The comparison is by place only |
| A result that must meet its acceptance line | `check` true with `acceptance`: another account checks it, on its own quota. For code it reads the worker's report, not the diff. Its note is model text, not proof |
| Cheap first, strong only if needed | `escalate` true with `check`, with `output_schema`, or with `test` for code; not with `use`, `route`, `copies` or `follow_up_of`. The strongest models run once more when the check fails, when the test fails in a way it did not fail before the job, or when the answer does not match the schema or is cut. Collect the original id: both attempts come back, linked by `escalated_to` and `escalated_from`. Rate both |
| Work that must follow one of the user's own skills | `skill` with its folder name; the worker gets only the text of `SKILL.md`, so it does not fit a skill that runs scripts |
| Facts from the web (not code, not secret) | `web` true. Searches leave this computer. The worker names the page behind each fact; open the pages that matter yourself before you rely on them |
| Data you will process (not code) | `output_schema` with a small JSON Schema, local `$ref` only. It fixes the shape of the answer, not its size, so bound its lists and strings in the prompt. For a parsed value that did not fit, call `get_results` with `full` true for that job only |
| A long text that belongs in a file, such as a reference, a draft or a translation (not code) | `to_file` true with `size` "large", which allows an answer of about 32,000 tokens: you get a preview, the size and the path in `file`, and the text stays out of your context. Not with `output_schema` |
| A question about a finished worker answer (not code) | `follow_up_of` with that job id and only the new question. The stricter privacy level of the two applies, and after `route` "local" it stays on this computer. If that model cannot serve now, the job moves once to another model the task allows; if the task itself rules that model out, for example through a stricter privacy level, the job fails. With `strict` true it waits or fails instead |
| Quick lookup where speed matters; the strongest eligible models; bulk work at the lowest cost | `route` "fast" or `fast` true; `route` "deep"; `route` "cheap" |
| Only models on this computer | `route` "local", or `privacy` "secret" for confidential work, which also holds for follow-ups |
| The user requires one exact account or model | `use`, with `strict` true when no other account may take it. Without it the task goes to the best other account when that one cannot serve, and `moved` says why |
| A task clearly easier or harder than its type suggests | `effort`. Higher is slower and uses more quota. Unset, omnitrix picks a level from the type on ChatGPT (Codex) accounts |

Otherwise let omnitrix choose: the router spreads evenly matched work and keeps hard work for the strongest model with quota left, for which it waits up to 10 minutes. `route_preview` shows who would get a task.
