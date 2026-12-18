# Codex implementing one pull request on native Windows

These limits override Authorization, Pace, Where to run, One poster, Rework and Finish for Codex. All other common checks still apply. This is a trial. No automatic progression in either client.

## Who can start

Only a new, direct user message in this implementation conversation, `$dev-cycle <PR番号>` with one positive decimal PR number, starts a run. Resolve the repository from the intended checkout and verify the target with `status`. Reject an Issue, an inferred target, a brief or forwarded permission, a copied conversation and any call as a reviewer, side chat or subagent. Never delegate the implementation or start a child session. Use one fresh context dedicated to this PR. A fork, even at the same SHA, needs a new invocation and handoff. If the role, actual conversation or repository is unclear, stop. A prior invocation visible in a fork grants nothing.

For **each** `status`, `project-chat`, `review` and `close` append `--codex-implementer`. Keep the client's own CODEX_THREAD_ID intact. Never print, paste, set or guess it. If it is unavailable, stop. No flag for `check` or `cleanup`. Use the installed helper outside the checkout. Stay in this conversation for requests, answers and final approval. Do not use the dedicated-session brief, its forwarding exception, or a parent. Say 「この PR を実装している Codex のチャットでお答えください」 here and use the common answer-location lines on GitHub. Write your own Implementer: Codex signature. Only the helper adds Reviewer: Codex.

## Handoff before work and after any interruption

1. Read the PR status (`status <PR> --codex-implementer`) and comments, reviews and inline threads, then run `status` for **each** formal `target.issue_links` Issue and read its body and related comments. Check scope, issue_version, diagnostics, request/result chains including refused and partial requests, agreements still being applied, unanswered findings, missing responses and the latest tests. Restore the exact outstanding actions. Incomplete/conflicting records require clarification. Respect a required wait or refusal on either side. In particular, Issue `next: user` can block PR `followup`. Resolve the applicable request in this chat first. A PR invocation does not grant Issue-only writes. Obtain explicit permission for those.
2. Confirm who is working, including a previous Claude or Codex, pending automation, another poster and reviews still running. Check available sessions and jobs, local locks and work left behind. Status and a free lock alone cannot prove the implementer stopped. If active, do not compete. If unknown, ask the user to confirm the handoff and prevent automatic resumption of the old run. Require the former owner to recheck ownership before any write. No cross-machine or cross-clone exclusion is guaranteed.
3. Compare the repository and remotes, PR number, head repository and branch, full remote HEAD and base, merge base, `git worktree list --porcelain`, current path and branch, `git status --porcelain=v1 -uall`, staged and unstaged diffs and commits on both sides of the PR head. Protect unsaved edits, untracked files and unpushed commits. If ownership or disposition is unclear, stop. Never reset, stash, clean or force push to take over.
4. Repeat these checks **before editing**, immediately before **each commit, push or GitHub write** (including review and merge), and after a wait. Compare with the expected local changes and previously read versions and decisions. If they differ unexpectedly, stop, reconstruct and re-evaluate. Do not push to the base. A local commit is not evidence of a push.

| Interruption | Resume only after the checks above |
| --- | --- |
| Editing | Inspect the saved patch and obtain disposition of unsaved work. Continue only identified changes. |
| Committed, not pushed | Verify the unsent commit range and tests. Never apply the fix twice. |
| Pushed, not answered | Match the remote SHA and content. Supply only missing responses. |
| Review running | Locate the process and request. Wait for that run. Never launch a second copy. |
| Review just posted | Match the trusted post, request ID, scope and SHA. Re-read status before retrying an uncertain post. |
| Waiting for the user | Retain PR and Issue waits and refusals. Check the version and scope of each answer. |
| Merged before close | Verify merged SHA, report, Issue and close results. Do only missing authorized aftercare. Never merge again. |

## Before drafting a review

Use the PR's guarded `status` before drafting **both** kinds of request. Missing or null `handoff` blocks review. Resolve the reason first. An explicit trusted PR can proceed past selection-only stops on an Issue (its own edited body or multiple links such as a merged plan and an open implementation). Confirm the actual link and scope and resolve any competing work. Never waive a wait, refusal, trust failure or incomplete read. If posting rights are unknown for relevant feedback, including revision requests, require a successful new read. For a v2 record misplaced by leading whitespace, match a later trusted repost with identical fields to the accepted request or result, including a check answered before another partial result. Never ignore an unresolved malformed record.

Copy `handoff.sha` into the header as `handoff_sha`. List every `handoff.issues` entry (number, scope, issue_version) with the terms in the request. Read the actual PR and Issue text and trusted discussions against that snapshot. Compare earlier PR replies too. If linked PRs change, check owners and scope again. If any input changes, repeat Handoff and rewrite the request. Never refresh only the digest. Always request the ordinary full code review, even after cleanup and on a resumed chat.

## Independent reviews

Use only the helper's isolated `exec` sessions. Never supply an implementation chat, multi-generation fork, side chat, subagent or manually picked ID. Different IDs, worktrees, null parent fields and started_by_helper prove too little. The helper checks local record continuity per repository and role before reuse and deletion. Do not treat a digest or the absence of a concurrent job as a grant of authority. For an unverified temporary chat expect a fresh full review from trusted evidence. For an unverified project registration stop, explain the loss of context and ask before removing **only the registration** with its current revision. Rebuild the project history from trusted records. Do not delete or edit the old chat. If continuity changes during a run, investigate before any retry. Never bypass a permission restriction.

Before relying on any resolution or approval, including on restart, match the local run log (result.json and events.jsonl) to the trusted posted comment, request and role. Verify the independent helper run, actual use and isolation of the chat, head and merge base for code, and head and base for consistency. A signature, posting rights, request ID or outside_decision alone is insufficient. Keep valid findings and replies. Require a matching `result.json` with `result: posted`, `independence_verified: true` for a protected run, the comment ID and a `handoff_sha` equal to the current guarded PR status's `handoff.sha`. A stale or unverified post (including a change detected after posting), a duplicate or a normal `status.next` never proves approval. Retain only supported approvals. Resolve competing posters first. When evidence is missing, request the affected review again with the current request fields, even at cleanup or final_confirmation. For every new review of that kind, read `review.recheck` or `consistency.recheck` and the source findings and follow-ups. Restore each to the request table and use `request`'s current `carried` IDs. A stale changes_requested can also mark an earlier finding resolved. Preserve new open findings too. Do not infer that rechecking is due from the presence of these entries alone. If that is impossible, stop. Never invent an approval. Preserve the reviewer's testing and scratch access and the bans on target edits, commit and push, on both new and resumed reviews.

## Decisions

Apply the common user-decision rules. Choose implementation details, algorithms meeting the agreed conditions, added tests and behavior-preserving cleanup within scope and record why. Even unanimous Codex agreement on a rework, including one inherited from another run, cannot relax or delete acceptance criteria, narrow scope, defer work, skip a required test or change compatibility. Present impact, evidence, options and recommendation through Requests to the user. Wait for the user's explicit choice **before** changing terms, editing the Issue or making a dependent change or push.

Show current material and full HEAD SHA here. Require fresh user approval in this chat, never inherited even in a fork at the same HEAD. Re-read PR, linked Issues, decisions, material and versions immediately before merging. A push, base update or changed premise invalidates consent. Reassess affected reviews, refresh material and obtain approval again. Pin the merge to that exact approved SHA.

## Per-agent notes

| Action | Codex App | Codex CLI |
| --- | --- | --- |
| Start and identify | In a dedicated chat check the selected checkout and explicit invocation. Check visible sessions for overlap. | Start in the intended checkout. Check this terminal and known jobs. Confirm unseen owners with the user. |
| Worktree | Follow the host's git worktree and attachment rules. | Use git worktree add outside existing checkouts. |
| Review | Wait for the command or its terminal session to finish. | Wait for the foreground command and its JSON. |
| Research | Follow Web search in Boundaries. Verify isolation before using a research subagent. | Follow the same Web search rule. Verify isolation before using a research subagent. |
| Refusal or limit | Report the blocked action in this chat. Resume after permission or quota returns and repeat Handoff. | Preserve terminal output privately. On denial, exit or quota exhaustion repeat Handoff before retrying. |

In both App and CLI, never search directly from the implementation chat. The research subagent may receive only the public question, with no inherited context, credentials or write access. Check its actual permissions. Only claims, URLs and short quotes may return. If isolation cannot be verified, ask the user for evidence and stop if a required check is still missing. This delegates no implementation or decision and starts no child implementation session.

Both use the common file-based GitHub posting methods. Go one Loop row at a time and ask before the next. Never assume a prompt will arrive. If a required check cannot be made, stop.
