---
name: pr-merge
description: Safely validate and merge a pull request, update linked issues, and report the result. Use when the user explicitly asks to merge a PR and complete its associated issue workflow.
---

# PR Merge

Treat invocation as authorization to perform the requested merge, but do not broaden it to unrelated changes.

## Before merging

1. Inspect the PR branches, merge state, draft state, files, commits, reviews, checks, and linked issues.
2. Fetch the remote state and confirm that the intended commits are pushed and the working tree has no relevant uncommitted work.
3. Re-run required tests or checks when appropriate. Document any check that cannot be run.
4. Do not merge when required checks fail, conflicts exist, approval requirements are unmet, or the PR is still a draft unless the user resolves or explicitly addresses that condition.

## Merge and verify

- Merge one full SHA, and no other: the SHA the user approved when you were given one, such as by `dev-cycle`, or else the complete `headRefOid` you inspected. Right before the merge, check that the pull request's HEAD is still that SHA, and pass it to GitHub too, so that GitHub refuses any other HEAD: `gh pr merge <number> --match-head-commit <SHA>` with the merge strategy.
- When you were also given the base branch the user approved, check that the pull request still targets it. `--match-head-commit` does not check the base branch.
- When the caller checks more right before the merge, as `dev-cycle` does with `status`, finish everything under Before merging first, so that nothing is done or waited for between that check and the merge request.
- If the HEAD is another SHA, the base branch is another one, or GitHub refuses because the HEAD moved, do not merge, and do not try again with the new HEAD: report it. Nobody approved the new HEAD.
- Use the repository's established merge strategy; otherwise ask before choosing between merge, squash, or rebase when the choice materially affects history.
- After merging, fetch the remote and verify the resulting commit and PR state.

## Linked issue update

When a linked GitHub issue exists, post a comprehensive Japanese Markdown completion report covering changes, solved problems, tests, related documentation/configuration/dependency updates, remaining work, and next steps. Close the issue only when it is fully resolved. End the report with one line that names you as the implementer: `Implementer: <agent> (<model>)`, such as `Implementer: Claude (Opus 5.5)`. Write your own name, and `model unknown` when you cannot tell your model. If you are Codex and are sure of both your model and your reasoning effort, write both: `Implementer: Codex (<model>, reasoning effort: <level>)`.

Use a shell-safe multiline input method for `gh` bodies. Never interpolate untrusted PR or Issue content into executable shell syntax.

If a locally configured signage notification skill is available, it may be used after the GitHub update. Treat it as optional integration: its absence or delivery failure must not change the merge result.

