# Linking a pull request to its Issue

A pull request names the Issue it implements in its body. `status` finds the pull requests of an Issue that way, and the merge then closes the Issue only when the pull request completes it. Write both parts below into the body of every pull request made for an Issue, as one section of the whole body (The whole body, below).

## The body

````markdown
## 対象 Issue

- 実装対象: #<Issue の番号>
- 親 Epic: #<Epic の番号。なければ、この行を書かない>
- 作業区分: <全体、部分実装（N つのうち M つ目）、計画 のどれか>

<!-- coding-agent-issue-link:v1
issue: <Issue の番号>
scope: <full か partial か plan>
-->
````

## Fields

| Field | Value |
| --- | --- |
| `issue` | The number of the Issue, in the same repository, without `#` |
| `scope` | `full` when this pull request completes the Issue; `partial` when the Issue needs more pull requests; `plan` when it adds the plan of a large Issue |

- The line 「実装対象: #<n>」 puts the pull request on the Issue's timeline, where `status` looks for it. The record alone does not: GitHub reads no reference in an HTML comment.
- Write one record for each Issue that the pull request implements, and never two for the same Issue. A malformed record, or two for one Issue, link nothing: the `status` of the Issue stops at the pull request (`link_record_unusable`), and that of the pull request leaves the Issue out of `target.issue_links` and reports it in `diagnostics`. Correct the body.
- Do not write `Closes #<n>`, `Fixes #<n>`, or any other closing keyword for the Issue: not in the body, the title, or a commit message. GitHub would close it at the merge, also when the pull request does only a part. A link made by hand under Development closes it too.
- A record in a comment is not read. To change `scope`, edit the body before the merge. Once the body is edited, the `status` of the Issue no longer goes on with the pull request by itself (`body_edited`): the record may not be the one its author wrote. Going on takes an invocation of the user that names the pull request, such as `/dev-cycle <pull request>`.

## The whole body

The body says what the pull request is for and why. Write all of it when you open the pull request, in Japanese, with the section above in its place:

````markdown
## 背景と目的

<なぜ要るか。マージすると何ができるようになるか>

## 対象 Issue

<上の「対象 Issue」の節と、結び付きの記録>

## 範囲

<この PR で変えること>

## 変更の前と後

```mermaid
flowchart LR
  A["<変更の前>"] --> B["<変更の後>"]
```

## 受け入れ条件

<この PR が対応する条件。Issue の文に沿って書く>

## 対象外

<この PR で変えないことと、後に残すこと>
````

- Show the change as a figure: what was there before, and what is there after. One small figure is enough for a small change. The rules for figures are those of the final confirmation material ([final-confirmation.md](final-confirmation.md)), and so is the check before posting: a body is as public as a comment.
- The body is written once. After the pull request is opened, do not edit it for the final confirmation, for the result of a review, or to keep it up to date: what was built, what was checked, and what is left go into the final confirmation material, a comment. An edited body takes the pull request out of the flow that starts from its Issue (`body_edited`), and the body is where the link record and any closing keyword are read from, so an edit can also change what the merge closes.
- Edit it only for what cannot be said elsewhere: a wrong `scope` or link record, or a closing keyword that has to go (Before the merge). Say in a comment what you changed and why.

## Before the merge

The `status` of the pull request gives in `target.closing_issues` the Issues that its merge may close: those that GitHub links to it for closing, and those named after a closing keyword in its title, its body, or a commit message. This holds also for a pull request without a link record, and for an Issue that no record names, such as a parent Epic.

- Go on to the merge only when you checked that it fully resolves every Issue named there. One that a record gives as `partial` or `plan` never is. Check any other against what that Issue asks for, as you would before closing it.
- When one is not fully resolved, or you cannot tell, stop before the merge, as a required step, and ask the user what to do. When the keyword is only in the title or the body, offer to remove it there. A commit message cannot be changed without rewriting history, and a link made by hand under Development is removed there.
- `target.closing_issues_elsewhere` gives, as `owner/name#12`, the Issues of other repositories that the merge may close: GitHub closes them too, for a keyword with the name of the repository or a link under Development. This flow changes nothing in another repository, so never merge while it names one, whether or not that Issue is resolved: stop, as a required step, and ask the user what to do. A keyword or a link is removed as the bullet above says.
- Both are `null` when the commits or the links could not be read in full. Run `status` once more; when it is still `null`, stop the same way. The helper does not tell which part could not be read, so say that the commits or the Development links could not be read in full, and that the user can check both of them for the pull request on GitHub.

## After the merge

- `full`: post the completion report on the Issue, and close it only when it is fully resolved.
- `partial` or `plan`: post the report, say what is left, and leave the Issue open. If GitHub closed it all the same, say so; reopen it only when the user says to.
- A pull request without a link record, such as one opened before these records: update the Issue it names as `pr-merge` says, and close it only when it is fully resolved, as before.
