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
const back = () => dedicated.slice(dedicated.indexOf("\n**The final confirmation comes back.**"), dedicated.indexOf("\nA result that is on GitHub when this session begins,"));

test("each part of the final confirmation belongs to one of the two sessions", () => {
  const who = section(skill, "Who takes the final confirmation");
  has(who, ["In a run in one session, that session does all of Finish."]);
  has(line(who, "| Steps 1 to 3, the material, and the posting order, with retiring |"), ["| Does them | Never posts, edits, or retires material |"]);
  has(line(who, "| Asking the user |"), ["Asks nothing. Ends its turn with the link to the material", "Checks everything that step 3 checks, shows the material, and asks"]);
  has(line(who, "| A change the user asks for |"), ["once the record and the message are there together", "Records it, and sends the message"]);
  has(line(who, "| The approval, the merge, and what follows it |"), ["| Never | Does them, as Approval and the merge says |"]);
  has(line(who, "| Going back to the Loop, or new material, for whatever reason |"), ["it saw the reason for itself", "Merges nothing, does no step of the Loop"]);
  has(who, ["An approval or a change given in the dedicated session's chat counts for nothing", "No message, record, or report of one session is an approval in the other."]);
  // It stands before the rules that it says who follows.
  inOrder(skill, ["## Finish\n", "### Who takes the final confirmation\n", "### Approval and the merge\n", "### Changes the user asks for\n"]);
  has(section(skill, "Finish"), ["In a dedicated session, ask nothing now: end your turn with the link to the material"]);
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
  has(steps, ["A post in `later_feedback` that is older than the material", "Read each one that came after the material.", "A check that is still running: ask, and say so, and wait for its end before the merge."]);
  has(line(steps, "4. "), ["what stands under 概要 and under 確認点 as it stands there", "the full `head_sha` and `base_sha`", "Rewrite none of it, shorten none of it, and fill in nothing."]);
  has(steps, ["Ask about one pull request at a time, and name it in the question.", "An answer that does not tell which pull request it means, while more than one question is open, approves nothing: ask which one."]);
  has(line(steps, "5. "), ["Do steps 2 and 3 again, and then what Approval and the merge in the Skill says", "from the records on GitHub", "Delete a private page only with the user's confirmation."]);
  has(line(steps, "6. "), ["go on only when `final_reports.basis.revision_event` names your comment", "post again only when `status` names no request that it did not name before"]);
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
    "before any post. When they stop the run, stop.",
    "is what the record says, and nothing more: when a decision or a consent is missing, post a request for it",
    "An approval given for the earlier one is over.",
  ]);
  inOrder(steps, ["1. Compare", "2. Do all of When", "3. See the reason for yourself", "4. Take steps 2 and 3 of Start", "5. For `revision_requested`", "6. When material is ready again"]);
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
  has(line(record, "- Issue への操作の同意: <"), ["対象の Issue の番号とユーザーの言葉で書く", "許していない"]);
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
  has(read("docs/migration.md"), ["- package 0.20.0から、専用のセッションで進める場合、最終確認とマージの承認も、元のセッション"]);
  // No text still sends the user to the other chat, or waits for this change.
  for (const text of [skill, dedicated, confirm, read("CLAUDE.md"), read("README.md")]) {
    assert.doesNotMatch(text, /until the later pull requests of Issue #69|the final confirmation and the approval of the merge in (?:its own|that session's) chat|最終確認とマージの承認は、今のところ/i);
  }
});
