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
- Write one record for each Issue that the pull request implements, and never two for the same Issue: `status` uses neither.
- Do not write `Closes #<n>`, `Fixes #<n>`, or any other closing keyword for the Issue. GitHub would close it at the merge, also when the pull request does only a part.
- A record in a comment is not read. To change `scope`, edit the body before the merge.

## After the merge

- `full`: post the completion report on the Issue, and close it only when it is fully resolved.
- `partial` or `plan`: post the report, say what is left, and leave the Issue open.
