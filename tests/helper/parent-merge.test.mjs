// Issue #69, the third of four pull requests: in a run in a dedicated
// session, that session posts the final confirmation material and stops; the
// session that started it shows the material, takes the user's word, and
// merges. The helper does not change: these tests check that what each
// session is told to look at is what `status` returns, and that the texts
// give each step to one session only.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { parseMarkers } from "../../skills/dev-cycle/scripts/lib/markers.mjs";
import { computeIssueStatus, computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { BASE, BASE2, HEAD, NEWER, WF, WF2, checkRequest, cleanup, consistency, finalReport, followup, marker, review, revisionRequest, snapshot, userRequest, userResult } from "./fixtures.mjs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const skill = read("skills/dev-cycle/SKILL.md");
const dedicated = read("skills/dev-cycle/references/dedicated-session.md");
const confirm = read("skills/dev-cycle/references/final-confirmation.md");

// The first line of a text that starts like this.
const line = (text, start) => text.split("\n").find((found) => found.startsWith(start));

// What a Markdown text says under a heading, up to the next one of that level.
function section(text, name) {
  const [, marks] = new RegExp(`\\n(#+) ${name}\\n`).exec(text);
  return new RegExp(`\\n${marks} ${name}\\n([\\s\\S]*?)(?:\\n#{1,${marks.length}} |$)`).exec(text)[1];
}

const has = (text, parts) => {
  for (const part of parts) {
    assert.ok(text?.includes(part), part);
  }
};
const inOrder = (text, starts) => {
  const order = starts.map((start) => text.indexOf(`\n${start}`));
  assert.ok(!order.includes(-1), starts[order.indexOf(-1)]);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
};

const state = (comments, overrides) => computeStatus(snapshot(comments, overrides));
// The trusted comments after an event that carry no record.
const answers = (result, event) => result.events.slice(result.events.findIndex((found) => found.id === event) + 1).filter((found) => found.trusted && found.records.length === 0).map((found) => found.id);
// A pull request that is ready, with its material as comment 103.
const settled = [review("approved"), cleanup("clean"), consistency("approved")];
const MATERIAL = "issue_comment:103";
const shown = [...settled, finalReport()];
const pr = (extra) => ({ pr: { ...snapshot().pr, ...extra } });
// What the starting session looks at before it asks, and before it merges.
const ready = (result) => (result.next === "final_confirmation" || (result.next === "consistency" && result.ready_if_consistency_is_skipped)) && result.final_reports.current.length === 1;
// Before it merges, that comment has to be the one it showed.
const mergeable = (result, material) => ready(result) && result.final_reports.current[0] === material;
// A part of a text between two starts of a line. Both have to be there: a
// missing one would let the check run over the steps of the other session.
const between = (text, from, to) => {
  const [start, end] = [text.indexOf(`\n${from}`), text.indexOf(`\n${to}`)];
  assert.ok(start !== -1 && end > start, `${from} ... ${to}`);
  return text.slice(start, end);
};
const back = () => between(dedicated, "**The final confirmation comes back.**", "A result that is on GitHub when this session begins,");

test("each part of the final confirmation belongs to one of the two sessions", () => {
  const who = section(skill, "Who takes the final confirmation");
  has(who, ["In a run in one session, that session does all of Finish."]);
  has(line(who, "| Steps 1 to 3, the material, and the posting order, with retiring |"), ["| Does them | Never posts, edits, or retires material |"]);
  has(line(who, "| Asking the user, the first time and each time that Finish says to ask again |"), ["Asks nothing. Ends its turn with the link to the material", "Checks everything that step 3 checks, shows the material, and asks"]);
  has(line(who, "| A change the user asks for |"), ["once the record is there and it was told of it", "Records it, and sends the message"]);
  has(line(who, "| The approval, the merge, and what follows it |"), ["| Never | Does them, as Approval and the merge says |"]);
  has(line(who, "| Going back to the Loop, or new material, for whatever reason |"), ["once that message is there, from what `status` shows", "Merges nothing, does no step of the Loop"]);
  has(who, ["An approval or a change given in the dedicated session's chat counts for nothing", "No message, record, or report of one session is an approval in the other."]);
  // It stands before the rules that it says who follows.
  inOrder(skill, ["## Finish\n", "### Who takes the final confirmation\n", "### Approval and the merge\n", "### Changes the user asks for\n"]);
  has(section(skill, "Finish"), ["In a dedicated session, ask nothing now: end your turn with the link to the material"]);
  // After a change as well, only the starting session asks.
  has(line(section(skill, "Changes the user asks for"), "3. Go on with the Loop."), ["and ask again. A dedicated session does not ask here either: it ends its turn with the link to the new material, and the starting session asks"]);
});

test("the invocation covers the merge in the starting session only, and nothing of the work there", () => {
  const authorization = section(skill, "Authorization");
  has(line(authorization, "In a dedicated session (Where to run, below),"), ["It never covers the merge, nor what follows it: the session that started this one does both"]);
  const covered = line(authorization, "For the final confirmation of that pull request,");
  has(covered, ["once the user approves in that conversation the merge of one full SHA, that merge, pinned to that SHA", "with the user's confirmation", "It covers no review, no edit, no push, and no material there."]);
  has(authorization, ["It does not authorize any other merge,"]);
  // The table of the two sessions says the same.
  const [, , starting, own] = line(dedicated, "| Never does, for that pull request |").split("|");
  has(starting, ["A review request, an edit, a push, the final confirmation material, an answer on the user's behalf."]);
  assert.ok(!starting.includes("the merge |") && starting.includes("and what follows the merge"));
  has(own, ["asking for the approval of the merge; the merge, and what follows it"]);
});

test("the starting session checks, shows, and asks in this order, and changes nothing of the material", () => {
  const steps = section(dedicated, "The final confirmation in the starting session");
  inOrder(steps, ["1. **Read the rules from disk.**", "2. **See that nothing stands in the way.**", "   - **The work stands still.**", "   - **The pull request is open.**", "   - **No Issue stops it.**", "3. **Check the material.**", "4. **Show it, and ask.**", "5. **The user approves.**", "6. **The user asks for a change,** or for a check that was left out, or says that a recorded check was not made after all, or came out otherwise.", "7. **Something moved, or the material cannot be used.**"]);
  has(line(steps, "1. "), ["as they are installed now, and the project's instruction files as they are on the base branch", "when `skill.version` changed or this conversation was summarized since"]);
  has(line(steps, "   - **The work stands still.**"), ["it is idle", "No review of the pull request runs", "its worktree holds no work left behind", "merge nothing, show it to the user, and ask how to go on, once for the same work. When the user leaves it to the dedicated session, send it the message of step 7: it sees to its own work (When the session goes on, above). When the user says that it can stay, it holds nothing back here any more while it is the same: the merge takes the approved SHA from GitHub, and nothing of that work."]);
  has(line(steps, "3. "), ["check everything that step 3 of Finish checks, and compare the material with what GitHub shows now, the linked Issues first, as Finish does with material that is there already", "When it is a version of a linked Issue that cannot be read, stop as Finish says, and send nothing.", "`final_reports.current` names one comment and no other", "ask for no approval: go to step 7"]);
  // What would send the work back again and again for nothing.
  has(steps, ["Two things alone are no reason to send the work back:", "A post in `later_feedback` that asks for nothing, such as thanks, or that is settled (Loop, in the Skill)", "Read each one, also one that is older than the material", "One that asks for something and is not settled takes you to step 7, also when the dedicated session named it as one that asks for nothing. One that you cannot judge does too, unless that session named it so. When you show the material, give the links of a post that you could not judge, of one that was settled after the material, and of the comment that settled it,", "A check that is still running: ask, and say so. Wait for the end of a required one before the merge, and for that of any other as well, unless the user, told that it still runs, says to merge without it. When the material gives it as running, that is a fact that changed then, also when the check passed: go to step 7."]);
  has(line(steps, "4. "), ["what stands under 概要 and under 確認点 as it stands there", "the full `head_sha` and `base_sha`", "Rewrite none of it, shorten none of it, and fill in nothing.", "a change of what that Issue asks for needs the user's word on whether the Issue may be edited, which can be given at once"]);
  has(steps, ["Ask about one pull request at a time, and name it in the question.", "An answer that does not tell which question it means, while more than one is open, approves nothing: ask which one. That holds for the merge of another pull request, and for a request that waits next to this question"]);
  has(line(steps, "5. "), ["5. **The user approves.** An answer that asks for a change of this pull request as well is no approval, but step 6: say so, and that you ask again with the next material. First do everything", "from the records on GitHub", "Delete a private page only with the user's confirmation.", "Run a test only in a checkout of this repository where `HEAD` is the approved SHA and nothing is uncommitted."]);
  // Whatever takes time comes first, so that nothing is waited for between
  // the last look and the merge.
  const last = ["First do everything that `pr-merge` asks before the merge, the wait for a check included.", "When all of that is done, do steps 2 and 3 again, and merge right after them: the last thing before the merge is the `status` that Approval and the merge in the Skill asks for."].map((part) => line(steps, "5. ").indexOf(part));
  assert.ok(last[0] !== -1 && last[0] < last[1]);
  // What keeps the pull request from being merged, and is no change of it.
  has(steps, ["- When `pr-merge` stops before the merge for something that step 7 does not cover, such as a conflict or a draft, merge nothing, and tell the user what it is. Send nothing for it: what the user then wants changed is a change (step 6)."]);
  has(line(steps, "6. "), ["record it, and ask nothing before, about the change or about anything else", "Of step 2, only three things hold the record back: a dedicated session at work or a review that runs, a pull request that is not open, and a stop of Start. Tell the user then that the change is not on GitHub yet. For the first one, say also that a session at work can be stopped in its own chat, as when the change takes back what it is doing, and go on when its turn ends.", "Work left behind, and an Issue that stops, hold back the message only: tell the user of them after the record.", "Post no request of your own: for what the record leaves open, the dedicated session posts one, and you put it to the user, all of it together (Answers in the starting session).", "Each record names the `head_sha` that the user saw, also when the HEAD moved since", "Go on only when `final_reports.basis.revision_event` names your comment", "post again only when `status` names no request that it did not name before"]);
  has(line(steps, "7. "), ["Merge nothing.", "ask for no new invocation", "An approval given before is over", "also for the same SHA"]);
  has(steps, ["never post the record again", "Send the work back for the same reason at most twice", "No approval comes with it from the first one."]);
  // The folder of a session may belong to another repository that has a pull
  // request of the same number: the rule holds from the first command on, and
  // this session reads it.
  has(line(steps, "1. "), ["read Start and Finish in the Skill"]);
  has(line(section(skill, "Start"), "1. Resolve the target"), ["Name its repository in each `gh` command of this run, those of the Skills it uses included, and run `git` and tests only in a checkout of it: the folder of this session may belong to another repository, with a pull request of the same number."]);
  // The headings it shows are ones the material has.
  has(confirm, ["\n### 概要\n", "\n### 確認点\n"]);
  has(line(section(dedicated, "After the start, in the starting session"), "- An approval of the merge that the user gives here before you showed the material for it is none"), ["ask when the material is ready"]);
});

test("the message that the final confirmation comes back names the target and the change request, and carries neither a change nor an approval", () => {
  const [, , , message] = [...dedicated.matchAll(/^````text\n([\s\S]*?)\n````$/gm)].map((match) => match[1]);
  assert.equal(message.split("\n")[0], "dev-cycle の専用のセッションへの、最終確認からの戻りの合図です: <owner/name>#<PR の番号>（<ブランチ>）");
  assert.deepEqual(message.split("\n\n")[0].split("\n").slice(1).map((found) => found.split(":")[0]), ["worktree", "issue", "revision_event"]);
  has(message, ["何も始めず、そのことだけを答えてください", "「The final confirmation comes back」のとおりに", "この合図は、依頼の中身を含みません。依頼への答えでも、マージの承認でもありません。"]);
  assert.ok(!message.includes("invocation"));
  has(section(dedicated, "The message that the final confirmation comes back"), ["when the user asked for a change at the final confirmation, when the material cannot be used for an approval any more, or when the user left to it the work found in its worktree (The final confirmation in the starting session), and for no other reason."]);
  has(section(skill, "Changes the user asks for"), ["When the user asks for changes, instead of approving or together with an approval, which then approves nothing yet, the session that asked does step 1."]);
  const steps = back();
  has(steps, [
    "The message counts as no word of the user, and as no approval.",
    "1. Compare the repository, the number, the branch, and the worktree with those of your first message.",
    "2. Do all of When the session goes on (above)",
    "What you do follows from `status`, not from the message",
    "3. Take steps 2 and 3 of Start in the Skill again, `check`, `status`, and `project-chat`, before any post. When they stop the run, stop. Check the `revision_event` of the message (above).",
    "4. Go on with the Loop, at the pace you were at. A question that you asked in this chat, and that has no answer yet, still waits.",
    "is what the record says, with the newest results of the requests for what it left open, and nothing more. When a decision or a consent is missing in both, post a required request for it, and stop before what depends on it. A result that reaches you by a message of its own, and that no message named yet, is not taken up by this message: stay stopped, say which result waits for its message, and never post its request again. The answer to an optional request from before you began has no such message: read it from `status` (Answers in the starting session).",
    "An approval given for the earlier one is over.",
  ]);
  inOrder(steps, ["1. Compare", "2. Do all of When", "3. Take steps 2 and 3 of Start", "4. Go on with the Loop", "5. When Finish leaves material in use"]);
});

test("a change that the starting session recorded is what status returns to the dedicated session, once", () => {
  assert.deepEqual([ready(state(shown)), state(shown).final_reports.current], [true, [MATERIAL]]);
  const asked = [...shown, revisionRequest()];
  const waiting = state(asked);
  assert.deepEqual([waiting.state, waiting.state_reasons, waiting.final_reports.basis.revision_event], ["waiting_fix", ["user_revision_requested"], "issue_comment:104"]);
  assert.equal(ready(waiting), false);
  // A second request: the message for the first one no longer fits.
  assert.equal(state([...asked, revisionRequest()]).final_reports.basis.revision_event, "issue_comment:105");
  // The words of the user in a plain comment are no record of a change.
  assert.equal(state([...shown, "## 最終確認での修正の依頼\n\nここを直してください。"]).final_reports.basis.revision_event, "none");
  // After the change was reviewed, the record is still the newest, so what
  // tells that it was dealt with is the comment that answers it.
  const done = state([...asked, review("approved", "none", { workflow_id: WF2 }), cleanup("clean"), consistency("approved", { workflow_id: WF2 })]);
  assert.deepEqual([done.final_reports.basis.revision_event, done.next, ready(done)], ["issue_comment:104", "final_confirmation", false]);
  // The record gives the consent and where it was given, outside the marker.
  const [, record] = /```markdown\n(## 最終確認での修正の依頼[\s\S]*?)\n```/.exec(confirm);
  has(line(record, "- Issue への操作の同意: <"), ["対象の Issue の番号とユーザーの言葉で書く", "断ったものは「許していない」、まだ尋ねていないか、答えがないものは「答えていない」"]);
  has(line(record, "- 依頼の出どころ: <"), ["この PR の dev-cycle を始めたセッションのチャットでの、ユーザーの依頼"]);
  const [parsed, ...others] = parseMarkers(record.replace(/head_sha: <[^>]*>/, `head_sha: ${HEAD}`));
  assert.deepEqual([parsed.type, others], [revisionRequestType(), []]);
});

const revisionRequestType = () => parseMarkers(revisionRequest())[0].type;

test("whatever moves after the material was shown, the starting session finds no material to merge with", () => {
  const cases = {
    "the head": [shown, pr({ head_sha: NEWER })],
    "the tip of the base branch": [shown, { base_sha: BASE2 }],
    "the base branch": [shown, pr({ base_ref: "release" })],
    "an edit of the material": [[...settled, { body: finalReport(), edited: true }]],
    "other material next to it": [[...shown, finalReport()]],
    "a new review": [[...shown, review("changes_requested", "F1=open", { workflow_id: WF2 })]],
    "a required request to the user": [[...shown, userRequest("waiting", { items: "F1" })]],
  };
  for (const [what, [comments, overrides]] of Object.entries(cases)) {
    assert.equal(ready(state(comments, overrides)), false, what);
  }
  // Other material in its place, for the same versions and the same records:
  // the approval of the first one is over, and the work goes back once, as
  // the user decided for whatever moves after the question.
  const replaced = state([...settled, { body: finalReport(), edited: true }, finalReport()]);
  assert.deepEqual([mergeable(state(shown), MATERIAL), ready(replaced), mergeable(replaced, MATERIAL)], [true, true, false]);
  has(line(section(dedicated, "The final confirmation in the starting session"), "3. "), ["When the one comment is another one than you showed before, an approval given for the earlier one is over: go on with step 4 for this one when the dedicated session named it at the end of a turn, and go to step 7 when it did not."]);
  // The dedicated session finds it in use then, and names it.
  has(back(), ["end your turn with its link, also when it is the same as before"]);
  // A skipped check is ready only while no check is on record.
  const small = [review("approved"), cleanup("clean"), finalReport({ consistency_event: "none" })];
  assert.equal(ready(state(small)), true);
  assert.equal(ready(state([...small, consistency("approved")])), false);
  // A plain comment leaves the material in place: it is read, as step 3 of
  // Finish says, so the starting session cannot go by the material alone.
  const talked = state([...shown, "ひとつ気になる点があります。"]);
  assert.deepEqual([ready(talked), talked.later_feedback.length], [true, 1]);
  // One from before the material stays listed as well: its age tells the
  // starting session that the material was written with it.
  const before = state([...settled, "ありがとうございます。", finalReport()]);
  assert.deepEqual([ready(before), before.later_feedback.length, before.final_reports.current], [true, 1, ["issue_comment:104"]]);
});

// The comment that answers change requests, in the one form that closes them.
const LINK = "https://github.com/example/project/pull/7#issuecomment-";
const reply = (...numbers) => `## 最終確認での修正の依頼への対応\n\n- 対応した依頼: ${numbers.map((number) => `${LINK}${number}`).join("、")}\n- 変えたこと: 見出しを直した。\n- 自分で決めたこと: なし\n\nImplementer: Claude (model unknown)`;
// The numbers of the comments that such a text closes. Any other text closes none.
function closes(body) {
  const lines = body.trim().split("\n");
  const says = (name) => lines.find((found) => found.startsWith(`- ${name}: `))?.slice(name.length + 4).trim() ?? "";
  const inForm = lines[0] === "## 最終確認での修正の依頼への対応" && says("変えたこと") !== "" && /^Implementer: \S/.test(lines.at(-1));
  return inForm ? [...says("対応した依頼").matchAll(/#issuecomment-(\d+)/g)].map(([, number]) => `issue_comment:${number}`) : [];
}

// Where the Loop leads, as its table says: the first row that fits. `told` is
// each change request that the brief or a message named, and `bodies` the text
// of each comment, as `status` gives none. Row 5, a rework, needs a reader.
// What is newer goes by the order of `events`, as two posts can share a time.
function whereTo(result, bodies, told) {
  const at = (id) => result.events.findIndex((event) => event.id === id);
  const used = result.events.filter((event) => event.used && event.records.includes(revisionRequestType()));
  // A cleanup or a check between the newest request and the answer did not
  // see the change, and `status` would count it: such an answer closes none.
  const seen = result.events.filter((event) => event.used && event.records.some((record) => ["cleanup", "consistency-review"].includes(record)));
  const inTime = (event) => {
    const newest = Math.max(...used.map((request) => at(request.id)).filter((index) => index < at(event.id)));
    return !seen.some((record) => at(record.id) > newest && at(record.id) < at(event.id));
  };
  const answersTo = (request) => result.events.filter((event) => event.trusted && event.records.length === 0 && at(event.id) > at(request.id) && closes(bodies[event.id]).includes(request.id) && inTime(event));
  const open = used.filter((request) => answersTo(request).length === 0);
  const answered = Math.max(-1, ...used.flatMap(answersTo).map((event) => at(event.id)));
  if (result.next === "none" || result.next === "user") {
    return "stop";
  }
  if (open.length > 0 && !open.every((request) => told.includes(request.id))) {
    return "wait";
  }
  if (usedNoMore(result, bodies, used).length > 0) {
    return "restore";
  }
  if (open.length > 0) {
    return "change";
  }
  if (answered > at(result.review.latest?.event) && (["cleanup", "consistency", "final_confirmation"].includes(result.next) || (result.next === "followup" && result.state_reasons.includes("user_revision_requested")))) {
    return "review";
  }
  return result.next === "consistency" && result.ready_if_consistency_is_skipped && result.final_reports.current.length > 0 ? "final_confirmation" : result.next;
}

// What stands in these tests where a comment was deleted.
const GONE = "（削除された投稿の代わり）";

// The change requests that `status` uses no more: those that `diagnostics`
// names for their edit alone, as one of an outsider never counted, and deleted
// ones, which only a link still shows, in the comment that answered one or in
// a request for what it left open. One is settled by a later request that links
// it, or by later material that names it or a newer request.
function usedNoMore(result, bodies, used) {
  const number = (id) => Number(id.split(":")[1]);
  const inUse = new Set(used.map((request) => request.id));
  const edited = result.diagnostics.filter((found) => found.record === revisionRequestType() && found.detail.every((why) => ["edited", "edit_status_unknown"].includes(why))).map((found) => found.event);
  const linked = result.events.filter((event) => event.trusted && event.records.length === 0).flatMap((event) => closes(bodies[event.id]));
  const askedFor = result.events.filter((event) => event.used && event.records.includes("user-request")).flatMap((event) => [...bodies[event.id].matchAll(/#issuecomment-(\d+)/g)].map(([, linkedTo]) => `issue_comment:${linkedTo}`)).filter((id) => bodies[id] === GONE);
  const material = [...result.final_reports.current, ...result.final_reports.outdated].map((id) => /^revision_event: (issue_comment:\d+)$/m.exec(bodies[id])?.[1]).filter(Boolean);
  return [...new Set([...edited, ...linked, ...askedFor])].filter((id) => !inUse.has(id)
    && !used.some((request) => number(request.id) > number(id) && bodies[request.id].includes(`#issuecomment-${number(id)}`))
    && !material.some((named) => number(named) >= number(id)));
}

const texts = (comments) => Object.fromEntries(comments.map((entry, index) => [`issue_comment:${100 + index}`, entry.body ?? entry]));

test("one table says where to go on, for every way the records can stand at the final confirmation", () => {
  const loop = section(skill, "Loop");
  inOrder(loop, ["| `none` |", "| `user`, and any other while a rule here says to stop |", "| Any, while a change that the user asked for at the final confirmation is open", "| `followup` with `user_revision_requested` in `state_reasons`, `cleanup`, `consistency`, or `final_confirmation`, while the newest code review is older than the comment that answers such a change |", "| Any, while a rework that was agreed on is not carried out |", "| `review` |", "| `followup` |", "| `answer` |", "| `cleanup` |", "| `consistency` |", "| `final_confirmation` |", "This table, with the parts of this Skill that it names and the posts below, says where to go on, and nothing else does"]);
  has(loop, ["do what the first row of this table that fits says", "right before each push, and before each write to an Issue for a change or a rework, run `status` again", "After a push of your own for a fix or a cleanup, `status` names the review next: that alone does not hold back another push for the same one, until its response or record is posted."]);
  // The first push of a fix that is not answered yet, and that of a cleanup
  // that has no record yet.
  const pushed = (...comments) => state(comments, pr({ head_sha: NEWER }));
  assert.deepEqual([pushed(review("changes_requested", "F1=open")), pushed(review("approved"))].map((result) => [result.next, result.state_reasons]), [["review", ["head_changed_without_followup"]], ["review", ["head_changed_after_approval"]]]);
  has(line(loop, "| `none` |"), ["whatever else waits", "a dedicated session leaves that to the session that started it, and when that one is gone, to a new one"]);
  has(line(loop, "| Any, while a change that the user asked for"), ["A dedicated session does so only when it was told of each record that is open, by its own ID, or posted it anew itself", "one that is used no more has no such ID, and needs no message", "Otherwise it changes nothing, asks for no review, and ends its turn with the records that wait for a message"]);
  has(line(loop, "| `followup` with `user_revision_requested`"), ["Only a review of what was done is missing", "Change nothing, and post nothing again"]);
  has(line(loop, "| `consistency` |"), ["When `ready_if_consistency_is_skipped` is true and `final_reports.current` names material, the check was skipped for this very pair: go to Finish", "For size 小 you may go to Finish instead, if `ready_if_consistency_is_skipped` is true, and the user does not ask for the check"]);

  const small = [review("approved"), cleanup("clean"), "整合性の確認は省きます。"];
  const report = { settled: finalReport(), small: finalReport({ consistency_event: "none" }) };
  const materials = { one: (text) => [text, "-"], two: (text) => [text, text], deleted: () => ["-", "-"], unreadable: (text) => [{ body: text, edited: true }, "-"] };
  // The first change request is comment 105, in every case.
  const FIRST = "issue_comment:105";
  const question = `この変更は、既存の設定にも効きますか。${LINK}105`;
  const toTheQuestion = `効きます（${LINK}106、${LINK}105）。\n\nImplementer: Claude (model unknown)`;
  const approval = (head_sha) => review("approved", "none", { workflow_id: WF2, head_sha });
  const cleaned = (head_sha) => cleanup("clean", { before_head_sha: head_sha, after_head_sha: head_sha });
  const checked = (head_sha, base_sha = BASE) => consistency("approved", { workflow_id: WF2, head_sha, base_sha });
  const anew = (head_sha, number) => `## 最終確認での修正の依頼\n\n- 依頼の出どころ: 記録し直し。元の依頼: ${LINK}${number}（編集された）\n\n${revisionRequest({ head_sha })}`;
  // What was asked for, and which records are open then.
  const cases = {
    nothing: { after: () => [], leads: null },
    open: { after: () => [revisionRequest()], open: [FIRST] },
    "open, and reviewed since": { after: (head) => [revisionRequest(), approval(head)], open: [FIRST] },
    "open, with a question about it": { after: () => [revisionRequest(), question], open: [FIRST] },
    "open, with that question answered": { after: () => [revisionRequest(), question, toTheQuestion], open: [FIRST] },
    "open, with a question, and reviewed since": { after: (head) => [revisionRequest(), question, approval(head)], open: [FIRST] },
    "answered, and cut short": { after: () => [revisionRequest(), reply(105)], leads: "review" },
    "reviewed before the answer": { after: (head) => [revisionRequest(), approval(head), reply(105)], leads: "review" },
    "reviewed after the answer": { after: (head) => [revisionRequest(), reply(105), approval(head)], leads: "cleanup" },
    "cleaned up before the answer": { after: (head) => [revisionRequest(), approval(head), cleaned(head), reply(105)], open: [FIRST] },
    "cleaned up before the answer, and reviewed after it": { after: (head) => [revisionRequest(), approval(head), cleaned(head), reply(105), approval(head)], open: [FIRST] },
    "checked before the answer, and reviewed after it": { after: (head, base) => [revisionRequest(), approval(head), cleaned(head), checked(head, base), reply(105), approval(head)], open: [FIRST] },
    "the same, with the record posted anew first": { after: (head, base) => [revisionRequest(), approval(head), cleaned(head), checked(head, base), revisionRequest({ head_sha: head }), reply(105, 109), approval(head)], leads: "cleanup" },
    "a second one open": { after: () => [revisionRequest(), reply(105), revisionRequest()], open: ["issue_comment:107"] },
    "two open": { after: () => [revisionRequest(), revisionRequest()], open: [FIRST, "issue_comment:106"] },
    "the first one open again, as its answer was edited": { after: () => [revisionRequest(), { body: reply(105), edited: true }, revisionRequest(), reply(107)], open: [FIRST] },
    "the first one open again, next to a second": { after: () => [revisionRequest(), { body: reply(105), edited: true }, revisionRequest()], open: [FIRST, "issue_comment:107"] },
    "two open, the second edited": { after: () => [revisionRequest(), { body: revisionRequest(), edited: true }], open: [FIRST], then: "restore" },
    "edited before the answer": { after: () => [{ body: revisionRequest(), edited: true }], leads: "restore" },
    "answered, and edited since": { after: () => [{ body: revisionRequest(), edited: true }, reply(105)], leads: "restore" },
    "answered, and nobody knows whether it was edited": { after: (head) => [{ body: revisionRequest(), edited: null }, reply(105), approval(head)], leads: "restore" },
    "answered and reviewed, and edited since": { after: (head) => [{ body: revisionRequest(), edited: true }, reply(105), approval(head)], leads: "restore" },
    "answered and reviewed, and deleted since": { after: (head) => ["（削除された投稿の代わり）", reply(105), approval(head)], leads: "restore" },
    "deleted since, and posted anew": { after: (head) => ["（削除された投稿の代わり）", reply(105), anew(head, 105), reply(107), approval(head)], leads: "cleanup" },
  };
  let count = 0;
  for (const prState of ["open", "closed", "merged"]) {
    for (const head_sha of [HEAD, NEWER]) {
      for (const base_sha of [undefined, BASE2]) {
        for (const [size, first] of Object.entries({ settled, small })) {
          for (const [kind, material] of Object.entries(materials)) {
            for (const [what, { after, leads, open, then = "change" }] of Object.entries(cases)) {
              for (const told of [[], [FIRST], ["issue_comment:106"], ["issue_comment:107"], [FIRST, "issue_comment:106"], [FIRST, "issue_comment:107"]]) {
                for (const waits of [false, true]) {
                  const comments = [...first, ...material(report[size]), ...after(head_sha, base_sha), ...(waits ? [userRequest("waiting")] : [])];
                  const result = state(comments, { ...pr({ state: prState, head_sha }), ...(base_sha && { base_sha }) });
                  let expected = leads;
                  if (prState !== "open" || waits) {
                    expected = "stop";
                  } else if (open) {
                    expected = open.every((id) => told.includes(id)) ? then : "wait";
                  } else if (!leads && head_sha !== HEAD) {
                    expected = "review";
                  } else if (!leads) {
                    // Without a check, only material that is in use shows that it was skipped.
                    const inUse = kind === "one" || kind === "two";
                    expected = !base_sha && (size === "settled" || inUse) ? "final_confirmation" : "consistency";
                  }
                  assert.equal(whereTo(result, texts(comments), told), expected, [prState, head_sha === HEAD, base_sha, size, kind, what, told.join(","), waits].join(" / "));
                  count += 1;
                }
              }
            }
          }
        }
      }
    }
  }
  assert.equal(count, 3 * 2 * 2 * 2 * 4 * 24 * 6 * 2);
});

test("a change is on GitHub before anything is asked about it, so a lost session takes neither it nor the open question along", () => {
  // The user asks to move a condition of the Issue. The starting session is
  // lost while it waits for the answer whether the Issue may be edited.
  const [FIRST, ANSWER] = ["issue_comment:104", "issue_comment:105"];
  const change = (consent) => revisionRequest().replace(/^/, `## 最終確認での修正の依頼\n\n- Issue への操作の同意: ${consent}\n\nこの条件は次の PR に移してください。\n\n`);
  const lost = [...shown, change("#7 の編集: 答えていない")];
  // Without the record, the material would still ask for the approval.
  assert.deepEqual([ready(state(shown)), ready(state(lost))], [true, false]);
  assert.deepEqual([state(lost).final_reports.current, state(lost).final_reports.basis.revision_event], [[], FIRST]);
  // A new starting session names it, and the change goes on from there.
  assert.deepEqual([[], [FIRST]].map((told) => whereTo(state(lost), texts(lost), told)), ["wait", "change"]);
  // What the record leaves open is asked for as every choice of the user's:
  // the dedicated session posts a required request, and nobody asks before
  // `status` shows that it waits, also when the HEAD moved meanwhile. The
  // record alone shows no such wait.
  const waits = (result) => result.next === "user" && result.state_reasons.includes("user_request_waiting") && result.user_requests.some((found) => found.state === "waiting" && found.required);
  const asked = [...lost, userRequest("waiting")];
  for (const overrides of [undefined, pr({ head_sha: NEWER })]) {
    assert.deepEqual([lost, asked].map((comments) => waits(state(comments, overrides))), [false, true]);
    assert.equal(whereTo(state(asked, overrides), texts(asked), [FIRST]), "stop");
  }
  // A session that is lost now leaves both on GitHub: the change is open, and
  // the request waits. The answer is its result, and the change goes on.
  assert.equal(state(asked).final_reports.basis.revision_event, FIRST);
  for (const kind of ["criteria_change", "operation"]) {
    const answered = [...asked, userResult(kind)];
    assert.deepEqual([waits(state(answered)), whereTo(state(answered), texts(answered), [FIRST])], [false, "change"]);
  }
  // A refusal of the whole request keeps the stop.
  const refused = [...asked, userResult("criteria_change", { state: "declined" })];
  assert.equal(whereTo(state(refused), texts(refused), [FIRST]), "stop");
  // What the user adds to the change is a new record: both are named, and one
  // comment closes both.
  const added = [...lost, change("#7 の編集: 許した「編集してよい」")];
  assert.equal(state(added).final_reports.basis.revision_event, ANSWER);
  assert.deepEqual([[ANSWER], [FIRST, ANSWER]].map((told) => whereTo(state(added), texts(added), told)), ["wait", "change"]);
  assert.equal(whereTo(state([...added, reply(104, 105)]), texts([...added, reply(104, 105)]), [FIRST, ANSWER]), "review");
  // A record that was edited leaves the material in use, as if nobody had
  // asked for a change, or an older request that was taken back. Only
  // `diagnostics` names it (the next test).
  const edit = (body) => ({ body, edited: true });
  const forgotten = state([...shown, edit(change("なし"))]);
  assert.deepEqual([ready(forgotten), forgotten.final_reports.basis.revision_event], [true, "none"]);
  const again = state([...lost, edit(change("取りやめた"))]);
  assert.equal(again.final_reports.basis.revision_event, FIRST);
  assert.deepEqual([forgotten, again].map((result) => result.diagnostics), [FIRST, ANSWER].map((event) => [{ event, problem: "untrusted_record", record: "revision-request", detail: ["edited"] }]));
  // Neither files left in the worktree nor a merge elsewhere hide it.
  has(line(section(dedicated, "The final confirmation in the starting session"), "6. "), ["Work left behind, and an Issue that stops, hold back the message only: tell the user of them after the record."]);
  const elsewhere = state(lost, pr({ state: "merged" }));
  assert.deepEqual([elsewhere.next, elsewhere.final_reports.basis.revision_event], ["none", FIRST]);
  // The texts keep to that order, in a run in one session as well.
  const first = line(section(skill, "Changes the user asks for"), "1. Once the user asks for a change");
  const order = ["post a record of the request", "Ask nothing about the change before it is posted", "Right before it, run `status`", "or that has no answer yet", "Ask only for any missing part, and as for every choice of the user's: with a required request (Decisions), which the session that makes the change posts (step 2).", "What the user adds to the change later is a new record, which gives the whole change again and links the one before."].map((part) => first.indexOf(part));
  assert.ok(!order.includes(-1), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  // The session that makes the change asks for all of it at once, before the
  // change, and only for what neither the record nor a result gives.
  const second = line(section(skill, "Changes the user asks for"), "2. See first");
  const then = ["When the change needs a choice or a consent that neither the record nor the result of a request gives, post one required request for all of it, which links the record, and stop (Requests to the user).", "Once the necessary decisions and permissions are in place", "Then make the change"].map((part) => second.indexOf(part));
  assert.ok(!then.includes(-1) && then[0] < then[1] && then[1] < then[2], String(then));
  has(section(skill, "Decisions"), ["Ask only once `status` shows that request waiting (`user_request_waiting`)"]);
  has(line(confirm, "- Nothing is asked about the change before it is posted."), ["What it leaves open is asked for after it, by a required request that links it, and the answer is the result of that request"]);
  // No text lets such a record stand in for the request, or for its result.
  for (const text of [skill, dedicated, confirm]) {
    assert.doesNotMatch(text, /After the last answer|ask first, in one question|Do step 2 after the last answer|stands for the request record|whose answer is a record of its own|Post the answer as a new record/);
  }
});

test("a change request that is used no more takes its checks along, and is recorded anew before anything else", () => {
  const [FIRST, ANSWER, ANEW] = ["issue_comment:104", "issue_comment:105", "issue_comment:106"];
  const unusable = [{ body: revisionRequest(), edited: true }, { body: revisionRequest(), edited: null }, GONE];
  const approval = review("approved", "none", { workflow_id: WF2 });
  // The change was made without a push, and answered. While the request is
  // used, a review, a cleanup, and a check come again.
  assert.deepEqual([[], [approval]].map((then) => state([...shown, revisionRequest(), reply(104), ...then]).next), ["followup", "cleanup"]);
  const anew = `## 最終確認での修正の依頼\n\n- 依頼の出どころ: 記録し直し。元の依頼: ${LINK}104（編集された）\n\n変更は済んでいる: ${LINK}105\n\n${revisionRequest()}`;
  for (const lost of unusable) {
    // Without it, `status` offers the approval with the checks from before the
    // change: with the old material as long as no review came, and on its own
    // after one.
    const before = [...shown, lost, reply(104)];
    const after = [...before, approval];
    assert.deepEqual([ready(state(before)), state(before).final_reports.current], [true, [MATERIAL]]);
    assert.deepEqual([state(after).next, state(after).cleanup.done, state(after).consistency.valid], ["final_confirmation", true, true]);
    for (const comments of [before, after]) {
      assert.equal(whereTo(state(comments), texts(comments), []), "restore");
    }
    // Posted anew, and answered anew: the checks from before count no more,
    // and nobody needs a message for that record.
    const restored = [...before, anew, reply(106)];
    assert.deepEqual([state(restored).final_reports.basis.revision_event, state(restored).cleanup.done, state(restored).consistency.valid], [ANEW, false, false]);
    assert.equal(whereTo(state(restored), texts(restored), [ANEW]), "review");
    assert.equal(whereTo(state([...restored, approval]), texts([...restored, approval]), [ANEW]), "cleanup");
    // Later material that names the request came after those checks: nothing
    // is lost with it then.
    const whole = [...shown, revisionRequest(), reply(104), approval, cleanup("clean"), consistency("approved", { workflow_id: WF2 }), finalReport({ review_event: ANEW, consistency_event: "issue_comment:108", revision_event: FIRST })];
    assert.deepEqual([state(whole).next, state(whole).final_reports.current], ["final_confirmation", ["issue_comment:109"]]);
    const later = whole.with(4, lost);
    assert.equal(whereTo(state(later), texts(later), []), "final_confirmation");
  }
  // A request for what it left open still links it, when nothing answered it.
  const waits = [...shown, GONE, `${LINK}104\n\n${userRequest("waiting")}`];
  assert.equal(state(waits).next, "user");
  // Once that request is answered, `status` offers the old material again. The
  // record is posted anew first, and the change made from it.
  const answered = [...waits, userResult("decision")];
  assert.equal(ready(state(answered)), true);
  assert.equal(whereTo(state(answered), texts(answered), []), "restore");
  const recorded = [...answered, `依頼の出どころ: 記録し直し。元の依頼: ${LINK}104（編集された）\n\n${revisionRequest()}`];
  assert.equal(whereTo(state(recorded), texts(recorded), ["issue_comment:107"]), "change");
  const rule = section(skill, "Changes the user asks for");
  has(line(rule, "**A record that is used no more**"), [
    "was edited since, or nobody can tell whether it was, and nothing else is wrong with it: then only `diagnostics` names it. Or it was deleted: then only a comment that links it shows it, such as the one of step 2, or a request for what it left open.",
    "`status` counts the cleanup and the consistency check from before it again. So it is open, also when a comment answered it, until a later record links it.",
    "Only when the record of final confirmation material names it, or a newer change request, is it settled",
    "Post a record anew in its place, which links it",
  ]);
  // Who asks, and when nobody does.
  inOrder(rule, ["**A request stays open**", "**A record that is used no more**", "- When the user asked for the change in this conversation, use the same words, and ask nothing.", "- Otherwise the session that makes the changes does it. When the comment of step 2 for it is there, unedited, the change is made: ask nothing, make no part of it again, and post that comment anew for the new record.", "- Without that comment, ask first, with a required request that links the record, what the user wants on this HEAD."]);
  has(line(confirm, "- It is posted anew as well in place of one that is used no more"), ["「記録し直し。元の依頼: <リンク>（<「編集された」「編集されたかどうか分からない」「見つからない」のどれか>）」", "Copy nothing from one that is there, and add for it: 「元のコメントに後から書き足された内容があっても、依頼としては扱わない。追加の変更は、最終確認を尋ねるチャットで伝える」, and name that chat: with a dedicated session, it is that of the starting session.", "the link to the comment that answered it"]);
  has(section(dedicated, "The final confirmation in the starting session"), ["- A record of a change that is used no more (Changes the user asks for, in the Skill) goes into no message. When the user asked for that change in this conversation, post it anew, as step 6 says. Otherwise ask nothing about it here, and go to step 7: the dedicated session sees to it."]);
  has(line(dedicated, "**The change requests that you were told of.**"), ["needs no message, when you were told of each one that it repeats, or when that one is used no more"]);
});

test("what shows a consent is the record of the change together with the results of the requests that link it", () => {
  has(line(section(skill, "Authorization"), "While a dedicated session runs,"), ["the record of the change, with the newest results of the requests that link it and of those for their rest, shows both in the user's words", "do not ask for it again"]);
  has(line(confirm, "- A dedicated session makes the change from this comment, with the newest results"), ["from nothing else", "and each consent"]);
  has(read("docs/plans/2026-12-09-claude-codex-bridge/acceptance-tests.md"), ["最終確認での Issue の編集の同意は、親が投稿する変更の依頼の記録と、それを指す依頼（残りの依頼を含む）の最新の結果を合わせて受ける"]);
  for (const text of [skill, confirm]) {
    assert.doesNotMatch(text, /the record of the change shows both|makes the change from this comment alone/);
  }
});

test("an answer that comes after the pull request was merged or closed is neither recorded nor passed on", () => {
  // The request goes on waiting, and a result would still be used: only
  // `next` tells.
  const comments = [...shown, revisionRequest(), userRequest("waiting")];
  for (const prState of ["merged", "closed"]) {
    const over = pr({ state: prState });
    assert.deepEqual([state(comments, over).next, state(comments, over).user_requests[0].state], ["none", "waiting"]);
    assert.equal(state([...comments, userResult("operation")], over).user_requests[0].state, "answered");
  }
  has(line(section(dedicated, "Answers in the starting session"), "5. "), ["Right before each post and each message, also one that you send again, run `status` again. When the `next` of the pull request is `none`, it was merged or closed meanwhile: post nothing on it, send nothing, and tell the user, for a merged one also what is left after the merge"]);
});

test("a consistency check that was left out comes when the user asks for it, and is not left out again", () => {
  const small = [review("approved"), cleanup("clean"), finalReport({ consistency_event: "none" })];
  // The comment that answers the request comes before the check: `status`
  // offers to leave it out once more then.
  const again = [...small, revisionRequest(), reply(103), review("approved", "none", { workflow_id: WF2 }), cleanup("clean")];
  assert.deepEqual([state(again).next, state(again).ready_if_consistency_is_skipped, state(again).final_reports.current], ["consistency", true, []]);
  // The request that forbids it stays on GitHub, for a later run as well.
  assert.deepEqual(state(again).events.filter((event) => event.used && event.records.includes(revisionRequestType())).map((event) => event.id), ["issue_comment:103"]);
  // With the request edited since, the comment that answered it still says so.
  const edited = again.with(3, { body: revisionRequest(), edited: true });
  assert.deepEqual([state(edited).final_reports.basis.revision_event, whereTo(state(edited), texts(edited), [])], ["none", "restore"]);
  has(line(section(skill, "Changes the user asks for"), "1. Once the user asks for a change"), ["To ask for a consistency check that was left out is such a change as well. Nothing is made for it: the comment of step 2 says so, and the check comes in its turn in the Loop, after the review and the cleanup, unless the user takes that back before."]);
});

test("whether the check may be left out goes by what the user said of it last, in whatever order the requests came, or were posted anew", () => {
  const small = [review("approved"), cleanup("clean"), finalReport({ consistency_event: "none" })];
  const SAYS = { ask: "省いた整合性の確認も行う。", back: "整合性の確認の依頼を取り下げる。省略してよい。", other: "見出しを直す。" };
  const said = (text) => Object.keys(SAYS).find((word) => text.includes(SAYS[word]));
  // What a session finds that heard nothing itself: the records in use and the
  // comments that answer them. What one of them takes over from an earlier one
  // counts from the time of that one.
  const since = (id, body) => {
    const from = /元の依頼: /.test(body) ? [...body.matchAll(/#issuecomment-(\d+)/g)].map(([, number]) => Number(number)) : closes(body).map((one) => Number(one.split(":")[1]));
    return from.length > 0 ? Math.max(...from) : Number(id.split(":")[1]);
  };
  const asked = (result, bodies) => result.events
    .filter((event) => (event.used && event.records.includes(revisionRequestType())) || (event.trusted && event.records.length === 0 && closes(bodies[event.id]).length > 0))
    .map((event) => [since(event.id, bodies[event.id]), said(bodies[event.id])])
    .filter(([, word]) => word === "ask" || word === "back").sort(([a], [b]) => a - b).at(-1)?.[1] === "ask";
  let [orders, anew] = [0, 0];
  const words = Object.keys(SAYS);
  const lists = [1, 2, 3, 4].flatMap((length) => Array.from({ length: words.length ** length }, (_, at) => Array.from({ length }, (_, place) => words[Math.floor(at / words.length ** place) % words.length])));
  for (const list of lists) {
    const last = list.filter((word) => word !== "other").at(-1);
    // Each one is answered before the next, or one comment answers them all.
    for (const together of [true, false]) {
      const comments = [...small];
      const [open, places] = [[], []];
      for (const word of list) {
        comments.push(`${SAYS[word]}\n\n${revisionRequest()}`);
        places.push(comments.length - 1);
        open.push(99 + comments.length);
        if (!together) {
          comments.push(reply(...open.splice(0)));
        }
      }
      if (together) {
        comments.push(reply(...open));
      }
      const then = [review("approved", "none", { workflow_id: WF2 }), cleanup("clean")];
      const again = [...comments, ...then];
      const result = state(again);
      // `status` offers to leave it out each time: only the words tell.
      assert.deepEqual([result.next, result.ready_if_consistency_is_skipped, result.final_reports.current], ["consistency", true, []]);
      assert.equal(asked(result, texts(again)), last === "ask", `${list} ${together}`);
      // A check that was made is made again, whatever was said of it.
      assert.equal(state([...again, consistency("approved", { workflow_id: WF2 })], { base_sha: BASE2 }).ready_if_consistency_is_skipped, false);
      orders += 1;
      // One of them was edited since, and is posted anew after all the others:
      // it is the newest post, and says nothing newer.
      for (const [index, place] of places.entries()) {
        const restored = [...comments.with(place, { body: revisionRequest(), edited: true }), `- 依頼の出どころ: 記録し直し。元の依頼: ${LINK}${100 + place}（編集された）\n\n${SAYS[list[index]]}\n\n${revisionRequest()}`];
        const whole = [...restored, `${reply(99 + restored.length)}`, ...then];
        assert.equal(state(whole).final_reports.basis.revision_event, `issue_comment:${99 + restored.length}`);
        assert.equal(asked(state(whole), texts(whole)), last === "ask", `${list} ${together} ${index}`);
        anew += 1;
      }
    }
  }
  assert.deepEqual([orders, anew], [240, 852]);
  has(line(section(skill, "Loop"), "| `consistency` |"), ["For size 小 you may go to Finish instead, if `ready_if_consistency_is_skipped` is true, and the user does not ask for the check: what the user said of it last counts, as the change requests of this pull request and the comments that answer them give it (Changes the user asks for, under Finish)."]);
  has(line(section(skill, "Changes the user asks for"), "**A request stays open**"), ["Where change requests differ, what the user said last counts, for every later step as well. The order is that of the user's words, not of the posts: what a record that is posted anew, or a comment that answers one, takes over from an earlier record or result counts from the time of that one."]);
  // No rule goes by whether it was ever asked for.
  assert.doesNotMatch(skill, /no change request of this pull request|not left out any more/);
});

// A check that the user takes back, as the record of a change and the comment
// that answers it name it: one line for each result.
const REQ2 = "44444444-4444-4444-8444-444444444444";
const takes = (name, request, check, result, what) => `- ${name}: ${LINK}${request} の ${check}、結果 ${LINK}${result}（${HEAD}）: ${what}`;
const takenBack = (lines) => `## 最終確認での修正の依頼\n\n対象: ${HEAD}\n${lines.join("\n")}\n\n${revisionRequest()}`;
const repeats = (number, lines) => reply(number).replace("\n- 自分で決めたこと", `\n${lines.join("\n").replaceAll("取り消す確認", "取り消した確認")}\n- 自分で決めたこと`);
// What the checks show, for a session that heard nothing itself: `verified`,
// but for the results that a record in use, or a trusted answer, takes back.
function shows(result, bodies) {
  const lines = result.events.filter((event) => event.trusted && (event.records.length === 0 ? closes(bodies[event.id]).length > 0 : event.used && event.records.includes(revisionRequestType())))
    .flatMap((event) => [...bodies[event.id].matchAll(/^- 取り消(?:す|した)確認: \S+#issuecomment-(\d+) の (V\d+)、結果 \S+#issuecomment-(\d+)（\w+）: (.+)$/gm)]);
  return Object.fromEntries(result.user_requests.flatMap((request) => request.verified.map((one) => {
    const last = lines.filter(([, asked, check, given]) => `issue_comment:${asked}` === request.request_event && check === one.check && `issue_comment:${given}` === one.result_event).at(-1);
    return [`${request.request_event.split(":")[1]} ${one.check}`, last ? last[4] : one.result];
  })));
}

test("a check that the user takes back holds no more for any session, though status goes on giving it", () => {
  const NOT = "確かめていなかった";
  const WRONG = `期待どおりでない（${HEAD}）`;
  for (const required of ["yes", "no"]) {
    // 103 and 105 ask for a check each, and both call it V1.
    const other = { required, request_id: REQ2 };
    const checked = [...settled, checkRequest("V1=not_checked", { required }), userResult("verification", { required, checks: "V1=passed", verified_sha: HEAD }), checkRequest("V1=not_checked", other), userResult("verification", { ...other, checks: "V1=passed", verified_sha: HEAD }), finalReport()];
    assert.deepEqual([state(checked).next, state(checked).final_reports.current], ["final_confirmation", ["issue_comment:107"]]);
    // A later result cannot say it: `status` offers the same material.
    for (const later of [{ checks: "V1=not_checked", verified_sha: HEAD }, { checks: "V1=not_checked", state: "withdrawn" }]) {
      const result = state([...checked, userResult("verification", { required, ...later })]);
      assert.deepEqual([result.next, result.final_reports.current, result.user_requests[0].verified[0].result], ["final_confirmation", ["issue_comment:107"], "passed"]);
    }
    for (const what of [NOT, WRONG]) {
      const lines = [takes("取り消す確認", 103, "V1", 104, what)];
      // The record takes the material out of use, and names one result of the two.
      const recorded = [...checked, takenBack(lines)];
      const mine = (comments) => [state(comments).user_requests[0].verified[0].result, shows(state(comments), texts(comments))];
      const void1 = { "103 V1": what, "105 V1": "passed" };
      assert.deepEqual([state(recorded).final_reports.current, whereTo(state(recorded), texts(recorded), ["issue_comment:108"])], [[], "change"]);
      assert.deepEqual(mine(recorded), ["passed", void1]);
      // The sessions end before the check is asked for again, or after it: the
      // records say the same to the next one.
      const REQ3 = "55555555-5555-4555-8555-555555555555";
      const anew = { required, request_id: REQ3 };
      const asked = [...recorded, `${checkRequest("V1=not_checked", anew)}\n\n- なぜ必要か: ${LINK}108 で取り消されたため`];
      assert.deepEqual([state(asked).next === "user", shows(state(asked), texts(asked))], [required === "yes", { ...void1, "109 V1": "not_checked" }]);
      // The one that waits is found by its link, and not posted again.
      assert.deepEqual(state(asked).user_requests.filter((request) => request.state === "waiting" && texts(asked)[request.request_event].includes(`${LINK}108`)).map((request) => request.request_event), ["issue_comment:109"]);
      // The new result holds, and the old one stays taken back.
      const made = [...asked, userResult("verification", { ...anew, checks: "V1=passed", verified_sha: HEAD }), repeats(108, lines)];
      const now = { ...void1, "109 V1": "passed" };
      assert.deepEqual([whereTo(state(made), texts(made), ["issue_comment:108"]), shows(state(made), texts(made))], ["review", now]);
      // The record is edited since: the comment that answered it still says
      // what was taken back, and the record is posted anew from there.
      const edited = made.with(8, { body: takenBack([]), edited: true });
      assert.deepEqual([whereTo(state(edited), texts(edited), []), shows(state(edited), texts(edited))], ["restore", now]);
      const restored = [...edited, `- 依頼の出どころ: 記録し直し。元の依頼: ${LINK}108（編集された）\n${lines.join("\n")}\n\n${revisionRequest()}`, repeats(112, lines)];
      assert.deepEqual([whereTo(state(restored), texts(restored), ["issue_comment:112"]), shows(state(restored), texts(restored))], ["review", now]);
      // Before any answer, the request for the check still links it.
      const early = asked.with(8, GONE);
      assert.equal(shows(state(early), texts(early))["103 V1"], "passed");
      assert.ok(texts(early)[state(early).user_requests[2].request_event].includes(`${LINK}108`));
      // The user's last word on the very result counts.
      const kept = [...recorded, takenBack([takes("取り消す確認", 103, "V1", 104, "passed")])];
      assert.deepEqual(shows(state(kept), texts(kept)), { "103 V1": "passed", "105 V1": "passed" });
    }
  }
  const covers = section(skill, "What an answer covers");
  has(line(covers, "**A check that the user takes back.**"), [
    "that is recorded as a change request (Changes the user asks for, under Finish): no later result can say it, and `verified` goes on giving the old one.",
    "So with `verified`, always read the lines 取り消す確認 in the change requests, and 取り消した確認 in the comments that answer them. Each names one result, by its comment and its ID, and touches no other, such as that of the check made again; the user's last word on it counts.",
    "A check that is taken back no longer holds either (below). When it came out otherwise, give it with the result and the commit that the user named, never only as not checked, and when it failed, mend first what it shows, as any change. Post no second request for the new check while one waits.",
  ]);
  inOrder(covers, ["**A check that the user takes back.**", "When a check no longer holds,"]);
  has(line(covers, "| required: an acceptance criterion cannot be met or judged without it |"), ["Post a new request for it, and stop, as a required step."]);
  has(line(section(skill, "Changes the user asks for"), "1. Once the user asks for a change"), ["To take back a check that is recorded is such a change too (What an answer covers, under Requests to the user): the record names the result under 取り消す確認, and the comment of step 2 repeats that."]);
  has(line(section(dedicated, "Answers in the starting session"), "1. "), ["To take back a check that is recorded is no answer, but a change (step 6 of The final confirmation in the starting session, below)."]);
  // The form has the line in both places, and both are copied when posted anew.
  has(line(confirm, "- 取り消す確認: <"), ["結果ごとに 1 行", "元の依頼のコメントへのリンクと番号", "取り消す結果のコメントへのリンク", "「確かめていなかった」か、ユーザーが言った正しい結果とその版"]);
  has(line(confirm, "- 取り消した確認: <"), ["結果ごとにそのまま写す"]);
  has(line(confirm, "- It is posted anew when a cleanup record"), ["It copies the words of the user, the consents, and the lines 取り消す確認 of every request that is still open,"]);
  has(line(confirm, "- It is posted anew as well in place of one that is used no more"), ["the link to the comment that answered it, with its lines 取り消した確認."]);
  const requests = read("skills/dev-cycle/references/user-request.md");
  has(requests, ["a later `not_checked` takes nothing back. What the user takes back is recorded as a change request", "When the user took the old result back, the new request links the change request that says so."]);
  has(line(read("skills/dev-cycle/references/request.md"), "| ユーザーが確認した結果 |"), ["One that the user took back stands with what the change request says of it, not with what `verified` gives."]);
});

test("a no to an optional check leaves the material as it is only when nothing else in it changed", () => {
  const one = { required: "no", checks: "V1=not_checked" };
  const both = { required: "no", checks: "V1=not_checked,V2=not_checked" };
  const optional = [...settled, checkRequest(both.checks, { required: "no" }), finalReport()];
  const results = (comments) => state(comments).user_requests[0].verified.map((found) => found.result);
  // The material was made while nothing was checked, and nothing is now.
  const refused = [...optional, userResult("verification", { ...both, state: "declined" })];
  assert.deepEqual([mergeable(state(refused), "issue_comment:104"), state(refused).user_requests[0].state, results(refused)], [true, "declined", results(optional)]);
  // One failed, and the user says no to the other: `status` offers the same
  // material as well, and only the comparison finds what it lacks.
  const failed = [...optional, userResult("verification", { required: "no", checks: "V1=failed,V2=not_checked", verified_sha: HEAD }), userResult("verification", { ...both, state: "declined" })];
  assert.deepEqual([mergeable(state(failed), "issue_comment:104"), state(failed).user_requests[0].state, results(failed)], [true, "declined", ["failed", "not_checked"]]);
  assert.notDeepEqual(results(failed), results(optional));
  // It is the state that would have it asked again.
  assert.equal(state([...settled, checkRequest(one.checks, { required: "no" }), userResult("verification", { ...one, state: "declined" })]).next, "final_confirmation");
  has(line(section(dedicated, "Answers in the starting session"), "1. "), ["Take a request whose `state` is `waiting`, `partial`, or `declined`, but an optional one that the user said no to only when the user comes back to it."]);
  has(line(section(dedicated, "The final confirmation in the starting session"), "3. "), ["the material no longer gives what the user checked then (step 7): say so when you ask. When the user only says no to an optional one that the material gives as not checked already, and nothing else that the decision rests on differs, record the no, go on with the same material, and put that one to the user again only when the user comes back to it. What the same answer says of another one, such as that it failed, is taken as any answer."]);
});

test("a wish that comes with the approval waits for the end only when it has nothing to do with the merge", () => {
  const rule = line(section(skill, "Approval and the merge"), "- Only the user's words in this conversation");
  has(rule, [
    "When the user approves the merge of the version shown without a condition, and asks with it for something that stands on its own and can wait until after the merge, such as a new Issue for a suggestion that is left, the approval stands. Do that after what follows the merge, as far as the user's words and this Skill allow it by itself.",
    "What bears on the merge is no such wish: a condition of it, a check that is asked for or corrected, a change, or a word on how the merge, or what follows it, is done, which counts right there. When you cannot tell, ask before you merge.",
  ]);
  // The limits that hold for any new operation are the ones there were.
  has(section(skill, "Authorization"), ["open a new Issue in the same repository only if the user also authorized that move"]);
  has(section(skill, "Boundaries"), ["For an Issue or a comment, show the user the place and the text, and post only after a yes for that one post."]);
});

test("a change that is taken back leaves the request for its consent waiting, until that one has a result of its own", () => {
  const waits = [...shown, revisionRequest(), `${LINK}104\n\n${userRequest("waiting")}`, `${LINK}104 を取り下げる。\n\n${revisionRequest()}`];
  assert.deepEqual([state(waits).next, state(waits).state_reasons], ["user", ["user_request_waiting"]]);
  const over = [...waits, userRequest("withdrawn")];
  assert.deepEqual([state(over).user_requests[0].state, whereTo(state(over), texts(over), ["issue_comment:104", "issue_comment:106"])], ["withdrawn", "change"]);
  has(line(section(dedicated, "The final confirmation in the starting session"), "3. "), ["A required request that waits for an answer comes first"]);
  has(read("skills/dev-cycle/references/user-request.md"), ["When the rest is no longer needed, the user says so, and the result is `withdrawn`."]);
});

test("the reviewer's question is answered before any other one, as any comment counts for its answer", () => {
  const asked = [review("commented"), "この設定は、既存の環境にも効きますか。"];
  const other = [...asked, "効きます。\n\nImplementer: Claude (model unknown)"];
  assert.deepEqual([[review("commented")], other].map((comments) => [state(comments).next, state(comments).state_reasons]), [["answer", ["question_open"]], ["review", ["answer_recorded"]]]);
  // So do a response to a post that asks for a change, and a new head.
  const response = followup("answered");
  assert.deepEqual([state([...asked, response]).next, state([review("commented")], pr({ head_sha: NEWER })).next], ["review", "review"]);
  const loop = section(skill, "Loop");
  has(line(loop, "Before each step, read the posts in `later_feedback`."), ["While the reviewer's question has no answer yet (`answer`), post none of these comments before that answer, or put all into one."]);
  has(line(loop, "| `review` |"), ["When the newest code review is `commented`, see first that a later comment of yours answers its question: `status` takes any other one, a response to another post, and a new HEAD for that as well. When none does, do what `answer` says"]);
});

test("only a comment in its own form closes a change request", () => {
  const recorded = [...shown, revisionRequest()];
  const REQUEST = "issue_comment:104";
  const lead = (after, told = [REQUEST]) => whereTo(state([...recorded, ...after]), texts([...recorded, ...after]), told);
  assert.deepEqual([lead([]), lead([], []), lead([reply(104)]), lead([reply(104)], [])], ["change", "wait", "review", "review"]);
  // Whatever only links the request leaves it open, with a message for it and
  // without one.
  const others = {
    "a question": `この変更は、既存の設定にも効きますか。${LINK}104`,
    "the answer to a question": `効きます（${LINK}104）。\n\nImplementer: Claude (model unknown)`,
    "a supplement": `## 最終確認での修正の依頼への補足\n\n- 対応した依頼: ${LINK}104\n- 変えたこと: なし\n\nImplementer: Claude (model unknown)`,
    "a quotation": `> ${reply(104).replaceAll("\n", "\n> ")}\n\nこれで合っていますか。`,
    "a text above the heading": `確認です。\n\n${reply(104)}`,
    "another request": reply(105),
    "a longer number": reply(1041),
    "the link in another line": reply(105).replace("見出しを直した。", `${LINK}104 とは別の件`),
    "nothing about what was changed": reply(104).replace("見出しを直した。", ""),
    "no line of the implementer": reply(104).replace(/\n\nImplementer: .*$/, ""),
    "an edited answer": { body: reply(104), edited: true },
    "an answer of an outsider": { body: reply(104), author: "outsider" },
  };
  // An answer to a request that nobody sees shows one that was deleted: that
  // one is seen to first, and the other stays open next to it.
  const gone = ["another request", "a longer number", "the link in another line"];
  for (const [what, comment] of Object.entries(others)) {
    assert.deepEqual([lead([comment]), lead([comment], [])], [gone.includes(what) ? "restore" : "change", "wait"], what);
  }
  // One answer can close several, and closes none that came after it.
  assert.equal(lead([revisionRequest(), reply(104, 105)]), "review");
  assert.equal(lead([revisionRequest(), reply(104)], ["issue_comment:105"]), "change");
  assert.equal(lead([reply(104, 106), revisionRequest()], []), "wait");
  // Two posts of the same second go by their order in `events`.
  const sameTime = (body) => ({ body, created_at: "2026-01-01T01:00:00Z" });
  const [older, newer] = [sameTime(revisionRequest()), sameTime(revisionRequest())];
  assert.deepEqual([[105], [106], [105, 106]].map((numbers) => lead([older, newer], [REQUEST, ...numbers.map((number) => `issue_comment:${number}`)])), ["wait", "wait", "change"]);
  assert.equal(lead([older, sameTime(reply(104, 105))]), "review");
  // The text gives the form, and what it takes to close a request.
  const rule = between(confirm, "### The comment that answers it\n", "## After the merge\n");
  const [, form] = /```markdown\n([\s\S]*?)\n```/.exec(rule);
  assert.deepEqual([parseMarkers(form), closes(form.replace(/対応した依頼: <[^>]*>/, `対応した依頼: ${LINK}104`))], [[], [REQUEST]]);
  has(line(rule, "- It closes each request"), ["and no other", "lists it after the request, as trusted and without a record", "the heading is its first line", "links the very comment of the request", "says what was changed, or why nothing was", "ends with the `Implementer` line"]);
  has(line(rule, "- Any other comment"), ["also one that links it: a question about the request, the answer to that question, or a supplement"]);
  has(line(rule, "- `events` gives the order"), ["two posts of the same second", "an edited answer closes nothing: the request is open again, and step 2 of Changes the user asks for"]);
  const changes = section(skill, "Changes the user asks for");
  has(line(changes, "2. See first"), ["Write it in the form that [references/final-confirmation.md](references/final-confirmation.md) gives (The comment that answers it): nothing else closes the request."]);
  has(line(changes, "**A request stays open**"), ["only a comment in the form of step 2 that names the record answers it", "A question about the request, the answer to that question, or any other comment that links it leaves it open."]);
});

test("an old message, or one for something else, never leads to a change request that has no message yet", () => {
  // The material was replaced after `changed` named the first one, and then
  // the user asked for a change of the second one.
  const SECOND = "issue_comment:104";
  const replaced = [...settled, { body: finalReport(), edited: true }, finalReport()];
  assert.deepEqual(state(replaced).final_reports.current, [SECOND]);
  const asked = state([...replaced, revisionRequest()]);
  // Without the rule, the Loop would lead right to the change.
  assert.deepEqual([asked.next, asked.state_reasons, asked.final_reports.current, asked.final_reports.outdated], ["followup", ["user_revision_requested"], [], [SECOND]]);
  // What tells: no text named that record. A message that names none, or an
  // older one, comes to nothing here, whatever it was sent for.
  assert.equal(asked.final_reports.basis.revision_event, "issue_comment:105");
  // A record that was named and is edited since: `status` goes back to the
  // one before it, which the message does not lead to.
  const edited = state([...shown, revisionRequest(), { body: revisionRequest(), edited: true }]);
  assert.equal(edited.final_reports.basis.revision_event, "issue_comment:104");
  assert.deepEqual(edited.events.slice(-2).map(({ id, records, used }) => [id, records, used]), [["issue_comment:104", [revisionRequestType()], true], ["issue_comment:105", [revisionRequestType()], false]]);
  has(line(dedicated, "**The change requests that you were told of.**"), [
    "The `revision_event` of the brief, of a message to go on, or of the message that the final confirmation comes back names them.",
    "look for each ID in it, on its own, in the `events`",
    "it has to be there, with `revision-request` in `records`, and with `used` true",
    "as when that comment was edited or deleted, begin nothing by that text",
    "you were told of each of them, for as long as `status` uses it, and of no other: neither of a newer one nor of an older one",
    "a message for another one that comes twice is no such message",
    "When you cannot tell any more whether a text named one, as after a summary of this conversation, none did.",
  ]);
  has(line(section(skill, "Findings"), "- `user_revision_requested` is no finding"), ["the table of the Loop says what to do"]);
});

test("a change request for another head, or one that was overtaken, is not carried out as it stands", () => {
  // The head moved after the user saw the material: the newest record is still
  // the one of the message, and only the state shows that it is for another head.
  const moved = state([...shown, revisionRequest()], pr({ head_sha: NEWER }));
  assert.deepEqual([moved.final_reports.basis.revision_event, moved.state, moved.next], ["issue_comment:104", "waiting_review", "review"]);
  // A second request between two reads changes the event, and nothing else.
  const [first, second] = [[...shown, revisionRequest()], [...shown, revisionRequest(), revisionRequest()]].map((comments) => state(comments));
  assert.deepEqual([first.state, first.state_reasons, first.next], [second.state, second.state_reasons, second.next]);
  assert.notEqual(first.final_reports.basis.revision_event, second.final_reports.basis.revision_event);
  // A review after the record ends the wait, whether the change was made or
  // not: so the change comes before the next review.
  const reviewed = state([...shown, revisionRequest(), review("approved", "none", { workflow_id: WF2 })]);
  assert.notDeepEqual(reviewed.state_reasons, ["user_revision_requested"]);
  // One text for every way into the change, also in a run in one session.
  const changes = section(skill, "Changes the user asks for");
  has(line(changes, "2. See first what of the change is there already, on the branch and in an Issue,"), ["make no part of it twice, and when all of it is there, post only the comment below",
    "When the record names another HEAD than `target.head_sha`,",
    "the user saw another version: read the changes from that commit to this HEAD.",
    "When it does not fit any more, or you cannot tell, change nothing, and ask what the user wants on this HEAD, as a required step",
    "Post instead one comment without a marker, which links the record,",
  ]);
  has(line(changes, "**A request stays open**"), ["until the comment of step 2 answers it, whatever `next` is", "a review came after the record, `status` waits for the change no more, whether it was made or not", "The review of a change comes after that comment, also when nothing was pushed"]);
});

test("a change that is made after a later cleanup or check starts the round anew", () => {
  // The record was left without its message. Another head was reviewed,
  // cleaned up, and checked meanwhile, and the change needs no push.
  const FIRST = "issue_comment:104";
  const ANEW = "issue_comment:108";
  const moved = pr({ head_sha: NEWER });
  const approved = () => review("approved", "none", { workflow_id: WF2, head_sha: NEWER });
  const late = [...shown, revisionRequest(), approved(), cleanup("clean", { before_head_sha: NEWER, after_head_sha: NEWER }), consistency("approved", { workflow_id: WF2, head_sha: NEWER })];
  const at = (comments) => state(comments, moved);
  const leads = (comments) => whereTo(at(comments), texts(comments), [FIRST, ANEW]);
  // Answered as it stands, `status` goes on to the final confirmation with a
  // cleanup and a check from before the change. The table does not.
  const answered = [...late, reply(104), approved()];
  assert.deepEqual([at(answered).next, at(answered).cleanup.done, at(answered).consistency.valid, leads(answered)], ["final_confirmation", true, true, "change"]);
  // Posted anew first, neither counts, and all three come again.
  const anew = [...late, revisionRequest({ head_sha: NEWER })];
  assert.deepEqual([at(anew).state_reasons, at(anew).final_reports.basis.revision_event, leads(anew)], [["user_revision_requested"], ANEW, "change"]);
  const round = [...anew, reply(104, 108)];
  assert.equal(leads(round), "review");
  round.push(approved());
  assert.deepEqual([at(round).cleanup.done, at(round).consistency.valid, leads(round)], [false, false, "cleanup"]);
  round.push(cleanup("clean", { before_head_sha: NEWER, after_head_sha: NEWER }));
  assert.equal(leads(round), "consistency");
  round.push(consistency("approved", { workflow_id: WF2, head_sha: NEWER }));
  assert.equal(leads(round), "final_confirmation");
  // Records that `status` does not use count for neither side: a request that
  // is edited since, or one of an outsider, starts no round. The first one is
  // recorded anew, and the other never was one.
  for (const [unused, then] of [[{ body: revisionRequest(), edited: true }, "restore"], [{ body: revisionRequest({ head_sha: NEWER }), author: "outsider" }, "change"], [{ body: revisionRequest({ head_sha: NEWER }), author: "outsider", edited: true }, "change"]]) {
    const comments = [...late, unused, reply(104), approved()];
    assert.deepEqual([at(comments).next, at(comments).final_reports.basis.revision_event, leads(comments)], ["final_confirmation", FIRST, then]);
  }
  // So the one that was posted anew does not carry the answer once it is edited.
  const lost = [...late, { body: revisionRequest({ head_sha: NEWER }), edited: true }, reply(104, 108), approved()];
  assert.deepEqual([at(lost).consistency.valid, leads(lost)], [true, "restore"]);
  // One record is enough for several, and the pushed change needs none: no
  // cleanup came after its record.
  assert.equal(leads([...shown, revisionRequest(), reply(104), approved()]), "cleanup");
  // The head can have been reviewed before the record, as when the user saw
  // an older one: then only a cleanup comes in between.
  const cleaned = [...shown, approved(), revisionRequest(), cleanup("clean", { before_head_sha: NEWER, after_head_sha: NEWER }), reply(105), approved()];
  assert.deepEqual([at(cleaned).cleanup.done, whereTo(at(cleaned), texts(cleaned), ["issue_comment:105"])], [true, "change"]);
  // Newer findings do not keep the record from counting: what has to hold is
  // that it is the newest one, and not the reason that `status` gives.
  const findings = at([...late, review("changes_requested", "F1=open", { workflow_id: WF, head_sha: NEWER }), revisionRequest({ head_sha: NEWER })]);
  assert.deepEqual([findings.state_reasons, findings.cleanup.done, findings.final_reports.basis.revision_event], [["findings_open"], false, "issue_comment:109"]);
  const changes = section(skill, "Changes the user asks for");
  has(line(changes, "2. See first"), [
    "see whether `events` lists a cleanup record or a consistency check after the newest record of a change request, as when the work went on without the change. Go by records with `used` true alone, on both sides.",
    "So first post the record anew, also when all of the change is there already: one for `target.head_sha`",
    "go on only when `final_reports.basis.revision_event` names it. Then make the change",
  ]);
  has(line(changes, "**A request stays open**"), ["That comment answers none while a cleanup record or a consistency check stands between it and the newest record before it, by the records that are `used` alone."]);
  has(line(confirm, "- It closes each request that it links"), ["no cleanup record and no consistency check stands between it and the newest change request before it, by the records that are `used` alone"]);
  // It says nothing new, and shows which version the user saw.
  has(line(confirm, "- It is posted anew when"), ["by the session that deals with it", "copies the words of the user, the consents, and the lines 取り消す確認 of every request that is still open, and what the newest results of the requests that link them say, such as a consent, a refusal, or what is wanted on this HEAD, each of those with its link", "each consent and each choice as the newest of them gives it, and nothing is added", "ユーザーが見た版の完全な SHA"]);
  has(line(section(skill, "Who takes the final confirmation"), "| A change the user asks for |"), ["Posts a record anew, also in place of one that is used no more, when Changes the user asks for says so"]);
  has(line(dedicated, "**The change requests that you were told of.**"), ["A record that you posted anew yourself (Changes the user asks for, in the Skill) needs no message, when you were told of each one that it repeats"]);
});

test("a change request that nobody was told of is found again, and comes before what status says", () => {
  // The starting session recorded it and was lost before it sent the message.
  // Then the head moved: `status` offers a review, and after an approval the
  // cleanup, although nothing was changed.
  const recorded = [...shown, revisionRequest()];
  const moved = pr({ head_sha: NEWER });
  const approved = review("approved", "none", { workflow_id: WF2, head_sha: NEWER });
  const RECORD = "issue_comment:104";
  for (const [comments, next] of [[recorded, "review"], [[...recorded, approved], "cleanup"]]) {
    const lost = state(comments, moved);
    assert.deepEqual([lost.next, lost.final_reports.basis.revision_event], [next, RECORD]);
    // What tells that it is open: no comment came after it but the review.
    assert.deepEqual(answers(lost, RECORD), []);
  }
  const answered = state([...recorded, reply(104), approved], moved);
  assert.deepEqual([answers(answered, RECORD), answered.final_reports.basis.revision_event], [["issue_comment:105"], RECORD]);
  // An older one that is still open is listed as well.
  const two = state([...recorded, revisionRequest()]);
  assert.deepEqual(two.events.filter((event) => event.records.includes(revisionRequestType())).map((event) => event.id), [RECORD, "issue_comment:105"]);
  has(line(section(skill, "Changes the user asks for"), "**A request stays open**"), ["Deal with several open ones together"]);
  // No material is made, and no approval asked for, while one is open.
  has(line(section(skill, "Finish"), "3. Run `status` again."), ["the table of the Loop still leads here, with `next` `final_confirmation`"]);
  // Whoever begins or goes on is told which one it is.
  const [brief, goOn] = [...dedicated.matchAll(/^````text\n([\s\S]*?)\n````$/gm)].map((match) => match[1]);
  for (const text of [brief, goOn]) {
    has(line(text, "revision_event: <"), ["まだ対応の済んでいない、変更の依頼のコメント", "なければ none"]);
  }
  has(line(dedicated, "3. Run `status` for the pull request. Its repository,"), ["Whether it names one or not, check its `revision_event`"]);
  has(line(dedicated, "5. Take steps 2 and 3 of Start in the Skill again"), ["Check the `revision_event` of the message (above). Then go on with the Loop."]);
  has(line(section(dedicated, "The final confirmation in the starting session"), "- When the starting session is gone,"), ["When change requests are still open instead, the message to go on names each, or the brief of a new session"]);
});

test("a change request that came open again waits until a message names it, also when an old one for another comes twice", () => {
  // Request 104 was answered by 105, and 110 was asked for and answered
  // after it. A later session was told of 110 alone.
  const [OLD, NEW] = ["issue_comment:104", "issue_comment:110"];
  const between110 = [review("approved", "none", { workflow_id: WF2 }), cleanup("clean"), consistency("approved", { workflow_id: WF2 }), "資料の代わりの投稿。\n\nImplementer: Claude (model unknown)"];
  const with105 = (answer) => [...shown, revisionRequest(), answer, ...between110, revisionRequest(), reply(110)];
  const whole = with105(reply(104));
  const edited = with105({ body: reply(104), edited: true });
  const deleted = with105("（削除された投稿の代わり）");
  assert.equal(state(whole).final_reports.basis.revision_event, NEW);
  assert.equal(whereTo(state(whole), texts(whole), [NEW]), "review");
  for (const comments of [edited, deleted]) {
    const result = state(comments);
    // `status` goes on naming the newest one alone: it does not show this.
    assert.equal(result.final_reports.basis.revision_event, NEW);
    assert.deepEqual([[NEW], [OLD], [OLD, NEW]].map((told) => whereTo(result, texts(comments), told)), ["wait", "change", "change"]);
  }
  const steps = section(dedicated, "The final confirmation in the starting session");
  has(line(steps, "6. "), ["which names the newest record, and each older one that is open"]);
  has(line(steps, "7. "), ["with each change request that is open, or `none`"]);
  has(line(dedicated, "- `revision_event` names each change"), ["only of those whose ID stands there", "look for all of them in `events`, with the comments that answer them, right before you write it", "`final_reports.basis.revision_event` gives the newest alone"]);
  // Each text that has the field asks for all of them, and none goes by the newest.
  const fields = dedicated.split("\n").filter((found) => found.startsWith("revision_event: <"));
  assert.equal(fields.length, 3);
  for (const field of fields) {
    has(field, ["変更の依頼のコメントのすべて", "なければ none"]);
  }
});

test("the work goes back for the same reason twice at most, and the record is never posted again", () => {
  const unread = state([...shown, revisionRequest()]);
  // What the starting session sees then: no material, and an open request.
  assert.deepEqual([unread.state, unread.next, unread.final_reports.current, answers(unread, "issue_comment:104")], ["waiting_fix", "followup", [], []]);
  has(line(section(dedicated, "The final confirmation in the starting session"), "- When the dedicated session ends its turn and waits for the user in its own chat,"), [
    "as for a head that someone else moved, a project chat, or the next row at the step-by-step pace, send nothing: say for what, and link that chat. When it waits for the message of a result that is recorded, send that message again (Answers in the starting session), and not this one. Otherwise begin with step 1 again.",
    "Send the work back for the same reason at most twice",
    "as when that session ended before it read the message, or found nothing to do",
    "or you cannot tell how often you did, stop, and show the user what is there: for a post that the two sessions read differently, its link and both readings, with the question what the user wants of it. A change is step 6, and its record links the post. When nothing is wanted, that word settles the post in this conversation, also where step 3 of Finish looks at it: begin with step 1 again, and say so in the merge record. For anything else, say what does not hold, and send the work back once more each time the user says so.",
  ]);
});

test("a question that was answered after the material does not send the work back again", () => {
  const asked = [...shown, "この変更は、既存の設定にも効きますか。"];
  const answered = state([...asked, "効きません。\n\nImplementer: Claude (model unknown)"]);
  // Both stay listed, next to the same material: only their text tells.
  assert.deepEqual([mergeable(answered, MATERIAL), answered.later_feedback], [true, ["issue_comment:104", "issue_comment:105"]]);
  has(back(), ["also when it is the same as before, and name the posts that you settled, and those that ask for nothing"]);
  // Before that, `status` offers the final confirmation all the same: the
  // dedicated session answers the question, and only then uses the material.
  const open = state(asked);
  assert.deepEqual([open.next, open.final_reports.current, open.later_feedback], ["final_confirmation", [MATERIAL], ["issue_comment:104"]]);
  has(line(section(skill, "Loop"), "Before each step, read the posts in `later_feedback`."), [
    "If one asks a question, answer it once, from the trusted records and the code, in one comment that links it and carries no marker",
    "When the answer is the user's to give, post a request instead",
    "when you cannot answer for another reason, say why, and stop",
    "A post is settled once a later trusted comment, which ends with an `Implementer` line, answers it or says what was done about it: do nothing more for it.",
  ]);
  has(line(section(skill, "Finish"), "3. Run `status` again."), ["holds nothing that is unread, or that asks for something and is not settled (Loop)"]);
});

test("a post that the starting session takes for a request is never passed over because the dedicated one reads it otherwise", () => {
  // `status` offers the same material, with the post before it or after it.
  const post = "旧設定でも使えるようにしてほしいです。";
  for (const [comments, material] of [[[...settled, post, finalReport()], "issue_comment:104"], [[...shown, post], MATERIAL]]) {
    const found = state(comments);
    assert.deepEqual([mergeable(found, material), found.later_feedback.length], [true, 1]);
  }
  // How each session reads the post, and where that ends. The dedicated one
  // settles what it reads as a request, and names what asks for nothing. What
  // the user says of the post, once asked, settles it or is a change.
  const end = (starting, own, word) => {
    let [named, settledNow, back, asked] = [false, false, 0, []];
    for (;;) {
      if (settledNow || starting === "nothing" || (starting === "cannot tell" && named)) return [...asked, "shown", back];
      if (back === 2) {
        asked = ["the user"];
        if (word === "a change") return [...asked, "recorded", back];
        settledNow = true;
        continue;
      }
      back += 1;
      [named, settledNow] = [own === "nothing", own === "a request"];
    }
  };
  const ends = (word) => Object.fromEntries(["nothing", "a request", "cannot tell"].flatMap((starting) => ["nothing", "a request"].map((own) => [`${starting} / ${own}`, end(starting, own, word)])));
  const others = {
    "nothing / nothing": ["shown", 0],
    "nothing / a request": ["shown", 0],
    "a request / a request": ["shown", 1],
    "cannot tell / nothing": ["shown", 1],
    "cannot tell / a request": ["shown", 1],
  };
  assert.deepEqual(ends("a change"), { ...others, "a request / nothing": ["the user", "recorded", 2] });
  assert.deepEqual(ends("nothing"), { ...others, "a request / nothing": ["the user", "shown", 2] });
  // The only exception is for a post that the starting session cannot judge,
  // so that Finish, which it goes by as well, holds in both sessions.
  const rule = line(section(dedicated, "The final confirmation in the starting session"), "   - A post in `later_feedback` that asks for nothing,");
  assert.deepEqual(rule.match(/(?<=\. )One that .*?\.(?= )/g), [
    "One that asks for something and is not settled takes you to step 7, also when the dedicated session named it as one that asks for nothing.",
    "One that you cannot judge does too, unless that session named it so.",
  ]);
  assert.equal(rule.split("unless").length, 2);
  has(back(), ["name the posts that you settled, and those that ask for nothing"]);
});

test("a change that the user asks for before the material was shown is recorded for the version that the question named", () => {
  // The post is older than the material, so the two sessions can read it
  // differently before the user saw anything of this pull request.
  const post = "旧設定でも使えるようにしてほしいです。";
  const comments = [...settled, post, finalReport()];
  const asked = state(comments);
  // What the question names, from the very `status` it is asked from.
  const named = { head_sha: asked.target.head_sha, material: asked.final_reports.current };
  assert.deepEqual([named, asked.later_feedback], [{ head_sha: HEAD, material: ["issue_comment:104"] }, ["issue_comment:103"]]);
  const RECORD = "issue_comment:105";
  const request = `最終確認での修正の依頼\n\n対象: ${named.head_sha}\n\n次の投稿のとおりに変える: ${LINK}103\n\n`;
  const recorded = [...comments, request + revisionRequest({ head_sha: named.head_sha })];
  // The dedicated session goes on from the record and the message together,
  // also when the head moved while the question waited, and sees that it did.
  const sawAnother = (record, result) => parseMarkers(record)[0].data.head_sha !== result.target.head_sha;
  for (const head of [HEAD, NEWER]) {
    const result = state(recorded, pr({ head_sha: head }));
    assert.equal(result.final_reports.basis.revision_event, RECORD);
    assert.deepEqual([[], [RECORD]].map((told) => whereTo(result, texts(recorded), told)), ["wait", "change"]);
    assert.equal(sawAnother(recorded.at(-1), result), head === NEWER);
    // Its comment closes the request, so that the review comes next.
    const answered = [...recorded, reply(105)];
    assert.equal(whereTo(state(answered, pr({ head_sha: head })), texts(answered), [RECORD]), "review");
  }
  // A record for the head there is when the answer comes would hide that the
  // user was asked about another one, and one without a version is none.
  const late = revisionRequest({ head_sha: NEWER });
  const hidden = state([...comments, late], pr({ head_sha: NEWER }));
  assert.deepEqual([hidden.final_reports.basis.revision_event, sawAnother(late, hidden)], [RECORD, false]);
  assert.equal(state([...comments, revisionRequest({ head_sha: "不明" })]).final_reports.basis.revision_event, "none");
  const steps = section(dedicated, "The final confirmation in the starting session");
  has(line(steps, "- Whatever you ask the user here before you show the material (step 4),"), [
    "as about such a post or about work left behind, name the version that the question is about: the full `target.head_sha` of the `status` you ask from, and the link of the material in `final_reports.current`, when there is any. Say that the answer approves no merge.",
  ]);
  has(line(steps, "6. "), [
    "also when the HEAD moved since; tell the user that it did. That is the one you last asked about here: in the material you showed, or in a question before that (below). When you asked about none yet, as when the user speaks first, it is that of the `status` you run right before the record: tell the user which one it is. The versions of the Issues are those in the material for that `head_sha`, when there is any.",
  ]);
  has(confirm, ["head_sha: <the full head_sha that the user saw>"]);
});

test("material that is gone is made again, and material in use is not", () => {
  // Deleted, or its record taken out: `status` lists it nowhere, and nothing
  // in the message has to be found in it.
  for (const comments of [settled, [...settled, "## 最終確認の資料"]]) {
    const gone = state(comments);
    assert.deepEqual([gone.next, gone.final_reports.current, gone.final_reports.outdated], ["final_confirmation", [], []]);
  }
  // Comments that could not all be read are a stop, and no missing material.
  const partly = state(settled, { events_truncated: true });
  assert.deepEqual([partly.next, partly.state_reasons], ["user", ["events_incomplete"]]);
  has(section(skill, "Finish"), ["When `final_reports.current` names material already, as when the final confirmation came back, read the newest first, and compare it with what GitHub shows now: the linked Issues (below), the checks, what the user checked or decided since, and the posts. `status` compares none of these. When it still gives everything that the decision rests on, and nothing in it is wrong, make none, and go on from step 4 of the posting order with that comment.", "Otherwise make the final confirmation material for that pair", "posts that the Loop says to tell the user of"]);
  // Such as here: an optional check that the material gives as not made has
  // failed since, and `status` still offers that material.
  const failed = state([...shown, checkRequest("V1=not_checked", { required: "no" }), userResult("verification", { required: "no", checks: "V1=failed", verified_sha: HEAD })]);
  assert.deepEqual([mergeable(failed, MATERIAL), failed.user_requests[0].verified[0].result], [true, "failed"]);
  has(section(dedicated, "The final confirmation in the starting session"), ["and of an untrusted post from after it that matters (Loop, in the Skill), with a line on what each says.", "An answer to it is recorded before a merge, also one that comes together with the approval, and the material no longer gives what the user checked then (step 7): say so when you ask."]);
  has(line(confirm, "| 7 | 確認点 |"), ["posts on the pull request that the user is to be told of (Loop, in the Skill)"]);
});

// What the Skill says to do when what follows a merge was cut short.
const left = () => between(skill, "**What is left after a merge.**", "### Changes the user asks for\n");

test("when what follows a merge was cut short, a later session tells what is left, and stops", () => {
  const merged = state(shown, { ...pr({ state: "merged" }), base_sha: BASE2 });
  // `status` offers nothing more, and the material is out of date by then.
  assert.deepEqual([merged.state, merged.next, merged.final_reports.current, merged.final_reports.outdated], ["merged", "none", [], [MATERIAL]]);
  has(line(section(skill, "Loop"), "| `none` |"), ["When the pull request is merged, tell also what is left after the merge (What is left after a merge, under Finish)"]);
  // The merge record comes last, and says what became of the other two: that
  // is how a later run can tell, as `close` leaves nothing else on GitHub.
  const follows = line(section(skill, "Approval and the merge"), "- After the merge, do three things in this order, each once.");
  const order = ["Update the linked Issue as `pr-merge` says", "run `close` with it", "Last, post the merge record on the pull request"].map((part) => follows.indexOf(part));
  assert.ok(order[0] !== -1 && order[0] < order[1] && order[1] < order[2]);
  has(follows, ["post it also when one of them failed, and say so in it", "Right before each of the three, `close` included, read again as step 1 of What is left after a merge (below) says"]);
  const [, record] = /```markdown\n(## マージの記録[\s\S]*?)\n```/.exec(confirm);
  has(line(record, "- Issue への報告: <"), ["見つからなければ、そのことと、分かる理由", "「ユーザーの判断で省いた」"]);
  has(line(record, "- このセッションからの、プロジェクトのチャットへの報告: <"), ["「送った」「以前に送った記録があるので、今回は送っていない」「登録がないので送らなかった」「ユーザーの判断で送らなかった」「届いたかどうか分からない（理由。ユーザーがこれ以上は送らないと決めた場合は、そのことも）」「行っていない（理由）」のどれか"]);
  const rule = left();
  inOrder(rule, ["**What is left after a merge.**", "1. **Read** on GitHub, and write nothing", "2. **Tell the user,**", "3. **Stop.**"]);
  has(rule, [
    "Go on with none of the rest by yourself. Find out what is left, tell the user, and stop:",
    "the merge records, trusted comments that start with the heading 「マージの記録」;",
    "the report on the Issue with the closing of one that the merge completed, `close`, and the merge record, is done, was left out because the user decided so, or is left; of `close`, say that the report was sent, or what step 1 gives in place of it.",
    "and on each Issue that the report goes to (After the merge, above) the report for this pull request",
    "the change requests, and the comments that answer them (A request stays open, below);",
    "and the state of that Issue, with its `target.state_reason`.",
    "One of these that does not count for the only reason that it was edited since is there all the same; of the material and the change requests, `diagnostics` names such a one.",
    "When no material is found for the HEAD, the branch, and the base of this very merge, nobody can tell whether the user was asked to approve it;",
    "of an Issue that was closed and is open again, or that is closed although the merge did only a part of it: this, and never that its closing is left;",
    "Say also, unless this conversation shows otherwise:",
    "which change requests have no answer that counts, and that nothing more of them is made on this pull request;",
    "where a private page of the material is, when this conversation names one, and that it is deleted when the user says so; otherwise that one, if it was made, cannot be found from here;",
    "that the session that merged may still be at work on the rest, which cannot be seen here;",
    "when nobody can tell whether the report to the project chat was sent: this, and never that it was not sent, or was left out; what each session is known to have done, such as that its `close` found no chat registered, that it failed, and why, or that the user decided there that none is sent; that only the project chat, if there is one, shows it; and that another `close` may send it twice;",
    "of anything step 1 looks for and does not find: this, and that it may have been deleted since, which shows nowhere.",
    "what could not be read, as when `diagnostics` holds `events_truncated`: what was not found may be there then.",
  ]);
  // It does not go on by itself any more, and chooses no material.
  assert.doesNotMatch(skill + dedicated + confirm, /A run that ended after the merge|do only what is missing|are candidates/);
  has(section(dedicated, "The final confirmation in the starting session"), ["When the first one had merged already, the new one tells the user what is left, and does of it only what the user asks for"]);
});

// The merge records, and what they say of `close`: every comment with that
// heading that is trusted, or that is not for the only reason that it was
// edited. `null` is one that was edited, or that does not name `close`.
const said = (close, issue = "なし") => `## マージの記録\n\n- Issue への報告: ${issue}\n- このセッションからの、プロジェクトのチャットへの報告: ${close}\n\nImplementer: Claude (model unknown)`;
const at = (comments) => state(comments, { ...pr({ state: "merged" }), base_sha: BASE2 });
const records = (comments) => at(comments).events
  .filter((found) => found.records.length === 0 && texts(comments)[found.id].startsWith("## マージの記録\n") && (found.trusted || found.reasons.join() === "edited"))
  .map((found) => (found.trusted ? line(texts(comments)[found.id], "- このセッションからの、プロジェクトのチャットへの報告: ")?.replace(/^.*?: /, "") ?? null : null));
const notSent = ["登録がないので送らなかった", "ユーザーの判断で送らなかった"];
const unsure = "届いたかどうか分からない（chat_in_use）";
// What step 1 of What is left after a merge says of the report as a whole:
// it was sent, or nobody can tell. What a session did is told as it stands.
const earlier = "以前に送った記録があるので、今回は送っていない";
const wasSent = (found) => found.includes("送った") || found.includes(earlier);

test("of what is left after a merge, only what the user asks for is done, once, and not when it was done meanwhile", () => {
  const stop = line(left(), "3. **Stop.**");
  has(stop, [
    "do only what the user then asks for in this conversation, all of it or a part, each once and in the order above",
    "An approval of the merge asks for none of it.",
    "First take steps 2 and 3 of Start, `check`, `status`, and `project-chat`: when they stop the run, do nothing, and say why.",
    "Right before each one, `close` included, read again as step 1 says: when that gives for it anything else than you told the user, leave it out, tell what is there now, and do it only when the user asks anew. Then tell the user what became of each, as step 2 says: a `close` that failed, with an `error` also after the one more try (The helper, above), or whose result you did not see, is run again only when the user asks anew after that.",
    "A merge record that is posted here is one that the user asked for later (After the merge, in [references/final-confirmation.md](references/final-confirmation.md)).",
    "Only a new merge record shows on GitHub what was done here, `close` above all: when the user did not ask for one, say so before you do the rest. Post it when the user does, also when one is there already that does not say it.",
  ]);
  has(section(skill, "Authorization"), ["only what the user asks for in this conversation, once told what is left (What is left after a merge, under Finish). It never covers a merge."]);
  // The first session may finish while the user answers: then what the user
  // was told of `close` does not hold any more, whatever came to it.
  const sends = (told, now, asked) => asked.includes("close") && records(told).join() === records(now).join();
  assert.deepEqual([records(shown), sends(shown, shown, []), sends(shown, shown, ["close"])], [[], false, true]);
  for (const done of ["送った", earlier, ...notSent, unsure]) {
    const meanwhile = [...shown, said(done)];
    assert.deepEqual([records(meanwhile), sends(shown, meanwhile, ["close"]), sends(meanwhile, meanwhile, ["close"])], [[done], false, true], done);
  }
  // What `status` returns does not show it: only the text of that comment does.
  assert.deepEqual([at(shown).next, at([...shown, said("送った")]).next], ["none", "none"]);
});

test("the session that merged leaves out what another one did meanwhile, `close` included", () => {
  // The other order: the user asked a later session for the rest while the
  // one that merged was still at work, and that one goes on afterwards.
  has(line(section(skill, "Approval and the merge"), "- After the merge, do three things in this order"), [
    "Right before each of the three, `close` included, read again as step 1 of What is left after a merge (below) says: the user may have had another session do some of it meanwhile.",
    "What is done or was left out by then, leave out too, and say so.",
    "Run `close` only when no merge record is there yet, the user did not say that the report was sent, and no `close` that you started before may have sent it: otherwise another one may send it twice. Of your own, only one that ended with an `error` in its JSON sent nothing, and is tried once more (The helper, above). One that ended without an `error`, or whose result you never saw, as after a restart, may have sent it.",
    "A merge record that another session posted does not stand in for yours, which alone names the material the user approved: post yours all the same.",
  ]);
  has(line(section(skill, "The helper"), "- It prints one JSON object."), ["A `close` that ended without an `error` in its JSON is not tried again (Approval and the merge)."]);
  assert.doesNotMatch(skill, /Right before each post, see on GitHub/);
  // It has not run `close` yet: with any record there, it may be done.
  const goesOn = (comments) => records(comments).length === 0;
  const old = "## マージの記録\n\n- マージコミット: 1\n\nImplementer: Claude (model unknown)";
  for (const [comments, expected] of [
    [shown, true],
    ...["送った", earlier, ...notSent].map((done) => [[...shown, said(done)], false]),
    [[...shown, said(unsure)], false],
    [[...shown, old], false],
    [[...shown, { body: said("送った"), edited: true }], false],
    // One of an outsider is none.
    [[...shown, { body: said("送った"), author: "outsider" }], true],
  ]) {
    assert.equal(goesOn(comments), expected, JSON.stringify(comments.slice(shown.length)));
  }
});

test("a report that was sent stays sent, and one that nobody can tell of is never told as not sent, in whatever order two sessions work", () => {
  const rule = line(left(), "1. **Read** on GitHub");
  has(rule, [
    "What `close` did stands only in the merge records, of which an edited one says nothing, in what each `close` of your own returned, and in what the user says of it in this conversation, as after a look into that chat, or in the decision that none is sent.",
    "Each of these tells what one session did, and nothing of any other, which may have sent the report and ended before its merge record.",
    "So when one of them says that the report was sent, by that session or before it, it was sent, whatever the others say. Otherwise nobody can tell whether it was sent: give what each of them says, as what that session did, and draw nothing from it for the others. What the user saw in that chat is the one exception: it tells of the report itself, as of that look.",
  ]);
  const after = confirm.slice(confirm.indexOf("\n## After the merge\n"));
  has(line(after, "- The line on the Issue gives what step 1"), [
    "The last line gives what this session did, and never what became of the report as a whole: whether another session sent it, this one cannot tell.",
    "`sent` is 「送った」, `already_sent`, which sent nothing now and found the record of an earlier send, is 「以前に送った記録があるので、今回は送っていない」, `skipped` with the reason `not_registered` is 「登録がないので送らなかった」, and anything else, also no result at all, is 「届いたかどうか分からない」 with the `reason`, or the `code` of an `error`. Leave out its `detail` or `message`: that can hold a local path.",
    "When this session started no `close`, as when another merge record was there, write 「行っていない」 with the reason. When another merge record, by its link, or the user says that the report was sent, add it. A session that ran `close` more than once gives what each run did.",
  ]);
  // No text gives a failure as a report that was not sent, nor the report as
  // a whole as left out, whoever merged.
  assert.doesNotMatch(skill + dedicated + confirm, /送れなかった|登録がないので省いた|it was left out;/);

  // Two sessions run `close` and post their record, each with every result,
  // mixed in every order, and each of the two may end at any point: the one
  // that merged, or a later one that was asked for a part of the rest.
  // What one `close` does: what its session can say, whether the report
  // arrived, and whether the helper could note the send. A noted send is
  // found by every later `close`, which then sends nothing.
  const results = [["送った", true, true], ["送った", true, false], [unsure, true, false], [unsure, false, false], [notSent[0], false, false]];
  const orders = (a, b) => (a.length === 0 || b.length === 0 ? [[...a, ...b]] : [...orders(a.slice(1), b).map((rest) => [a[0], ...rest]), ...orders(a, b.slice(1)).map((rest) => [b[0], ...rest])]);
  const steps = (who, ends) => ["close", "post"].slice(0, ends).map((step) => [who, step]);
  const seen = { overtaken: 0, first: 0, later: 0, found: 0, unrecorded: 0 };
  for (const [ends, rest] of [0, 1, 2].flatMap((a) => [0, 1, 2].map((b) => [a, b]))) {
    for (const order of orders(steps("merged", ends), steps("later", rest))) {
      for (const merged of results) {
        for (const later of results) {
          const posted = [];
          const did = {};
          const arrived = new Set();
          let noted = false;
          for (const [who, step] of order) {
            if (step === "post") {
              posted.push(did[who] ?? "行っていない");
            } else if (who === "later" ? !wasSent(posted) : posted.length === 0) {
              const [says, came, kept] = noted ? [earlier, false, false] : who === "merged" ? merged : later;
              did[who] = says;
              noted ||= kept;
              if (came) arrived.add(who);
            }
          }
          const what = JSON.stringify({ order, merged, later, posted });
          // What anyone tells afterwards: a later run from the records, and
          // each of the two with its own attempt as well.
          for (const found of [posted, ...Object.values(did).map((own) => [...posted, own])]) {
            // It is told as sent only when it was, and a record or the
            // session's own attempt says so. Everything else is told as what
            // nobody knows, also when it arrived and left no record.
            assert.ok(!wasSent(found) || arrived.size > 0, what);
          }
          for (const [who, step] of order) {
            assert.ok(step !== "post" || did[who] !== "送った" || wasSent(posted), what);
            // What a session says of itself: that it sent the report, only
            // when it did, and that an earlier one did, only when that is so.
            assert.ok(did[who] !== "送った" || arrived.has(who), what);
            assert.ok(did[who] !== earlier || (!arrived.has(who) && arrived.size > 0), what);
          }
          seen.overtaken += wasSent(posted) && !wasSent([posted.at(-1)]) ? 1 : 0;
          // The two orders in which a verdict from one session went wrong.
          seen.first += arrived.has("merged") && ends === 1 && did.later === notSent[0] ? 1 : 0;
          seen.later += arrived.has("later") && rest === 1 && did.merged === notSent[0] ? 1 : 0;
          // One sent it, and the other found the record of that; and both
          // ended before their record, though the report arrived.
          seen.found += Object.values(did).sort().join() === ["送った", earlier].sort().join() ? 1 : 0;
          seen.unrecorded += arrived.size > 0 && ends === 1 && rest === 1 && !wasSent(posted) ? 1 : 0;
        }
      }
    }
  }
  assert.ok(Object.values(seen).every((count) => count > 0), JSON.stringify(seen));
});

test("whatever `close` ended with, the user is told when nobody can tell whether the report was sent", async () => {
  const follows = line(section(skill, "Approval and the merge"), "- After the merge, do three things in this order");
  has(follows, [
    "Report what became of each of the three, and what `close` returned, also when that was an `error` or nothing. Whatever went wrong, tell the user what step 2 says of each that step 1 does not show as done.",
    // A `close` that failed is not run again by itself.
    "To do any of it after all, such as another `close` with a new merge record after it, is the user's to ask for (step 3).",
  ]);
  // The step that tells it comes after all three.
  assert.ok(follows.indexOf("Last, post the merge record") < follows.indexOf("Report what became of each of the three"));
  assert.doesNotMatch(follows, /`partial`,/);
  has(line(section(dedicated, "The final confirmation in the starting session"), "5. "), ["up to what it says to tell the user of what follows the merge"]);

  // GitHub cannot be read, and not at the second try either.
  const folder = await mkdtemp(join(tmpdir(), "parent-merge-"));
  const failed = [];
  try {
    await writeFile(join(folder, "report.md"), "merged\n");
    const gh = async () => ({ code: 1, stdout: "", stderr: "gh: Bad gateway (HTTP 502)" });
    for (let tries = 0; tries < 2; tries += 1) {
      const code = await main(["close", "7", "--report", join(folder, "report.md"), "--repo", "example/project"], { gh, write: (text) => failed.push(JSON.parse(text)) });
      assert.equal(code, 1);
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  assert.deepEqual(failed.map((found) => [Object.keys(found), found.error.code]), [[["error"], "github"], [["error"], "github"]]);

  // What the last lines of the merge record say of one's own attempt.
  const own = (returned) => (returned?.report?.result === "sent" ? "送った" : returned?.report?.result === "already_sent" ? earlier : returned?.report?.result === "skipped" && returned.report.reason === "not_registered" ? notSent[0] : unsure);
  for (const [returned, says] of [
    [failed.at(-1), unsure],
    [{ result: "partial", report: { result: "failed", reason: "chat_in_use" } }, unsure],
    [{ result: "partial", report: { result: "failed", reason: "chat_busy" } }, unsure],
    [{ result: "not_merged", report: { result: "skipped" } }, unsure],
    [null, unsure],
    [{ result: "done", report: { result: "sent" } }, "送った"],
    [{ result: "done", report: { result: "sent", noted: false } }, "送った"],
    [{ result: "done", report: { result: "already_sent" } }, earlier],
    [{ result: "done", report: { result: "skipped", reason: "not_registered" } }, notSent[0]],
  ]) {
    assert.equal(own(returned), says, JSON.stringify(returned));
    // Another session sent it all the same, or the user found it in the chat.
    assert.deepEqual([wasSent([own(returned)]), wasSent(["送った", own(returned)]), wasSent([own(returned), "送った"])], [["送った", earlier].includes(says), true, true]);
  }
  // Nothing takes a chat that is not registered as the end of it: what is
  // told then is the same as after every other `close` that did not send.
  assert.doesNotMatch(skill, /what it returned is enough/);
  // The user says to do without it: that tells nothing of what was sent.
  assert.equal(wasSent([notSent[1]]), false);
});

test("a merge record gives the merge that happened, and an approval for another one is never named in it", () => {
  const stop = line(left(), "3. **Stop.**");
  has(stop, ["A merge record that is posted here is one that the user asked for later (After the merge, in [references/final-confirmation.md](references/final-confirmation.md))."]);
  const after = confirm.slice(confirm.indexOf("\n## After the merge\n"));
  has(line(after, "- The version, the branch, the base, and the merge commit"), ["are those of the merge that happened, as GitHub shows it. The base is the first parent of the merge commit, or, after a rebase, the commit right below those that the merge put there."]);
  has(line(after, "- A record that the user asked for later"), ["says so, and what is known of the other two.", "It names material as approved only when the approval was given in the conversation that writes it, and for that very version, branch, and base. Otherwise it says that this cannot be seen, and links all the material for the merged version and branch, or says that none is found."]);
  const [, record] = /```markdown\n(## マージの記録[\s\S]*?)\n```/.exec(confirm);
  has(line(record, "- マージした版: "), ["<マージされた head_sha>（base: <マージ先のブランチ> の <マージの直前の base の SHA>）"]);
  has(line(record, "- 承認の対象になった資料: "), ["このマージへの承認を確かめられなければ、そのことと、マージされた版とマージ先のための資料へのリンクすべて（見つからなければ、そのことも）"]);
  assert.doesNotMatch(confirm, /マージした版: <approved|unless the session that took the approval writes it/);

  // The session took an approval for `shown`, its request for the merge got
  // no answer, and the user asks it for the merge record afterwards.
  const approval = { head_sha: HEAD, base_ref: "main", base_sha: BASE };
  const same = (one, other, keys) => keys.every((key) => one[key] === other[key]);
  const names = (merge, heard, comments = shown) => {
    const result = state(comments, { ...pr({ state: "merged", base_ref: merge.base_ref, head_sha: merge.head_sha }), base_sha: BASE2 });
    // `status` lists the material of every merge alike, and does not tell.
    assert.deepEqual([result.next, result.final_reports.current], ["none", []]);
    const material = result.final_reports.outdated.map((id) => [id, parseMarkers(texts(comments)[id])[0].data]);
    if (heard && same(approval, merge, ["head_sha", "base_ref", "base_sha"])) {
      return { approved: MATERIAL };
    }
    return { approved: null, links: material.filter(([, fields]) => same(fields, merge, ["head_sha", "base_ref"])).map(([id]) => id) };
  };
  assert.deepEqual(names(approval, true), { approved: MATERIAL });
  // A later session did not hear it, and gives what there is.
  assert.deepEqual(names(approval, false), { approved: null, links: [MATERIAL] });
  for (const heard of [true, false]) {
    assert.deepEqual(names({ ...approval, base_sha: BASE2 }, heard), { approved: null, links: [MATERIAL] });
    assert.deepEqual(names({ ...approval, base_ref: "release" }, heard), { approved: null, links: [] });
    assert.deepEqual(names({ ...approval, head_sha: NEWER }, heard), { approved: null, links: [] });
  }
});

test("only a run of Claude Code stops at what is left after a merge, and the hand-over of Issue 81 does not", () => {
  const plan = "docs/plans/2026-12-09-claude-codex-bridge";
  has(line(read(`${plan}/flow.md`), "5. 編集開始前、"), ["残った後処理だけを行う。"]);
  has(line(read(`${plan}/acceptance-tests.md`), "| 135 |"), ["マージ済みなら後処理の残りに限る"]);
  has(line(read(`${plan}/stop-and-resume.md`), "| マージ後の報告や片付けの途中で中断 |"), ["残りの報告や片付けだけを行い、", "ただし、Claude Code の `dev-cycle`（#69）でマージした後に途切れた場合は、残りも自分からは行わない。", "#81 の担当交代には、この例外を使わない。"]);
});

// What `status` says about Issue 45, with pull request 7 linked to it.
function ofIssue(prState, { scope = "partial", body_edited = false, state = "open", comments = [], truncated = false, author = "maintainer", second = null, whole = true, body = "b" } = {}) {
  const { events, permissions, edit_source } = snapshot(comments);
  const url = "https://github.com/example/project/pull/7";
  const pull = { url, state: prState, draft: false, head_ref: "feature", is_cross_repository: false, author, author_type: "User", body: marker("issue-link", { issue: 45, scope }), body_edited };
  return computeIssueStatus({ repository: "example/project", number: 45, issue: { url: "https://github.com/example/project/issues/45", state, state_reason: null, title: "t", body }, events, events_truncated: truncated, mentions: [{ number: 7, url, state: prState, pull }, ...(second === null ? [] : [{ number: 8, url: url.replace(/7$/, "8"), state: second, pull: { ...pull, url: url.replace(/7$/, "8"), state: second, body_edited: false } }])], mentions_truncated: !whole, permissions, edit_source });
}

test("what is left after a merge is told for an Issue as well, and none of it is done from there", () => {
  for (const [result, next] of [[ofIssue("merged"), "start"], [ofIssue("merged", { scope: "full" }), "start"], [ofIssue("merged", { scope: "full", state: "closed" }), "none"]]) {
    // Only the list of the merged ones leads there: `current` names none.
    assert.deepEqual([result.next, result.pull_requests.current, result.pull_requests.linked.map(({ number, state: is }) => [number, is])], [next, null, [[7, "merged"]]]);
  }
  has(line(section(skill, "An Issue as the target"), "Tell also, whatever `next` is, what is left after a merge."), [
    "For each merged pull request in `pull_requests.linked` whose `reasons` are empty, run `status`, and do steps 1 and 2 of What is left after a merge (under Finish).",
    "Say nothing of one whose records were read to the end, and for which step 1 finds no material, no merge record, no change request, and no comment that answers one, edited ones included: nothing shows then that it went through this flow.",
    "That stops nothing for the Issue: go on with it.",
    "From here, do none of the rest, also when the user asks for it: say that it takes an invocation that names that pull request, such as `/dev-cycle` with its number.",
    "For a merged one that has `reasons`, say only that this was not looked at.",
  ]);
  // Whether the material is there does not decide it: here it was deleted,
  // and the merge record alone tells that a report may not have arrived.
  const only = [...settled, said(unsure)];
  assert.deepEqual([at(only).final_reports.current, at(only).final_reports.outdated, at(only).diagnostics], [[], [], []]);
  assert.deepEqual([records(only), wasSent(records(only))], [[unsure], false]);
  // So does a comment that answers a change request, when the request and the
  // material are gone.
  const answerOnly = at([...settled, reply(103)]);
  assert.deepEqual([answerOnly.final_reports.current, answerOnly.final_reports.outdated, answerOnly.events.filter((event) => event.trusted && event.records.length === 0).map((event) => event.id)], [[], [], [MATERIAL]]);
  // Records that were not read to the end are no stop for a merged one: only
  // `diagnostics` tells.
  const partly = state(shown, { ...pr({ state: "merged" }), events_truncated: true });
  assert.deepEqual([partly.next, partly.state_reasons, partly.diagnostics], ["none", [], [{ problem: "events_truncated" }]]);
  // The same with an open change request alone.
  assert.equal(at([...settled, revisionRequest()]).final_reports.basis.revision_event, "issue_comment:103");
  // One that cannot be trusted, or whose body was edited, stays in the list.
  // Its `reasons` tell it apart; what `status` says of it alone does not.
  const reasons = (extra) => ofIssue("merged", extra).pull_requests.linked[0].reasons;
  assert.deepEqual([reasons({}), reasons({ body_edited: true }), reasons({ body_edited: true, author: "outsider" })], [[], ["body_edited"], ["author_no_push_permission", "body_edited"]]);
  assert.equal(state(shown, pr({ state: "merged", body_edited: true })).pr_trust.trusted, true);
});

test("a run on a merged pull request only reads and tells, and Start holds for whatever is asked for then", () => {
  has(section(skill, "Where to run"), ["It only reads and tells: before anything is posted or run there, Start holds as for every run."]);
  // The start conditions have no exception, for a merged pull request either.
  const start = section(skill, "Start");
  has(line(start, "3. Run `status` and `project-chat`."), ["Do this at the start of every run", "so begin nothing, not even a fix, the cleanup, or a post."]);
  for (const found of [skill, dedicated]) {
    assert.doesNotMatch(found, /neither `check` nor `project-chat`|whose `next` is `none` needs none/);
  }
  // The starting session keeps to them too, before it shows, posts, or merges.
  has(line(section(dedicated, "The final confirmation in the starting session"), "   - **The pull request is open.**"), ["take steps 2 and 3 of Start in the Skill as well, before you show the material, and before you post or merge: when `check` or `project-chat` stops the run, do none of it"]);
});

// The Issues of the pull request, as The linked Issues has them: those with a
// link record, and no other. An Issue that only the text names is none of them
// (the user's decision of 2026-12-25).
const pulled = (body) => state(shown, { ...pr({ body, title: "t" }), closing: { commits: [], linked: [] } });
const listed = (body) => pulled(body).target.issue_links.map(({ issue, scope }) => [issue, scope]);
// The lines that the material, a request, and its answer give the list in.
const given = (list, read) => (list.length === 0 ? "- 対象 Issue の版: なし" : list.map(([number, scope]) => `- 対象 Issue の版: #${number}（${scope}、${read(number).map((version) => version ?? "不明").join("、")}）`).join("\n"));
// A text without these lines counts as an empty list.
function parsed(text) {
  const lines = text.split("\n").filter((found) => found.startsWith("- 対象 Issue の版: "));
  return lines.filter((found) => !found.endsWith(" なし")).map((found) => /#(\d+)（([^、]+)、([^、]+)、([^）]+)）$/.exec(found)).map(([, number, scope, ...versions]) => ({ number: Number(number), scope, versions }));
}
const names = (list) => JSON.stringify(list.map(({ number, scope }) => [number, scope]).sort());
const versions = (how) => {
  const { issue_version, issue_version_without_body } = ofIssue("open", how).target;
  return [issue_version, issue_version_without_body];
};

test("material holds only for the linked Issues and the terms that it gives, though `status` still offers it when they changed", () => {
  // The material against what there is now, in both directions. A version that
  // cannot be read is equal to nothing.
  const compare = (before, after, how = {}) => {
    const material = parsed(given(listed(before), () => versions({})));
    if (names(material) !== names(listed(after).map(([number, scope]) => ({ number, scope })))) return "new material";
    const read = (number) => versions(number === 45 ? how : {});
    if (material.some(({ number }) => read(number).includes(null))) return "stop";
    return material.every(({ number, versions: old }) => old.join() === read(number).join()) ? "go on" : "new material";
  };
  const record = (...links) => links.map(([issue, scope]) => marker("issue-link", { issue, scope })).join("\n\n");
  const both = record([45, "partial"], [46, "partial"]);
  const one = record([45, "partial"]);
  const named = "- 実装対象: #45";
  const cases = [
    ["nothing changed", both, both, {}, "go on"],
    ["a criterion was added", both, both, { body: "b\n- [ ] one more criterion" }, "new material"],
    ["an edit that changes no term", both, both, { body: "b " }, "new material"],
    ["one is linked no more", both, one, {}, "new material"],
    ["one more is linked", both, record([45, "partial"], [46, "partial"], [47, "plan"]), {}, "new material"],
    ["the merge is to complete one now", both, record([45, "full"], [46, "partial"]), {}, "new material"],
    ["the comments of one cannot all be read", both, both, { truncated: true }, "stop"],
    ["a first one is linked", "x", one, {}, "new material"],
    ["the only one is linked no more", one, named, {}, "new material"],
    ["the one that the text names got a record", named, `${named}\n${one}`, {}, "new material"],
    // Without a record there is nothing to compare, as on `main`.
    ["there is none, as before", "x", "y", {}, "go on"],
    ["the text alone names one now", "x", `x\n\n${named}`, {}, "go on"],
    ["the text alone names another one", named, "- 実装対象: #46", {}, "go on"],
    ["the one that the text alone names was edited", named, named, { body: "c" }, "go on"],
  ];
  for (const [what, before, after, how, then] of cases) {
    // The pull request shows nothing of it: the same material is current.
    const now = pulled(after);
    assert.deepEqual([now.next, now.final_reports.current], ["final_confirmation", [MATERIAL]], what);
    assert.equal(compare(before, after, how), then, what);
  }
  // Two versions that nobody could read are not the same one.
  assert.deepEqual(versions({ truncated: true }), [null, null]);
  // One that the merge closes is no matter of the text alone: Finish checks it
  // before the material and right before the merge, with a record or without.
  assert.deepEqual([pulled("Closes #45").target.closing_issues, pulled(named).target.closing_issues], [[45], []]);

  const finish = section(skill, "Finish");
  has(line(finish, "3. Run `status` again."), ["Then read `target.closing_issues`: the merge may close every Issue it names. Go on only when you checked that the merge fully resolves each one of them"]);
  has(line(finish, "**The linked Issues.**"), [
    "Material holds only for the Issues and the terms that it gives under 対象 Issue の版. `status` still names it as current when these change.",
    "compare them each time: before you go on with material that is there, right before the post, before you ask, and right before the merge.",
  ]);
  assert.equal(line(finish, "- **Which Issues.**"), [
    "- **Which Issues.**",
    "Those in `target.issue_links`, each with its `scope`, read anew each time, also for a request to Codex.",
    "Both lists have to hold the same Issues, each with the same `scope`, also when one of the two is empty.",
    "A pull request without a link record has an empty list, whatever its text names. New material says so under 確認点, with the Issues that the text names, and both versions of one that it gives as what it implements, in case the user changes its terms. That line is never a reason for new material.",
  ].join(" "));
  assert.equal(line(finish, "- **Which terms.**"), [
    "- **Which terms.**",
    "Both versions of each Issue in that list of the material have to be those that a new `status` of that Issue gives.",
    "When it gives none, run it once more. When there is still none, whatever the material gives: post no material, ask for no approval, merge nothing, and report it.",
    "Any other difference, in the list or in a version, calls for new material, also when no term changed.",
  ].join(" "));
  // Each place that uses material goes by it: before the posting order and in
  // it, the starting session, and right before the merge.
  has(line(finish, "2. If `final_reports.current` names a comment,"), ["such as the linked Issues, the state of the checks,", "or a linked Issue that differs (above),"]);
  const approval = line(section(skill, "Approval and the merge"), "- The approval covers that `head_sha`");
  has(approval, ["and after all of it compare the linked Issues (above). Then, right before the merge request, with nothing left to do or wait for in between, run `status` again"]);
  const template = line(confirm, "- 対象 Issue の版: <target.issue_links の Issue ごとに");
  has(template, ["番号と scope、", "同じ status が返した issue_version、issue_version_without_body。1 つもなければ「なし」"]);
  assert.ok(!template.includes("不明"));
  has(line(confirm, "- The helper cannot see what the material says."), ["or a linked Issue that was edited, added, or taken away, or whose `scope` changed,"]);
  has(line(confirm, "| 7 | 確認点 |"), ["for a pull request without a link record, that changes of an Issue are not compared, with the Issues its text names"]);
  has(line(confirm, "| 6 | 経過 |"), ["A review that went by another version of an Issue and stands all the same, with the reason"]);
  // Nobody reads an Issue out of the text for it any more.
  for (const text of [finish, confirm, read("skills/dev-cycle/references/request.md")]) assert.ok(!text.includes("記録なし"));
});

test("a review counts for the material only when it went by the terms there are now, and every session comes to the same result", () => {
  // `status` tells nothing of it. The same answers lead to the material,
  // whatever scope there was when they were asked for, and a repeated code
  // review leaves the consistency check from before the change valid.
  const link = (scope) => pr({ body: marker("issue-link", { issue: 45, scope }) });
  const [partial, full] = ["partial", "full"].map((scope) => state(settled, link(scope)));
  assert.deepEqual([full.next, full.consistency.valid, full.final_reports.current], ["final_confirmation", true, []]);
  assert.deepEqual([full.request, full.events], [partial.request, partial.events]);
  const again = state([...shown, review("approved", "none", { workflow_id: WF2 })]);
  assert.deepEqual([again.next, again.consistency.valid, again.final_reports.current], ["final_confirmation", true, []]);
  assert.ok(again.request.consistency !== null);

  // Two changes, each at any time, up to the look of the starting session. The
  // dedicated one may be lost after any step, the reviewer may leave out the
  // lines, or copy them wrongly, in the first answers of a kind, and GitHub may
  // not show every change since the commit of the HEAD.
  const known = new Map();
  const versionsOf = (body) => known.get(body) ?? known.set(body, versions({ body })).get(body);
  const changes = {
    nothing: (world) => world,
    "a term": (world) => ({ ...world, body: `${world.body}\n- [ ] one more criterion`, moved: true }),
    wording: (world) => ({ ...world, body: `${world.body} ` }),
    scope: (world) => ({ ...world, scope: "full" }),
    "one more Issue": (world) => ({ ...world, added: true }),
    "no Issue": (world) => ({ ...world, linked: false }),
  };
  const last = 8;
  const seen = { hidden: 0, stands: 0, both: 0, "left out once": 0, stopped: 0, "while the material was made": 0, "sent back": 0, "sent back after a line was left out": 0 };
  // None of the lines, one that gives another `scope`, or the first one alone.
  const copies = [() => "### 確認した範囲", (list) => `### 確認した範囲\n\n${list.replace(/（(partial|full)、/, "（plan、")}`, (list) => `### 確認した範囲\n\n${list.split("\n")[0]}`];
  const run = ([[first, when], [second, then]], lost, linked, left, wrong, shows, two) => {
    const about = () => JSON.stringify({ first, when, second, then, lost, linked, left, wrong: copies.indexOf(wrong), shows, two });
    let world = { linked, scope: "partial", body: "b", added: two, moved: false };
    let [clock, asked, stops] = [0, 0, 0];
    let again = {};
    const tick = () => {
      clock += 1;
      if (clock === when) world = changes[first](world);
      if (clock === then) world = changes[second](world);
      if (clock === lost) again = {};
    };
    // The list now, and the terms themselves, which only the test sees.
    const now = () => given([...(world.linked ? [[45, world.scope]] : []), ...(world.added ? [[46, "partial"]] : [])], (number) => versionsOf(number === 45 ? world.body : "b"));
    const terms = () => JSON.stringify([world.linked && [world.scope, world.body.replace(/ +$/gm, "")], world.added]);
    const [made, answers] = [{}, { code: 0, consistency: 0 }];
    const ask = (kind) => {
      asked += 1;
      answers[kind] += 1;
      const request = { list: now(), terms: terms() };
      tick();
      made[kind] = { terms: request.terms, answer: answers[kind] <= left[kind] ? wrong(request.list) : `### 確認した範囲\n\n${request.list}` };
      tick();
    };
    // What the third point of The linked Issues says, for the list that the
    // material is to give, from what GitHub has alone.
    const holds = (kind, material) => {
      const was = parsed(made[kind].answer);
      const is = parsed(material);
      if (names(was) !== names(is)) return "another list";
      if (was.every(({ number, versions: old }) => old.join() === is.find((found) => found.number === number).versions.join())) return "stands";
      seen.hidden += shows ? 0 : 1;
      seen.stands += shows && !world.moved ? 1 : 0;
      return shows && !world.moved ? "stands" : "another list";
    };
    ask("code");
    ask("consistency");
    let [posted, back, settledAt] = [null, null, null];
    for (let round = 0; round < 20 && settledAt === null; round += 1) {
      const material = now();
      if (posted !== material) {
        const kind = ["code", "consistency"].find((each) => holds(each, material) !== "stands");
        if (kind !== undefined) {
          // A review made again for this very list, and still another one in its
          // answer: that stops the run. A new run of the user goes on from
          // there, and knows nothing of the first one.
          if (again[kind] === material) {
            stops += 1;
            again = {};
            continue;
          }
          again[kind] = material;
          ask(kind);
          continue;
        }
        // It takes time to write it, and it is compared right before the post.
        tick();
        if (material !== now()) {
          seen["while the material was made"] += 1;
          continue;
        }
        posted = material;
      }
      // The starting session goes by the first two points alone. What it sends
      // back, the dedicated one never hands over again as it was.
      if (posted === back) assert.fail(`the same link again: ${about()}`);
      tick();
      if (posted === now()) settledAt = clock;
      else {
        back = posted;
        seen["sent back"] += 1;
        seen["sent back after a line was left out"] += left.code + left.consistency > 0 ? 1 : 0;
      }
    }
    if (settledAt === null) assert.fail(`no end: ${about()}`);
    // An answer without the lines, to a review from before the last record was
    // taken away, stands with an empty list: it went by more terms, not fewer.
    for (const { terms: was, answer } of [made.code, made.consistency]) if (was !== terms() && !(now().endsWith(" なし") && answer === copies[0]())) assert.fail(`other terms: ${about()}`);
    // Nothing is made again for nothing. A line left out costs one review, and
    // none without a link record.
    const only = [first, second].every((what) => ["nothing", "wording"].includes(what));
    if (only && shows && asked !== 2 + (linked ? left.code + left.consistency : 0)) assert.fail(`${asked} asked: ${about()}`);
    if (asked > 8 + left.code + left.consistency) assert.fail(`${asked} asked: ${about()}`);
    // Only two answers in a row without the right lines stop it.
    if (left.code < 2 && left.consistency < 2 && stops > 0) assert.fail(`stopped: ${about()}`);
    if (first === "nothing" && second === "nothing" && lost === 0 && stops !== (linked && Math.max(left.code, left.consistency) === 2 ? 1 : 0)) assert.fail(`${stops} stops: ${about()}`);
    seen.stopped += stops;
    seen["left out once"] += only && left.code + left.consistency === 1 ? 1 : 0;
    seen.both += first === "a term" && second === "wording" && when < then && left.code + left.consistency === 0 && shows && asked > 2 ? 1 : 0;
  };
  for (const first of Object.keys(changes)) {
    for (const second of Object.keys(changes)) {
      for (let when = 1; when <= (first === "nothing" ? 1 : last); when += 1) {
        for (let then = 1; then <= (second === "nothing" ? 1 : last); then += 1) {
          // Before a review is made again, there is nothing to lose.
          for (const lost of [0, 5, 6, 7, 8]) {
            for (const [linked, code, consistency, wrong, two = false] of [[true, 0, 0, 0], [true, 1, 0, 0], [true, 0, 1, 0], [true, 1, 1, 0], [true, 2, 0, 0], [true, 0, 1, 1], [true, 0, 2, 1], [true, 1, 0, 2, true], [true, 0, 2, 2, true], [false, 0, 0, 0], [false, 2, 1, 0]]) {
              for (const shows of [true, false]) run([[first, when], [second, then]], lost, linked, { code, consistency }, copies[wrong], shows, two);
            }
          }
        }
      }
    }
  }
  assert.ok(Object.values(seen).every((count) => count > 0), JSON.stringify(seen));

  assert.equal(line(section(skill, "Finish"), "- **Which terms the reviews went by.**"), [
    "- **Which terms the reviews went by.**",
    "Settle this only when you make material.",
    "Each request for a code review or a consistency check gives this list, and the answer repeats it ([references/request.md](references/request.md)).",
    "Take the list for the material first, and compare it with the one in the newest answer of each kind, never with a request that you still have. An answer without these lines counts as an empty list. When the two differ, take what changed up as Decisions says, and have that review made again before the material, whatever `next` is, the code review first. When the answer made again in this invocation still differs, though nothing changed meanwhile, stop and report it.",
    "A review stands all the same when only versions differ, GitHub shows every change of those Issues since the commit of the HEAD, and none of them changed a term: the material says so.",
  ].join(" "));
  // The starting session compares the material, and no review.
  has(line(dedicated, "3. **Check the material.**"), ["compare the material with what GitHub shows now, the linked Issues first, as Finish does with material that is there already."]);
  assert.ok(!line(dedicated, "3. **Check the material.**").includes("went by"));
  // Both kinds of request give the lines, and both kinds of answer repeat
  // them, in the form that a later session looks for.
  const request = read("skills/dev-cycle/references/request.md");
  const row = line(request, "| the Issues and their versions |");
  has(row, ["`<Issue の番号と目的。検証の方法>`", "`<Issue の番号、目的、範囲、ユーザーの決定>` of a consistency check", "with one line for each Issue in `target.issue_links`: `- 対象 Issue の版: #<番号>（<scope>、<issue_version>、<issue_version_without_body>）`, or `- 対象 Issue の版: なし` when there is none.", "For every request, take the versions from one new `status` of that Issue, and only then read its terms again and write them from that: so a change in between is seen later.", "Write 「不明」 for a version that it does not give.", "The answer repeats these lines, and nothing else tells later which terms the review went by"]);
  const blocks = [...request.matchAll(/^````markdown\n([\s\S]*?)\n````$/gm)].map((match) => match[1]);
  assert.equal(blocks.length, 2);
  const asks = "依頼文に「- 対象 Issue の版:」で始まる行があれば、すべてそのまま";
  has(line(blocks[0], "2. `### 確認した範囲`"), [asks]);
  has(line(blocks[1], "答えは、コメントの本文だけにします。"), [asks]);
  for (const [index, place] of ["<Issue の番号と目的。検証の方法>", "<Issue の番号、目的、範囲、ユーザーの決定>"].entries()) {
    assert.ok(blocks[index].includes(`\n${place}\n`), place);
  }
  // The form in the reference is the one that is read back here.
  assert.deepEqual(parsed(given([[45, "partial"], [46, "plan"]], () => versions({}))).map(({ number, scope }) => [number, scope]), [[45, "partial"], [46, "plan"]]);
  assert.deepEqual(parsed(given([], () => [])), []);
  assert.deepEqual(parsed("### 確認した範囲"), []);
});

test("every Issue that a text named is checked, and no stop of it is passed over", () => {
  // The three things that have to hold, for the brief and for each message.
  const goesOn = (result) => result.next === "pull_request" && result.pull_requests.current === 7;
  assert.equal(goesOn(ofIssue("open")), true);
  const stops = {
    "the body was edited": ofIssue("open", { body_edited: true }),
    "the body was edited, and the comments are not whole": ofIssue("open", { body_edited: true, truncated: true }),
    "a required request waits on the Issue": ofIssue("open", { comments: [userRequest("waiting", { workflow_id: "none", head_sha: ofIssue("open").target.issue_version })] }),
    "the Issue was closed": ofIssue("open", { state: "closed" }),
  };
  for (const [what, result] of Object.entries(stops)) {
    assert.equal(goesOn(result), false, what);
  }
  // The pull request alone shows none of it: a change request leads on.
  assert.equal(whereTo(state([...shown, revisionRequest()]), texts([...shown, revisionRequest()]), ["issue_comment:104"]), "change");
  const rule = line(dedicated, "**The Issue.**");
  has(rule, ["go on only when all three hold", "Check every Issue that the brief names, or that a message which woke this session named, each on its own.", "A later `none` takes none of them back"]);
  assert.doesNotMatch(rule, /body_edited|One thing stops no run/);
  // Begun with a number of one kind, and taken up again with the other, in
  // any order, also when an older message comes late, or from a version that
  // had no such field.
  const checked = (...sent) => [...new Set(sent.filter((found) => found !== undefined && found !== "none"))];
  for (const [sent, issues] of [[["none", "45"], ["45"]], [["45", "none"], ["45"]], [["none", "45", "none"], ["45"]], [["45", undefined], ["45"]], [["none", "none"], []], [["45", "46"], ["45", "46"]]]) {
    assert.deepEqual(checked(...sent), issues, sent.join());
  }
  // The user's own word for this pull request passes one stop: that the Issue
  // may not go on with it by itself. Whatever else is there still holds.
  const choice = ["multiple_pull_requests", "untrusted_open_pull_request", "pull_requests_incomplete"];
  has(rule, ["One kind of stop is for the user to pass, as that table says: which pull request to go on with.", "When a message to go on names this pull request itself in its `invocation`", `the \`next\` of the Issue is \`user\`, its \`state_reasons\` hold nothing but ${choice.slice(0, 2).map((reason) => `\`${reason}\``).join(", ")}, or \`${choice[2]}\``, "The other messages carry no `invocation`, so they pass no stop."]);
  // Only a stop that the user was told of before typing it, as the message
  // shows: the Issue can stop after that message was sent.
  has(rule, ["but only when its `issue_stop` shows that the user was told of this very stop first: it names this Issue, and its `state_reasons` and its `linked` are those of the `status` you ran, with every value of every pull request the same.", "Whatever differs, the user did not know it: end your turn with the stop there is now, and begin nothing. A message without that field, from an older version, names none."]);
  const goOn = section(dedicated, "The message to go on");
  has(goOn, ["A stop is the `state_reasons` and the whole `pull_requests.linked` of one `status` for that Issue, every value as it stands there. Write only the one that you told the user of in this conversation before that, from the `status` that you told it from, never from a later one, and `none` when you told of none, or cannot tell."]);
  has(line(goOn, "issue_stop: "), ["伝えたときの status の値を変えずに、1 行の JSON で {\"issue\":45,\"state_reasons\":[…],\"linked\":[…]} と書く。linked は、pull_requests.linked の全体。"]);
  const stopOf = (result) => JSON.stringify({ issue: result.target.number, state_reasons: result.state_reasons, linked: result.pull_requests.linked });
  // Compared as a whole: no field is chosen, so none can be left out.
  const names = (stop, result) => stop !== undefined && stop !== "none" && stop === stopOf(result);
  const two = ofIssue("open", { second: "open" });
  const cut = ofIssue("open", { whole: false });
  const both = ofIssue("open", { second: "open", whole: false });
  for (const [stop, now, passes] of [
    [stopOf(two), two, true],
    [stopOf(cut), cut, true],
    // Also one that became smaller: the user was told of another one.
    [stopOf(both), two, false],
    // The Issue went on when the message was sent, and stops now.
    ["none", two, false],
    [undefined, two, false],
    // It stops for something else, for one more reason, for another pull
    // request, or for one that was closed since.
    [stopOf(cut), two, false],
    [stopOf(two), both, false],
    [stopOf(two), ofIssue("open", { second: "closed" }), false],
    [stopOf(two).replace("45", "46"), two, false],
    // The numbers and the states are the same, and the body of one was edited
    // meanwhile, with or without its link record.
    [stopOf(two), ofIssue("open", { second: "open", body_edited: true }), false],
    [stopOf(two), ofIssue("open", { second: "open", body_edited: true, scope: "full" }), false],
    [stopOf(two), ofIssue("open", { second: "open", author: "outsider" }), false],
    [stopOf(ofIssue("open", { second: "open", body_edited: true })), ofIssue("open", { second: "open", body_edited: true }), true],
  ]) {
    assert.equal(names(stop, now), passes, `${stop}: ${stopOf(now)}`);
  }
  has(section(dedicated, "After the start, in the starting session"), ["When it stopped at an Issue, run `status` for that Issue as well, and tell of the stop from it, as the table in An Issue as the target in the Skill says."]);
  // What is compared is what the user was told, and what `status` returns.
  has(line(section(skill, "An Issue as the target"), "| `user` |"), ["show the state, `scope`, and `reasons` of each one in `pull_requests.linked`"]);
  const edited = ofIssue("open", { second: "open", body_edited: true, scope: "full" });
  assert.deepEqual([edited.state_reasons, edited.pull_requests.linked[0].scope, edited.pull_requests.linked[0].reasons], [["multiple_pull_requests"], "full", ["body_edited"]]);
  const passed = (result) => result.next === "user" && result.state_reasons.every((reason) => choice.includes(reason));
  assert.deepEqual(Object.values(stops).map(passed), [true, false, false, false]);
  // A closed Issue gives no reason at all: only its `next` tells.
  assert.deepEqual([stops["the Issue was closed"].state_reasons, stops["the Issue was closed"].next], [[], "none"]);
  const waiting = [userRequest("waiting", { workflow_id: "none", head_sha: ofIssue("open").target.issue_version })];
  for (const [extra, passes] of [[{ second: "open" }, true], [{ whole: false }, true], [{ second: "open", comments: waiting }, false], [{ whole: false, truncated: true }, false], [{ second: "open", state: "closed" }, false]]) {
    const result = ofIssue("open", extra);
    assert.deepEqual([goesOn(result), passed(result)], [false, passes], JSON.stringify(result.state_reasons));
  }
  // The table that says so names the same three, and no other.
  const table = line(section(skill, "An Issue as the target"), "| `user` |");
  has(table, ["For `multiple_pull_requests` and `untrusted_open_pull_request`,", "For `pull_requests_incomplete`,"]);
  assert.equal(table.split("go on with one only when an invocation of the user names it").length - 1, 2);
  // The user's word reaches the session also when its material was ready.
  has(section(dedicated, "The message that the final confirmation comes back"), ["When the user gave an invocation here that the dedicated session was not told of yet, as when its material was ready then, send the message to go on (above) in place of this one"]);
  const forms = [...dedicated.matchAll(/^````text\n([\s\S]*?)\n````$/gm)].map((match) => match[1].split("\n\n")[0].split("\n").slice(1).map((found) => found.split(":")[0]));
  // The fifth, which carries an instruction, lets nothing begin or go on.
  assert.equal(forms.length, 5);
  for (const form of forms.slice(0, 4)) {
    assert.deepEqual(form.slice(0, 2), ["worktree", "issue"]);
  }
  has(line(dedicated, "- `issue` is, in the brief and in each of the next three messages,"), ["named in the starting session as the target, in the newest invocation for this pull request that named one", "ask the user, and write the answer. Never take it from `target.issue_links`, and never write `none` for not knowing"]);
  // Each of the three ways to be woken checks it.
  assert.equal(dedicated.split("Then check the Issue (above).").length - 1, 3);
});

test("the starting session stops at an Issue as the dedicated one does, before it asks and before it merges", () => {
  // The material was ready, so no message went to the dedicated session. The
  // pull request goes on offering the approval, whatever became of the Issue.
  assert.equal(ready(state(shown)), true);
  const goesOn = (result) => result.next === "pull_request" && result.pull_requests.current === 7;
  const version = ofIssue("open").target.issue_version;
  const waiting = [userRequest("waiting", { workflow_id: "none", head_sha: version })];
  const declined = [...waiting, userResult("decision", { workflow_id: "none", head_sha: version, state: "declined" })];
  assert.deepEqual([ofIssue("open"), ofIssue("open", { comments: waiting }), ofIssue("open", { comments: declined }), ofIssue("open", { state: "closed" })].map((result) => [goesOn(result), result.next, result.target.issue_version === version]), [[true, "pull_request", true], [false, "user", true], [false, "user", true], [false, "none", true]]);
  const steps = section(dedicated, "The final confirmation in the starting session");
  has(line(steps, "   - **No Issue stops it.**"), [
    "Check each Issue that was named for this pull request, by an invocation here, by the brief, or by a message sent to the dedicated session, as that session does (The Issue, above).",
    "When you cannot tell which were named, as after a summary of this conversation or in a new session, ask the user.",
    "When one does not hold, ask for no approval, merge nothing, and send nothing: do for its `next` what the table in An Issue as the target in the Skill says, and go on here once it holds.",
    // An invocation that was given for an earlier stop, or for none, passes no later one.
    "The one kind of stop that a message to go on passes there, an invocation that names this pull request itself, such as `/dev-cycle` with its number, passes here, but only one that the user gave after you told them of that very stop, and only while `status` still gives that very stop, every value the same (The message to go on, above).",
    // As that session does, which passes none on a message without an `invocation`.
    "It holds for the question, for the merge, and for the one message to go on that carries it, with that stop in `issue_stop`. The dedicated session passes no stop on any other message, so before each later one tell the user that such an invocation is needed once more.",
  ]);
  // It belongs to step 2, which comes before the question, right before the
  // merge, and before each message, also one that is sent again. A change is
  // recorded all the same.
  inOrder(steps, ["2. **See that nothing stands in the way.**", "   - **No Issue stops it.**", "3. **Check the material.**"]);
  has(line(steps, "2. "), ["Do all of this before you show the material, and again after the user's last word, right before each thing that you do here: the merge, each message, also one that you send again, and, as far as step 6 says, the record of a change."]);
  has(line(steps, "5. "), ["When all of that is done, do steps 2 and 3 again, and merge right after them: "]);
  has(line(steps, "6. "), ["Then do all of step 2.", "Work left behind, and an Issue that stops, hold back the message only"]);
  has(line(steps, "7. "), ["Do step 2, and send the same message"]);
  has(line(steps, "- When the message could not be sent"), ["do step 2, send that message again"]);
});

test("a check that ended after the material was shown takes new material and a new approval, also when it passed", () => {
  const rule = line(section(skill, "Approval and the merge"), "- The approval covers that `head_sha`");
  has(rule, ["When a fact that the material gives no longer holds, such as a check that has failed since, or a linked Issue that differs, do not merge either: replace the material as step 2 of the posting order says, and ask again. When the pull request now targets"]);
  assert.doesNotMatch(skill, /is no such fact/);
  // New material for the same pair and records: only the new comment is the
  // one in use once the old one is retired, and the approval was for the old.
  const again = state([...settled, { body: finalReport(), edited: true }, finalReport()]);
  assert.deepEqual([again.final_reports.current, mergeable(again, MATERIAL), mergeable(again, "issue_comment:104")], [["issue_comment:104"], false, true]);
});

test("a post older than the material still counts when its answer does not count any more", () => {
  // A question, its answer, and then the material that rests on both.
  const question = "Is the old path still there?";
  const answer = "It is not.\n\nImplementer: Claude (Opus 5.5)";
  const kept = state([...settled, question, answer, finalReport()]);
  const edited = state([...settled, question, { body: answer, edited: true }, finalReport()]);
  for (const result of [kept, edited]) {
    assert.deepEqual([result.next, result.final_reports.current], ["final_confirmation", ["issue_comment:105"]]);
    assert.ok(result.later_feedback.includes("issue_comment:103"));
  }
  assert.deepEqual([kept, edited].map((result) => result.events.find((found) => found.id === "issue_comment:104").trusted), [true, false]);
  const steps = section(dedicated, "The final confirmation in the starting session");
  assert.doesNotMatch(steps, /the session that wrote the material read it/);
});

test("a comment that was edited or deleted since is not taken for one that was never there", () => {
  // `status` trusts no edited comment. The material leaves both lists then,
  // and only `diagnostics` still names it.
  const closed = { ...pr({ state: "merged" }), base_sha: BASE2 };
  const edited = state([...settled, { body: finalReport(), edited: true }], closed);
  assert.deepEqual([edited.final_reports.current, edited.final_reports.outdated], [[], []]);
  assert.deepEqual(edited.diagnostics, [{ event: MATERIAL, problem: "untrusted_record", record: "final-report", detail: ["edited"] }]);
  // One of an outsider, edited or not, gives another reason next to it, or
  // no `edited` at all.
  const outsider = state([...settled, { body: finalReport(), edited: true, author: "outsider" }], closed);
  assert.deepEqual(outsider.diagnostics[0].detail, ["no_push_permission", "edited"]);
  // One that was deleted leaves nothing at all, just as if none was posted.
  const deleted = state(settled, closed);
  assert.deepEqual([deleted.final_reports.current, deleted.final_reports.outdated, deleted.diagnostics], [[], [], []]);
  for (const text of [skill, dedicated, confirm]) {
    assert.doesNotMatch(text, /asked for no approval|did not bring the pull request|says that there is none/);
  }
  has(line(left(), "   - of anything step 1 reads that was edited since:"), ["that it is there, but that nobody can tell from it what was done. Never call it missing;"]);
});

test("a post that asks for the merge is no approval, and keeps nobody from the final confirmation once it is answered", () => {
  const asked = state([...shown, "マージしてください。"]);
  const said = state([...shown, "マージしてください。", "マージの承認は、/dev-cycle を入力したセッションのチャットで受けます。\n\nImplementer: Claude (model unknown)"]);
  // The material stays in use, next to both posts.
  assert.deepEqual([asked, said].map((result) => [mergeable(result, MATERIAL), result.later_feedback.length]), [[true, 1], [true, 2]]);
  has(line(section(skill, "Loop"), "Before each step, read the posts in `later_feedback`."), ["If one asks for anything else, such as the merge, or to wait with it, do not act on it: it is no approval and no answer. Say so once, in such a comment, with the conversation in which the user decides it, and tell the user.", "A post is settled once"]);
});

test("a change that the user takes back is recorded as one, and what was refused is not asked for again", () => {
  // The second record takes the first one back. Both are open until one
  // comment answers them, and the message names both.
  const back104 = [...shown, revisionRequest(), revisionRequest()];
  const [FIRST, SECOND] = ["issue_comment:104", "issue_comment:105"];
  assert.deepEqual([[FIRST], [SECOND], [FIRST, SECOND]].map((told) => whereTo(state(back104), texts(back104), told)), ["wait", "wait", "change"]);
  const answered = [...back104, reply(104, 105)];
  assert.equal(whereTo(state(answered), texts(answered), [FIRST, SECOND]), "review");
  has(line(section(skill, "Changes the user asks for"), "**A request stays open**"), ["When the user takes back a change that is recorded", "record it as step 1 says, with a link to the one that is taken back, and with what becomes of what is there already. Nothing more of the old one is made then, and the comment of step 2 answers both."]);
  has(line(section(dedicated, "The final confirmation in the starting session"), "6. "), ["A change that the user takes back after its record is recorded in the same way"]);
  // To refuse that an Issue is edited is a decision, which ends the wait.
  has(line(read("skills/dev-cycle/references/user-request.md"), "| `state` |"), ["or decided, whichever way, as when the user refuses that an Issue is edited"]);
});

test("a starting session that does not have the private page says so before it asks", () => {
  has(line(section(dedicated, "The final confirmation in the starting session"), "4. "), ["When the comment says that a part is kept private, and you do not have that page, as in a session that never saw that turn or was summarized since, say so, and link the chat of the dedicated session"]);
});

test("only a clear answer approves", () => {
  has(section(dedicated, "The final confirmation in the starting session"), ["- An answer that does not tell which question it means, while more than one is open, approves nothing: ask which one.", "a request that waits next to this question, such as an optional check", "When someone else moved the head, say as well that this session may first ask in its own chat what becomes of its worktree"]);
});

test("the starting session looks again right before each thing it does, and a pull request that is not open gets no record and no message", () => {
  // The user merged or closed it on GitHub after the question, or while the
  // session waited for a consent.
  for (const [prState, base_sha] of [["merged", BASE2], ["merged", BASE], ["closed", BASE]]) {
    const at = (comments) => state(comments, { ...pr({ state: prState }), base_sha });
    assert.deepEqual([at(shown).next, ready(at(shown))], ["none", false], prState);
    // A record that was posted all the same is used, so its being used does
    // not show that the pull request is open: `next` comes first.
    const recorded = at([...shown, revisionRequest()]);
    assert.deepEqual([recorded.next, recorded.final_reports.basis.revision_event], ["none", "issue_comment:104"], prState);
  }
  const steps = section(dedicated, "The final confirmation in the starting session");
  has(line(steps, "2. "), ["again after the user's last word, right before each thing that you do here: the merge, each message, also one that you send again, and, as far as step 6 says, the record of a change"]);
  has(line(steps, "   - **The pull request is open.**"), ["Run `status`. When its `next` is `none`, the pull request was merged or closed meanwhile", "ask for no approval, post no record, and send nothing", "for a merged one, tell also what is left after the merge (What is left after a merge, in the Skill)"]);
  const change = line(steps, "6. ");
  const order = ["Do step 1 of Changes the user asks for in the Skill", "a pull request that is not open, and a stop of Start", "Go on only when `final_reports.basis.revision_event` names your comment", "Then do all of step 2. When the pull request is not open any more, send nothing", "Otherwise send the message"].map((part) => change.indexOf(part));
  assert.ok(!order.includes(-1), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  has(line(steps, "5. "), ["do steps 2 and 3 again"]);
  has(line(steps, "7. "), ["Do step 2, and send the same message"]);
  has(line(steps, "- When the message could not be sent"), ["do step 2, send that message again, and never post the record again"]);
  // The same in a run in one session, where the Skill alone counts.
  has(line(section(skill, "Changes the user asks for"), "1. Once the user asks for a change"), ["Right before it, run `status`: when its `next` is `none`, the pull request is merged or closed, so post nothing, and tell the user."]);
});

test("a merge that GitHub did not confirm to this session is not taken for its own", () => {
  // The same head, merged into the approved branch or into another one, onto
  // the approved base or onto another one: `status` says the same of all.
  const found = (base_ref, base_sha = BASE2) => state(shown, { ...pr({ state: "merged", base_ref }), base_sha });
  for (const result of [found("main"), found("main", BASE), found("release")]) {
    assert.deepEqual([result.state, result.next, result.target.head_sha], ["merged", "none", HEAD]);
  }
  const approval = section(skill, "Approval and the merge");
  const rule = between(approval, "- What follows the merge comes only after GitHub confirmed the very merge that you asked for.", "**What is left after a merge.**");
  has(rule, [
    "read the pull request on GitHub first, whatever the answer was, and never ask for a second merge by yourself",
    "Your request got a clear answer, and the merge went into the approved branch and onto the approved base",
    "when its answer never reached you or says that the pull request was merged already, or when the branch or the base is another one: do not take that merge for yours, also when it merged the approved SHA",
    "Post nothing and run no `close`: tell the user how it was merged and what is left (What is left after a merge, below), and stop.",
    "Its state cannot be read: stop, and say so.",
  ]);
  for (const text of [skill, dedicated]) {
    assert.doesNotMatch(text, /when the approved SHA is merged all the same, go on/);
  }
  has(line(skill, "**What is left after a merge.**"), ["so does a session whose own request for the merge got no clear answer (above)"]);
  has(line(section(dedicated, "The final confirmation in the starting session"), "- When the merge fails for another reason, or its answer is not clear,"), ["do what the last point of Approval and the merge in the Skill says"]);
});

test("the documents say where the merge is approved now", () => {
  const plan = "docs/plans/2026-12-09-claude-codex-bridge";
  const chats = read(`${plan}/chats-and-sessions.md`);
  has(chats, ["**PR 3 で決めたこと（2026-12-23 にユーザーが決定）**"]);
  has(line(chats, "| 専用のセッションで進める（PR 3 の後"), ["資料は子。資料を示すこと、承認、マージ、`close` は親"]);
  const tests = read(`${plan}/acceptance-tests.md`);
  for (const number of [138, 139]) {
    assert.ok(line(tests, `| ${number} |`), number);
  }
  has(read("README.md"), ["最終確認とマージの承認も、元のセッションで受けます。"]);
  has(read("docs/migration.md"), ["- package 0.19.0から、専用のセッションで進める場合、最終確認とマージの承認も、元のセッション"]);
  // No text still sends the user to the other chat, or waits for this change.
  for (const text of [skill, dedicated, confirm, read("CLAUDE.md"), read("README.md")]) {
    assert.doesNotMatch(text, /until the later pull requests of Issue #69|the final confirmation and the approval of the merge in (?:its own|that session's) chat|最終確認とマージの承認は、今のところ/i);
  }
});
