# Task templates

Each template is a `dispatch` task. Replace the parts in angle brackets, and write each path in a list as its own string. Keep the acceptance line concrete: it is what you, and a `check` worker, judge the result by. Add to the prompt any constraint or decision from this conversation that the worker needs, because it sees nothing else.

## Summarize files you will not edit

```json
{
  "title": "Summarize <area>",
  "type": "long_context",
  "files": ["<first path>", "<second path>"],
  "prompt": "Read the listed files. For each file, give its purpose in one sentence, then list its main exported functions, classes or settings with one line each (at most 8 per file; say how many more there are). End with the three facts a developer changing <area> must know. At most 60 lines in all. Do not quote code longer than one line.",
  "acceptance": "Covers every listed file with its purpose and its main exports, names how many exports were left out, and stays within 60 lines."
}
```

## Find the cause in a long log

```json
{
  "title": "Triage <test or job> failure",
  "type": "reasoning",
  "files": ["<path to the log>"],
  "prompt": "This log is from <what ran>. Find the first error that explains the failure, not the errors that follow from it. Quote the line or lines that show it (at most 10), name the file and line in our code it points to if any, and give the most likely cause in two sentences. If the log does not show the cause, say so and say what to log or run next.",
  "acceptance": "Quotes the first causal error with its source if the log shows one, and gives a likely cause; or says the evidence is missing and names the next step."
}
```

## Write tests for existing code

```json
{
  "title": "Tests for <module>",
  "type": "code",
  "repo": "<absolute repo path>",
  "files": ["<source file>", "<an existing test file to copy the style from>"],
  "test": ["<test program>", "<first argument>", "<second argument>"],
  "prompt": "Add tests for <functions> in <source file> to <test file>, following the style of <existing test file>. Cover <cases>, including <edge cases>. Change only <test file>; do not change the source code. All new tests must pass. If a case shows a bug in the source, do not add a failing test for it: describe the bug, the input and the expected result at the end of your answer.",
  "acceptance": "Only the test file changed, the new tests cover the listed cases and pass, and any bug found is described with its input and expected result."
}
```

Use `test` only for a repository whose tests the user would run: omnitrix runs it on this computer without a sandbox. The worktree has no installed packages, so for an npm project use `["npm", "install-test"]`; for other projects use a command that installs what the tests need first.

## The same change in many files

Split the files into groups, one task per group, so the tasks run in parallel without touching the same file. Keep files that depend on each other (a function and its callers, a type and its uses) in the same group.

```json
{
  "title": "<change> in <file group>",
  "type": "code",
  "repo": "<absolute repo path>",
  "files": ["<first file of this group>", "<second file of this group>"],
  "test": ["<test program>", "<argument>"],
  "prompt": "In the listed files only, <exact change>. Example, before: <before>. After: <after>. Do not change anything else, including formatting.",
  "acceptance": "Every occurrence in the listed files is changed as in the example, no other file or line changed, and the tests pass."
}
```

Leave out `test` when the repository has no tests the user would run.

When you would check the change with a script of your own, such as old against new behaviour or edge cases, ask for that check in the prompt instead: "Also write <test file>, which compares the result with <the old version or the cases>." Let `test` run it. Then read the test beside the `diff`: a test that checks too little proves nothing.

## Independent review

Put the change in a file first with git's own option (for example `git diff main --output=<path to the diff>`), so every reviewer sees exactly what changed. In Windows PowerShell, `>` saves another text format.

```json
{
  "title": "Review <change>",
  "type": "review",
  "copies": 3,
  "files": ["<path to the diff>", "<first changed file>", "<second changed file>"],
  "prompt": "The diff shows a change that must <what it must do>. Review the change, using the full files for context. List real bugs, security problems and missed edge cases. For each, give the place as path:line (the path as listed and the line in that file, not in the diff), an exact quote of it, a concrete input or state that fails, and a fix. No style remarks. If you find no real problem, answer only: no findings.",
  "acceptance": "Each finding names a file, a line, a concrete failure and a fix, with no style remarks; or the answer is: no findings."
}
```

Check every finding against the code first, and rate each copy.

## Second opinion on a plan or answer

```json
{
  "title": "Second opinion: <topic>",
  "type": "reasoning",
  "prompt": "Question: <the question>. Constraints: <what must hold, and what was already decided>. Proposed answer: <the plan or answer, with only the context a newcomer needs>. Judge it by <criteria, such as correctness, risk, cost>. Find what is wrong, missing or risky, and say what you would do instead. If the answer is correct, say so and explain why.",
  "acceptance": "Names concrete problems with reasons and an alternative, or explains why the answer holds under the stated constraints."
}
```

## Data you will process

```json
{
  "title": "List <items> in <area>",
  "type": "bulk",
  "files": ["<first path>", "<second path>"],
  "prompt": "List every <item> in the listed files, once each: an <item> is identified by <what makes two entries the same>. At most 200 entries; if there are more, list the first 200 in file order and set more to true.",
  "output_schema": {
    "type": "object",
    "properties": {
      "items": {
        "type": "array",
        "maxItems": 200,
        "items": {
          "type": "object",
          "properties": { "file": { "type": "string" }, "line": { "type": "integer" }, "name": { "type": "string" } },
          "required": ["file", "line", "name"]
        }
      },
      "more": { "type": "boolean" }
    },
    "required": ["items", "more"]
  },
  "acceptance": "Every <item> in the listed files appears once with its file and line, or the first 200 do and more is true."
}
```

`get_results` reports in `structured` whether the answer matched the schema (`status`, `errors`) and gives the parsed `value`. A match means the shape is right, not that the entries are: spot-check some against the files. When its `note` says the value was left out of the preview, call `get_results` with `full` true for that job.

## Research on the web

```json
{
  "title": "Research <question>",
  "type": "reasoning",
  "web": true,
  "prompt": "Answer this question from web pages: <question>. Prefer the official source over articles about it, and pages from after <date>. For each finding give one sentence, the page address and the date of the page when it shows one. Where sources disagree, give both. End with what you could not find. At most 40 lines.",
  "acceptance": "Every finding has a page address that supports it, official sources come first, and the gaps are named."
}
```

## First draft of documentation or text

```json
{
  "title": "Draft <document>",
  "type": "writing",
  "check": true,
  "escalate": true,
  "to_file": true,
  "size": "large",
  "files": ["<first source>", "<second source>"],
  "prompt": "Write <document> for <audience>, based only on the listed files. <Structure, length and tone>. Do not state anything the files do not support; leave out what they do not say. End with <last section>.",
  "acceptance": "Follows the requested structure and length, ends with <last section>, and holds nothing that is not part of the document."
}
```

With `to_file` everything the worker writes lands in the file, so ask for nothing beside the document. For a short text that you will edit in full, leave out `to_file` and ask for a list headed Sources after the draft, which gives the file behind each factual statement. Collect the original job id: if the check fails, `get_results` also returns the stronger attempt. Review the draft against the sources before you use it, and rate both attempts.
