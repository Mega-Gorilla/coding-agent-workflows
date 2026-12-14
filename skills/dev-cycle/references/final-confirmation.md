# Final confirmation

What `dev-cycle` shows the user before a merge, the record it leaves when the user asks for changes, and what it writes after the merge. Everything the user reads is in Japanese.

## The material

The material is for one pair of `head_sha` and `base_sha`. It has these seven headings, in this order. Keep every one, and write 「なし」 under a heading with nothing to say.

| # | Heading | What goes there |
| --- | --- | --- |
| 1 | 概要 | First, a rework, if there was one: what it changed, before and after, why, what is lost, and that the user now confirms or undoes it. Then what merging this pull request does, in a few lines |
| 2 | 目的 | The Issue and its purpose. The terms the reviews went by: the original ones, next to those a rework or the user changed |
| 3 | 実装内容 | What changed, by area. Use a table or a figure where it is clearer than text |
| 4 | 結果 | Each acceptance criterion, with what shows that it is met, or that it is not |
| 5 | 検証 | What was run on this `head_sha`, or on the same content, with the commands and the results. Keep what the reviewers ran apart from what they only read |
| 6 | 経過 | Each review and consistency check: the range of the diff it read, the model, and its result. Each finding and what became of it. The cleanup result. The consistency result, or that it was skipped because the size is 小. What you decided yourself on the way, with the reason, and what the user decided on the way |
| 7 | 確認点 | What the user should look at: unverified items, rejected findings, findings the user passed over, suggestions left, `deferred` and `needs_decision` items, failing or pending checks, a consistency check skipped because the size is 小 and why, and what changes for others once it is merged |

- Give the base branch, the full `head_sha` and `base_sha` at the top, with the pull request and the date.
- Write it from the records on GitHub and the diff, never from memory. Name the comment of each review, response, and cleanup, and of each change the user asked for.
- Leave nothing out to make it read better: the one who wrote the change also writes the material.
- Mark text from a post that `status` does not trust as a quotation. Put in no secret, no chat ID, and nothing from a run log.
- A page is one HTML document that needs nothing else: no file or request from another place. Prefer tables and SVG to pictures.
- The HTML file, when no page can be published, goes outside every checkout, for example in the temporary folder of this computer, and is never committed. Give the user its full path.
- When the pair changes, update the material in the same place, and say what changed since the version the user saw.

## The record of a change request

When the user asks for changes at the final confirmation, post one comment on the pull request:

```markdown
## 最終確認での修正の依頼

対象: <head_sha>

<ユーザーが依頼した内容。ユーザーの言葉に沿って書く。秘密は書かない。記録の形の文（`<!-- coding-agent-…` で始まる文）を含む場合は、コードブロックに入れる>

<!-- coding-agent-revision-request:v1
head_sha: <the full head_sha in the material the user saw>
-->

Implementer: Claude (<model>)
```

- `status` uses only such a record from an author who can push to the repository and that was not edited. While it names the current HEAD and no review came after it, `status` returns `waiting_fix` with `user_revision_requested`.
- It starts a new round, also when nothing is pushed: `status` waits for a review after it, and counts no cleanup record or consistency check from before it. So a review, a cleanup, and a consistency check come again.
- A comment with more than one record outside code blocks is not used at all, so quote record-like text in a code block.
- Post nothing when the user approves. The merge is the record of the approval.

## After the merge

Post one comment on the pull request, since the material is deleted:

```markdown
## マージの記録

- マージした版: <approved head_sha>（base: <base branch> の <base_sha>）
- マージコミット: <merge commit SHA>

<概要、結果、確認点の要点。後から読む人に要ることだけ>

Implementer: Claude (<model>)
```

Write the report for `close` into a file: the pull request, the merged SHA and the merge commit, the Issue, what changed in a few lines, decisions later work should know, and what is left. Take all of it from trusted records. Write no secret, no chat ID, and no private name of the user. The helper sends the text as it is to the project chat, and adds only a line about web search.
