// Issue #69, the third of four pull requests: in a run in a dedicated
// session, that session posts the final confirmation material and stops; the
// session that started it shows the material, takes the user's word, and
// merges. The helper does not change: these tests check that what each
// session is told to look at is what `status` returns, and that the texts
// give each step to one session only.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseMarkers } from "../../skills/dev-cycle/scripts/lib/markers.mjs";
import { computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { BASE2, HEAD, NEWER, WF2, cleanup, consistency, finalReport, review, revisionRequest, snapshot, userRequest } from "./fixtures.mjs";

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
// A pull request that is ready, with its material as comment 103.
const settled = [review("approved"), cleanup("clean"), consistency("approved")];
const MATERIAL = "issue_comment:103";
const shown = [...settled, finalReport()];
const pr = (extra) => ({ pr: { ...snapshot().pr, ...extra } });
// What the starting session looks at before it asks, and before it merges.
const ready = (result) => (result.next === "final_confirmation" || (result.next === "consistency" && result.ready_if_consistency_is_skipped)) && result.final_reports.current.length === 1;
// Before it merges, that comment has to be the one it showed.
const mergeable = (result, material) => ready(result) && result.final_reports.current[0] === material;
const back = () => dedicated.slice(dedicated.indexOf("\n**The final confirmation comes back.**"), dedicated.indexOf("\nA result that is on GitHub when this session begins,"));

test("each part of the final confirmation belongs to one of the two sessions", () => {
  const who = section(skill, "Who takes the final confirmation");
  has(who, ["In a run in one session, that session does all of Finish."]);
  has(line(who, "| Steps 1 to 3, the material, and the posting order, with retiring |"), ["| Does them | Never posts, edits, or retires material |"]);
  has(line(who, "| Asking the user, the first time and each time that Finish says to ask again |"), ["Asks nothing. Ends its turn with the link to the material", "Checks everything that step 3 checks, shows the material, and asks"]);
  has(line(who, "| A change the user asks for |"), ["once the record and the message are there together", "Records it, and sends the message"]);
  has(line(who, "| The approval, the merge, and what follows it |"), ["| Never | Does them, as Approval and the merge says |"]);
  has(line(who, "| Going back to the Loop, or new material, for whatever reason |"), ["it saw the reason for itself", "Merges nothing, does no step of the Loop"]);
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
  inOrder(steps, ["1. **Read the rules from disk.**", "2. **See that the work stands still.**", "3. **Check the material.**", "4. **Show it, and ask.**", "5. **The user approves.**", "6. **The user asks for a change.**", "7. **Something moved, or the material cannot be used.**"]);
  has(line(steps, "1. "), ["as they are installed now", "when `skill.version` changed or this conversation was summarized since"]);
  has(line(steps, "2. "), ["it is idle", "No review of the pull request runs", "its worktree holds no work left behind", "merge nothing, show it to the user, and ask how to go on"]);
  has(line(steps, "3. "), ["check everything that step 3 of Finish checks", "`final_reports.current` names one comment and no other", "ask for no approval: go to step 7"]);
  // What would send the work back again and again for nothing.
  has(steps, ["A post in `later_feedback` that is older than the material", "Read each one that came after the material.", "takes you to step 7, unless it is settled", "A post that is settled, though it came after the material: a later trusted comment, which ends with an `Implementer` line, answers it or says what was done about it, and the material still gives everything that the decision rests on.", "The same post never sends the work back twice.", "A check that is still running: ask, and say so, and wait for its end before the merge."]);
  has(line(steps, "4. "), ["what stands under 概要 and under 確認点 as it stands there", "the full `head_sha` and `base_sha`", "Rewrite none of it, shorten none of it, and fill in nothing."]);
  has(steps, ["Ask about one pull request at a time, and name it in the question.", "An answer that does not tell which pull request it means, while more than one question is open, approves nothing: ask which one."]);
  has(line(steps, "5. "), ["Do steps 2 and 3 again, and then what Approval and the merge in the Skill says", "from the records on GitHub", "Delete a private page only with the user's confirmation."]);
  has(line(steps, "6. "), ["Do step 2 again: while the dedicated session works or a review runs, post nothing", "ask in one question for the change and for each write to an Issue that it needs", "Post the record once, with what the user answered, also when a consent was refused or left open", "Hold it back for no missing consent, and post no request of your own: the dedicated session posts the request for what is missing", "The record names the `head_sha` that the user saw, also when the HEAD moved since", "go on only when `final_reports.basis.revision_event` names your comment", "post again only when `status` names no request that it did not name before"]);
  has(line(steps, "7. "), ["Merge nothing.", "ask for no new `/dev-cycle`", "An approval given before is over", "also for the same SHA"]);
  has(steps, ["never post the record again", "never send the same message back and forth", "No approval comes with it from the first one."]);
  // The headings it shows are ones the material has.
  has(confirm, ["\n### 概要\n", "\n### 確認点\n"]);
  has(line(section(dedicated, "After the start, in the starting session"), "- An approval of the merge that the user gives here before you showed the material for it is none"), ["ask when the material is ready"]);
});

test("the message that the final confirmation comes back names the target and the records, and carries neither a change nor an approval", () => {
  const [, , , message, ...more] = [...dedicated.matchAll(/^````text\n([\s\S]*?)\n````$/gm)].map((match) => match[1]);
  assert.deepEqual(more, []);
  assert.equal(message.split("\n")[0], "dev-cycle の専用のセッションへの、最終確認からの戻りの合図です: <owner/name>#<PR の番号>（<ブランチ>）");
  assert.deepEqual(message.split("\n\n")[0].split("\n").slice(1).map((found) => found.split(":")[0]), ["worktree", "reason", "revision_event", "report_event"]);
  has(message, ["何も始めず、そのことだけを答えてください", "「The final confirmation comes back」のとおりに", "この合図は、依頼の中身を含みません。依頼への答えでも、マージの承認でもありません。"]);
  assert.ok(!message.includes("invocation"));
  const steps = back();
  has(steps, [
    "The message counts as no word of the user, and as no approval.",
    "1. Compare the repository, the number, the branch, and the worktree with those of your first message.",
    "2. Do all of When the session goes on (above)",
    "and you have not taken up this record yet in this conversation",
    "Another one means that a request came after it: say so, and do nothing",
    "When you find nothing, say so, and change nothing",
    "before any post. When they stop the run, stop. The `final_reports.basis.revision_event` of this `status` has to be the one you saw in step 3.",
    "is what the record says, and nothing more. When a decision or a consent is missing there, post a required request for it, and stop before what depends on it.",
    "An approval given for the earlier one is over.",
  ]);
  inOrder(steps, ["1. Compare", "2. Do all of When", "3. See the reason for yourself", "4. Take steps 2 and 3 of Start", "5. Go on, at the pace you were at:", "6. When material is ready again"]);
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
  // tells that it was taken up is the review after it.
  const done = state([...asked, review("approved", "none", { workflow_id: WF2 }), cleanup("clean"), consistency("approved", { workflow_id: WF2 })]);
  assert.deepEqual([done.final_reports.basis.revision_event, done.next, ready(done)], ["issue_comment:104", "final_confirmation", false]);
  has(back(), ["see whether a review came after the record: then it was taken up"]);
  // The record gives the consent and where it was given, outside the marker.
  const [, record] = /```markdown\n(## 最終確認での修正の依頼[\s\S]*?)\n```/.exec(confirm);
  has(line(record, "- Issue への操作の同意: <"), ["対象の Issue の番号とユーザーの言葉で書く", "断ったものは「許していない」、答えがなかったものは「答えていない」"]);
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
  // it can be shown and asked about, and the approval of the first one is over.
  const replaced = state([...settled, { body: finalReport(), edited: true }, finalReport()]);
  assert.deepEqual([mergeable(state(shown), MATERIAL), ready(replaced), mergeable(replaced, MATERIAL)], [true, true, false]);
  has(line(section(dedicated, "The final confirmation in the starting session"), "3. "), ["When the one comment is another one than you showed before, as when the material was replaced, nothing goes back: say that an approval given for the earlier one is over"]);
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

test("an old message, or one for something else, never leads to a change request that has no message yet", () => {
  // The material was replaced after `changed` named the first one, and then
  // the user asked for a change of the second one.
  const SECOND = "issue_comment:104";
  const replaced = [...settled, { body: finalReport(), edited: true }, finalReport()];
  assert.deepEqual(state(replaced).final_reports.current, [SECOND]);
  const asked = state([...replaced, revisionRequest()]);
  // Without the rule, the Loop would lead right to the change.
  assert.deepEqual([asked.next, asked.state_reasons, asked.final_reports.current, asked.final_reports.outdated], ["followup", ["user_revision_requested"], [], [SECOND]]);
  // What tells: the first material is not the newest, and the record of the
  // newest one names no change request, while `basis` names one.
  const named = parseMarkers(finalReport())[0].data.revision_event;
  assert.deepEqual([named, asked.final_reports.basis.revision_event], ["none", "issue_comment:105"]);
  const steps = back();
  has(steps, [
    "Material that was posted after the one in `report_event` means that you, or a session before you, dealt with it already: say so, and do nothing.",
    "compare `final_reports.basis.revision_event` with the `revision_event` in the record of that material",
    "Another one, which you have not taken up yet, means that the user asked for a change after it. `changed` never takes that up: do nothing, and say which record waits for its own message.",
  ]);
  has(dedicated, ["- `report_event` is the newest material there is, by the time it was posted, also when the user was shown an earlier one"]);
  // The same holds wherever the Loop leads to the change.
  has(line(section(skill, "Findings"), "- If `state` is `waiting_fix` and `state_reasons` is `user_revision_requested`"), ["A dedicated session takes up such a record only when the message that the final confirmation comes back names that very record, or when a new `/dev-cycle` of the user came after it"]);
  has(dedicated, ["A result or a change request that is on GitHub when this session begins, or when a message to go on arrives, is read as in any session"]);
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
  has(back(), [
    "when the `head_sha` in the record is `target.head_sha` and `status` returns `waiting_fix` with `user_revision_requested`: from step 2 of Changes the user asks for",
    "when the record names another HEAD: the user saw another version. Read the changes from that commit to this HEAD.",
    "do not make it twice",
    "When it does not fit any more, or you cannot tell, change nothing, and post a required request",
    "make the change before you ask for the next review: a review after the record ends the wait, whether the change was made or not",
  ]);
});

test("a question that was answered after the material does not send the work back again", () => {
  const asked = [...shown, "この変更は、既存の設定にも効きますか。"];
  const answered = state([...asked, "効きません。\n\nImplementer: Claude (model unknown)"]);
  // Both stay listed, next to the same material: only their text tells.
  assert.deepEqual([mergeable(answered, MATERIAL), answered.later_feedback], [true, ["issue_comment:104", "issue_comment:105"]]);
  has(back(), ["a post that came after it asks for something and is not settled", "also when it is the same material because nothing in it had to change, and name the posts that you settled"]);
});

test("after a merge that nobody followed up, a new run finds what is missing, and does it once the user says so", () => {
  const merged = state(shown, { ...pr({ state: "merged" }), base_sha: BASE2 });
  // `status` offers nothing more, and the material is out of date by then.
  assert.deepEqual([merged.state, merged.next, merged.final_reports.current, merged.final_reports.outdated], ["merged", "none", [], [MATERIAL]]);
  has(line(section(skill, "Loop"), "| `none` |"), ["When the pull request is merged, see first whether what follows the merge was done"]);
  const rule = skill.slice(skill.indexOf("\n**A run that ended after the merge.**"), skill.indexOf("\n### Changes the user asks for\n"));
  has(rule, [
    "Merge nothing, and do only what is missing",
    "whose record names `target.head_sha`, in `final_reports.current` or `final_reports.outdated`",
    "When there is none, this flow did not bring the pull request to the merge: report the state, and stop.",
    "When something cannot be read, post nothing",
    "ask once whether to do it",
    "An approval of the merge in another conversation is no yes to this.",
    "do what is missing, each once",
    "who approved it, and in which chat, cannot be seen here",
    "read GitHub again, and post only what is not there",
  ]);
  has(section(skill, "Authorization"), ["- after a merge whose follow-up a run did not finish, once the user says in this conversation that you do the rest", "It never covers a merge."]);
  has(section(dedicated, "The final confirmation in the starting session"), ["When the first one had merged already, the new one does only what is missing of what follows the merge"]);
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
