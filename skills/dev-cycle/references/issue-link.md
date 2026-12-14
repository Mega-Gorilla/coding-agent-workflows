# Linking a pull request to its Issue

A pull request names the Issue it implements in its body. `status` finds the pull requests of an Issue that way, and the merge then closes the Issue only when the pull request completes it. Write both parts below into the body of every pull request made for an Issue.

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
- A record in a comment is not read. To change `scope`, edit the body before the merge. Once the body is edited, the `status` of the Issue no longer goes on with the pull request by itself (`body_edited`): the record may not be the one its author wrote. Go on with `/dev-cycle <pull request>`.

## Before the merge

The `status` of the pull request gives in `target.closing_issues` the Issues that its merge may close: those that GitHub links to it for closing, and those named after a closing keyword in its title, its body, or a commit message. It is `null` when the commits or the links could not be read in full. When it names an Issue that a record gives as `partial` or `plan`, or is `null` while there is such a record, stop before the merge, as a required step, and ask the user what to do. When the keyword is only in the title or the body, offer to remove it there. A commit message cannot be changed without rewriting history.

## After the merge

- `full`: post the completion report on the Issue, and close it only when it is fully resolved.
- `partial` or `plan`: post the report, say what is left, and leave the Issue open. If GitHub closed it all the same, say so; reopen it only when the user says to.
- A pull request without a link record, such as one opened before these records: update the Issue it names as `pr-merge` says, and close it only when it is fully resolved, as before.
