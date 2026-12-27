---
description: Have several different models review code independently, then keep only the findings that hold up
argument-hint: "[files, folder or git range; defaults to the uncommitted changes]"
---

Review the following with omnitrix, using several independent reviewers: $ARGUMENTS

1. Decide what to review. If the line above names files, a folder or a git range, use that. If it is empty, use the uncommitted changes (`git diff HEAD`); if there are none, use the last commit (`git show HEAD`). Have git write a change to a new file in the system's temporary folder with its own option, `git diff HEAD --output=<file>` or `git show HEAD --output=<file>`, because `>` in Windows PowerShell saves another text format. Do not copy code into the prompt: the reviewers read the files, and you read only what you need to check a finding.
2. Call the omnitrix `dispatch` tool with `wait` true and one task:
   - type `review`, a short title, and `copies` 3, so that up to three different models answer independently;
   - `files`: the absolute paths of the file with the change and of the changed files, new files that git does not track yet included, or of the files to review; leave out `repo`;
   - the prompt: what the code or the change must do, and "List real bugs, security problems and missed edge cases. For each, give the place as path:line (the line in the file, not in a diff), an exact quote of it and a one-sentence reason. Do not list style preferences. At most 40 lines.";
   - `acceptance`: "Each finding names a file, a line and a concrete failure.";
   - `privacy` `private`, or `secret` if the code is confidential (then only local models are used). Use `public` only for code that is already public.
3. Read the results in the answer. Call `get_results` only for jobs that are still pending, or for all of them when the answer holds only job ids. Group the findings: a finding that two or three reviewers report independently is more likely real; one that a single reviewer reports needs a closer look.
4. Check every finding against the code yourself before reporting it. A quote that `quotes` confirms needs no second look; `source` has the lines of the others. Drop the ones that are wrong, and say how many you dropped.
5. In one message, call `rate_result` for each job (accepted true if most of its findings held up, false otherwise, with a short note) and delete the temporary file.
6. Report the confirmed findings, most serious first, and say which reviewers found each one.
