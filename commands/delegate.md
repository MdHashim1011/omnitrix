---
description: Split a piece of work into tasks and hand them to your other AI accounts through omnitrix
argument-hint: "<the work to hand off>"
---

Hand this work to other AI accounts through omnitrix, and stay the lead who plans and checks it: $ARGUMENTS

1. Split the work into small, independent tasks. Give each a clear title, a type (`code`, `code_snippet`, `review`, `reasoning`, `long_context`, `bulk`, `writing` or `vision`), a precise prompt and an `acceptance` line that says what done means. Tasks that edit files need type `code`, the `repo` path, the `files` they need to read, in the prompt the files they may change and, where the project has tests, a `test` command; give parallel code tasks separate files. Set `privacy` to `private` for the user's own code and `secret` for confidential material.
2. Keep the planning, the tricky decisions and anything that needs this conversation's context for yourself. Delegate the bulk work: reading, drafting, boilerplate, tests and first drafts.
3. Call `dispatch` once with all independent tasks and `wait` true. It chooses the accounts itself and brings the results. Call `get_results` only for jobs that are still pending, or when the answer holds only job ids.
4. Check every result against its acceptance line. For code jobs, read `verify`: the changed files, files the task did not name, the test result, `also_changed` and `lockfiles`. Rate each job with `rate_result`, in the same message as your next tool call; to retry rejected work on another model, pass `accepted` false, a note, `retry` true and `wait` true.
5. Bring the accepted code jobs into the repository with `omnitrix apply <job ids>`, which stages them without a commit, or merge their branches yourself (`git merge omnitrix/<job id>`); combine by hand what it reports as a conflict, regenerate a lockfile that several jobs changed and check it with `omnitrix lockcheck`, then run the project's tests and report what was done.
