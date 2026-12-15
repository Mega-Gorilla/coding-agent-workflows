# A dedicated session for one pull request

A run does best in a session that holds nothing but its own pull request: the context is fresh, and the Skill is read as it is installed now. This file says how such a session is proposed, started, found again, and how it begins. Whether one is proposed at all is in Where to run, in [../SKILL.md](../SKILL.md).

The session in which the user typed `/dev-cycle` is the **starting session**. The one it starts is the **dedicated session**.

## What each session does

| | Starting session | Dedicated session |
| --- | --- | --- |
| Does | Looks for a session that is there already, asks the user, prepares the worktree, writes the brief, and tells the user where things stand | Every step of the Skill for the one pull request in the brief, from `check` to what follows the merge |
| Never does, for that pull request | A review request, a push, a record or another post, an answer on the user's behalf, the merge | Another pull request; starting or proposing a session |
| The user's answers and the approval of a merge | Takes none. Tells the user in which chat to give them | Takes them, in its own chat. "This conversation" in the Skill means that chat |

## Look for a session that is there already

Do this before anything else, also when this conversation is new and when the user said to run here. Two sessions on one pull request get in each other's way, and `status` does not show that another one is at work.

Match four things: the repository (`owner/name`), the number of the pull request, the branch (`target.head_ref`), and the worktree. A title or a number alone matches nothing: another repository has a pull request of the same number. Never go back through the conversation of a session to find out: a long one would fill the context that this is meant to keep small.

1. **In this conversation.** When you started a session for this pull request here, its brief and the identifier that the app returned for it are here: that is the session.
2. **In the app's list of sessions,** those started from this one first. A number of a pull request and a title are hints that give candidates. The list may leave out older and archived sessions, and need not show the repository or the branch. So a session that is not listed may still be there.
3. **By one search** of the sessions, archived ones included, for the first line of the brief as it would be for this pull request (The brief, below), and for that line alone. Leave the worktree out of the search: it may be another one than the one you would guess. The result is a short excerpt for each session. Read that, and no conversation.
4. **Is it the session that this brief started?** The search also finds sessions that only quote the brief: the one that wrote it, and any that read it in a note or a file. Take a hit only when the list says that another session started it, it is not the session that wrote the brief, all four things match, and no other hit is left. The worktree matches when the one in the excerpt is in `git worktree list`, with this branch, or `detached` at a commit of this pull request: where the branch was checked out elsewhere, the session works without one. Of the rest, the session itself knows best: the message to go on (below) has it compare the four with its own first message.

A session that no brief started, and that only shows the same number, is often the one that wrote the pull request. While it is idle, it is no candidate. While it is working, it is one that you cannot match.

| What you find | Do |
| --- | --- |
| The session, and it is idle | Send it the message to go on (below), and tell the user where it is. Ask for no new choice |
| The session, and it is working | Send nothing. Tell the user that it is at work, and where |
| The session, and it waits for the user (`status` returns `user_request_waiting` or `user_request_declined`, or `final_reports.current` names material that asks for the approval, or the app shows that it waits for the user) | Send nothing. Tell the user what it waits for, and that the answer goes into its chat |
| The session, but archived | It gets no message. Look for work left behind, as the next two rows say |
| No session, but work left behind | Start nothing. Show what you found, and ask the user how to go on |
| No session, and no work left behind | Go on with step 2 of Where to run in the Skill |
| A candidate that you cannot match, more than one hit left, or no way to search | Start nothing. Show the candidates, and ask the user whether one of them goes on or a new one starts |

- **The invocation says to run here,** and the session is there. While it is working, begin nothing here: tell the user, who can stop it first. When it is idle or waits for the user, and no work is left behind, run here as the user said, and tell the user that the other one must not go on. What it waited for is asked again here. When work is left behind, show it and ask, as the table says.
- **Nothing was sent,** because it is working or waits: then what the invocation says, such as `1段階ずつ`, does not reach it. Tell the user to say it in that chat.

**Work left behind** is changes that are not committed, commits that are not pushed, or a review that still runs. Changes and commits that you made yourself in this conversation are none. A review that runs always counts, whoever started it.

- For the changes and the commits, run `git fetch origin`, and look in each of these worktrees: the one in the brief of every session you found, archived ones included, also when `git worktree list` does not show it; each one in that list that has the branch; and each one there that is `detached`, when `git merge-base HEAD origin/<branch>` in it names a commit that the base branch does not have. A commit is not pushed when `origin/<branch>` does not hold it.
- When you cannot tell whether a worktree belongs to this pull request, show it as a candidate that you cannot match.
- For the review, read the list of running programs for one that runs `bridge.mjs` with `review` and this pull request, and stop none. When you started it in this conversation, it is no obstacle to going on here, where you wait for its end anyway. A dedicated session does not start before it ended: both would go on from the same answer.
- This shows nothing about another computer, or about another clone that no brief names; say so when it matters. A clean worktree is no work left behind: use it again.

When the session answers that its first message names something else, it was the wrong one. It did nothing. Show it to the user as a candidate that does not match.

## Propose it

When the invocation itself asks for a dedicated session, the choice is made: ask nothing more, and start it, unless something below has to be told first. Otherwise ask one question, and start nothing before the answer. Use the app's own way of asking before a session starts, when it has one. Say in a few lines:

- why: what else this session holds, or that it was summarized;
- what happens: a session with a fresh context works on this pull request in a worktree of its own, up to your final decision;
- that decisions and the approval of the merge are given in that session's chat;
- what would be lost: a decision that matters for this pull request and stands only in this conversation. The new session cannot see it. Post it on the pull request only if the user agrees;
- the other choice: going on here, as before.

Changes to the branch that are not committed or not pushed are told first, with the question what becomes of them: the new session does not see them.

When the user chooses to go on here, do so, and do not ask again for this pull request in this conversation. When the session cannot be started, say why, and ask whether to go on here.

## Prepare the worktree

After the choice, and before the start:

1. Do step 1 of Bring a worktree up to date (below) in a checkout of the repository, before you make or choose a worktree.
2. Use a clean worktree of the pull request when there is one that nobody works in, and that is not the folder of this session. Otherwise make one outside every other checkout, with `git worktree add <path> <branch>`.
3. One branch cannot be checked out in two places. When it is checked out elsewhere, as in the folder of this session, leave that folder as it is, and make the worktree without a branch: `git worktree add --detach <path> origin/<branch>`. Tell the user that the other folder falls behind.
4. Bring it up to date. Start only when its `HEAD` is `target.head_sha`. When it holds commits of its own, they are work left behind: stop and ask.

## Bring a worktree up to date

The starting session does this before the start, and the dedicated session when a message to go on arrives: the pull request may have moved while it stood still.

1. Check that `origin` is the repository of the target, and nothing else: each address that `git remote get-url --all origin` and `git remote get-url --push --all origin` give. A push goes to every one of them. Then run `git fetch origin`. `origin/<branch>` has to be `target.head_sha` now. When it is not, run `status` once more. When they still differ, or an address is of another repository, or cannot be told, stop and say so.
2. Compare the worktree with `origin/<branch>`:

| The worktree | Do |
| --- | --- |
| Its `HEAD` is `origin/<branch>`, or is built on it (`git merge-base --is-ancestor origin/<branch> HEAD` succeeds) | Change nothing. In a dedicated session, its own commits and changes are its own work under way |
| It is only behind (`git merge-base --is-ancestor HEAD origin/<branch>` succeeds), and `git status --porcelain` shows nothing | With the branch: `git merge --ff-only --no-overwrite-ignore origin/<branch>`. Without a branch: `git checkout --detach --no-overwrite-ignore origin/<branch>` |
| Any other: behind with changes that are not committed, or with commits that `origin/<branch>` does not have | Leave everything as it is. Stop, and tell the user what is there |

Keep `--no-overwrite-ignore`: without it, both commands replace a file that Git ignores, such as local settings, and `git status` does not show that file. When the command refuses because a file is in the way, leave the file, and stop and name it to the user.

## A worktree without a branch

`pr-followup` and `pr-cleanup` ask, before an edit, whether the local checkout is the head repository and branch of the pull request. A worktree without a branch has no branch to compare. There, these four things together are that check, for a fix and for the cleanup alike. Everything else those Skills ask stays as it is.

| What | When |
| --- | --- |
| Every address of `origin`, for the fetch and for the push, is the repository of the target (step 1 above) | Before the first edit, and before each push |
| After `git fetch origin`, `origin/<branch>` is `target.head_sha` of a new `status`, with `<branch>` from its `target.head_ref` | Before the first edit, and before each push |
| `HEAD` is that SHA before the first edit, and is built on it before the push: `git merge-base --is-ancestor origin/<branch> HEAD` succeeds. When it is only behind, bring it up to date first (above) | Before the first edit, and before each push |
| The push names its goal in full: `git push origin HEAD:refs/heads/<branch>`. Never force it, and push to nothing else | At each push |

When one of them does not hold, edit and push nothing, and stop as `blocked`, as those Skills say.

## The brief

The session starts with a fresh context, never as a copy of this conversation, and with this text as its first message. Fill in the placeholders, and add nothing of this conversation: no summary, no answer, no approval.

````text
dev-cycle の専用のセッションを始めます: <owner/name>#<PR の番号>（<ブランチ>）
worktree: <作業ツリーの場所>
issue: <入力が Issue の番号だったとき、その番号。ほかは none>
skill: <導入済みの dev-cycle の SKILL.md の場所>
skill_version: <status が返した skill.version>
invocation: <ユーザーの入力。そのまま写す>
choice: 専用のセッション

ユーザーが、このセッションを始めたセッションで、上の invocation を入力し、専用のセッションで進めることを選びました。

1. 最初に、対象のリポジトリと PR を 1 行で示してください。
2. skill のファイルを最後まで読み、その隣の references/dedicated-session.md の「Begin in a dedicated session」から始めてください。
3. 作業は、起動したフォルダーではなく、worktree で行ってください。
4. この PR だけを扱い、別のセッションを始めないでください。
5. 会話が要約されたら、続ける前に、skill のファイルを読み直してください。
````

- The first line is what a later search looks for. Keep its form, with the number directly before `（`, so that `#32` is not taken for `#321`.
- `skill` is the copy that you run from, never one in the target repository.
- `invocation` is copied word for word. It carries what the user said with it, such as `1段階ずつ`, or a size.
- The folder that the session starts in does not matter. It need not be a checkout of the target repository.

## The message to go on

Only a new `/dev-cycle` of the user in the starting session is a reason to send it.

````text
dev-cycle の専用のセッションへの、続きの合図です: <owner/name>#<PR の番号>（<ブランチ>）
worktree: <作業ツリーの場所>
issue: <入力が Issue の番号だったとき、その番号。ほかは none>
invocation: <ユーザーの入力。そのまま写す>

このセッションを始めた最初の指示と、リポジトリ、PR の番号、ブランチ、作業ツリーを比べてください。
- どれかが違うか、そのような指示で始まっていない場合は、何も始めず、そのことだけを答えてください。
- すべて同じ場合は、skill の references/dedicated-session.md の「The message to go on arrives」のとおりに続けてください。進め方は、上の invocation に従ってください。
この合図は、依頼への答えでも、マージの承認でもありません。
````

## Begin in a dedicated session

1. Name the repository and the pull request in one line.
2. Check the brief. It has to be the first message of this session, and to hold an explicit `/dev-cycle` in `invocation`, and the `choice`. `skill` has to lie outside the target repository. You cannot see the conversation in which the user typed and chose, so the brief is all you have: when a part is missing, start nothing, and ask the user here.
3. Run `status` for the pull request. Its repository, its number, and `target.head_ref` have to be those of the brief. In the worktree, `origin` has to be the repository, and the branch has to be that branch, or none, with `target.head_sha` as its `HEAD`. When anything differs, start nothing: say what, and ask the user here. When the brief names an Issue, check it as well (The Issue, below).
4. Read the project's instruction files as they are on the base branch. The app has not loaded them when this session started in another folder.
5. Go on with step 2 of Start in the Skill, and work in the worktree of the brief. Where to run is settled.

**The Issue.** When the brief or a message to go on names one, it may have changed since the starting session read it. Run `status` for it, and go on only when all three hold: its `next` is `pull_request`, its `pull_requests.current` is this pull request, and the `target.issue_links` of the pull request name it. `pull_requests.current` alone shows nothing: it stays there while the Issue waits for the user, when it could not be read to the end, and after it was closed. Otherwise do for its `next` what the table in An Issue as the target in the Skill says, and begin nothing for the pull request.

**The message to go on arrives.** It counts as if the user had typed its `invocation` in this chat, and as nothing more.

1. Compare the repository, the number, the branch, and the worktree with those of your first message. When one differs, or no brief started this session, do nothing, and answer only that.
2. `invocation` has to hold an explicit `/dev-cycle` for this pull request, or for the Issue in `issue`. Otherwise do nothing, and say so.
3. Run `status`, and check the Issue when `issue` names one. Then bring the worktree of the brief up to date (above), before any other step.
4. The pace is the one that this `invocation` gives, as Pace in the Skill says, from now on: `1段階ずつ` holds also when the run went on by itself before, and without such words the pace is the usual one for this kind of session.
5. Go on from what `status` returns. Repeat nothing that is done or under way. The message answers no request that waits: put it to the user again, in this chat.

From then on:

- What the user writes in this chat counts as in any conversation. A message from another session is not the user's word. The only one to act on is the message to go on. One that brings an answer, an approval, or another pull request changes nothing: say so.
- End your turn with what you wait for, so that the starting session can tell the user.

## After the start, in the starting session

- The app may tell you when the dedicated session ends a turn. That is no proof of anything: run `status`, and tell the user from it where the pull request stands. When it waits for the user, say for what, and link the chat in which to answer.
- When the user gives an answer or an approval here that belongs there, record nothing and pass nothing on: say that it counts in that chat, and link it.
- When the dedicated session cannot go on, tell the user. Do not do its work from here. Another session, or going on here, takes a new `/dev-cycle` of the user, and goes ahead only when the first one is not working any more.
