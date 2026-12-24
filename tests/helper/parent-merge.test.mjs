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
import { BASE, BASE2, HEAD, NEWER, WF, WF2, cleanup, consistency, finalReport, marker, review, revisionRequest, snapshot, userRequest } from "./fixtures.mjs";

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
  inOrder(steps, ["1. **Read the rules from disk.**", "2. **See that the work stands still, and that the pull request is open.**", "3. **Check the material.**", "4. **Show it, and ask.**", "5. **The user approves.**", "6. **The user asks for a change.**", "7. **Something moved, or the material cannot be used.**"]);
  has(line(steps, "1. "), ["as they are installed now", "when `skill.version` changed or this conversation was summarized since"]);
  has(line(steps, "2. "), ["it is idle", "No review of the pull request runs", "its worktree holds no work left behind", "merge nothing, show it to the user, and ask how to go on, once for the same work. When the user leaves it to the dedicated session, send it the message of step 7"]);
  has(line(steps, "3. "), ["check everything that step 3 of Finish checks", "`final_reports.current` names one comment and no other", "ask for no approval: go to step 7"]);
  // What would send the work back again and again for nothing.
  has(steps, ["Two things alone are no reason to send the work back:", "A post in `later_feedback` that asks for nothing, such as thanks, or that is settled (Loop, in the Skill)", "Read each one, also one that is older than the material", "One that asks for something and is not settled, or that you cannot judge, takes you to step 7.", "A check that is still running: ask, and say so. Wait for the end of a required one before the merge, and for that of any other as well, unless the user, told that it still runs, says to merge without it. When the material gives it as running, that is a fact that changed then, also when the check passed: go to step 7."]);
  has(line(steps, "4. "), ["what stands under 概要 and under 確認点 as it stands there", "the full `head_sha` and `base_sha`", "Rewrite none of it, shorten none of it, and fill in nothing."]);
  has(steps, ["Ask about one pull request at a time, and name it in the question.", "An answer that does not tell which question it means, while more than one is open, approves nothing: ask which one. That holds for the merge of another pull request, and for a request that waits next to this question"]);
  has(line(steps, "5. "), ["Do steps 2 and 3 again, and then what Approval and the merge in the Skill says", "from the records on GitHub", "Delete a private page only with the user's confirmation."]);
  has(line(steps, "6. "), ["while the dedicated session works or a review runs, post nothing, tell the user that the change is not on GitHub yet", "the record of the change comes first, and then your question for what is missing, whose answer is a record of its own", "Post no request of your own: for what the user leaves open, the dedicated session posts one, and you put it to the user", "Each record names the `head_sha` that the user saw, also when the HEAD moved since", "go on only when `final_reports.basis.revision_event` names your comment", "post again only when `status` names no request that it did not name before"]);
  has(line(steps, "7. "), ["Merge nothing.", "ask for no new `/dev-cycle`", "An approval given before is over", "also for the same SHA"]);
  has(steps, ["never post the record again", "Send the work back for the same reason at most twice", "No approval comes with it from the first one."]);
  // The headings it shows are ones the material has.
  has(confirm, ["\n### 概要\n", "\n### 確認点\n"]);
  has(line(section(dedicated, "After the start, in the starting session"), "- An approval of the merge that the user gives here before you showed the material for it is none"), ["ask when the material is ready"]);
});

test("the message that the final confirmation comes back names the target and the change request, and carries neither a change nor an approval", () => {
  const [, , , message, ...more] = [...dedicated.matchAll(/^````text\n([\s\S]*?)\n````$/gm)].map((match) => match[1]);
  assert.deepEqual(more, []);
  assert.equal(message.split("\n")[0], "dev-cycle の専用のセッションへの、最終確認からの戻りの合図です: <owner/name>#<PR の番号>（<ブランチ>）");
  assert.deepEqual(message.split("\n\n")[0].split("\n").slice(1).map((found) => found.split(":")[0]), ["worktree", "issue", "revision_event"]);
  has(message, ["何も始めず、そのことだけを答えてください", "「The final confirmation comes back」のとおりに", "この合図は、依頼の中身を含みません。依頼への答えでも、マージの承認でもありません。"]);
  assert.ok(!message.includes("invocation"));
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
  if (open.length > 0) {
    return open.every((request) => told.includes(request.id)) ? "change" : "wait";
  }
  if (answered > at(result.review.latest?.event) && (["cleanup", "consistency", "final_confirmation"].includes(result.next) || (result.next === "followup" && result.state_reasons.includes("user_revision_requested")))) {
    return "review";
  }
  return result.next === "consistency" && result.ready_if_consistency_is_skipped && result.final_reports.current.length > 0 ? "final_confirmation" : result.next;
}

const texts = (comments) => Object.fromEntries(comments.map((entry, index) => [`issue_comment:${100 + index}`, entry.body ?? entry]));

test("one table says where to go on, for every way the records can stand at the final confirmation", () => {
  const loop = section(skill, "Loop");
  inOrder(loop, ["| `none` |", "| `user`, and any other while a rule here says to stop |", "| Any, while a change that the user asked for at the final confirmation is open", "| `followup` with `user_revision_requested` in `state_reasons`, `cleanup`, `consistency`, or `final_confirmation`, while the newest code review is older than the comment that answers such a change |", "| Any, while a rework that was agreed on is not carried out |", "| `review` |", "| `followup` |", "| `answer` |", "| `cleanup` |", "| `consistency` |", "| `final_confirmation` |", "This table, with the parts of this Skill that it names and the posts below, says where to go on, and nothing else does"]);
  has(loop, ["do what the first row of this table that fits says", "right before each push, and before each write to an Issue for a change or a rework, run `status` again"]);
  has(line(loop, "| `none` |"), ["whatever else waits", "a dedicated session leaves that to the session that started it, and when that one is gone, to a new one"]);
  has(line(loop, "| Any, while a change that the user asked for"), ["A dedicated session does so only when it was told of each record that is open, by its own ID, or posted it anew itself", "Otherwise it changes nothing, asks for no review, and ends its turn with the records that wait for a message"]);
  has(line(loop, "| `followup` with `user_revision_requested`"), ["Only a review of what was done is missing", "Change nothing, and post nothing again"]);
  has(line(loop, "| `consistency` |"), ["When `ready_if_consistency_is_skipped` is true and `final_reports.current` names material, the check was skipped for this very pair: go to Finish"]);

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
    "two open, the second edited": { after: () => [revisionRequest(), { body: revisionRequest(), edited: true }], open: [FIRST] },
  };
  let count = 0;
  for (const prState of ["open", "closed", "merged"]) {
    for (const head_sha of [HEAD, NEWER]) {
      for (const base_sha of [undefined, BASE2]) {
        for (const [size, first] of Object.entries({ settled, small })) {
          for (const [kind, material] of Object.entries(materials)) {
            for (const [what, { after, leads, open }] of Object.entries(cases)) {
              for (const told of [[], [FIRST], ["issue_comment:106"], ["issue_comment:107"], [FIRST, "issue_comment:106"], [FIRST, "issue_comment:107"]]) {
                for (const waits of [false, true]) {
                  const comments = [...first, ...material(report[size]), ...after(head_sha, base_sha), ...(waits ? [userRequest("waiting")] : [])];
                  const result = state(comments, { ...pr({ state: prState, head_sha }), ...(base_sha && { base_sha }) });
                  let expected = leads;
                  if (prState !== "open" || waits) {
                    expected = "stop";
                  } else if (open) {
                    expected = open.every((id) => told.includes(id)) ? "change" : "wait";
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
  assert.equal(count, 3 * 2 * 2 * 2 * 4 * 18 * 6 * 2);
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
  // The answer came: the newest record is the one with it, both are named,
  // and one comment closes both.
  const answered = [...lost, change("#7 の編集: 許した「編集してよい」")];
  assert.equal(state(answered).final_reports.basis.revision_event, ANSWER);
  assert.deepEqual([[ANSWER], [FIRST, ANSWER]].map((told) => whereTo(state(answered), texts(answered), told)), ["wait", "change"]);
  assert.equal(whereTo(state([...answered, reply(104, 105)]), texts([...answered, reply(104, 105)]), [FIRST, ANSWER]), "review");
  // A record that was edited leaves the material in use, as if nobody had
  // asked for a change, or an older request that was taken back. Only
  // `diagnostics` names it, so the user is asked first.
  const edit = (body) => ({ body, edited: true });
  const forgotten = state([...shown, edit(change("なし"))]);
  assert.deepEqual([ready(forgotten), forgotten.final_reports.basis.revision_event], [true, "none"]);
  const again = state([...lost, edit(change("取りやめた"))]);
  assert.equal(again.final_reports.basis.revision_event, FIRST);
  assert.deepEqual([forgotten, again].map((result) => result.diagnostics), [FIRST, ANSWER].map((event) => [{ event, problem: "untrusted_record", record: "revision-request", detail: ["edited"] }]));
  has(line(section(skill, "Changes the user asks for"), "**A request stays open**"), ["A record that was edited since is used no more, and only `diagnostics` names it: unless a later record, or a comment that answers, links it, the session that asks the user asks first whether that change still stands, before an approval and before anything is made of an older request, and records it anew when it does."]);
  // Neither files left in the worktree nor a merge elsewhere hide it.
  has(line(section(dedicated, "The final confirmation in the starting session"), "6. "), ["Tell the same when another stop there keeps you from posting. Work left behind holds back the message, and no record."]);
  const elsewhere = state(lost, pr({ state: "merged" }));
  assert.deepEqual([elsewhere.next, elsewhere.final_reports.basis.revision_event], ["none", FIRST]);
  // The texts keep to that order, in a run in one session as well.
  const first = line(section(skill, "Changes the user asks for"), "1. Once the user asks for a change");
  const order = ["post a record of the request", "Post it before you ask anything about the change", "Right before each record, run `status`", "or that has no answer yet", "Ask only for any missing part, in one question, once `final_reports.basis.revision_event` names the record: here it stands for the request record of Decisions.", "Post the answer as a new record, which gives the whole change again and links the one before."].map((part) => first.indexOf(part));
  assert.ok(!order.includes(-1), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  has(line(confirm, "- It is posted before you ask anything about the change."), ["one new comment in this form gives the whole change again, with the answer, and links the record before", "one comment answers both"]);
  for (const text of [skill, dedicated, confirm]) {
    assert.doesNotMatch(text, /After the last answer|ask first, in one question|Do step 2 after the last answer/);
  }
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
  for (const [what, comment] of Object.entries(others)) {
    assert.deepEqual([lead([comment]), lead([comment], [])], ["change", "wait"], what);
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
  has(section(dedicated, "The final confirmation in the starting session"), ["- When `status` does not use a record of a change any more, one that you posted or one that `diagnostics` names as edited (A request stays open, in the Skill), send nothing for it: tell the user, ask whether the change still stands, and record it anew, as step 6 says, when it does."]);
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
  // is edited since, or one of an outsider, starts no round.
  for (const unused of [{ body: revisionRequest(), edited: true }, { body: revisionRequest({ head_sha: NEWER }), author: "outsider" }]) {
    const comments = [...late, unused, reply(104), approved()];
    assert.deepEqual([at(comments).next, at(comments).final_reports.basis.revision_event, leads(comments)], ["final_confirmation", FIRST, "change"]);
  }
  // So the one that was posted anew does not carry the answer once it is edited.
  const lost = [...late, { body: revisionRequest({ head_sha: NEWER }), edited: true }, reply(104, 108), approved()];
  assert.deepEqual([at(lost).consistency.valid, leads(lost)], [true, "change"]);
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
  has(line(confirm, "- It is posted anew when"), ["by the session that deals with it", "copies the words of the user and the consents of every request that is still open, unchanged, each consent as the newest of them gives it, and adds nothing", "ユーザーが見た版の完全な SHA"]);
  has(line(section(skill, "Who takes the final confirmation"), "| A change the user asks for |"), ["Posts that record anew when step 2 of Changes the user asks for says so"]);
  has(line(dedicated, "**The change requests that you were told of.**"), ["A record that you posted anew yourself (Changes the user asks for, in the Skill) needs no message, when you were told of each one that it repeats."]);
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
    "or you cannot tell how often you did, stop, and show the user what is there",
  ]);
});

test("a question that was answered after the material does not send the work back again", () => {
  const asked = [...shown, "この変更は、既存の設定にも効きますか。"];
  const answered = state([...asked, "効きません。\n\nImplementer: Claude (model unknown)"]);
  // Both stay listed, next to the same material: only their text tells.
  assert.deepEqual([mergeable(answered, MATERIAL), answered.later_feedback], [true, ["issue_comment:104", "issue_comment:105"]]);
  has(back(), ["also when it is the same as before, and name the posts that you settled"]);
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
  has(section(skill, "Finish"), ["When `final_reports.current` names material already, as when the final confirmation came back, read the newest first. When it still gives everything that the decision rests on, make none, and go on from step 4 of the posting order with that comment.", "Otherwise make the final confirmation material for that pair"]);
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
  has(line(record, "- プロジェクトのチャットへの報告: <"), ["「送った」「登録がないので省いた」「ユーザーの判断で省いた」「届いたかどうか分からない（理由）」のどれか"]);
  const rule = left();
  inOrder(rule, ["**What is left after a merge.**", "1. **Read** on GitHub, and write nothing", "2. **Tell the user,**", "3. **Stop.**"]);
  has(rule, [
    "Go on with none of the rest by yourself. Find out what is left, tell the user, and stop:",
    "the merge records, trusted comments that start with the heading 「マージの記録」;",
    "the report on the Issue with the closing of one that the merge completed, `close`, and the merge record, is done, was left out, or is left.",
    "and on each Issue that the report goes to (After the merge, above) the report for this pull request",
    "One of these that does not count for the only reason that it was edited since is there all the same; of the material, `diagnostics` names such a one.",
    "when no material, an edited one included, is found for the HEAD, the branch, and the base of this very merge: this, and that nobody can tell whether the user was asked to approve it;",
    "Say also, unless this conversation shows otherwise:",
    "which change requests have no answer yet (A request stays open, below), and that nothing more of them is made on this pull request;",
    "that a private page, if one was made for the material, cannot be found from here;",
    "that the session that merged may still be at work on the rest, which cannot be seen here;",
    "when nobody can tell whether the report to the project chat was sent: this, and never that it was not sent; why a `close` failed, as far as it is known; that only that chat shows it; and that another `close` may send it twice;",
    "what could not be read, and of what is not found, that a comment may have been deleted since, which shows nowhere.",
  ]);
  // It does not go on by itself any more, and chooses no material.
  assert.doesNotMatch(skill + dedicated + confirm, /A run that ended after the merge|do only what is missing|are candidates/);
  has(section(dedicated, "The final confirmation in the starting session"), ["When the first one had merged already, the new one tells the user what is left, and does of it only what the user asks for"]);
});

// The merge records, and what they say of `close`: every comment with that
// heading that is trusted, or that is not for the only reason that it was
// edited. `null` is one that was edited, or that does not name `close`.
const said = (close, issue = "なし") => `## マージの記録\n\n- Issue への報告: ${issue}\n- プロジェクトのチャットへの報告: ${close}\n\nImplementer: Claude (model unknown)`;
const at = (comments) => state(comments, { ...pr({ state: "merged" }), base_sha: BASE2 });
const records = (comments) => at(comments).events
  .filter((found) => found.records.length === 0 && texts(comments)[found.id].startsWith("## マージの記録\n") && (found.trusted || found.reasons.join() === "edited"))
  .map((found) => (found.trusted ? line(texts(comments)[found.id], "- プロジェクトのチャットへの報告: ")?.replace(/^.*?: /, "") ?? null : null));
const leftOut = ["登録がないので省いた", "ユーザーの判断で省いた"];
const noMore = ["送った", ...leftOut];
const unsure = "届いたかどうか分からない（chat_in_use）";
// The three cases of step 1 of What is left after a merge, in their order.
function closeDid(found) {
  const all = found.filter((one) => one !== null);
  return all.includes("送った") ? "送った" : leftOut.includes(all.at(-1)) ? all.at(-1) : unsure;
}

test("of what is left after a merge, only what the user asks for is done, once, and not when it was done meanwhile", () => {
  const stop = line(left(), "3. **Stop.**");
  has(stop, [
    "do only what the user then asks for in this conversation, all of it or a part, each once and in the order above",
    "An approval of the merge asks for none of it.",
    "First take steps 2 and 3 of Start, `check`, `status`, and `project-chat`: when they stop the run, do nothing, and say why.",
    "Right before each one, `close` included, read again as step 1 says: when it is done by then, leave it out, and say so. Then tell the user what became of each, as step 2 says: a `close` that failed, or whose result you did not see, is run again only when the user asks anew after that.",
    "says that it was written later and what is known of the other two, and gives the merge as GitHub shows it: the HEAD, the branch, and the base it went onto (above).",
    "Only a new merge record shows on GitHub what was done here, `close` above all: when the user did not ask for one, say so before you do the rest. Post it when the user does, also when one is there already that does not say it.",
  ]);
  has(section(skill, "Authorization"), ["only what the user asks for in this conversation, once told what is left (What is left after a merge, under Finish). It never covers a merge."]);
  // The first session may finish while the user answers: the record that says
  // that the report was sent is on GitHub before the second one would send it.
  const sends = (comments, asked) => asked.includes("close") && !noMore.includes(closeDid(records(comments)));
  assert.deepEqual([records(shown), sends(shown, []), sends(shown, ["close"])], [[], false, true]);
  for (const done of noMore) {
    const meanwhile = [...shown, said(done)];
    assert.deepEqual([records(meanwhile), sends(meanwhile, ["close"])], [[done], false], done);
  }
  assert.equal(sends([...shown, said(unsure)], ["close"]), true);
  // What was left out on the Issue says nothing of the report to the chat.
  assert.equal(sends([...shown, said(unsure, "ユーザーの判断で省いた")], ["close"]), true);
  // What `status` returns does not show it: only the text of that comment does.
  assert.deepEqual([at(shown).next, at([...shown, said("送った")]).next], ["none", "none"]);
});

test("the session that merged leaves out what another one did meanwhile, `close` included", () => {
  // The other order: the user asked a later session for the rest while the
  // one that merged was still at work, and that one goes on afterwards.
  has(line(section(skill, "Approval and the merge"), "- After the merge, do three things in this order"), [
    "Right before each of the three, `close` included, read again as step 1 of What is left after a merge (below) says: the user may have had another session do some of it meanwhile.",
    "What is done or was left out by then, leave out too, and say so.",
    "Leave `close` out as well when a merge record is there by then that shows neither, or when you started `close` before and did not see its result, as after a restart: nobody can tell then whether the report was sent.",
    "A merge record that another session posted does not stand in for yours, which alone names the material the user approved: post yours all the same, and give in it what step 1 shows right before the post.",
  ]);
  has(line(section(skill, "The helper"), "- It prints one JSON object."), ["A `close` that ended without an `error` in its JSON is not tried again (Approval and the merge)."]);
  assert.doesNotMatch(skill, /Right before each post, see on GitHub/);
  // It has not run `close` yet: with any record there, it is done, was left
  // out, or nobody can tell.
  const goesOn = (comments) => records(comments).length === 0;
  const old = "## マージの記録\n\n- マージコミット: 1\n\nImplementer: Claude (model unknown)";
  for (const [comments, expected] of [
    [shown, true],
    ...noMore.map((done) => [[...shown, said(done)], false]),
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
  has(line(left(), "1. **Read** on GitHub"), ["What `close` did stands only in the merge records that were not edited, in what a `close` of your own returned, and in what the user says of it in this conversation, as after a look into that chat:"]);
  inOrder(left(), [
    "   - when any of them says that the report was sent, it was sent, whatever a later one says;",
    "   - otherwise, when the newest says that it was left out, it was left out;",
    "   - otherwise nobody can tell whether it was sent, also when a `close` failed: that says nothing of what another session did.",
    "2. **Tell the user,**",
  ]);
  has(line(confirm.slice(confirm.indexOf("\n## After the merge\n")), "- The last two lines of the list give what step 1"), [
    "from every merge record, your own attempt, and the user's word together",
    "`sent` and `already_sent` are 「送った」, `skipped` with the reason `not_registered` is 「登録がないので省いた」, and anything else, also no result at all, is 「届いたかどうか分からない」 with the `reason`, or the `code` of an `error`. Leave out its `detail` or `message`: that can hold a local path.",
    "When step 1 shows all the same that the report was sent or left out, give that, and your failure below the list.",
  ]);
  // No text gives a failure as a report that was not sent.
  assert.doesNotMatch(skill + dedicated + confirm, /送れなかった/);
  assert.equal(closeDid([]), unsure);
  for (const [found, did] of [
    [[unsure], unsure],
    [[null], unsure],
    [["送った", unsure], "送った"],
    [[unsure, "送った"], "送った"],
    [["送った", leftOut[1]], "送った"],
    [[unsure, leftOut[1]], leftOut[1]],
    [[leftOut[0], unsure], unsure],
    [[leftOut[1], null], leftOut[1]],
  ]) {
    assert.equal(closeDid(found), did, found.join());
  }

  // Both run `close`, read once more, and post their record, each with every
  // result, mixed in every order; the one that merged may end at any point.
  const results = [["送った", true], [unsure, true], [unsure, false], [leftOut[0], false]];
  const orders = (a, b) => (a.length === 0 || b.length === 0 ? [[...a, ...b]] : [...orders(a.slice(1), b).map((rest) => [a[0], ...rest]), ...orders(a, b.slice(1)).map((rest) => [b[0], ...rest])]);
  const steps = (who) => ["close", "read", "post"].map((step) => [who, step]);
  let overtaken = 0;
  for (const ends of [0, 1, 2, 3]) {
    for (const order of orders(steps("merged").slice(0, ends), steps("later"))) {
      for (const merged of results) {
        for (const later of results) {
          const posted = [];
          const sessions = { merged: { returns: merged }, later: { returns: later } };
          let arrived = false;
          for (const [who, step] of order) {
            const session = sessions[who];
            // What the session reads: the records, with its own attempt at its
            // place among them.
            const known = closeDid(session.own === undefined ? posted : posted.toSpliced(session.own, 0, session.returns[0]));
            if (step === "close" && (who === "merged" ? posted.length === 0 : !noMore.includes(known))) {
              session.own = posted.length;
              arrived ||= session.returns[1];
            } else if (step === "read") {
              session.line = known;
            } else if (step === "post") {
              posted.push(session.line);
            }
          }
          const told = closeDid(posted);
          const what = JSON.stringify({ order, merged, later, posted, told });
          // Whoever sent it and wrote a record is believed by every later run.
          const wrote = Object.entries(sessions).some(([who, session]) => session.own !== undefined && session.returns[0] === "送った" && (who === "later" || ends === 3));
          assert.equal(told === "送った", wrote, what);
          assert.ok(!wrote || arrived, what);
          overtaken += wrote && posted.at(-1) !== "送った" ? 1 : 0;
        }
      }
    }
  }
  // Also where the newest record alone would not show it.
  assert.ok(overtaken > 0);
});

test("whatever `close` ended with, the user is told when nobody can tell whether the report was sent", async () => {
  const follows = line(section(skill, "Approval and the merge"), "- After the merge, do three things in this order");
  has(follows, [
    "Report what became of each of the three, and what `close` returned, also when that was an `error` or nothing. Whatever went wrong, tell the user what step 2 says of each that step 1 does not show as done or left out.",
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
  const own = (returned) => (["sent", "already_sent"].includes(returned?.report?.result) ? "送った" : returned?.report?.result === "skipped" && returned.report.reason === "not_registered" ? leftOut[0] : unsure);
  for (const [returned, toldOf] of [
    [failed.at(-1), true],
    [{ result: "partial", report: { result: "failed", reason: "chat_in_use" } }, true],
    [{ result: "partial", report: { result: "failed", reason: "chat_busy" } }, true],
    [{ result: "not_merged", report: { result: "skipped" } }, true],
    [null, true],
    [{ result: "done", report: { result: "sent" } }, false],
    [{ result: "done", report: { result: "sent", noted: false } }, false],
    [{ result: "done", report: { result: "already_sent" } }, false],
    [{ result: "done", report: { result: "skipped", reason: "not_registered" } }, false],
  ]) {
    assert.equal(!noMore.includes(closeDid([own(returned)])), toldOf, JSON.stringify(returned));
    // Another session sent it all the same, or the user found it in the chat:
    // nothing is left to warn of.
    assert.equal(closeDid(["送った", own(returned)]), "送った");
    assert.equal(closeDid([own(returned), "送った"]), "送った");
  }
  // The user says to do without it: a later run lists it as left out.
  for (const found of [[], [null], [unsure]]) {
    assert.equal(closeDid([...found, leftOut[1]]), leftOut[1]);
  }
});

test("a merge record gives the merge that happened, and an approval for another one is never named in it", () => {
  const stop = line(left(), "3. **Stop.**");
  has(stop, ["It names material as approved only when the approval was given in this conversation, and for that very HEAD, branch, and base. Otherwise it says that this cannot be seen here, and links all the material for that HEAD and that branch, or says that none is found."]);
  const after = confirm.slice(confirm.indexOf("\n## After the merge\n"));
  has(line(after, "- The version, the branch, the base, and the merge commit"), ["are those of the merge that happened, as GitHub shows it. The base is the first parent of the merge commit, or, after a rebase, the commit right below those that the merge put there."]);
  has(line(after, "- A record that the user asked for later"), ["It names material as approved only when the approval was given in the conversation that writes it, and for that very version, branch, and base. Otherwise it says that this cannot be seen, and links all the material for the merged version and branch, or says that none is found."]);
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
function ofIssue(prState, { scope = "partial", body_edited = false, state = "open", comments = [], truncated = false, author = "maintainer", second = null, whole = true } = {}) {
  const { events, permissions, edit_source } = snapshot(comments);
  const url = "https://github.com/example/project/pull/7";
  const pull = { url, state: prState, draft: false, head_ref: "feature", is_cross_repository: false, author, author_type: "User", body: marker("issue-link", { issue: 45, scope }), body_edited };
  return computeIssueStatus({ repository: "example/project", number: 45, issue: { url: "https://github.com/example/project/issues/45", state, state_reason: null, title: "t", body: "b" }, events, events_truncated: truncated, mentions: [{ number: 7, url, state: prState, pull }, ...(second === null ? [] : [{ number: 8, url: url.replace(/7$/, "8"), state: second, pull: { ...pull, url: url.replace(/7$/, "8"), state: second, body_edited: false } }])], mentions_truncated: !whole, permissions, edit_source });
}

test("what is left after a merge is told for an Issue as well, and none of it is done from there", () => {
  for (const [result, next] of [[ofIssue("merged"), "start"], [ofIssue("merged", { scope: "full" }), "start"], [ofIssue("merged", { scope: "full", state: "closed" }), "none"]]) {
    // Only the list of the merged ones leads there: `current` names none.
    assert.deepEqual([result.next, result.pull_requests.current, result.pull_requests.linked.map(({ number, state: is }) => [number, is])], [next, null, [[7, "merged"]]]);
  }
  has(line(section(skill, "An Issue as the target"), "Tell also, whatever `next` is, what is left after a merge."), [
    "For each merged pull request in `pull_requests.linked` whose `reasons` are empty, run `status`, and when it lists final confirmation material, or `diagnostics` names one that was only edited, do steps 1 and 2 of What is left after a merge (under Finish).",
    "That stops nothing for the Issue: go on with it.",
    "From here, do none of the rest, also when the user asks for it: say that `/dev-cycle` with the number of that pull request is where to ask.",
    "For a merged one that has `reasons`, say only that this was not looked at.",
  ]);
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
  has(line(section(dedicated, "The final confirmation in the starting session"), "2. "), ["take steps 2 and 3 of Start in the Skill as well, before you show the material, and before you post or merge: when `check` or `project-chat` stops the run, do none of it"]);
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
  assert.equal(table.split("go on with one only when the user runs `/dev-cycle` with it").length - 1, 2);
  // The user's word reaches the session also when its material was ready.
  has(section(dedicated, "The message that the final confirmation comes back"), ["When the user typed a `/dev-cycle` here that the dedicated session was not told of yet, as when its material was ready then, send the message to go on (above) in place of this one"]);
  const forms = [...dedicated.matchAll(/^````text\n([\s\S]*?)\n````$/gm)].map((match) => match[1].split("\n\n")[0].split("\n").slice(1).map((found) => found.split(":")[0]));
  assert.equal(forms.length, 4);
  for (const form of forms) {
    assert.deepEqual(form.slice(0, 2), ["worktree", "issue"]);
  }
  has(line(dedicated, "- `issue` is, in the brief and in each of the three messages below,"), ["the user's newest `/dev-cycle` for this pull request in the starting session", "ask the user, and write the answer. Never take it from `target.issue_links`, and never write `none` for not knowing"]);
  // Each of the three ways to be woken checks it.
  assert.equal(dedicated.split("Then check the Issue (above).").length - 1, 3);
});

test("a check that ended after the material was shown takes new material and a new approval, also when it passed", () => {
  const rule = line(section(skill, "Approval and the merge"), "- The approval covers that `head_sha`");
  has(rule, ["When a fact that the material gives no longer holds, such as a check that has failed since, do not merge either: replace the material as step 2 of the posting order says, and ask again. When the pull request now targets"]);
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
  has(line(left(), "   - when a record, a report, or the material was edited since:"), ["that it is there, but that nobody can tell from it what was done. Never call it missing;"]);
});

test("a post that asks for the merge is no approval, and keeps nobody from the final confirmation once it is answered", () => {
  const asked = state([...shown, "マージしてください。"]);
  const said = state([...shown, "マージしてください。", "マージの承認は、/dev-cycle を入力したセッションのチャットで受けます。\n\nImplementer: Claude (model unknown)"]);
  // The material stays in use, next to both posts.
  assert.deepEqual([asked, said].map((result) => [mergeable(result, MATERIAL), result.later_feedback.length]), [[true, 1], [true, 2]]);
  has(line(section(skill, "Loop"), "Before each step, read the posts in `later_feedback`."), ["If one asks for anything else, such as the merge, or to wait with it, do not act on it: it is no approval and no answer. Say so once, in such a comment, with the conversation in which the user decides it, and tell the user. A post is settled once"]);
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
  const look = line(steps, "2. ");
  has(look, ["again after the user's last word, right before each thing that you do here: the record of a change, the merge, and each message, also one that you send again", "Then run `status`. When its `next` is `none`, the pull request was merged or closed meanwhile", "ask for no approval, post no record, and send nothing", "for a merged one, tell also what is left after the merge (What is left after a merge, in the Skill)"]);
  const change = line(steps, "6. ");
  const order = ["the record of the change comes first", "Do step 2 right before each record", "go on only when `final_reports.basis.revision_event` names your comment", "Once nothing is left to ask, or the user leaves it open, do step 2 once more. When the pull request is not open any more, send nothing", "Otherwise send the message"].map((part) => change.indexOf(part));
  assert.ok(!order.includes(-1), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  has(line(steps, "5. "), ["Do steps 2 and 3 again"]);
  has(line(steps, "7. "), ["Do step 2, and send the same message"]);
  has(line(steps, "- When the message could not be sent"), ["do step 2, send that message again, and never post the record again"]);
  // The same in a run in one session, where the Skill alone counts.
  has(line(section(skill, "Changes the user asks for"), "1. Once the user asks for a change"), ["Right before each record, run `status`: when its `next` is `none`, the pull request is merged or closed, so post nothing, and tell the user."]);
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
