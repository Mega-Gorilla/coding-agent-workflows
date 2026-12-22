// The final confirmation material is a comment on the pull request that
// carries the record `coding-agent-final-report:v1`. `status` reads it, and
// it must change nothing that the reviews decide (Issue #62, stage 1).

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMarkers } from "../../skills/dev-cycle/scripts/lib/markers.mjs";
import { requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { computeIssueStatus, computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { BASE, BASE2, HEAD, MERGE_BASE, NEWER, OLD, WF2, cleanup, consistency, finalReport, marker, review, revisionRequest, snapshot } from "./fixtures.mjs";

const state = (comments, overrides) => computeStatus(snapshot(comments, overrides));
// A pull request that is ready: its comments are 100, 101, and 102, and the
// material posted next is 103.
const settled = [review("approved"), cleanup("clean"), consistency("approved")];
const MATERIAL = "issue_comment:103";
// Three backticks: the fence of a code block, and the mark of a code span.
const F = "\u0060".repeat(3);
const text = (record) => `${record}\n\n## 最終確認の資料\n\n> マージを承認する場合は、この資料を示してマージしてよいかを尋ねたチャットでお伝えください。別のチャットでの発言や、このコメントへの返信・リアクションは承認になりません。\n\n### 概要\n\nこの関数は、空の入力で落ちます。直しますか。\n\nImplementer: Claude (model unknown)\n`;
// Everything a review, a fix, or a merge is decided from.
const decided = ({ state: name, state_reasons, next, request, review: code, followup, cleanup: cleaned, consistency: check, user_requests, later_feedback, unexpected_decisions, ready_if_consistency_is_skipped }) =>
  ({ name, state_reasons, next, request, code, followup, cleaned, check, user_requests, later_feedback, unexpected_decisions, ready_if_consistency_is_skipped });

test("the record of the material names the versions and the records it was written from", () => {
  const [found, ...more] = parseMarkers(text(finalReport()));
  assert.deepEqual([found.type, found.valid, found.errors, more], ["final-report", true, [], []]);
  assert.deepEqual(found.data, { head_sha: HEAD, base_sha: BASE, base_ref: "main", review_event: "issue_comment:100", consistency_event: "issue_comment:102", revision_event: "none" });
  for (const fields of [{ consistency_event: "none" }, { revision_event: "issue_comment:9" }, { base_ref: "release/2.x" }, { base_ref: "feat/final-report-comment" }, { base_ref: "user@topic" }, { base_ref: "修正/資料" }, { base_ref: "@" }]) {
    assert.equal(parseMarkers(finalReport(fields))[0].valid, true, JSON.stringify(fields));
  }
  for (const fields of [
    { head_sha: "abc1234" },
    { base_sha: "none" },
    { base_ref: "" },
    { base_ref: "two words" },
    // What Git takes for the name of no branch (git check-ref-format --branch).
    { base_ref: "release:2" },
    { base_ref: "a..b" },
    { base_ref: "-main" },
    { base_ref: ".hidden" },
    { base_ref: "feature/.hidden" },
    { base_ref: "main.lock" },
    { base_ref: "feature/" },
    { base_ref: "/main" },
    { base_ref: "feature//x" },
    { base_ref: "main." },
    { base_ref: "main@{1}" },
    { base_ref: "main~1" },
    { base_ref: "main^" },
    { base_ref: "ma?n" },
    { base_ref: "ma*n" },
    { base_ref: "ma[in" },
    { base_ref: "ma\\in" },
    { base_ref: "HEAD" },
    { base_ref: "x".repeat(256) },
    // The material rests on a code review, always.
    { review_event: "none" },
    { review_event: "pull_review:5" },
    { review_event: "100" },
    { consistency_event: "skipped" },
    { revision_event: "" },
    { approved: "yes" },
  ]) {
    assert.equal(parseMarkers(finalReport(fields))[0].valid, false, JSON.stringify(fields));
  }
  const { review_event: _, ...partial } = parseMarkers(finalReport())[0].data;
  assert.equal(parseMarkers(marker("final-report", partial))[0].valid, false);
});

test("material that is posted changes nothing the reviews decide, and nothing a request responds to", () => {
  const before = state(settled);
  const after = state([...settled, text(finalReport())]);
  assert.deepEqual(decided(after), decided(before));
  assert.deepEqual([after.state, after.next, after.later_feedback, after.request.responds_to], ["ready", "final_confirmation", [], "issue_comment:101"]);
  assert.deepEqual(after.final_reports, { basis: { head_sha: HEAD, base_sha: BASE, base_ref: "main", review_event: "issue_comment:100", consistency_event: "issue_comment:102", revision_event: "none" }, current: [MATERIAL], outdated: [] });
  assert.deepEqual(after.events.at(-1), { id: MATERIAL, author: "maintainer", created_at: "2026-01-01T00:03:00Z", trusted: true, reasons: [], records: ["final-report"], used: true });
  assert.deepEqual(after.diagnostics, []);
  // At every other point of the flow as well: while findings are open, while
  // a fix waits for its review, and while a cleanup or a check is due.
  for (const history of [[], [review("changes_requested", "F1=open")], [review("approved")], [review("approved"), cleanup("clean")], [review("blocked")]]) {
    assert.deepEqual(decided(state([...history, text(finalReport())])), decided(state(history)), JSON.stringify(history.length));
  }
});

test("material posted while the reviewer waits for an answer is no answer to the question", () => {
  const asked = [review("commented")];
  const open = state([...asked, text(finalReport())]);
  assert.deepEqual([open.state, open.state_reasons, open.next], ["waiting_fix", ["question_open"], "answer"]);
  assert.deepEqual(decided(open), decided(state(asked)));
  // The same text without the record is read as the answer, which is what
  // happened before there was a record.
  const plain = state([...asked, text("")]);
  assert.deepEqual([plain.state, plain.state_reasons], ["waiting_review", ["answer_recorded"]]);
  // The answer that follows is still the post to respond to.
  const answered = state([...asked, text(finalReport()), "はい、空の入力も渡されます。"]);
  assert.deepEqual([answered.state_reasons, answered.request.responds_to, answered.later_feedback], [["answer_recorded"], "issue_comment:102", ["issue_comment:102"]]);
});

test("an answer of the helper to a request written before the material is still placed after it", () => {
  const fields = { repository: "example/project", number: 7, kind: "code", head_sha: HEAD, base_sha: null, merge_base_sha: MERGE_BASE, previous_review: "none", workflow_id: "new", outside_decision: "none" };
  const posted = (respondsTo) => `${review("approved")}\n\nReviewer: Codex (model unknown)\n\n${requestIdLine(requestId({ ...fields, responds_to: respondsTo }))}\n`;
  const used = state([text(finalReport()), posted("none")]);
  assert.deepEqual([used.state, used.review.latest.event, used.diagnostics], ["approved_waiting_cleanup", "issue_comment:101", []]);
  // An ordinary comment in that place overtakes the answer, as before.
  const overtaken = state(["先に、この点を見てください。", posted("none")]);
  assert.deepEqual([overtaken.review.latest, overtaken.diagnostics.map((entry) => entry.problem)], [null, ["outdated_request"]]);
});

test("a malformed record of the material hides nothing that the comment says", () => {
  const twice = `${finalReport()}\n\n${finalReport()}`;
  for (const [record, problem] of [
    [finalReport({ head_sha: "abc1234" }), "malformed_record"],
    [finalReport({ review_event: "none" }), "malformed_record"],
    // A branch of that name cannot be, so this is no record of any material.
    [finalReport({ base_ref: "release:2" }), "malformed_record"],
    [finalReport({ approved: "yes" }), "malformed_record"],
    [finalReport().replace("revision_event: none\n", ""), "malformed_record"],
    [finalReport().replace(":v1", ":v2"), "unknown_record"],
    [twice, "multiple_records"],
  ]) {
    // After an approval, the comment is among those the agent reads.
    const result = state([...settled, text(record)]);
    assert.deepEqual([result.later_feedback, result.request.responds_to, result.final_reports.current, result.final_reports.outdated], [[MATERIAL], MATERIAL, [], []], problem);
    assert.deepEqual(result.diagnostics.map((entry) => entry.problem), [problem]);
    assert.equal(result.events.at(-1).used, false);
    // And it is read as the answer to a question, as any comment is.
    const reply = state([review("commented"), text(record)]);
    assert.deepEqual([reply.state_reasons, reply.later_feedback], [["answer_recorded"], ["issue_comment:101"]], problem);
  }
  // A formal review that asks for changes is not hidden by a record either.
  const formal = { id: "pull_review:900", kind: "pull_review", rest_id: 900, node_id: "review900", author: "maintainer", author_type: "User", created_at: "2026-01-01T01:00:00Z", updated_at: null, edited: false, body: text(finalReport()), review_state: "CHANGES_REQUESTED", commit_id: HEAD };
  const base = snapshot(settled);
  const blocked = computeStatus({ ...base, events: [...base.events, formal] });
  assert.deepEqual([blocked.state_reasons, blocked.later_feedback, blocked.final_reports.current], [["formal_review_requests_changes"], ["pull_review:900"], []]);
});

test("a record of the material from someone who cannot be trusted makes no material", () => {
  const trusted = state([...settled, text(finalReport())]);
  for (const override of [{ author: "outsider" }, { author: "stranger" }, { author: "helper[bot]", author_type: "Bot" }, { author: null }]) {
    const result = state([...settled, { body: text(finalReport()), ...override }]);
    assert.deepEqual([result.final_reports.current, result.final_reports.outdated], [[], []], JSON.stringify(override));
    assert.deepEqual(decided(result), decided(state(settled)));
    assert.deepEqual([result.events.at(-1).trusted, result.events.at(-1).used], [false, false]);
    assert.deepEqual(result.diagnostics.map((entry) => [entry.problem, entry.record]), [["untrusted_record", "final-report"]]);
    assert.notDeepEqual(result.final_reports, trusted.final_reports);
  }
});

test("a record of the material next to a review or a consistency record is neither material nor an approval", () => {
  const withReview = state([`${review("approved")}\n\n${finalReport({ consistency_event: "none" })}`]);
  assert.deepEqual([withReview.state, withReview.state_reasons, withReview.review.latest], ["waiting_review", ["no_review_record"], null]);
  assert.deepEqual([withReview.final_reports.current, withReview.final_reports.outdated, withReview.later_feedback], [[], [], []]);
  assert.deepEqual(withReview.diagnostics.map((entry) => entry.problem), ["multiple_records"]);
  // The order of the two in the comment does not matter.
  assert.equal(state([`${finalReport({ consistency_event: "none" })}\n\n${review("approved")}`]).state, "waiting_review");
  const withCheck = state([review("approved"), cleanup("clean"), `${consistency("approved")}\n\n${finalReport()}`]);
  assert.deepEqual([withCheck.state, withCheck.consistency.record, withCheck.final_reports.current], ["waiting_consistency", null, []]);
  assert.deepEqual(withCheck.diagnostics.map((entry) => entry.problem), ["multiple_records"]);
  // Nor does it carry a request of the user for changes, or a cleanup.
  const withRequest = state([...settled, `${revisionRequest()}\n\n${finalReport()}`]);
  assert.deepEqual([withRequest.state, withRequest.final_reports.current], ["ready", []]);
  const withCleanup = state([review("approved"), `${cleanup("clean")}\n\n${finalReport({ consistency_event: "none" })}`]);
  assert.deepEqual([withCleanup.state, withCleanup.final_reports.current], ["approved_waiting_cleanup", []]);
});

test("a record of the material shown in a code block is an explanation, not material", () => {
  for (const fence of ["```", "~~~", "````"]) {
    const explained = `資料には、次の記録を付けます。\n\n${fence}html\n${finalReport()}\n${fence}\n\n形が違っていたら、教えてください。`;
    const result = state([...settled, explained]);
    assert.deepEqual([result.final_reports.current, result.final_reports.outdated], [[], []], fence);
    // It is an ordinary comment: the agent reads it, and a request responds to it.
    assert.deepEqual([result.later_feedback, result.request.responds_to, result.events.at(-1).records, result.diagnostics], [[MATERIAL], MATERIAL, [], []], fence);
  }
});

test("a record shown in a code block after a code span of three backticks is still an explanation", () => {
  // GitHub shows the first line as a paragraph with a code span, and the
  // record below it inside a code block.
  const span = `${F}html${F}`;
  for (const explained of [
    `記録は ${span} の中に書きます。\n\n${F}\n${finalReport()}\n${F}\n\nこれで合っていますか。`,
    `${span} のように囲みます。\n\n${F}html\n${finalReport()}\n${F}\n`,
    `  ${span}: 記録の例\n\n~~~\n${finalReport()}\n~~~\n`,
  ]) {
    assert.deepEqual(parseMarkers(explained), [], explained);
    const result = state([...settled, explained]);
    assert.deepEqual([result.final_reports.current, result.final_reports.outdated], [[], []]);
    assert.deepEqual([result.later_feedback, result.request.responds_to, result.diagnostics], [[MATERIAL], MATERIAL, []]);
    // A question that explains the record this way stays a question.
    const asked = state([review("commented"), explained]);
    assert.deepEqual([asked.state_reasons, asked.later_feedback], [["answer_recorded"], ["issue_comment:101"]]);
  }
  // A real opening keeps its info string, and a record after the block is
  // read. The record of the material is read there too, but it is malformed,
  // because it counts only as the first lines (the test after the next).
  const done = cleanup("clean");
  const after = (record) => `${F}html title\n<p>例</p>\n${F}\n\n${record}\n`;
  assert.deepEqual(parseMarkers(after(done)).map((found) => [found.type, found.valid]), [["cleanup", true]]);
  assert.deepEqual(parseMarkers(after(finalReport())).map((found) => [found.type, found.valid]), [["final-report", false]]);
  // A record between two code spans on lines of their own is outside every block.
  const between = (record) => `${span}\n\n${record}\n\n${span}\n`;
  assert.deepEqual(parseMarkers(between(done)).map((found) => [found.type, found.valid]), [["cleanup", true]]);
  assert.deepEqual(parseMarkers(between(finalReport())).map((found) => [found.type, found.valid]), [["final-report", false]]);
});

test("a record shown in a code block after one in a list item or a quote is still an explanation", () => {
  const shown = (fence) => [fence, finalReport(), fence, "", "この形式でよいですか。"];
  for (const lines of [
    // The block of the list item ends inside the item.
    ["- ~~~js", "  example()", "  ~~~", "", ...shown("~~~")],
    [`1. ${F}js`, "   example()", `   ${F}`, "", ...shown(F)],
    ["* ~~~", "  a", "", "  b", "  ~~~", "", ...shown("~~~")],
    // It ends where the item ends, when no line closes it.
    ["- ~~~js", "  example()", "", ...shown("~~~")],
    // The same in a quote, and in an item of an item.
    ["> ~~~", "> example()", "> ~~~", "", ...shown("~~~")],
    ["> ~~~", "> example()", "", ...shown("~~~")],
    ["- a", "  - ~~~", "    example()", "    ~~~", "", ...shown(F)],
    ["> - ~~~", ">   example()", ">   ~~~", "", ...shown("~~~")],
    // And when the block of the comment that shows the record is not closed.
    ["- ~~~js", "  example()", "  ~~~", "", "~~~", finalReport()],
  ]) {
    const explained = lines.join("\n");
    assert.deepEqual(parseMarkers(explained), [], explained);
    const result = state([...settled, explained]);
    assert.deepEqual([result.final_reports.current, result.final_reports.outdated], [[], []], explained);
    assert.deepEqual([result.later_feedback, result.request.responds_to, result.diagnostics], [[MATERIAL], MATERIAL, []], explained);
  }
  // A block on a later line of an item: its lines, and its closing line, are
  // indented by the width of the item, and the closing line by up to three
  // spaces more. The material that shows an example after it stays material,
  // whatever kind of record the example is.
  for (const shown of [finalReport(), consistency("approved"), review("approved")]) {
    for (const lines of [
      ["- 実行例", "", "  ~~~js", "  example()", "    ~~~", "", "~~~", shown, "~~~"],
      ["1. 実行例", `   ${F}js`, "   example()", `      ${F}`, "", F, shown, F],
      ["- a", "  - b", "", "    ~~~", "    example()", "       ~~~", "", "~~~", shown, "~~~"],
      ["> 実行例", "> ~~~", "> example()", ">    ~~~", "", "~~~", shown, "~~~"],
      ["> - 実行例", ">", ">   ~~~", ">   example()", ">     ~~~", "", "~~~", shown, "~~~"],
      // The item ends, and the block that was open in it.
      ["- 実行例", "", "  ~~~js", "  example()", "次の段落", "", "~~~", shown, "~~~"],
    ]) {
      const body = [finalReport(), "", "## 最終確認の資料", "", ...lines].join("\n");
      assert.deepEqual(parseMarkers(body).map((found) => [found.type, found.valid]), [["final-report", true]], body);
      const result = state([...settled, body]);
      assert.deepEqual([result.final_reports.current, result.final_reports.outdated, result.later_feedback, result.diagnostics], [[MATERIAL], [], [], []], body);
      assert.deepEqual(decided(result), decided(state(settled)), body);
    }
  }
  // A line that may or may not start an item starts none. A thematic break
  // is no item, so the block after it is one of the comment, with text at the
  // left margin, and the example after that block is still an example. A
  // number other than 1 in the middle of a paragraph is text.
  for (const before of [["- - -", ""], ["* * *", ""], [" -  -  -", ""], ["***", ""], ["2019 年のことです。", "2019. それは別の話です。", ""], ["> 引用", "> 2. 続き", ">"]]) {
    const inQuote = before[0].startsWith(">");
    const block = inQuote ? [">   ~~~text", "> OK", ">   ~~~", ""] : ["  ~~~text", "OK", "  ~~~", ""];
    for (const shown of [finalReport(), consistency("approved"), review("approved")]) {
      const body = [finalReport(), "", ...before, ...block, "~~~", shown, "~~~"].join("\n");
      assert.deepEqual(parseMarkers(body).map((found) => [found.type, found.valid]), [["final-report", true]], body);
      const result = state([...settled, body]);
      assert.deepEqual([result.final_reports.current, result.later_feedback, result.diagnostics], [[MATERIAL], [], []], body);
    }
    // A record outside every block after it is counted: the comment has two,
    // and is neither material nor a review.
    const real = [finalReport(), "", ...before, ...block, review("approved")].join("\n");
    assert.deepEqual(parseMarkers(real).map((found) => [found.type, found.valid]), [["final-report", true], ["review", true]], real);
    const mixed = state([...settled, real]);
    assert.deepEqual([mixed.final_reports.current, mixed.review.latest.event], [[], "issue_comment:100"], real);
    assert.deepEqual(mixed.diagnostics.map((entry) => entry.problem), ["multiple_records"], real);
  }
  // A numbered item does start after an empty line, and "1." anywhere.
  for (const lines of [["段落", "", "2. 項目", "", "   ~~~", "   example()", "      ~~~"], ["段落", "1. 項目", "", "   ~~~", "   example()", "      ~~~"]]) {
    const body = [finalReport(), "", ...lines, "", "~~~", finalReport(), "~~~"].join("\n");
    assert.deepEqual(parseMarkers(body).map((found) => [found.type, found.valid]), [["final-report", true]], body);
  }
  // A record after the list is outside every block, and is read.
  const after = ["- ~~~js", "  example()", "  ~~~", "", cleanup("clean")].join("\n");
  assert.deepEqual(parseMarkers(after).map((found) => found.type), ["cleanup"]);
});

test("the record of the material counts only as the first lines of its comment", () => {
  const figure = `${F}mermaid\nflowchart LR\n  A --> B\n${F}`;
  const misplaced = ["record must be the first lines of the comment"];
  // As the reference has it: the record first, the figures after it.
  const first = state([...settled, `${finalReport()}\n\n## 最終確認の資料\n\n${figure}\n\n~~~text\n結果\n~~~\n`]);
  assert.deepEqual([first.final_reports.current, first.later_feedback, first.diagnostics], [[MATERIAL], [], []]);
  // Anything before it, and it is no material: a question in plain words, a
  // title, a figure, a code span, and also an empty line, which is not taken
  // off to make a record of what follows. The comment is read as any other.
  for (const before of ["この判断を見直してもらえますか。\n\n", "## 最終確認の資料\n\n", `${figure}\n\n`, `行内の ${F}html${F} です。\n\n`, "> 引用\n\n", "\n", " \n"]) {
    const body = `${before}${finalReport()}\n\nこの形式でよいですか。\n`;
    const [found, ...more] = parseMarkers(body);
    assert.deepEqual([found.type, found.valid, found.errors, more], ["final-report", false, misplaced, []], before);
    const result = state([...settled, body]);
    assert.deepEqual([result.final_reports.current, result.final_reports.outdated, result.later_feedback, result.request.responds_to], [[], [], [MATERIAL], MATERIAL], before);
    assert.deepEqual(result.diagnostics.map((entry) => [entry.problem, entry.record, entry.detail]), [["malformed_record", "final-report", misplaced]], before);
    const asked = state([review("commented"), body]);
    assert.deepEqual([asked.state_reasons, asked.later_feedback], [["answer_recorded"], ["issue_comment:101"]], before);
  }
  // A record further down still counts as a record of the comment. With the
  // one at the top it makes two, and with a review it leaves the review
  // unused, in whichever order: a record below hides and approves nothing.
  const two = state([...settled, `${finalReport()}\n\n${finalReport({ base_ref: "release" })}\n`]);
  assert.deepEqual([two.final_reports.current, two.final_reports.outdated, two.later_feedback], [[], [], [MATERIAL]]);
  assert.deepEqual(two.diagnostics.map((entry) => entry.problem), ["multiple_records"]);
  const approval = state([`${review("approved")}\n\n${finalReport({ consistency_event: "none" })}`]);
  assert.deepEqual([approval.state, approval.review.latest, approval.final_reports.current], ["waiting_review", null, []]);
  assert.deepEqual(approval.diagnostics.map((entry) => entry.problem), ["multiple_records"]);
  // Other records are read where they have always stood: after the text.
  const answer = `## レビュー結果\n\n${figure}\n\n${cleanup("clean")}\n`;
  assert.deepEqual(parseMarkers(answer).map((found) => [found.type, found.valid]), [["cleanup", true]]);
});

test("material that was edited is not the material for the pair any more", () => {
  for (const edited of [true, null]) {
    const result = state([...settled, { body: text(finalReport()), edited }]);
    assert.deepEqual([result.final_reports.current, result.final_reports.outdated], [[], []], String(edited));
    assert.deepEqual(decided(result), decided(state(settled)));
    assert.deepEqual(result.diagnostics.map((entry) => [entry.problem, entry.record]), [["untrusted_record", "final-report"]]);
    // So new material is posted, and that is the one in use.
    const again = state([...settled, { body: text(finalReport()), edited }, text(finalReport())]);
    assert.deepEqual(again.final_reports.current, ["issue_comment:104"]);
  }
});

test("material posted before the connection was lost is found again, so that it is not posted twice", () => {
  // Nothing on this computer says that the post went through: GitHub does.
  assert.deepEqual(state(settled).final_reports.current, []);
  const posted = state([...settled, text(finalReport())]);
  assert.deepEqual(posted.final_reports.current, [MATERIAL]);
  // The same answer from the same records, however often it is asked.
  assert.deepEqual(state([...settled, text(finalReport())]).final_reports, posted.final_reports);
  // A second post of it shows as a second one, oldest first.
  assert.deepEqual(state([...settled, text(finalReport()), text(finalReport())]).final_reports.current, [MATERIAL, "issue_comment:104"]);
});

test("the connection is lost while the head moves: the material is found as out of date, and status says why not to post it again", () => {
  // The post went through, but its result never came back, and a push came
  // in at the same time. No material is current then, which alone would look
  // like a post that failed.
  const moved = state([...settled, text(finalReport())], { pr: { ...snapshot().pr, head_sha: NEWER } });
  assert.deepEqual([moved.final_reports.current, moved.final_reports.outdated], [[], [MATERIAL]]);
  // What the material names is no longer what material written now names:
  // that is what keeps the agent from posting the old material again.
  const written = parseMarkers(text(finalReport()))[0].data;
  assert.notDeepEqual(moved.final_reports.basis, written);
  assert.deepEqual([moved.final_reports.basis.head_sha, moved.next], [NEWER, "review"]);
  // The same holds when the post did not go through.
  const lost = state(settled, { pr: { ...snapshot().pr, head_sha: NEWER } });
  assert.deepEqual([lost.final_reports.current, lost.final_reports.outdated], [[], []]);
  assert.deepEqual(lost.final_reports.basis, moved.final_reports.basis);
  // Whatever branch the pull request goes into, material that copies the
  // values of `basis` is the material for them: "@" is a name Git takes.
  for (const base_ref of ["@", "release/2.x", "user@topic"]) {
    const into = { pr: { ...snapshot().pr, base_ref } };
    const { basis } = state(settled, into).final_reports;
    assert.equal(basis.base_ref, base_ref);
    const copied = state([...settled, text(marker("final-report", basis))], into);
    assert.deepEqual([copied.final_reports.current, copied.final_reports.outdated, copied.later_feedback, copied.diagnostics], [[MATERIAL], [], [], []], base_ref);
  }
  // Without a move, material written now names what the lost post named.
  assert.deepEqual(state([...settled, text(finalReport())]).final_reports.basis, written);
});

test("of several materials for the same pair and records the newest is in use, and a line below the record retires another", () => {
  // The same material twice, a corrected one, or one written after a check
  // failed: status cannot tell them apart, and lists them oldest first.
  const retired = (record) => text(record).replace(record, () => `${record}\n\n> この資料は使いません。いまの資料: https://example.test/pull/32#issuecomment-104（理由: 内容に誤りがあった）`);
  assert.ok(retired(finalReport()).startsWith(`${finalReport()}\n\n> この資料は使いません。`));
  const both = state([...settled, text(finalReport()), text(finalReport())]);
  assert.deepEqual([both.final_reports.current, both.final_reports.outdated], [[MATERIAL, "issue_comment:104"], []]);
  assert.deepEqual(decided(both), decided(state(settled)));
  // The line is an edit, and an edited comment is not used: one is left.
  const one = state([...settled, { body: retired(finalReport()), edited: true }, text(finalReport())]);
  assert.deepEqual([one.final_reports.current, one.final_reports.outdated], [["issue_comment:104"], []]);
  assert.deepEqual(one.diagnostics.map((entry) => [entry.event, entry.problem, entry.record]), [[MATERIAL, "untrusted_record", "final-report"]]);
  assert.deepEqual(decided(one), decided(state(settled)));
  // Three of them: all but the newest are retired.
  const three = state([...settled, { body: retired(finalReport()), edited: true }, { body: retired(finalReport()), edited: true }, text(finalReport())]);
  assert.deepEqual(three.final_reports.current, ["issue_comment:105"]);
  // The line without the edit being seen changes nothing: the record above it is read as before.
  assert.deepEqual(state([...settled, retired(finalReport())]).final_reports.current, [MATERIAL]);
});

test("material for a head, a base, or a base branch that changed while it was posted is out of date", () => {
  const comments = [...settled, text(finalReport())];
  const moved = [
    [{ pr: { ...snapshot().pr, head_sha: NEWER } }, "review", "head_sha", NEWER],
    [{ base_sha: BASE2 }, "consistency", "base_sha", BASE2],
    [{ pr: { ...snapshot().pr, base_ref: "release" } }, "final_confirmation", "base_ref", "release"],
  ];
  for (const [overrides, next, field, value] of moved) {
    const result = state(comments, overrides);
    assert.deepEqual([result.final_reports.current, result.final_reports.outdated, result.next], [[], [MATERIAL], next], field);
    assert.equal(result.final_reports.basis[field], value);
  }
  // While the tip of the base branch cannot be read, no material is current.
  const unknown = state(comments, { base_sha: null, merge_base_sha: null });
  assert.deepEqual([unknown.final_reports.basis.base_sha, unknown.final_reports.current, unknown.final_reports.outdated], [null, [], [MATERIAL]]);
  // Material for an earlier head stays listed when the new head has its own.
  const head = { pr: { ...snapshot().pr, head_sha: NEWER } };
  const round = [review("approved", "none", { workflow_id: WF2, head_sha: NEWER }), cleanup("clean", { before_head_sha: NEWER, after_head_sha: NEWER }), consistency("approved", { workflow_id: WF2, head_sha: NEWER })];
  const next = text(finalReport({ head_sha: NEWER, review_event: "issue_comment:104", consistency_event: "issue_comment:106" }));
  const renewed = state([...comments, ...round, next], head);
  assert.deepEqual([renewed.state, renewed.final_reports.current, renewed.final_reports.outdated], ["ready", ["issue_comment:107"], [MATERIAL]]);
});

test("the same pair gets new material once the records it is written from changed", () => {
  // The user asked for a change that needs no push: the pair stays, and the
  // review, the cleanup, and the check are made again.
  const asked = [...settled, text(finalReport()), revisionRequest()];
  const waiting = state(asked);
  assert.deepEqual([waiting.state_reasons, waiting.final_reports.current, waiting.final_reports.outdated], [["user_revision_requested"], [], [MATERIAL]]);
  const again = [...asked, review("approved", "none", { workflow_id: WF2 }), cleanup("clean"), consistency("approved", { workflow_id: WF2 })];
  const ready = state(again);
  assert.deepEqual([ready.state, ready.target.head_sha, ready.target.base_sha], ["ready", HEAD, BASE]);
  assert.deepEqual(ready.final_reports, { basis: { head_sha: HEAD, base_sha: BASE, base_ref: "main", review_event: "issue_comment:105", consistency_event: "issue_comment:107", revision_event: "issue_comment:104" }, current: [], outdated: [MATERIAL] });
  // The material written from them is another one than the first, and
  // sending the first once more does not stand in for it.
  const resent = state([...again, text(finalReport())]);
  assert.deepEqual([resent.final_reports.current, resent.final_reports.outdated], [[], [MATERIAL, "issue_comment:108"]]);
  const renewed = state([...again, text(finalReport(ready.final_reports.basis))]);
  assert.deepEqual([renewed.final_reports.current, renewed.final_reports.outdated, renewed.state], [["issue_comment:108"], [MATERIAL], "ready"]);
  // Each of the three records counts by itself.
  for (const field of ["review_event", "consistency_event", "revision_event"]) {
    const other = state([...again, text(finalReport({ ...ready.final_reports.basis, [field]: "issue_comment:99" }))]);
    assert.deepEqual(other.final_reports.current, [], field);
  }
});

test("material that was edited is still named, so that the next material can link it", () => {
  // Material 103, a change the user asked for, the reviews again, and material
  // 108, which was edited after it was posted. A new session finds 108 in
  // neither list: the diagnostics name it, with the edit as the only reason.
  const again = [...settled, text(finalReport()), revisionRequest(), review("approved", "none", { workflow_id: WF2 }), cleanup("clean"), consistency("approved", { workflow_id: WF2 })];
  const basis = state(again).final_reports.basis;
  const named = (result) => result.diagnostics.filter((entry) => entry.record === "final-report").map((entry) => [entry.event, entry.problem, entry.detail]);
  for (const [edited, reason] of [[true, "edited"], [null, "edit_status_unknown"]]) {
    const result = state([...again, { body: text(finalReport(basis)), edited }]);
    assert.deepEqual([result.final_reports.current, result.final_reports.outdated], [[], [MATERIAL]], reason);
    assert.deepEqual(named(result), [["issue_comment:108", "untrusted_record", [reason]]]);
    assert.equal(result.events.find((event) => event.id === "issue_comment:108").created_at > result.events.find((event) => event.id === MATERIAL).created_at, true);
    assert.deepEqual([result.state, result.next], ["ready", "final_confirmation"]);
  }
  // The material before can also be newer than the one in use: A was
  // replaced by B, the run ended before A was retired, and B was edited. A
  // is still current, and the one posted last is B, which the diagnostics
  // name. Whether B was edited, or that could not be read, is told apart.
  for (const [edited, reason] of [[true, "edited"], [null, "edit_status_unknown"]]) {
    const result = state([...settled, text(finalReport()), { body: text(finalReport()), edited }]);
    assert.deepEqual([result.final_reports.current, result.final_reports.outdated], [[MATERIAL], []], reason);
    assert.deepEqual(named(result), [["issue_comment:104", "untrusted_record", [reason]]]);
    const posted = (id) => result.events.find((event) => event.id === id).created_at;
    assert.equal(posted("issue_comment:104") > posted(MATERIAL), true);
  }
  // A record from someone who cannot push is named with that reason, also
  // when it was edited: it is no material, and nothing links it.
  for (const override of [{ author: "outsider" }, { author: "outsider", edited: true }, { author: "helper[bot]", author_type: "Bot", edited: true }]) {
    const [[event, problem, detail], ...more] = named(state([...again, { body: text(finalReport(basis)), ...override }]));
    assert.deepEqual([event, problem, more], ["issue_comment:108", "untrusted_record", []], JSON.stringify(override));
    assert.equal(detail.every((reason) => ["edited", "edit_status_unknown"].includes(reason)), false, JSON.stringify(override));
  }
});

test("material for a small change names that the consistency check was skipped", () => {
  const small = [review("approved"), cleanup("clean")];
  const skipped = state([...small, text(finalReport({ consistency_event: "none" }))]);
  assert.deepEqual([skipped.next, skipped.ready_if_consistency_is_skipped, skipped.final_reports.basis.consistency_event, skipped.final_reports.current], ["consistency", true, "none", ["issue_comment:102"]]);
  // A check that was made meanwhile is a record the material does not name.
  const checked = state([...small, text(finalReport({ consistency_event: "none" })), consistency("approved")]);
  assert.deepEqual([checked.final_reports.basis.consistency_event, checked.final_reports.current, checked.final_reports.outdated], ["issue_comment:103", [], ["issue_comment:102"]]);
  // Without a code review nothing can be current.
  const early = state([text(finalReport({ consistency_event: "none" }))]);
  assert.deepEqual([early.final_reports.basis.review_event, early.final_reports.current, early.final_reports.outdated], [null, [], ["issue_comment:100"]]);
});

test("the material is still listed once the pull request is merged, and means nothing on an Issue", () => {
  const merged = state([...settled, text(finalReport())], { pr: { ...snapshot().pr, state: "merged" } });
  assert.deepEqual([merged.state, merged.final_reports.current], ["merged", [MATERIAL]]);
  // The merge moved the base branch on: the material the user approved is
  // then listed as out of date, and stays on the pull request.
  const moved = state([...settled, text(finalReport())], { pr: { ...snapshot().pr, state: "merged" }, base_sha: OLD });
  assert.deepEqual([moved.final_reports.current, moved.final_reports.outdated], [[], [MATERIAL]]);
  const { events, permissions, edit_source } = snapshot([text(finalReport())]);
  const issue = computeIssueStatus({ repository: "example/project", number: 45, issue: { url: null, state: "open", state_reason: null, title: "t", body: "b" }, events, events_truncated: false, mentions: [], mentions_truncated: false, permissions, edit_source });
  assert.equal("final_reports" in issue, false);
  assert.deepEqual([issue.events[0].used, issue.diagnostics], [false, [{ event: "issue_comment:100", problem: "record_not_for_issue", record: "final-report" }]]);
});
