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
import { computeIssueStatus, computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { BASE, BASE2, HEAD, NEWER, WF2, cleanup, consistency, finalReport, marker, review, revisionRequest, snapshot, userRequest } from "./fixtures.mjs";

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
  has(line(steps, "6. "), ["while the dedicated session works or a review runs, post nothing", "ask first, in one question, for the change and for each write to an Issue that it needs", "Post the record once, with what the user answered, also when a consent was refused or left open", "Hold it back for no missing consent, and post no request of your own: the dedicated session posts the request for what is missing", "The record names the `head_sha` that the user saw, also when the HEAD moved since", "go on only when `final_reports.basis.revision_event` names your comment", "post again only when `status` names no request that it did not name before"]);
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
    "is what the record says, with the newest results of the requests for what it left open, and nothing more. When a decision or a consent is missing in both, post a required request for it, and stop before what depends on it. A result that `status` shows and that no message named yet is not taken up by this message: stay stopped, say which result waits for its message, and never post its request again.",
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
  const answersTo = (request) => result.events.filter((event) => event.trusted && event.records.length === 0 && at(event.id) > at(request.id) && closes(bodies[event.id]).includes(request.id));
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
  has(line(loop, "| Any, while a change that the user asked for"), ["A dedicated session does so only when it was told of each record that is open, by its own ID", "Otherwise it changes nothing, asks for no review, and ends its turn with the records that wait for a message"]);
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
                  const comments = [...first, ...material(report[size]), ...after(head_sha), ...(waits ? [userRequest("waiting")] : [])];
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
  assert.equal(count, 3 * 2 * 2 * 2 * 4 * 14 * 6 * 2);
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
  has(line(rule, "- `events` gives the order"), ["two posts of the same second", "an edited answer closes nothing"]);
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
  has(section(dedicated, "The final confirmation in the starting session"), ["- When `status` does not use a record any more that you posted, as when it was edited or deleted, send nothing for it: tell the user, ask whether the change still stands, and record it anew, as step 6 says, when it does."]);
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
  has(line(steps, "6. "), ["which names it, and each older one that is open"]);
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

test("after a merge that nobody followed up, a new run finds what is missing, and does it once the user says so", () => {
  const merged = state(shown, { ...pr({ state: "merged" }), base_sha: BASE2 });
  // `status` offers nothing more, and the material is out of date by then.
  assert.deepEqual([merged.state, merged.next, merged.final_reports.current, merged.final_reports.outdated], ["merged", "none", [], [MATERIAL]]);
  has(line(section(skill, "Loop"), "| `none` |"), ["When the pull request is merged, see first whether what follows the merge was done"]);
  // The merge record comes last, and says what became of the other two: that
  // is how a later run can tell, as `close` leaves nothing else on GitHub.
  const follows = line(section(skill, "Approval and the merge"), "- After the merge, do three things in this order, each once.");
  const order = ["Update the linked Issue as `pr-merge` says", "run `close` with it", "Last, post the merge record on the pull request"].map((part) => follows.indexOf(part));
  assert.ok(order[0] !== -1 && order[0] < order[1] && order[1] < order[2]);
  has(follows, ["post it also when one of them failed, and say so in it", "Right before each post, see on GitHub that it is not there yet."]);
  const [, record] = /```markdown\n(## マージの記録[\s\S]*?)\n```/.exec(confirm);
  has(line(record, "- Issue への報告: <"), ["投稿できなかった場合はその理由"]);
  has(line(record, "- プロジェクトのチャットへの報告: <close の結果。"), ["「送った」", "「登録がないので省いた」", "「送れなかった（理由）」", "「不明（送ったかどうかを確かめられない）」", "Codex が報告に取りかかった後の失敗", "届いた可能性があるので「不明」"]);
  const rule = between(skill, "**A run that ended after the merge.**", "### Changes the user asks for\n");
  has(rule, [
    "Merge nothing, and do only what is missing",
    "It is in `final_reports.current` or `final_reports.outdated`",
    "When none names both `target.head_sha` and `target.base_ref`, this flow did not bring the pull request to the merge: report the state, and stop.",
    "Say what is missing, show the candidates of step 1, if there are any, and ask which one was approved",
    "The merge record is a trusted comment that starts with the heading 「マージの記録」, and the report is a trusted comment on the Issue that tells what this pull request changed and that it is merged; both end with an `Implementer` line. A comment that only mentions the merge or the pull request is neither.",
    "When something cannot be read, post nothing",
    "What `close` did stands only in the merge record: one that says that the report was not sent leaves it missing.",
    "take `close` for not known",
    "ask the user once, and do nothing before the answer",
    "whether the session that merged is over",
    "may have been sent without a note of it, and would then be sent again, and that only that chat shows it",
    "When another session merged, or may have, and is not known to be over, or a program on this computer runs `bridge.mjs close` for this pull request, do nothing, and say so.",
    "read GitHub again right before each post: post only what is not there by then",
    "When the user wants no report sent twice, and cannot tell whether it was sent, leave `close` out.",
    "An approval of the merge in another conversation is no yes to this, and neither is one that you heard here before the merge.",
    "do what the user said yes to, each once, in the order above",
    "who approved it, and in which chat, cannot be seen here",
  ]);
  has(section(skill, "Authorization"), ["- after a merge whose follow-up a run did not finish, also one found from the Issue that is the target, once the user says in this conversation that you do the rest", "It never covers a merge."]);
  has(section(dedicated, "The final confirmation in the starting session"), ["When the first one had merged already, the new one does only what is missing of what follows the merge"]);
});

// The material for a merge that was made, as a later run finds it. `before` is
// where the base branch stood right before the merge. A list says that the
// user has to tell which one it was.
function mergedWith(result, bodies, before) {
  const { basis, current, outdated } = result.final_reports;
  const reports = [...current, ...outdated].sort().map((id) => ({ id, ...parseMarkers(bodies[id])[0].data }));
  const candidates = reports.filter((report) => report.head_sha === result.target.head_sha && report.base_ref === result.target.base_ref);
  const fits = candidates.filter((report) => Object.entries({ ...basis, base_sha: before }).every(([field, value]) => report[field] === value));
  return candidates.length === 0 ? "stop" : fits.length === 1 ? fits[0].id : candidates.map(({ id }) => id);
}

// What `status` says about Issue 45, with pull request 7 linked to it.
function ofIssue(prState, { scope = "partial", body_edited = false, state = "open", comments = [], truncated = false, author = "maintainer", second = null, whole = true } = {}) {
  const { events, permissions, edit_source } = snapshot(comments);
  const url = "https://github.com/example/project/pull/7";
  const pull = { url, state: prState, draft: false, head_ref: "feature", is_cross_repository: false, author, author_type: "User", body: marker("issue-link", { issue: 45, scope }), body_edited };
  return computeIssueStatus({ repository: "example/project", number: 45, issue: { url: "https://github.com/example/project/issues/45", state, state_reason: null, title: "t", body: "b" }, events, events_truncated: truncated, mentions: [{ number: 7, url, state: prState, pull }, ...(second === null ? [] : [{ number: 8, url: url.replace(/7$/, "8"), state: second, pull: { ...pull, url: url.replace(/7$/, "8"), state: second, body_edited: false } }])], mentions_truncated: !whole, permissions, edit_source });
}

test("a merge that was not followed up is found from its Issue as well, when that pull request can be trusted", () => {
  for (const [result, next] of [[ofIssue("merged"), "start"], [ofIssue("merged", { scope: "full" }), "start"], [ofIssue("merged", { scope: "full", state: "closed" }), "none"]]) {
    // Only the list of the merged ones leads there: `current` names none.
    assert.deepEqual([result.next, result.pull_requests.current, result.pull_requests.linked.map(({ number, state: is }) => [number, is])], [next, null, [[7, "merged"]]]);
  }
  // Nothing but the material sorts one out here. A record may name a step
  // that failed, so whether there is one decides nothing.
  const look = line(section(skill, "An Issue as the target"), "Look also, whatever `next` is, at what follows a merge.");
  has(look, ["For each merged pull request in `pull_requests.linked` whose `reasons` are empty, run `status`, and when it lists final confirmation material, or `diagnostics` names one that was only edited, do what A run that ended after the merge (under Finish) says", "Where that procedure stops, it stops for that pull request alone: say so, and go on with the Issue.", "That procedure alone tells whether something is left: a merge record does not, as it may name a step that failed.", "Ask for several in one question", "For a merged one that has `reasons`, do nothing of this from here", "That holds also when it gets one while the user answers, so look again right before you do what is left (step 4 there)."]);
  has(line(skill, "**A run that ended after the merge.**"), ["and one for its Issue finds it among the merged pull requests there"]);
  // One that cannot be trusted, or whose body was edited, stays in the list.
  // Its `reasons` tell it apart; what `status` says of it alone does not.
  const reasons = (extra) => ofIssue("merged", extra).pull_requests.linked[0].reasons;
  assert.deepEqual([reasons({}), reasons({ body_edited: true }), reasons({ body_edited: true, author: "outsider" })], [[], ["body_edited"], ["author_no_push_permission", "body_edited"]]);
  assert.equal(state(shown, pr({ state: "merged", body_edited: true })).pr_trust.trusted, true);
  // So a body that is edited while the user answers, as from `partial` to
  // `full`, shows only in a new `status` of the Issue.
  const [asked, answered] = [ofIssue("merged"), ofIssue("merged", { scope: "full", body_edited: true })].map((result) => result.pull_requests.linked.filter(({ state: is, reasons: found }) => is === "merged" && found.length === 0).map(({ number }) => number));
  assert.deepEqual([asked, answered], [[7], []]);
  has(line(skill, "4. Take steps 2 and 3 of Start first"), ["When you came here from an Issue, run the `status` of that Issue again as well, right before each post and before `close`: the pull request still has to be a merged one in its `pull_requests.linked`, with empty `reasons`.", "do nothing more from here, and say that `/dev-cycle` with its own number looks at it"]);
});

test("what is left after a merge is read at any time, and done only when a run may begin", () => {
  has(section(skill, "Where to run"), ["It only reads and asks: before anything is posted or run there, Start holds as for every run."]);
  const rule = between(skill, "**A run that ended after the merge.**", "### Changes the user asks for\n");
  const [ask, act] = [line(rule, "3. When nothing is missing"), line(rule, "4. ")];
  has(ask, ["do nothing before the answer"]);
  assert.ok(act.startsWith("4. Take steps 2 and 3 of Start first, `check`, `status`, and `project-chat`"));
  has(act, ["When they stop the run, do nothing of the rest: say what is left, why it waits, and what the user can do."]);
  // The start conditions have no exception, for a merged pull request either.
  const start = section(skill, "Start");
  has(line(start, "3. Run `status` and `project-chat`."), ["Do this at the start of every run", "so begin nothing, not even a fix, the cleanup, or a post."]);
  for (const text of [skill, dedicated]) {
    assert.doesNotMatch(text, /neither `check` nor `project-chat`|whose `next` is `none` needs none/);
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

test("a comment that was edited since is not taken for one that was never there", () => {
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
  const approval = section(skill, "Approval and the merge");
  has(line(approval, "1. Find the material for the merge that was made."), ["Material that was edited since stands in neither list: `diagnostics` names it as `untrusted_record`, with `edited` alone. Unless a line below its record retires it, it is a candidate too, and never the one by itself."]);
  has(line(approval, "2. Read on GitHub what is there"), ["One that does not count for the only reason that it was edited since is there all the same: never post it again by yourself, but show it to the user in step 3, and ask whether it still says what was done.", "or because no project chat was registered, is settled"]);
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
  has(look, ["again after the user's last word, right before each thing that you do here: the record of a change, the merge, and each message, also one that you send again", "Then run `status`. When its `next` is `none`, the pull request was merged or closed meanwhile", "ask for no approval, post no record, and send nothing", "for a merged one, go on with A run that ended after the merge, in the Skill"]);
  const change = line(steps, "6. ");
  const order = ["ask first, in one question", "Do step 2 after the last answer, right before you post", "Post the record once", "Then do step 2 once more. When the pull request is not open any more, send nothing", "go on only when `final_reports.basis.revision_event` names your comment", "Then send the message"].map((part) => change.indexOf(part));
  assert.ok(!order.includes(-1), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  has(line(steps, "5. "), ["Do steps 2 and 3 again"]);
  has(line(steps, "7. "), ["Do step 2, and send the same message"]);
  has(line(steps, "- When the message could not be sent"), ["do step 2, send that message again, and never post the record again"]);
  // The same in a run in one session, where the Skill alone counts.
  has(line(section(skill, "Changes the user asks for"), "1. Post a record"), ["After the last answer, and right before you post, run `status`: when its `next` is `none`, the pull request is merged or closed, so post nothing, and tell the user."]);
});

test("a merge that GitHub did not confirm to this session is not taken for its own", () => {
  // The same head, merged into the approved branch or into another one, onto
  // the approved base or onto another one: `status` says the same of all.
  const found = (base_ref, base_sha = BASE2) => state(shown, { ...pr({ state: "merged", base_ref }), base_sha });
  for (const result of [found("main"), found("main", BASE), found("release")]) {
    assert.deepEqual([result.state, result.next, result.target.head_sha], ["merged", "none", HEAD]);
  }
  // Only the search for the material tells them apart: the one of the merge,
  // the user's choice when it went onto another base, or none at all.
  assert.deepEqual([mergedWith(found("main"), texts(shown), BASE), mergedWith(found("main"), texts(shown), NEWER), mergedWith(found("release"), texts(shown), BASE)], [MATERIAL, [MATERIAL], "stop"]);
  const approval = section(skill, "Approval and the merge");
  const rule = between(approval, "- What follows the merge comes only after GitHub confirmed the very merge that you asked for.", "**A run that ended after the merge.**");
  has(rule, [
    "read the pull request on GitHub first, whatever the answer was, and never ask for a second merge by yourself",
    "Your request got a clear answer, and the merge went into the approved branch and onto the approved base",
    "when its answer never reached you or says that the pull request was merged already, or when the branch or the base is another one: do not take that merge for yours, also when it merged the approved SHA",
    "Post nothing and run no `close`, but go on with A run that ended after the merge (below)",
    "Its state cannot be read: stop, and say so.",
  ]);
  for (const text of [skill, dedicated]) {
    assert.doesNotMatch(text, /when the approved SHA is merged all the same, go on/);
  }
  has(line(skill, "**A run that ended after the merge.**"), ["A session whose own request for the merge got no clear answer comes here as well (above)."]);
  has(line(approval, "1. Find the material for the merge that was made."), ["The user approved nothing for that branch, also when you heard an approval for another one."]);
  has(line(approval, "3. When nothing is missing"), ["When it may have been this one, whose request got no clear answer, ask whether anyone else merged it, and is still at work on what follows.", "neither is one that you heard here before the merge"]);
  has(line(section(dedicated, "The final confirmation in the starting session"), "- When the merge fails for another reason, or its answer is not clear,"), ["do what the last point of Approval and the merge in the Skill says"]);
});

// What is left after a merge, from the newest merge record and from whether
// the report is on the Issue. The user's word ends each of the two.
function leftAfter({ record, report }) {
  const left = [];
  if (!report && record?.issue !== "省いた") left.push("report");
  if (record === undefined) return [...left, "close?", "record"];
  if (record.close === undefined) left.push("close?");
  if (record.close === "送れなかった") left.push("close");
  if (record.close === "不明") left.push("close?");
  return left;
}

test("a merge record says what is left, whether the pull request or its Issue is typed", () => {
  const cases = [
    ["no record, as after a run that was cut short", { report: true }, ["close?", "record"]],
    ["the report on the Issue failed", { record: { issue: "失敗", close: "送った" }, report: false }, ["report"]],
    ["close was not sent", { record: { close: "送れなかった" }, report: true }, ["close"]],
    ["nobody knows whether close was sent", { record: { close: "不明" }, report: true }, ["close?"]],
    ["everything is done", { record: { close: "送った" }, report: true }, []],
    ["no project chat is registered", { record: { close: "登録がないので省いた" }, report: true }, []],
    ["the user left both out", { record: { issue: "省いた", close: "ユーザーの判断で省いた" }, report: false }, []],
    ["an older version, which does not say it", { record: {}, report: true }, ["close?"]],
  ];
  for (const [what, given, left] of cases) {
    assert.deepEqual(leftAfter(given), left, what);
  }
  const rule = between(skill, "**A run that ended after the merge.**", "### Changes the user asks for\n");
  has(rule, [
    "one that has it may still name a step that failed or that is not known",
    "one that says that the report was not sent leaves it missing. Without a record, or with one that does not say it, as from an older version, take `close` for not known.",
    "What the newest record gives as left out by the user, or because no project chat was registered, is settled, and is not missing.",
    "with that answer, the merge record is what is left to post",
    "and what the user chose to leave out",
  ]);
  const [, record] = /```markdown\n(## マージの記録[\s\S]*?)\n```/.exec(confirm);
  has(line(record, "- Issue への報告: <"), ["「ユーザーの判断で省いた」"]);
  has(line(record, "- プロジェクトのチャットへの報告: <close の結果。"), ["「ユーザーの判断で省いた」"]);
});

test("a run after the merge finds the material for the merge that was made, and never takes the newest one for it", () => {
  const find = (comments, before = BASE, extra = {}) => mergedWith(state(comments, { ...pr({ state: "merged", ...extra }), base_sha: BASE2 }), texts(comments), before);
  assert.equal(find(shown), MATERIAL);
  // To another branch and back: the first material is in use again, and the
  // one for the other branch is newer.
  const roundTrip = [...shown, finalReport({ base_ref: "release" })];
  assert.deepEqual([state(roundTrip).final_reports.current, ready(state(roundTrip))], [[MATERIAL], true]);
  const merged = state(roundTrip, { ...pr({ state: "merged" }), base_sha: BASE2 });
  assert.deepEqual([merged.final_reports.current, merged.final_reports.outdated], [[], [MATERIAL, "issue_comment:104"]]);
  assert.equal(find(roundTrip), MATERIAL);
  assert.equal(find(roundTrip, BASE, { base_ref: "release" }), "issue_comment:104");
  // A change without a push: the same versions, and other records.
  const again = [...shown, revisionRequest(), reply(104), review("approved", "none", { workflow_id: WF2 }), cleanup("clean"), consistency("approved", { workflow_id: WF2 })];
  const second = finalReport({ review_event: "issue_comment:106", consistency_event: "issue_comment:108", revision_event: "issue_comment:104" });
  assert.equal(find([...again, second]), "issue_comment:109");
  // A skipped check: only the base tells the two apart.
  const small = [review("approved"), cleanup("clean"), finalReport({ consistency_event: "none" }), finalReport({ consistency_event: "none", base_sha: BASE2 })];
  assert.deepEqual([find(small, BASE), find(small, BASE2)], ["issue_comment:102", "issue_comment:103"]);
  // Not to be told: the user says which one. Posted twice, a base before the
  // merge that no material names, as after a rebase, and a later review.
  assert.deepEqual(find([...shown, finalReport()]), [MATERIAL, "issue_comment:104"]);
  assert.deepEqual(find(small, NEWER), ["issue_comment:102", "issue_comment:103"]);
  assert.deepEqual(find([...shown, review("approved", "none", { workflow_id: WF2 })]), [MATERIAL]);
  // None for this version and this branch: not brought to the merge by this flow.
  assert.deepEqual([find(settled), find(shown, BASE, { base_ref: "release" }), find(shown, BASE, { head_sha: NEWER })], ["stop", "stop", "stop"]);
  const rule = between(skill, "**A run that ended after the merge.**", "### Changes the user asks for\n");
  has(line(rule, "1. Find the material for the merge that was made."), [
    "the same as `final_reports.basis` in every field but `base_sha`",
    "where the base branch stood right before the merge: the first parent of the merge commit, also after a squash",
    "When exactly one fits, it is the one.",
    "are candidates, and the user says in step 3 which one was approved",
    "Never take one for being the newest: the pull request may have gone to another branch and back",
  ]);
  has(line(rule, "5. Post the merge record last here too"), ["When the user cannot tell either which of the candidates was approved, link each of them, and say so."]);
  has(confirm.slice(confirm.indexOf("\n## After the merge\n")), ["or each one that it may have been when nobody can tell", "Keep the heading as the first line and the `Implementer` line as the last: a later run knows the record by them."]);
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
