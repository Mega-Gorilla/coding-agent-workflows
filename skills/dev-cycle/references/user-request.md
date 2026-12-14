# Recording a request to the user

While the pull request waits for something only the user can do or decide, GitHub has to show it, so that a new session knows as well. Two comments do that: the request, and later its result. `status` reads both. Post them from a body file, and not while a review is running.

## The request

````markdown
## ユーザーへの依頼

- 必要な操作や判断: <ユーザーにしてほしいこと。判断なら、決めることと、決めないとどうなるか>
- 選択肢: <判断なら、選択肢ごとの良い点、困る点、戻せるか>
- 理由: <何のために必要か。許可されなかった操作では、止められた理由も。判断なら、なぜユーザーが決めることなのか>
- 調べたこと: <判断なら、調べたことと出典>
- 済むまで確かめられないこと: <未検証の項目>
- 実装側の見解: <本当に必要かどうか。判断なら、勧める案と理由>

回答は、Claude Code のチャットで受けます。

<!-- coding-agent-user-request:v1
workflow_id: <workflow_id>
request_id: <request_id>
head_sha: <head_sha>
items: <items>
required: <yes か no>
state: waiting
-->

Implementer: Claude (<モデル名。分からなければ model unknown>)
````

## The result

Post a new comment. Never edit a record: `status` does not use an edited one.

````markdown
## ユーザーへの依頼の結果

- 結果: <判断に必要な要点>
- 回答の出どころ: <Claude Code のチャットでのユーザーの回答、など>

<!-- coding-agent-user-request:v1
workflow_id: <workflow_id>
request_id: <request_id>
head_sha: <head_sha>
items: <items>
required: <yes か no>
state: <answered か declined か withdrawn>
-->

Implementer: Claude (<モデル名。分からなければ model unknown>)
````

## Fields

| Field | Value |
| --- | --- |
| `workflow_id` | The workflow the step belongs to: `review.workflow_id`, or the one in `consistency.record`. `none` while nothing was reviewed. The result repeats it |
| `request_id` | A new UUID for each request, from a command such as `[guid]::NewGuid()`. The result repeats it; that is what ties the two together |
| `head_sha` | `target.head_sha` at the time of posting. On an Issue, `target.issue_version` |
| `items` | The findings that wait for it, such as `F2,F4`, or `none`. The result repeats it |
| `required` | `yes` if an acceptance criterion cannot be met or judged without the step, or if the flow stops for a decision of the user. Only `yes` stops the flow. The result repeats it |
| `state` | `waiting` in the request. In the result: `answered`, the user gave what was asked, or decided, whichever way; `declined`, the user said no to the step; `withdrawn`, the user said that the requirement changed, and the body says what it is now |

- Write 「なし」 on a line that has nothing, such as 選択肢 and 調べたこと when you ask for an operation.
- Put in no secrets, and nothing from behind a login beyond the point that matters.
- The newest result counts, so a request that was declined can still be answered.
- A result whose `workflow_id`, `items`, or `required` differs from the request is not used, and the request keeps waiting. `diagnostics` lists it as `user_request_result_mismatch`.
- Work that does not depend on the answer may go on, but push nothing and post no follow-up until the result is recorded: the follow-up covers every finding of the review.
- After `answered` or `withdrawn`, take the result into the follow-up and into 「ユーザーが確認した結果」 of the next request to Codex. The reviewer then judges the finding again.
- After `declined`, a required step stays a stop: no approval, no merge.
