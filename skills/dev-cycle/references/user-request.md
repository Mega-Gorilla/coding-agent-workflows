# Recording a request to the user

While the pull request waits for something only the user can do or decide, GitHub has to show it, so that a new session knows as well. Two comments do that: the request, and later its result. `status` reads both.

There are two forms of the request. One that asks the user to check something, such as how a build behaves on a device, names each thing to check. Any other, for a decision or an operation, has none to name. The result has one form. Post them from a body file, and not while a review is running.

Give a check or an operation its own `request_id`, separate from the decision it follows. Link the decision in the new request. Leave existing records intact and post corrections as new comments.

The request is also what the user reads to decide. It opens with a summary of three lines, 要点, which the session that asks shows in the conversation as it stands, with the link to the comment: in a dedicated session, the session that started it (Who asks, in the Skill). Write it so that the user can answer from it alone.

| Request | The three lines of 要点 |
| --- | --- |
| A decision | 決めること, 勧める案と理由, 勧める案の困る点 |
| An operation | 必要な操作, 理由, しない場合にどうなるか |
| A check | 確かめる版, 確かめること, 必須かどうか |

Below it, the request explains as much as the weight of the choice needs (Decisions, in the Skill): a light one, a few lines or a short table; a middle one, a table of the choices, and a figure, such as a Mermaid diagram; a heavy one, a figure, what each choice leads to, how to undo it, the sources, and what could not be verified. Choose the kind of figure by what it shows: a flow, an exchange, a structure before and after. Put in no picture. Before you post, check the whole comment, figures included, against the list that the final confirmation material is checked against ([final-confirmation.md](final-confirmation.md)). What may not be made public goes into a private page, whatever the weight.

For an early decision, ask for the one choice that changes the next step. Describe what you tried, compare the current plan with the alternative, and explain the cost, lost guarantees and recommendation. Use the existing required decision request even at automatic pace. Include the exact Issue edits or creation that need consent in that same question. Reuse a valid answer for the same target and conditions, or a pending request, instead of duplicating it. If the decision could change an Issue's terms, save both versions in the body before asking. Keep the same baseline for any outstanding part. Trace the result by `request_id` to the original request. The PR's `head_sha` alone cannot identify the Issue version.

A record of version 2 is the first thing in its comment, with nothing before it, not even an empty line: `status` uses none that stands further down, and reads no other record in a comment that starts with one. After each post, run `status`, and go on only when `user_requests` names that comment, as the `request_event` of a request, or as the `result_event` of a result, with what you wrote. Check the request's `state` separately (Fields below). When it names the comment nowhere, `diagnostics` says why, as with `malformed_record`: post it again in a new comment.

## The request for a decision or an operation

When a consistency check asks for a decision (`needs_user_decision`), post the ordinary required v1 request on that pull request. Copy the workflow and head of the check. Do not extend v1. A helper on 0.18.0 ignores a request with unknown fields, losing the wait.

Use the same `request_id` in the v2 result and `answer_kind: decision` for the user's choice or withdrawal. Keep the answer. The current formats cannot identify which consistency check it settles. Explain the remaining hold and stop. Never repeat the question or run another review to bypass it.

````markdown
## ユーザーへの依頼

### 要点

- 決めること: <操作なら「必要な操作」。1 文>
- 勧める案と理由: <操作なら「理由」。1 文>
- 勧める案の困る点: <操作なら「しない場合にどうなるか」。1 文>

### 詳しく

- 前の依頼: <この依頼が置き換える依頼か、残りを尋ねる依頼の、リンクと request_id と、そのどちらか。なければ「なし」>
- 必要な操作や判断: <ユーザーにしてほしいこと。判断なら、決めることと、決めないとどうなるか>
- 対象 Issue の版: <条件を変える場合は Issue 番号と、その Issue の同じ status が返した issue_version、issue_version_without_body。該当しなければ「なし」>
- 選択肢: <判断なら、選択肢ごとの良い点、困る点、戻せるか>
- 理由: <何のために必要か。許可されなかった操作では、止められた理由も。判断なら、なぜユーザーが決めることなのか>
- 調べたこと: <判断なら、調べたことと出典>
- 済むまで確かめられないこと: <未検証の項目>
- 実装側の見解: <本当に必要かどうか。判断なら、勧める案と理由>

<中と重い判断では、ここに選択肢の比較の表と、図を置く。重い判断では、選択肢ごとの結果と戻し方も。画像は入れない>

回答は、この依頼をお伝えしたチャットで受けます。

<!-- coding-agent-user-request:v1
workflow_id: <workflow_id>
request_id: <request_id>
head_sha: <head_sha>
items: <items>
required: <yes か no>
state: waiting
-->

Implementer: <agent> (<model>)
````

## The request for a check

Write this one, of version 2, whenever the user is to check something, also for a single thing.

````markdown
<!-- coding-agent-user-request:v2
workflow_id: <workflow_id>
request_id: <request_id>
head_sha: <head_sha>
items: <items>
required: <yes か no>
answer_kind: verification
checks: <V1=not_checked,V2=not_checked のような、カンマで区切った一覧（カンマの後に空白を入れない）>
verified_sha: none
state: waiting
-->

## ユーザーへの確認の依頼

### 要点

- 確かめる版: <コミットの完全な SHA>
- 確かめること: <V1、V2 などの番号と、それぞれを短く>
- 必須かどうか: <必須か任意か。必須なら、どの受け入れ条件のためか>

### 詳しく

- 前の依頼: <この依頼が置き換える依頼か、残りを尋ねる依頼の、リンクと request_id と、そのどちらか。なければ「なし」>
- 確かめる版: <コミットの完全な SHA。まだ push していない場合は、そのことも>
- 理由: <何のために必要か。どの受け入れ条件や指摘に関わるか>
- 済むまで確かめられないこと: <未検証の項目>
- 実装側の見解: <本当に必要かどうか>

| 番号 | 確かめること | 手順 | 期待する結果 |
| --- | --- | --- | --- |
| V1 | <1 つの操作や条件> | <手順> | <期待する結果> |

回答は、この依頼をお伝えしたチャットで受けます。確かめていない番号があれば、そのことも教えてください。

Implementer: <agent> (<model>)
````

## The result

If a post may have succeeded, read it back first. Reuse an ID only for the same request, including its text, version, items and checks. If different operations share an ID, check for existing corrections before reissuing outstanding requests under separate fresh IDs. Preserve the text and targets. Keep every clear result, failure and refusal. Record an answer only for the request it identifies.

A reply to the old ID may fit several operations. Even identical results on the same commit cannot identify which one. Show the candidates and sources, ask if the user's intent is unclear and hold dependent work until the records establish the link. A new ID alone clears nothing. A duplicate unanswered optional request alone warrants a warning. For a formatting mistake such as a space after a comma, post a valid result for the same request, findings and checks.

Check each measurement separately. Across any number of reissues of the same operation and target, count repeated references to one original result once. If the result and known verified commit match, keep that source, the review counts and any otherwise valid approvals and final material. An unchecked item cannot erase a prior result. If sources conflict or the verified commit is unknown, keep the evidence and withhold dependent approvals and material pending verification. Reassess changes to a result or verified commit, including optional checks.

For a required result without its request, find the earlier post and check its visibility, permissions and edit history. Repeat `status` after correcting a read failure. If the original cannot be verified, show the user the remaining evidence and stop. A new question with the same ID and check numbers cannot identify the lost instructions.

Post a new comment, in this form for both requests. Never edit a record: `status` does not use an edited one.

````markdown
<!-- coding-agent-user-request:v2
workflow_id: <workflow_id>
request_id: <request_id>
head_sha: <head_sha>
items: <items>
required: <yes か no>
answer_kind: <verification か decision か criteria_change か operation>
checks: <V1=passed,V2=not_checked のような、カンマで区切った一覧（カンマの後に空白を入れない）。依頼に番号がなければ none>
verified_sha: <確かめたコミットの完全な SHA か unknown か none>
state: <answered か declined か withdrawn>
-->

## ユーザーへの依頼の結果

- 結果: <判断に必要な要点。確認なら、番号ごとの結果>
- 確かめた版: <確認なら、ユーザーが確かめたコミットの完全な SHA。まだ push していない場合は、そのことも。特定できなければ「不明」と、その理由。確認でなければ「なし」>
- 確かめていないこと: <依頼したことのうち、回答に含まれなかったもの。なければ「なし」>
- 回答の出どころ: <依頼をユーザーに示したセッションのチャットでの、ユーザーの回答。専用のセッションで進める場合は「この PR の dev-cycle を始めたセッションのチャットでの、ユーザーの回答」>

Implementer: <agent> (<model>)
````

### Holds after edits or deletions

Until the database migration (Issue #98), automatic recovery is not guaranteed when editing or deleting a formal record breaks a link to its source. This applies on a PR with or without a linked Issue and on the linked Issue itself. If a hold remains, preserve the evidence, explain it to the user and stop. Never edit or delete records to clear it.

In two unresolved cases from PR #96, an edit removed the original request marker after review. The delivery records remained. The identical request was reissued and the checks passed again on the same known SHA. There was no conflict, refusal or failure.

- **Round 29, F2.** A required decision B and a measurement on the same request were used in review, with or without an earlier decision A. B was deleted. Even with a valid new decision C of the same kind, the old measurement can remain in `user_request_ambiguous`.
- **Round 30, F39.** Required checks V1 and V2 passed in separate replies, with no policy decision. Only the V2 reply was deleted. Even after a new reply covered both checks, the old V1 alone can keep `unverified_record` in force. With both results originally in one reply and that reply deleted, the test returned to review.

Neither hold has a verified manual recovery. While held, `next` is `user`. Start no review and post no review answer. Never fall back to an earlier approval or final material.

**Round 31, F126.** Even with the required request, answer and delivery verified, adding an explanation to an unused identical copy of the request with its marker intact can trigger `user_request_ambiguous`. Apply the same stop. Put explanations in separate comments. Editing an unrelated plain comment or deleting only that unused copy does not warrant a hold.

## A supplement

A record that is posted is never edited. When something in a request turns out wrong, or the talk with the user changes what you recommend, while the request waits, post a supplement: a comment without a record that names the request and opens with a summary of its own. The session that asks shows it next to the summary of the request. When what is asked changes, post a new request instead, which names the old one under 前の依頼 as the one it replaces. The old one keeps waiting, and a required one keeps the flow stopped, until a result of its own: the session that asks shows both, and records the old one `withdrawn` only when the user says that it is no longer needed.

While the newest code review is `commented` and its question has no answer yet, post no supplement: `status` takes any trusted comment without a record after that review for the answer to the reviewer (`answer_recorded`). Post a new request in place of the old one instead. When a supplement was posted all the same, post the answer to the question, as `answer` in the Loop of the Skill says, before you ask for another review.

````markdown
## ユーザーへの依頼の補足

- 対象の依頼: <依頼のコメントのリンク>（request_id: <request_id>）

### 要点

- 変わったこと: <1 文>
- 勧める案と理由: <今の勧め。1 文>
- 勧める案の困る点: <1 文>

### 詳しく

<何が、なぜ変わったか>

Implementer: <agent> (<model>)
````

## Fields

| Field | Value |
| --- | --- |
| `workflow_id` | The workflow the step belongs to: `review.workflow_id`, or the one in `consistency.record`. `none` while nothing was reviewed. The result repeats it |
| `request_id` | A new UUID for each request, from a command such as `[guid]::NewGuid()`. The result repeats it; that is what ties the two together |
| `head_sha` | `target.head_sha` at the time of posting. On an Issue, `target.issue_version`. Never the commit the user checked, which has a field of its own |
| `items` | The findings that wait for it, separated by commas with no space after a comma, such as `F2,F4`, or `none`. The result repeats it |
| `required` | `yes` if an acceptance criterion cannot be met or judged without the step, or if the flow stops for a decision of the user. Only `yes` stops dependent work for a missing answer. The result repeats it |
| `answer_kind` | Version 2 only. `verification`: the user checked something. `decision`: the user chose among ways to go. `criteria_change`: the user changed what the Issue asks for. `operation`: the user did a step, such as a login. In a request for a check, always `verification` |
| `checks` | Version 2 only. Each thing to check with an ID, `V1`, `V2`, and so on, counted anew in each request. In the request, each is `not_checked`. In the result, the same IDs: `passed`, `failed`, or `not_checked` when the answer does not say that the user checked it. `none` in the result of a request that names nothing to check |
| `verified_sha` | Version 2 only. With `answered` and `verification`, the full SHA of the commit the user checked, pushed or not; `unknown` when it cannot be told, as for a build with changes that were not committed. Otherwise `none` |
| `state` | `waiting` in the request. In the result: `answered`, the user gave what was asked, or decided, whichever way; `declined`, the user said no to the step; `withdrawn`, the user said that the requirement changed, and the body says what it is now |

- Write 「なし」 on a line that has nothing, such as 選択肢 and 調べたこと when you ask for an operation.
- Put in no secrets, and nothing from behind a login beyond the point that matters.
- For a required request, check the latest valid result for each `answer_kind` and each check ID separately, including after a permission change. Show each `outstanding_declines` entry with its source `result_event` and required kind. A later measurement or operation leaves a declined decision in force. The user can answer again for the same target and kind or explicitly withdraw that requirement. Keep the other refusals.
- The request's own `result_event` and `answer_kind` still identify the most recent valid result for read-back. While any required refusal remains, `state` stays `declined` and `blocking` stays true.
- A request has one `required`, so required and optional checks go into two requests.
- One result speaks of one commit. When the user checked `V1` and `V2` on two commits, post a result for each, with the other one `not_checked`. `verified` keeps the original source for an unchanged measurement. A later `not_checked` takes nothing back.
- For a `partial` request, ask the user for the remaining checks. A required one keeps the flow stopped. When the rest is no longer needed, the user says so, and the result is `withdrawn`. Repeating a different item's result neither clears a refusal nor makes a withdrawn check required again.
- `declined` and `withdrawn` repeat the IDs of the request, each `not_checked`, with `verified_sha: none`. What was recorded as checked before stays in `verified`.
- A check that has to be made again, because the change went on (What an answer covers, in the Skill), is a new request with a new `request_id`. The old one stays answered.
- Never rely on a GitHub `coding-agent-user-request:v1` result (`answered`, `declined` or `withdrawn`). On `legacy_user_result`, check the original question and any later v2 decision. If a required step still depends on the old answer, hold dependent work and obtain the user's explicit decision again in the designated conversation. Record a v2 result with the same `request_id` and `answer_kind: decision`. Recheck `status` and keep other refusals and failures. If the target or intent is unclear, stop. Never infer consent or migrate the result automatically.
- A request of version 1 that is still open takes a result of version 2, with `checks: none`. It names nothing to check, so that result answers the whole of it. When it is required and the user answered only a part of what its text asks for, the stop must not end there: first post a new required request for what is left, which names the old one under 前の依頼 as the one whose rest it asks for, see in `status` that it waits, and only then post the result of the old one, which says under 「確かめていないこと」 what went into the new request. What is left decides the form of the new request, as for any request: a check is of version 2, a decision or an operation of version 1, such as whether to edit the Issue when the user chose only the way to go. When both are left, post one of each. This holds on an Issue as on a pull request, and the new request goes where the old one stands. When a request for the same rest, in the same words, already names the old one under 前の依頼, as when a run posted it and ended before the result of the old one, use that one, and post none again: a second one would keep the flow stopped after both are answered. When that one waits, post the result of the old one as for a new one. When it has a result already, as when the user answered it first, it holds the rest: post the result of the old one without waiting for it, once it names the old one and asks for the same rest in the same words. When you post a new request for the rest, and it cannot be posted, or `status` does not show it waiting, post no result of the old one, so that the old one goes on waiting, and tell the user what keeps it from being posted.
- A helper older than 0.15.4 does not see a request of version 2, so it does not stop for it. Every computer that works on the pull request needs 0.15.4 or later.
- A result whose `workflow_id`, `items`, `required`, or the IDs in `checks` differ from the request is not used, and the request keeps waiting. `diagnostics` lists it as `user_request_result_mismatch`.
- While a required request waits, work that does not depend on the answer may go on, but push nothing and post no follow-up until the result is recorded: the follow-up covers every finding of the review.
- An optional request holds nothing back: push, post the follow-up, and go on to the final confirmation without the answer, and name what it asks for as not checked. When the answer comes, record it and take it in as any other.
- After `answered` or `withdrawn`, take the result into the follow-up and into 「ユーザーが確認した結果」 of the next request to Codex, with the commit the user checked and what changed since. The reviewer then judges the finding again.
- After `declined`, a required step stays a stop: no approval, no merge.
