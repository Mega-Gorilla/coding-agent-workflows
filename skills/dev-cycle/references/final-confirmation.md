# Final confirmation

What `dev-cycle` shows the user before a merge, the record it leaves when the user asks for changes, and what it writes after the merge. Everything the user reads is in Japanese. With a dedicated session, that session writes the material, and the session that started it shows it, records a change request, merges, and writes what follows the merge (Who takes the final confirmation, in the Skill).

## The material

The material is one comment on the pull request. It stays after the merge, so that what was built, what was checked, and what is left can be followed on GitHub alone, also when the chats are gone. The conversation carries only the gist, what to look at, and the question.

It is for one `head_sha`, one `base_sha`, and one base branch, and it is written from records: the code review, the consistency check, and the user's latest request for changes. `status` gives all six in `final_reports.basis`.

It has these seven headings, in this order. Keep every one, and write 「なし」 under a heading with nothing to say.

| # | Heading | What goes there |
| --- | --- | --- |
| 1 | 概要 | First, a rework, if there was one: what it changed, before and after, why, what is lost, and the user's prior decision for any change of terms. Then the conclusion, what merging this pull request makes possible, what the user has to decide, and the validation in one or two lines |
| 2 | 目的 | The Issue and its purpose. The terms the reviews went by: the original ones, next to those the user explicitly changed, with the decision and its scope |
| 3 | 実装内容 | What changed, by area. Use a figure or a table where it is clearer than text |
| 4 | 結果 | Each acceptance criterion, with what shows that it is met, or that it is not |
| 5 | 検証 | What was run on this `head_sha`, or on the same content, with the commands and the results. Keep what the reviewers ran apart from what they only read. What the user checked, with the version it was checked on |
| 6 | 経過 | Each review and consistency check: the range of the diff it read, the model, and its result. Each finding and what became of it. The cleanup result. The consistency result, or that it was skipped because the size is 小. A review that went by another version of an Issue and stands all the same, with the reason (The linked Issues, in the Skill). What you decided yourself on the way, with the reason, and what the user decided on the way |
| 7 | 確認点 | What the user should look at: unverified items, the images the pull request changes (below), optional checks that were not made or no longer hold, what the user checked on another version than this `head_sha` (below), rejected findings, findings the user passed over, suggestions left, `deferred` and `needs_decision` items, failing or pending checks, posts on the pull request that the user is to be told of (Loop, in the Skill), for a pull request without a link record, that changes of an Issue are not compared, with the Issues its text names (The linked Issues, in the Skill), a consistency check skipped because the size is 小 and why, and what changes for others once it is merged |

What the user checked holds for the version it was checked on. When that is another one than this `head_sha`, or is not known, 確認点 gives for each such check: what was checked, the version, or that it is not known, what changed since, and whether you take it to hold still, with the reason. An optional check that no longer holds, that you cannot tell about, or that still waits for an answer stands there as not checked, and holds nothing back. A required check that no longer holds, or that you cannot tell about, is no item for this list: no material is made until the user has checked again (What an answer covers, in the Skill).

A code review does not see the content of an image: the diff holds a record in its place. This holds also when the change of an image could be read as text: the record says so, and its lines show nobody what the image looks like. So when the pull request adds or changes an image, or deletes one, 確認点 says how many, that no review looked at their content, and where the user can see them, such as the changed files on GitHub. Take them from the changed files, not only from what the review lists under 「未確認事項」. Leave out one that has only a new name, and one that the user has looked at on this version, which goes under 検証. One that has a new mode stays, also when its content is the same as before: say so, and that the review did not look at it.

How many tests the reviewer ran on this `head_sha` stands in the first line of `### 検証` of the code review. When it says 0, 確認点 begins with that: that the approval rests on reading alone, the reason the reviewer gave, and which tests only you ran. When the answer does not say how many, as one from before the number was asked for, 確認点 begins with that instead: that the number is not known, what the answer says it ran, and which tests only you ran. Never call that an approval without tests.

### Three depths

A reader takes ten seconds, a minute or two, or as long as a question needs. Write for all three:

| Depth | Where | What |
| --- | --- | --- |
| 10 seconds | The lines at the top, and 概要 | The conclusion, what the change makes possible, what the user has to decide, and the validation in short |
| 1 to 2 minutes | 目的, 実装内容, 結果, 検証, and 確認点 | The figures, the main changes, the criteria, what was validated, and what to look at |
| When needed | Folded, in `<details>` | Every finding and what became of it, the reviews one by one, long tables |

The top alone has to be enough to see the conclusion, what is to be decided, and how far it was validated. Fold the details, and never fold 確認点 or anything the decision rests on.

### The comment

```markdown
<!-- coding-agent-final-report:v1
head_sha: <head_sha>
base_sha: <base_sha>
base_ref: <base_ref>
review_event: <review_event>
consistency_event: <consistency_event>
revision_event: <revision_event>
-->

## 最終確認の資料

> マージを承認する場合は、この資料を示してマージしてよいかを尋ねたチャットでお伝えください。別のチャットでの発言や、このコメントへの返信・リアクションは承認になりません。

- 作成: <作った日時。時間帯も書く>
- 対象の版: <head_sha>（マージ先: <base branch>、その先頭: <base_sha>）
- もとにした記録: <コードレビューのコメントへのリンク>、<整合性の確認のコメントへのリンク。省いた場合は「整合性の確認は省いた（規模が小）」>、<ユーザーの修正の依頼のコメントへのリンク。なければ「修正の依頼はなし」>
- 前の資料: <直前に投稿された資料のコメントへのリンクと、前回から変わった点。使われていない資料なら、その理由も。置き換える資料が別にあれば、そのリンクも。なければ「なし」>

### 概要

<見直しがあれば、先頭にその説明。続けて、結論、できるようになること、決めること、検証の要約>

### 目的

<Issue と目的。判定に使った条件>
- 対象 Issue の版: <target.issue_links の Issue ごとに 1 行で、番号と scope、条件を確認した時点の同じ status が返した issue_version、issue_version_without_body。1 つもなければ「なし」>

### 実装内容

<図と、主な変更>

### 結果

<受け入れ条件ごとの結果と、その根拠>

### 検証

<実行したコマンドと結果。数値には、確かめた人、対象の版、元の記録へのリンクを添える>

### 経過

<レビューと整合性の確認の回数と結果、整理の結果を、2、3 行で>

<details>
<summary>すべての指摘と経過</summary>

<レビューと整合性の確認の 1 回ごとの範囲、モデル、結果。指摘ごとの対応。実装担当が決めたことと理由、ユーザーが決めたこと>

</details>

### 確認点

<ユーザーに見てほしい点。なければ「なし」>

Implementer: <agent> (<model>)
```

- Start the comment with the record, before the title: GitHub does not show it, and `status` takes it for material only there (The record). Keep the line under the title as it is. Accept approval only from the user's own words in the chat where you showed this material and asked to merge this version. A different chat, even a fork showing the same approval, cannot supply it.
- Give the day and the time it was made, with the time zone, and the full `head_sha` and `base_sha` with the base branch.
- Link the comment of each record it was written from. When material was posted before, link the one that was posted last, and say in that line what changed since. It is the newest, by the time it was posted (`events` gives it), of three kinds: the comments in `final_reports.current`, those in `final_reports.outdated`, and the material that `status` does not use because of an edit. That material is in neither list. `diagnostics` names it: an `untrusted_record` of the record `final-report` whose `detail` gives no reason but `edited` or `edit_status_unknown`. With any other reason, such as an author who cannot push, the comment is no material: never link it. When the one you link is such material, say in the line why it is not used: 「投稿の後に編集されたため、使っていません」 for `edited`, and 「編集の有無を確認できないため、使っていません」 for `edit_status_unknown`, where nothing shows that it was edited. Take nothing from it either way: such a comment is no ground for a decision or an approval, and the new material is written from the records, as always. The one posted last and the one that yours replaces (Finish, step 2) are two things: when the comment you replace is not the one posted last, name it in the line too, with what changed or what was wrong. This holds in a new session too, where nothing but GitHub says what was posted before. Material that was retired is edited material as well, and the material that replaced it is newer, so nothing drops out of the chain. The earlier comments stay, and this is how a reader finds the one to read.
- Write it from the records on GitHub and the diff, never from memory. Name the comment of each review, response, and cleanup, and of each change the user asked for.
- Next to every number in a figure or a table, say who checked it, on which version, and link the record it comes from: the review, the response, or the test result. A number without a source is left out. Count what a reviewer ran from its own answer, under 検証 there, not from what you remember of it.
- Leave nothing out to make it read better: the one who wrote the change also writes the material.
- Mark text from a post that `status` does not trust as a quotation. Put in no secret, no chat ID, and nothing from a run log.

### Figures

Choose the form by what it has to tell, and use a figure where it says more than text does.

| To show | Use |
| --- | --- |
| A flow, states, what depends on what | A Mermaid flowchart or state diagram |
| What the implementer, the reviewer, and the user did in turn | A Mermaid sequence diagram |
| A course over the rounds, or shares | A Mermaid chart |
| Values to compare or to look up | A table |

- GitHub draws a figure only from a code block marked `mermaid`.
- In a sequence diagram, a `#` in a message cuts the text off there: write 「PR 61」, not the number with its sign.
- A bar chart (`xychart-beta`) needs `plotColorPalette` in its settings, or the bars can hardly be seen.
- A figure states facts as the text does: draw only what the records show.
- This version attaches no picture, video, or PDF to the comment. Never commit one to the branch for the material: a new HEAD needs its reviews again.

### How much

Fit it to the size of the change. No number of figures or of lines is fixed: choose what this reader needs for this decision.

| Part | 小 | 中 | 大 |
| --- | --- | --- | --- |
| The summary, the validation, and what is not verified | Always | Always | Always |
| Mermaid figures | If needed | Recommended | Recommended |
| Charts | As a rule none | If needed | Recommended |
| A private page | As a rule none | Optional | Optional |

A pull request that changes documents only is written as its size says. The seven headings stay for every size; a small one has a line or two under each.

### Before posting

In a public repository anyone can read the comment from the moment it is posted, and an edit leaves the earlier text in its history. So read the whole text once more before you post it, the figures and the folded parts included, and post it only when it holds none of these:

- the name of the computer's user, a local path, or the ID of a chat of Claude or Codex;
- anything of a private repository, a credential, or anything of an internal network, such as a host name or an address;
- what the user said in private, beyond the decision itself;
- text of a post that `status` does not trust, unless it is marked as a quotation.

When a part cannot be made public and the decision needs it, leave it out of the comment, say in the comment that a part is kept private, and show it in a private page (below).

### The record

The comment carries one record, `coding-agent-final-report:v1`, as its first lines: nothing stands before it, not even an empty line. Copy its six values from `final_reports.basis` of the `status` you ran right before posting.

| Field | Value |
| --- | --- |
| `head_sha`, `base_sha` | The pair the material is for, as full SHAs |
| `base_ref` | The base branch the merge goes into |
| `review_event` | The comment of the code review it was written from |
| `consistency_event` | The comment of the consistency check, or `none` when the check was skipped because the size is 小 |
| `revision_event` | The comment of the user's latest request for changes, or `none` |

- `status` uses only such a record from an author who can push to the repository and that was not edited. It lists the comment in `final_reports.current` while all six values are the ones in `final_reports.basis`, and in `final_reports.outdated` otherwise.
- The record makes the comment no answer, no approval, and no decision. `status` leaves it out of `later_feedback`, takes it for no answer to a reviewer's question, and names it in no request as the post to respond to.
- A record that is malformed, or more than one record in the comment, sets nothing apart: the comment is read as an ordinary one. With a review record or a consistency record next to it, neither of the two is used. So quote record-like text in a code block.
- The record counts only as the first lines of the comment: there nothing can show it as an example, however the code blocks of the comment are nested. One that stands anywhere else outside a code block is malformed, so a comment with a question above its record, or with a record shown further down, is read as an ordinary one. It still counts as a record of the comment: with the one at the top it makes two, and next to a review record it leaves that record unused.
- `status` reads code blocks in list items and quotes as GitHub does, but follows no more of Markdown than that. It does not know that GitHub starts no code block between a line of HTML, such as `<details>` or `<summary>`, and the next empty line. So leave an empty line between a line of HTML and a code block or a figure, as the template does: without it GitHub does not draw the figure either. And when the material shows a record, show it in a code block that starts at the left margin, outside every list and quote. When your comment is in neither `final_reports.current` nor `final_reports.outdated` after the post, `diagnostics` says why, under the ID of the comment. When it says nothing about the comment, the record was not read at all: read the body of the comment as it was posted, and see that it starts with the record. Then make the material again, corrected, name that comment in the line 「前の資料」 with what was wrong, and post it from step 1 of the posting order (Finish, in the Skill).
- The helper looks at the shape, the author, the versions, and the records named. Whether the material is right is yours to see to.
- A `base_ref` that no branch can have, such as one with a colon, makes the record malformed.
- Post one comment for each `final_reports.basis` (Finish, in the Skill). The same pair gets new material when its records changed, as after a change the user asked for that needed no push.
- The helper cannot see what the material says. So material for the same pair and the same records is replaced only by your own comparison: when a fact it gives changed after it was posted, as with a check that has failed since, or a linked Issue that was edited, added, or taken away, or whose `scope` changed, or when it says something wrong (Finish, The linked Issues and step 2).

### Retiring material

Only one comment may stand in `final_reports.current` when you ask for an approval and when you merge. When it names more, the newest is in use, and each other one is retired: the same material posted twice, material that was corrected, and material that a later fact overtook.

```markdown
> この資料は使いません。いまの資料: <いまの資料のコメントへのリンク>（理由: <同じ資料が重ねて投稿された、内容に誤りがあった、投稿の後に状況が変わった のどれか>）
```

- Put that line right below the record, above the title, with an empty line before and after it, and change nothing else: the record stays the first lines, GitHub shows the line first, and the material stays readable as it was posted.
- This is the only edit of posted material. `status` uses no edited comment, so the retired one leaves `final_reports.current`, and `diagnostics` names it as `untrusted_record` from then on; that is what the line is for.
- The comments to retire are those in `final_reports.current` but the last. Never retire one in `final_reports.outdated`: it is out of use already, and stays as it is.
- Retire only a comment of the account you post with. For one of another author, stop and ask the user.
- Never delete material, retired or not.
- Then run `status`, and go on only when `final_reports.current` names one comment.

### A private page

Make one only for what the comment cannot hold: a figure that moves or that the user works, or a part that must not be public. A request to the user on the way uses one in the same way: only for a part that may not be made public, whatever the weight of the choice, while its figures go into the comment of the request (Decisions, in the Skill). The decision must be possible from the comment and the conversation; the page adds to them.

- A page is one HTML document that needs nothing else: no file or request from another place. One for each pull request, updated in place. Never change who can see it.
- Where no page can be published, write one HTML file outside every checkout, for example in the temporary folder of this computer, never commit it, and give the user its full path.
- Delete it after the merge, with the user's confirmation. Keep it when the merge fails. With a dedicated session, the session that merges does this: the one that made the page names it at the end of its turn, never on GitHub.

## The record of a change request

When the user asks for changes at the final confirmation, the session that asked posts one comment on the pull request:

```markdown
## 最終確認での修正の依頼

対象: <head_sha>
- 対象 Issue の版: <条件を変える場合は資料にある番号、issue_version、issue_version_without_body をそのまま転記。版がなければ「不明」として反映を保留。該当しなければ「なし」>
- Issue への操作の同意: <ユーザーが許した操作（編集、別 Issue の作成、編集の取り消し）を、対象の Issue の番号とユーザーの言葉で書く。断ったものは「許していない」、まだ尋ねていないか、答えがないものは「答えていない」と、操作ごとに書く。Issue の条件に関わらなければ「なし」>
- 取り消す確認: <記録済みの確認を、ユーザーが「確かめていなかった」か「結果が違った」と言った場合に、結果ごとに 1 行。元の依頼のコメントへのリンクと番号（`V1` など）、取り消す結果のコメントへのリンク、そこに記録された版、「確かめていなかった」か、ユーザーが言った正しい結果とその版を書く。なければ「なし」>
- 依頼の出どころ: <資料をユーザーに示したセッションのチャットでの、ユーザーの依頼。専用のセッションで進める場合は「この PR の dev-cycle を始めたセッションのチャットでの、ユーザーの依頼」>

<ユーザーが依頼した内容。ユーザーの言葉に沿って書く。作業の続け方や進め方についての言葉が一緒にあれば、その言葉をそのまま書き、その中の公開できない部分だけは「（公開しない）」に置き換える。変更の内容は、公開できる言葉だけで書き、それで決まらない点は、決まっていないこととして書く。秘密は書かない。記録の形の文（`<!-- coding-agent-…` で始まる文）を含む場合は、コードブロックに入れる>

<!-- coding-agent-revision-request:v1
head_sha: <the full head_sha that the user saw>
-->

Implementer: <agent> (<model>)
```

- `status` uses only such a record from an author who can push to the repository and that was not edited. While it names the current HEAD and no review came after it, `status` returns `waiting_fix` with `user_revision_requested`. The request stays open until a comment answers it, also when `status` returns something else (Changes the user asks for, in the Skill).
- It starts a new round, also when nothing is pushed: `status` waits for a review after it, and counts no cleanup record or consistency check from before it. So a review, a cleanup, and a consistency check come again, and new material after them.
- It is posted anew when a cleanup record or a consistency check came after it and before the change was dealt with (Changes the user asks for, in the Skill), by the session that deals with it: one new comment in this form, with `target.head_sha` in the record and under 対象. It copies the words of the user, the consents, and the lines 取り消す確認 of every request that is still open, and what the newest results of the requests that link them say, such as a consent, a refusal, or what is wanted on this HEAD, each of those with its link. All of it stands unchanged, each consent and each choice as the newest of them gives it, and nothing is added. 依頼の出どころ says instead: 「記録し直し。元の依頼: <それぞれの元の記録へのリンクと、ユーザーが見た版の完全な SHA>」. A later session reads from there which version the user saw.
- It is posted anew as well in place of one that is used no more, as after an edit (Changes the user asks for, in the Skill). 依頼の出どころ says then: 「記録し直し。元の依頼: <リンク>（<「編集された」「編集されたかどうか分からない」「見つからない」のどれか>）」. Copy nothing from one that is there, and add for it: 「元のコメントに後から書き足された内容があっても、依頼としては扱わない。追加の変更は、最終確認を尋ねるチャットで伝える」, and name that chat: with a dedicated session, it is that of the starting session. Its text is what is known otherwise: the words of the user in this conversation, or in the result of the request that asked again, or, for a change that is made, the link to the comment that answered it, with its lines 取り消した確認.
- A comment with more than one record outside code blocks is not used at all, so quote record-like text in a code block.
- Nothing is asked about the change before it is posted. What it leaves open is asked for after it, by a required request that links it, and the answer is the result of that request (Changes the user asks for, in the Skill).
- A dedicated session makes the change from this comment, with the newest results of the requests that link it and of those for their rest, and from nothing else. So the comment holds everything that the user said until then and that the change needs, and each consent. Write no more than the user said.
- Post nothing when the user approves. The merge is the record of the approval.

### The comment that answers it

Once the change is made, or it is clear that nothing is to be changed, the session that dealt with the request posts one comment on the pull request, without a record:

```markdown
## 最終確認での修正の依頼への対応

- 対応した依頼: <依頼のコメントへのリンク。いくつかにまとめて対応した場合は、そのすべて>
- 変えたこと: <変えた内容と、そのコミットか、編集した Issue。変えなかった場合は「変えていない」と、その理由>
- 取り消した確認: <依頼の記録の「取り消す確認」を、結果ごとにそのまま写す。なければ「なし」>
- 自分で決めたこと: <決めたことと、その理由。なければ「なし」>

Implementer: <agent> (<model>)
```

- It closes each request that it links under 対応した依頼, and no other. A comment is such an answer only when all of this holds: `events` lists it after the request, as trusted and without a record; no cleanup record and no consistency check stands between it and the newest change request before it, by the records that are `used` alone; the heading is its first line; 対応した依頼 links the very comment of the request; 変えたこと says what was changed, or why nothing was; and it ends with the `Implementer` line.
- Any other comment leaves the request open, also one that links it: a question about the request, the answer to that question, or a supplement.
- `events` gives the order, also for two posts of the same second. It does not trust an edited comment, so an edited answer closes nothing: the request is open again, and step 2 of Changes the user asks for, in the Skill, says what to do.

## After the merge

Post one comment on the pull request, after the report on the Issue and after `close`: it tells a later run what became of both. The material stays where it is, so the record is short and links to it:

```markdown
## マージの記録

- マージした版: <マージされた head_sha>（base: <マージ先のブランチ> の <マージの直前の base の SHA>）
- マージコミット: <merge commit SHA>
- 承認の対象になった資料: <ユーザーが承認した資料のコメントへのリンク。後から書く記録で、このマージへの承認を確かめられなければ、そのことと、マージされた版とマージ先のための資料へのリンクすべて（見つからなければ、そのことも）>
- Issue への報告: <報告のコメントへのリンクと、閉じたかどうか。見つからなければ、そのことと、分かる理由。ユーザーが省くと決めた場合は「ユーザーの判断で省いた」。結び付いた Issue がなければ「なし」>
- このセッションからの、プロジェクトのチャットへの報告: <「送った」「以前に送った記録があるので、今回は送っていない」「登録がないので送らなかった」「ユーザーの判断で送らなかった」「届いたかどうか分からない（理由。ユーザーがこれ以上は送らないと決めた場合は、そのことも）」「行っていない（理由）」のどれか。別の記録かユーザーが、送ったと示していれば、そのことも>

<資料の後に変わったことと、後から読む人に要ること。なければ「なし」>

Implementer: <agent> (<model>)
```

- The version, the branch, the base, and the merge commit are those of the merge that happened, as GitHub shows it. The base is the first parent of the merge commit, or, after a rebase, the commit right below those that the merge put there.
- A record that the user asked for later (What is left after a merge, in the Skill) says so, and what is known of the other two. It names material as approved only when the approval was given in the conversation that writes it, and for that very version, branch, and base. Otherwise it says that this cannot be seen, and links all the material for the merged version and branch, or says that none is found.
- The line on the Issue gives what step 1 of What is left after a merge, in the Skill, shows right before the post. The last line gives what this session did, and never what became of the report as a whole: whether another session sent it, this one cannot tell. `report.result` counts: `sent` is 「送った」, `already_sent`, which sent nothing now and found the record of an earlier send, is 「以前に送った記録があるので、今回は送っていない」, `skipped` with the reason `not_registered` is 「登録がないので送らなかった」, and anything else, also no result at all, is 「届いたかどうか分からない」 with the `reason`, or the `code` of an `error`. Leave out its `detail` or `message`: that can hold a local path. When this session started no `close`, as when another merge record was there, write 「行っていない」 with the reason. When another merge record, by its link, or the user says that the report was sent, add it. A session that ran `close` more than once gives what each run did.
- Keep the heading as the first line and the `Implementer` line as the last: a later run knows the record by them.
- Link the material the user approved: the comment that `final_reports.current` named at the last `status` before the merge. Note its link then; after the merge the base branch has moved, and `status` lists it as outdated.
- Earlier material stays as well. Delete none of it.

Write the report for `close` into a file: the pull request, the merged SHA and the merge commit, the Issue, what changed in a few lines, decisions later work should know, and what is left. Take all of it from trusted records. Write no secret, no chat ID, and no private name of the user. The helper sends the text as it is to the project chat, and adds only a line about web search.
