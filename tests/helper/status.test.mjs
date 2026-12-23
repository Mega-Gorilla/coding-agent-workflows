import assert from "node:assert/strict";
import { test } from "node:test";
import { requestId, requestIdLine, parseRequest } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { computeIssueStatus, computeStatus, readRecords } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import {
  BASE2,
  HEAD,
  MERGE_BASE,
  NEWER,
  OLD,
  REQ,
  WF,
  WF2,
  cleanup,
  consistency,
  followup,
  review,
  revisionRequest,
  snapshot,
  userRequest,
  userResult,
} from "./fixtures.mjs";

const state = (comments, overrides, options) => computeStatus(snapshot(comments, overrides), options);
const docs = { files: { paths: ["docs/guide.md", "README.md"], complete: true } };

test("a pull request with no record waits for review", () => {
  const result = state([]);
  assert.equal(result.state, "waiting_review");
  assert.equal(result.next, "review");
  assert.equal(result.target.head_sha, HEAD);
});

test("an approval of an older head is not an approval of the current head", () => {
  const result = state([review("approved", "none", { head_sha: OLD })]);
  assert.equal(result.state, "waiting_review");
  assert.deepEqual(result.state_reasons, ["head_changed_after_approval"]);
  assert.equal(result.review.for_current_head, false);
});

test("an approval counts only for the merge base its answer names", () => {
  const settled = [review("approved"), cleanup("clean"), consistency("approved")];
  const ready = state(settled);
  assert.deepEqual([ready.state, ready.target.merge_base_sha, ready.review.merge_base_sha], ["ready", MERGE_BASE, MERGE_BASE]);
  // The base branch moved on, and the merge base is the same: the approval
  // stands, and only the consistency check is done again.
  const advanced = state(settled, { base_sha: BASE2 });
  assert.deepEqual([advanced.state, advanced.state_reasons], ["waiting_consistency", ["base_advanced"]]);
  // The merge base changed: the same head has another diff.
  const changed = state(settled, { merge_base_sha: OLD });
  assert.deepEqual([changed.state, changed.state_reasons, changed.next], ["waiting_review", ["merge_base_changed"], "review"]);
  assert.deepEqual([changed.review.for_current_head, changed.review.merge_base_sha, changed.target.merge_base_sha], [true, MERGE_BASE, OLD]);
  assert.deepEqual([changed.request.code.workflow_id, changed.request.consistency], ["new", null]);
  // Unknown while the tip of the base branch is.
  const unknown = state(settled, { base_sha: null, merge_base_sha: null });
  assert.deepEqual([unknown.state, unknown.state_reasons], ["waiting_review", ["merge_base_unknown"]]);
  // A line that is missing, ends at another head, sits in an example or a
  // comment, or comes twice names nothing.
  const line = `- PR 全体の差分: ${MERGE_BASE}..${HEAD}`;
  const record = review("approved", "none", {}, { mergeBase: null });
  for (const body of [
    record,
    `### 確認した範囲\n\n- PR 全体の差分: ${MERGE_BASE}..${OLD}\n\n${record}`,
    `### 確認した範囲\n\n\`\`\`text\n${line}\n\`\`\`\n\n${record}`,
    `### 確認した範囲\n\n<!-- ${line} -->\n\n${record}`,
    `### 確認した範囲\n\n${line}\n${line}\n\n${record}`,
    `### 検証\n\n${line}\n\n${record}`,
  ]) {
    const result = state([body, cleanup("clean")]);
    assert.deepEqual([result.state, result.state_reasons, result.review.merge_base_sha], ["waiting_review", ["review_scope_unknown"], null], body);
  }
  // A new head and a changed merge base together: the merge base comes
  // first, so that a cleanup pushed meanwhile is not all that gets reviewed.
  const cleaned = [review("approved", "none", { head_sha: OLD }), cleanup("cleaned", { before_head_sha: OLD, after_head_sha: HEAD })];
  assert.deepEqual(state(cleaned).state_reasons, ["head_changed_after_approval"]);
  assert.deepEqual(state(cleaned, { merge_base_sha: NEWER }).state_reasons, ["merge_base_changed"]);
  assert.deepEqual(state([review("approved", "none", { head_sha: OLD }, { mergeBase: null }), cleanup("cleaned", { before_head_sha: OLD, after_head_sha: HEAD })]).state_reasons, ["review_scope_unknown"]);
  // A review that asks for changes keeps its findings, whatever the merge base.
  const open = state([review("changes_requested", "F1=open")], { merge_base_sha: OLD });
  assert.deepEqual([open.state, open.state_reasons], ["waiting_fix", ["findings_open"]]);
});

test("the identifier of a code review posted by the helper is computed with the merge base its answer names", () => {
  const fields = { repository: "example/project", number: 7, kind: "code", head_sha: HEAD, base_sha: null, workflow_id: "new", responds_to: "none", outside_decision: "none" };
  const posted = (id, mergeBase = MERGE_BASE) => `${review("approved", "none", {}, { mergeBase })}\n\nReviewer: Codex (model unknown)\n\n${requestIdLine(id)}\n`;
  const id = requestId({ ...fields, merge_base_sha: MERGE_BASE });
  const used = state([posted(id)]);
  assert.deepEqual([used.state, used.review.latest.request_id], ["approved_waiting_cleanup", id]);
  // An answer whose line names another merge base than its request did is
  // not used. (The helper does not post one.)
  const other = state([posted(requestId({ ...fields, merge_base_sha: OLD }))]);
  assert.deepEqual([other.review.latest, other.diagnostics.map((entry) => entry.problem)], [null, ["outdated_request"]]);
  // Answers to requests from before the merge base was part of one are read
  // as they were, and their approval does not count without the line.
  const older = state([posted(requestId(fields), null)]);
  assert.deepEqual([older.state, older.state_reasons, older.diagnostics], ["waiting_review", ["review_scope_unknown"], []]);
});

test("records from an edited comment, an author without push, a bot, or an unverified author are not used", () => {
  for (const override of [
    { edited: true },
    { edited: null },
    { author: "outsider" },
    { author: "stranger" },
    { author: "helper[bot]", author_type: "Bot" },
    { author: null },
  ]) {
    const result = state([{ body: review("approved"), ...override }]);
    assert.equal(result.state, "waiting_review", JSON.stringify(override));
    assert.equal(result.events[0].trusted, false);
    assert.equal(result.events[0].used, false);
    assert.equal(result.diagnostics[0].problem, "untrusted_record");
  }
});

test("a later untrusted approval does not replace a trusted request for changes", () => {
  const result = state([review("changes_requested", "F1=open"), { body: review("approved"), author: "outsider" }]);
  assert.equal(result.state, "waiting_fix");
  assert.equal(result.review.latest.decision, "changes_requested");
});

test("open findings wait for a fix, and a follow-up record returns the turn to the reviewer", () => {
  const waiting = state([review("changes_requested", "F1=open,F2=open")]);
  assert.equal(waiting.state, "waiting_fix");
  assert.equal(waiting.next, "followup");
  const answered = state([review("changes_requested", "F1=open,F2=open", { head_sha: OLD }), followup("partially_applied", "F1=applied,F2=not_applied")]);
  assert.equal(answered.state, "waiting_review");
  assert.deepEqual(answered.review.findings.map((f) => [f.id, f.followup]), [["F1", "applied"], ["F2", "not_applied"]]);
});

test("a follow-up of another workflow does not answer the review", () => {
  const result = state([review("changes_requested", "F1=open"), followup("applied", "F1=applied", { workflow_id: WF2 })]);
  assert.equal(result.state, "stopped");
  assert.deepEqual(result.state_reasons, ["ambiguous_workflow"]);
});

test("a question waits for an answer, and a trusted reply returns the turn to the reviewer", () => {
  const asked = state([review("commented")]);
  assert.equal(asked.state, "waiting_fix");
  assert.equal(asked.next, "answer");
  assert.equal(state([review("commented"), "The answer is yes."]).state, "waiting_review");
  assert.equal(state([review("commented"), { body: "Yes.", author: "outsider" }]).state, "waiting_fix");
});

test("an approved code change waits for cleanup", () => {
  const result = state([review("approved")]);
  assert.equal(result.state, "approved_waiting_cleanup");
  assert.equal(result.next, "cleanup");
  assert.equal(result.cleanup.reason, "no_record");
});

test("a documentation-only change skips cleanup", () => {
  const result = state([review("approved")], docs);
  assert.equal(result.state, "waiting_consistency");
  assert.equal(result.cleanup.exempt, "docs_only");
  assert.equal(result.ready_if_consistency_is_skipped, true);
});

test("a file list that may be incomplete is not treated as documentation only", () => {
  const result = state([review("approved")], { files: { paths: ["README.md"], complete: false } });
  assert.equal(result.state, "approved_waiting_cleanup");
  assert.equal(result.cleanup.exempt, null);
});

test("an incomplete list of posts stops the flow, whatever the visible records say", () => {
  const comments = [review("approved"), cleanup("clean"), consistency("approved")];
  assert.equal(state(comments).state, "ready");
  const result = state(comments, { events_truncated: true });
  assert.equal(result.state, "stopped");
  assert.deepEqual(result.state_reasons, ["events_incomplete"]);
  assert.equal(result.next, "user");
});

test("a review of an older head does not send the work back to that head", () => {
  const findings = state([review("changes_requested", "F1=open", { head_sha: OLD })]);
  assert.equal(findings.state, "waiting_review");
  assert.deepEqual(findings.state_reasons, ["head_changed_without_followup"]);
  assert.equal(findings.review.for_current_head, false);
  const question = state([review("commented", "none", { head_sha: OLD })]);
  assert.equal(question.state, "waiting_review");
  assert.deepEqual(question.state_reasons, ["head_changed_without_followup"]);
});

test("a follow-up about another head does not answer the review and cannot stop the flow", () => {
  const other = followup("blocked", "F1=blocked", { reviewed_head_sha: OLD });
  const result = state([review("changes_requested", "F1=open"), other]);
  assert.equal(result.state, "waiting_fix");
  assert.equal(result.followup.latest, null);
  assert.equal(result.review.findings[0].followup, null);
  assert.deepEqual(result.diagnostics.map((item) => item.problem), ["followup_for_another_head"]);
});

test("a follow-up whose result is no longer the head leaves the new head waiting for review", () => {
  const base = [review("changes_requested", "F1=open", { head_sha: OLD })];
  const moved = state([...base, followup("applied", "F1=applied", { result_head_sha: NEWER })]);
  assert.equal(moved.state, "waiting_review");
  assert.deepEqual(moved.state_reasons, ["head_changed_after_followup"]);
  assert.equal(moved.followup.for_current_head, false);
  const blocked = state([...base, followup("blocked", "F1=blocked", { result_head_sha: NEWER })]);
  assert.equal(blocked.state, "waiting_review");
});

test("a workflow that started after an approval and has no review yet is not overtaken by that approval", () => {
  const done = [review("approved"), cleanup("clean"), consistency("approved")];
  assert.equal(state(done).state, "ready");
  const feedback = "One more thing: the retry limit looks wrong.";
  const answer = followup("already_resolved", "none", { workflow_id: WF2, origin_event_id: "issue_comment:103", reviewed_head_sha: HEAD });
  const pending = state([...done, feedback, answer]);
  assert.equal(pending.state, "waiting_review");
  assert.deepEqual(pending.state_reasons, ["followup_awaiting_review"]);
  assert.equal(pending.review.workflow_id, WF2);
  assert.equal(pending.review.latest, null);
  const reviewed = state([...done, feedback, answer, review("approved", "none", { workflow_id: WF2, origin_event_id: "issue_comment:103" })]);
  assert.equal(reviewed.state, "ready");
  const refused = state([...done, feedback, answer, review("changes_requested", "F1=open", { workflow_id: WF2, origin_event_id: "issue_comment:103" })]);
  assert.equal(refused.state, "waiting_fix");
});

test("a clean cleanup keeps the approval", () => {
  assert.equal(state([review("approved"), cleanup("clean")]).state, "waiting_consistency");
});

test("a cleanup that pushed needs an approval of the new head", () => {
  const cleaned = cleanup("cleaned", { before_head_sha: OLD, after_head_sha: HEAD, cleanup_items: "C1=cleaned" });
  const before = state([review("approved", "none", { head_sha: OLD }), cleaned]);
  assert.equal(before.state, "waiting_review");
  const afterReview = state([review("approved", "none", { head_sha: OLD }), cleaned, review("approved", "none", { workflow_id: WF2 })]);
  assert.equal(afterReview.state, "waiting_consistency");
});

test("cleanup is not repeated after a fix that follows the cleanup review", () => {
  const cleaned = cleanup("cleaned", { before_head_sha: OLD, after_head_sha: NEWER, cleanup_items: "C1=cleaned" });
  const comments = [review("approved", "none", { head_sha: OLD }), cleaned, review("approved", "none", { workflow_id: WF2 })];
  const unchecked = state(comments);
  assert.deepEqual(unchecked.needs, { compare: [NEWER] });
  assert.equal(state(comments, {}, { ancestry: { [NEWER]: "ahead" } }).state, "waiting_consistency");
  for (const relation of ["diverged", "behind", "unknown"]) {
    assert.equal(state(comments, {}, { ancestry: { [NEWER]: relation } }).state, "approved_waiting_cleanup", relation);
  }
});

test("checking cleanup ancestry reuses the review scope and matched answers for this read only", () => {
  const id = requestId({ repository: "example/project", number: 7, kind: "code", head_sha: HEAD, base_sha: null,
    workflow_id: "new", responds_to: "none", outside_decision: "none", merge_base_sha: MERGE_BASE });
  const posted = `${review("approved")}\n${requestIdLine(id)}`;
  const cleaned = cleanup("clean", { before_head_sha: NEWER, after_head_sha: NEWER });
  const comments = [posted, cleaned, userRequest("waiting"), userRequest("waiting"), userResult("decision")];
  const data = snapshot(comments);
  let reads = 0;
  Object.defineProperty(data.events[0], "body", { get() { reads++; return posted; } });
  const before = computeStatus(data);
  const { questions } = readRecords(data);
  const after = computeStatus(data, { ancestry: { [NEWER]: "ahead" } });
  assert.equal(reads, 1);
  assert.equal(readRecords(data).questions, questions);
  assert.equal(after.user_requests, questions.states);
  assert.deepEqual([after.review.latest.request_id, after.review.merge_base_sha], [id, MERGE_BASE]);
  assert.deepEqual(after.diagnostics, [{ event: "issue_comment:103", problem: "repeated_user_request" }]);
  assert.deepEqual(after.diagnostics, before.diagnostics);
  assert.deepEqual([before.state, before.needs, after.state, after.needs],
    ["approved_waiting_cleanup", { compare: [NEWER] }, "waiting_consistency", undefined]);

  const fresh = snapshot(comments);
  fresh.events[0].edited = true;
  fresh.events[4].author = "outsider";
  const changed = computeStatus(fresh, { ancestry: { [NEWER]: "ahead" } });
  assert.notEqual(readRecords(fresh).questions, questions);
  assert.deepEqual([changed.review.latest, changed.user_requests[0].state], [null, "waiting"]);
});

test("Issue version and answer matching come from the same read", () => {
  const issue = (comments) => ({ ...snapshot(comments), issue: { title: "T", body: "B", state: "open" }, mentions: [] });
  const head_sha = computeIssueStatus(issue([])).target.issue_version;
  const fields = { head_sha, workflow_id: "none" };
  const data = issue([userRequest("waiting", fields), userResult("decision", fields)]);
  const first = computeIssueStatus(data);
  const { questions } = readRecords(data);
  const second = computeIssueStatus(data);
  assert.equal(readRecords(data).questions, questions);
  assert.notEqual(first.target.issue_version, head_sha);
  assert.equal(first.user_requests[0].for_current_version, true);
  assert.deepEqual(second, first);
});

test("a blocked cleanup stops the flow", () => {
  const result = state([review("approved"), cleanup("blocked", { cleanup_items: "C1=blocked" })]);
  assert.equal(result.state, "stopped");
  assert.deepEqual(result.state_reasons, ["cleanup_blocked"]);
  assert.equal(result.next, "user");
});

test("items left for a decision are listed", () => {
  const result = state([review("approved"), cleanup("needs_decision", { cleanup_items: "C1=cleaned,C2=needs_decision,C3=deferred" })]);
  assert.equal(result.state, "waiting_consistency");
  assert.deepEqual(result.cleanup.pending_items.map((item) => item.id), ["C2", "C3"]);
});

test("a cleanup that pushed and left items waits for the approval of the new head, and keeps the items", () => {
  const left = cleanup("needs_decision", { before_head_sha: OLD, after_head_sha: HEAD, cleanup_items: "C1=cleaned,C2=needs_decision" });
  const before = state([review("approved", "none", { head_sha: OLD }), left]);
  const after = state([review("approved", "none", { head_sha: OLD }), left, review("approved", "none", { workflow_id: WF2 })]);
  assert.deepEqual([before.state, after.state], ["waiting_review", "waiting_consistency"]);
  for (const result of [before, after]) {
    assert.deepEqual(result.cleanup.pending_items.map((item) => item.id), ["C2"]);
  }
});

test("a cleanup from before the user's revision request does not count", () => {
  const result = state([cleanup("clean"), revisionRequest({ head_sha: OLD }), review("approved")]);
  assert.equal(result.state, "approved_waiting_cleanup");
  assert.equal(result.cleanup.round_started_by, "issue_comment:101");
  assert.equal(state([revisionRequest({ head_sha: OLD }), review("approved"), cleanup("clean")]).state, "waiting_consistency");
});

test("a consistency check for this head and this base makes the pull request ready", () => {
  const result = state([review("approved"), cleanup("clean"), consistency("approved")]);
  assert.equal(result.state, "ready");
  assert.equal(result.next, "final_confirmation");
});

test("a consistency check is void after the base branch moves or the head changes", () => {
  const comments = [review("approved"), cleanup("clean"), consistency("approved")];
  const moved = state(comments, { base_sha: BASE2 });
  assert.equal(moved.state, "waiting_consistency");
  assert.deepEqual(moved.state_reasons, ["base_advanced"]);
  const unknown = state(comments, { base_sha: null });
  assert.deepEqual(unknown.state_reasons, ["base_unknown"]);
  const stale = state([review("approved"), cleanup("clean"), consistency("approved", { head_sha: OLD })]);
  assert.deepEqual(stale.state_reasons, ["head_changed"]);
});

test("consistency findings wait for a fix, and a decision for the user stops", () => {
  const findings = state([review("approved"), cleanup("clean"), consistency("changes_requested", { finding_statuses: "F1=open" })]);
  assert.equal(findings.state, "waiting_fix");
  const decision = state([review("approved"), cleanup("clean"), consistency("needs_user_decision")]);
  assert.equal(decision.state, "stopped");
  assert.deepEqual(decision.state_reasons, ["consistency_needs_user_decision"]);
});

test("an answer to consistency findings goes back to the project chat, and the dispute is counted", () => {
  const open = () => consistency("changes_requested", { finding_statuses: "F1=open,F2=open" });
  const refuse = () => followup("partially_applied", "F1=not_applied,F2=already_resolved", { reviewed_head_sha: HEAD });
  const start = [review("approved"), cleanup("clean"), open()];

  const found = state(start);
  assert.equal(found.next, "followup");
  assert.equal(found.consistency.followup, null);
  assert.deepEqual(found.consistency.findings.map((f) => [f.id, f.status, f.followup]), [["F1", "open", null], ["F2", "open", null]]);

  const answered = state([...start, refuse()]);
  assert.equal(answered.next, "consistency");
  assert.deepEqual(answered.state_reasons, ["consistency_answered"]);
  assert.equal(answered.ready_if_consistency_is_skipped, false);
  assert.deepEqual(answered.consistency.findings.map((f) => f.followup), ["not_applied", "already_resolved"]);

  const rounds = (comments) => Object.fromEntries(state(comments).consistency.findings.map((f) => [f.id, f.unchanged_dispute_rounds]));
  assert.deepEqual(rounds([...start, refuse()]), { F1: 0, F2: 0 });
  assert.deepEqual(rounds([...start, refuse(), open()]), { F1: 1, F2: 0 });
  const twice = [...start, refuse(), open(), refuse(), open()];
  assert.deepEqual(rounds(twice), { F1: 2, F2: 0 });
  assert.equal(state(twice).next, "followup");
  assert.equal(state([...twice, consistency("approved", { finding_statuses: "F1=resolved,F2=resolved" })]).state, "ready");
});

test("an approval does not hide findings that it passed over", () => {
  const raised = review("changes_requested", "F1=resolved,F2=open");
  const approved = (findings = "none", extra = {}) => review("approved", findings, extra);
  const answered = followup("not_applied", "F2=not_applied", { reviewed_head_sha: HEAD });
  const state = (comments, overrides) => {
    const result = computeStatus(snapshot(comments, overrides));
    return [result.state, result.state_reasons[0], result.next];
  };
  const open = ["waiting_fix", "passed_over_findings", "followup"];
  // Two sessions reviewed the same head side by side: the approval knows
  // nothing about F2. A comment between them does not show that it does.
  assert.deepEqual(state([raised, approved("F1=resolved")]), open);
  assert.deepEqual(state([raised, "ありがとうございます。", approved("F1=resolved")]), open);
  assert.deepEqual(computeStatus(snapshot([raised, approved("F1=resolved")])).review.passed_over, [{ id: "F2", event: "issue_comment:100", workflow_id: WF, head_sha: HEAD, followup: null }]);
  // Answered after the approval: a new decision has to look at it.
  const again = computeStatus(snapshot([raised, approved("F1=resolved"), answered]));
  assert.deepEqual([again.state, again.state_reasons, again.next], ["waiting_review", ["passed_over_findings_answered"], "review"]);
  // The next request carries the finding under an ID of its own.
  assert.deepEqual(again.request.code, { workflow_id: "new", previous_review: "issue_comment:101", carried: [{ event: "issue_comment:100", id: "F2", workflow_id: WF }] });
  assert.equal(again.review.passed_over[0].followup, "issue_comment:102");
  assert.equal(state([raised, approved("F1=resolved"), answered, approved("none", { workflow_id: WF2 })])[0], "approved_waiting_cleanup");
  // A follow-up of another workflow, or about another head, is no answer.
  assert.deepEqual(state([raised, approved("F1=resolved"), followup("applied", "F2=applied", { workflow_id: WF2, reviewed_head_sha: HEAD }), approved("F1=resolved")])[0], "waiting_review");
  assert.deepEqual(state([raised, approved("F1=resolved"), followup("applied", "F2=applied")]), open);
  // In the ordinary flow the approval names the finding, or comes after
  // the follow-up. The helper no longer posts an answer that leaves out a
  // finding still open in its workflow (open_finding_not_named), but such a
  // record, posted earlier or from outside, is read as before.
  for (const ordinary of [
    [raised, approved("F1=resolved,F2=resolved")],
    [raised, answered, approved("F1=resolved")],
    [review("changes_requested", "F2=open", { head_sha: OLD }), followup("applied", "F2=applied"), approved()],
  ]) {
    assert.equal(state(ordinary)[0], "approved_waiting_cleanup");
  }
});

test("a follow-up answers only the findings it names", () => {
  const raised = review("changes_requested", "F1=open,F2=open");
  const reply = (status, findings) => followup(status, findings, { reviewed_head_sha: HEAD });
  const first = reply("applied", "F1=applied");
  const approved = review("approved", "F1=resolved");
  const end = [cleanup("clean"), consistency("approved")];
  // F2 was neither answered nor named, so it is not settled, however many
  // decisions follow. A follow-up that calls it blocked is no answer, nor
  // is one that names no finding.
  for (const history of [
    [raised, first, approved],
    [raised, first, approved, approved],
    [raised, reply("blocked", "F1=applied,F2=blocked"), approved],
    [raised, reply("applied", "none"), approved],
  ]) {
    const result = state([...history, ...end]);
    assert.deepEqual([result.state, result.state_reasons], ["waiting_fix", ["passed_over_findings"]]);
    assert.deepEqual(result.review.passed_over.map((finding) => [finding.id, finding.followup]).at(-1), ["F2", null]);
  }
  // Once it is answered, a decision has to look at the answer.
  const second = reply("not_applied", "F2=not_applied");
  const answered = state([raised, first, approved, second, ...end]);
  assert.deepEqual([answered.state, answered.state_reasons], ["waiting_review", ["passed_over_findings_answered"]]);
  assert.deepEqual(answered.review.passed_over.map((finding) => [finding.id, finding.followup]), [["F2", "issue_comment:103"]]);
  assert.equal(state([raised, first, approved, second, review("approved", "none", { workflow_id: WF2 }), ...end]).state, "ready");
  assert.equal(state([raised, first, second, approved, ...end]).state, "ready");
  // The same for a consistency check.
  const before = [review("approved"), cleanup("clean")];
  const check = consistency("changes_requested", { finding_statuses: "F1=open,F2=open" });
  const passed = state([...before, check, first, consistency("approved", { finding_statuses: "F1=resolved" })]);
  assert.deepEqual([passed.state, passed.state_reasons], ["waiting_fix", ["passed_over_consistency_findings"]]);
  assert.deepEqual(passed.consistency.passed_over.map((finding) => [finding.id, finding.followup]), [["F2", null]]);
});

test("a finding that was passed over stays when the head moves", () => {
  const head = (sha) => ({ pr: { ...snapshot().pr, head_sha: sha } });
  const history = [review("changes_requested", "F1=open"), review("approved")];
  // A push is no answer, and neither is an approval of the new head that
  // says nothing about the finding.
  for (const more of [[], [review("approved", "none", { workflow_id: WF2, head_sha: NEWER })]]) {
    const result = state([...history, ...more], head(NEWER));
    assert.deepEqual([result.state, result.state_reasons], ["waiting_fix", ["passed_over_findings"]]);
    assert.deepEqual(result.review.passed_over, [{ id: "F1", event: "issue_comment:100", workflow_id: WF, head_sha: HEAD, followup: null }]);
  }
  // Fixed, pushed, and answered: the request for the new head still has
  // to carry the finding, and status still shows where it is.
  const answer = followup("applied", "F1=applied", { reviewed_head_sha: HEAD, result_head_sha: NEWER });
  const fixed = state([...history, answer], head(NEWER));
  assert.deepEqual([fixed.state, fixed.state_reasons], ["waiting_review", ["head_changed_after_approval"]]);
  assert.deepEqual(fixed.review.passed_over.map((finding) => [finding.id, finding.event, finding.followup]), [["F1", "issue_comment:100", "issue_comment:102"]]);
  const seen = state([...history, answer, review("approved", "none", { workflow_id: WF2, head_sha: NEWER })], head(NEWER));
  assert.deepEqual([seen.state, seen.review.passed_over], ["approved_waiting_cleanup", []]);
});

test("a late decision about the version before the fix settles nothing", () => {
  const LATER = "f".repeat(40);
  const at = (sha, extra = docs) => ({ ...extra, pr: { ...snapshot().pr, head_sha: sha } });
  const answer = followup("applied", "F1=applied", { reviewed_head_sha: HEAD, result_head_sha: NEWER });
  const left = (findings) => findings.map((finding) => [finding.id, finding.followup]);

  // A consistency check: the finding is fixed and pushed, and then an
  // approval of the old head arrives. The check of the new head still has to
  // carry the finding and cannot be skipped.
  const check = (decision, sha, findings = "none") => consistency(decision, { head_sha: sha, finding_statuses: findings });
  const fixed = review("approved", "none", { workflow_id: WF2, head_sha: NEWER });
  for (const raised of [[check("changes_requested", HEAD, "F1=open")], [check("changes_requested", HEAD, "F1=open"), check("approved", HEAD)]]) {
    const history = [review("approved"), ...raised, answer, fixed, check("approved", HEAD)];
    const due = state(history, at(NEWER));
    assert.deepEqual([due.state, due.state_reasons, due.ready_if_consistency_is_skipped], ["waiting_consistency", ["head_changed"], false]);
    assert.deepEqual(left(due.consistency.passed_over), [["F1", `issue_comment:${101 + raised.length}`]]);
    assert.equal(state([...history, check("approved", NEWER)], at(NEWER)).state, "ready");
  }

  // A code review: the same.
  const code = [review("changes_requested", "F1=open"), review("approved"), answer, review("approved", "none", { workflow_id: WF2 })];
  const waiting = state(code, at(NEWER));
  assert.deepEqual([waiting.state, waiting.state_reasons], ["waiting_review", ["head_changed_after_approval"]]);
  assert.deepEqual(left(waiting.review.passed_over), [["F1", "issue_comment:102"]]);
  // What settles it is a decision about the result of the answer, also when
  // the head moves on afterwards, or about the head that came after it.
  for (const sha of [NEWER, LATER]) {
    assert.deepEqual(state([...code, review("approved", "none", { workflow_id: WF2, head_sha: sha })], at(LATER)).review.passed_over, []);
  }
  // While the head is still the one the finding is about, an answer whose
  // result is another one does not count.
  const back = state(code, at(HEAD));
  assert.deepEqual([back.state, back.state_reasons, left(back.review.passed_over)], ["waiting_fix", ["passed_over_findings"], [["F1", null]]]);
});

test("a consistency approval does not hide findings that it passed over", () => {
  const before = [review("approved"), cleanup("clean")];
  const raised = consistency("changes_requested", { workflow_id: WF2, finding_statuses: "F1=open" });
  const answered = followup("not_applied", "F1=not_applied", { workflow_id: WF2, reviewed_head_sha: HEAD });
  const status = (comments, overrides) => computeStatus(snapshot([...before, ...comments], overrides));
  const hidden = status([raised, consistency("approved")]);
  assert.deepEqual([hidden.state, hidden.state_reasons, hidden.next], ["waiting_fix", ["passed_over_consistency_findings"], "followup"]);
  assert.deepEqual(hidden.consistency.passed_over, [{ id: "F1", event: "issue_comment:102", workflow_id: WF2, head_sha: HEAD, followup: null }]);
  // The next check carries it, with its workflow, also when this workflow
  // has an F1 of its own: the request has to give it another ID.
  const twice = status([raised, consistency("approved"), consistency("changes_requested", { finding_statuses: "F1=open" }), answered]);
  assert.deepEqual(twice.request.consistency, { workflow_id: WF, previous_review: "issue_comment:104", carried: [{ event: "issue_comment:102", id: "F1", workflow_id: WF2 }] });
  assert.deepEqual(twice.consistency.findings.map(({ id, status }) => [id, status]), [["F1", "open"]]);
  // An answer to a check does not ask for a code review, also in a
  // workflow of its own.
  const usual = status([raised, answered]);
  assert.deepEqual([usual.state, usual.state_reasons], ["waiting_consistency", ["consistency_answered"]]);
  assert.deepEqual(status([raised, followup("blocked", "F1=blocked", { workflow_id: WF2, reviewed_head_sha: HEAD })]).state_reasons, ["followup_blocked"]);
  const replied = status([raised, consistency("approved"), answered]);
  assert.deepEqual([replied.state, replied.state_reasons, replied.next], ["waiting_consistency", ["passed_over_findings_answered"], "consistency"]);
  assert.equal(replied.ready_if_consistency_is_skipped, false);
  assert.equal(status([raised, consistency("approved"), answered, consistency("approved")]).state, "ready");
  assert.equal(status([raised, answered, consistency("approved")]).state, "ready");
  // The base branch moved: the finding stays, whether or not a check was
  // made since. Once it is answered, the check is due again, has to carry
  // the finding, and cannot be skipped.
  const base = { base_sha: BASE2 };
  const there = consistency("approved", base);
  for (const comments of [[raised, consistency("approved")], [raised, consistency("approved"), there]]) {
    const moved = status(comments, base);
    assert.deepEqual([moved.state, moved.state_reasons], ["waiting_fix", ["passed_over_consistency_findings"]]);
  }
  const due = status([raised, consistency("approved"), answered], base);
  assert.deepEqual([due.state, due.state_reasons, due.ready_if_consistency_is_skipped], ["waiting_consistency", ["base_advanced"], false]);
  assert.deepEqual(due.consistency.passed_over.map((finding) => [finding.id, finding.event, finding.followup]), [["F1", "issue_comment:102", "issue_comment:104"]]);
  assert.equal(status([raised, consistency("approved"), answered, there], base).state, "ready");
});

test("only a follow-up to this consistency check on this head counts as its answer", () => {
  const start = [review("approved"), cleanup("clean"), consistency("changes_requested", { finding_statuses: "F1=open" })];
  const answer = (extra) => followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD, ...extra });
  for (const extra of [{ reviewed_head_sha: OLD }, { result_head_sha: NEWER }]) {
    assert.deepEqual(state([...start, answer(extra)]).state_reasons, ["consistency_findings"]);
  }
  const early = [review("approved"), answer(), cleanup("clean"), consistency("changes_requested", { finding_statuses: "F1=open" })];
  assert.deepEqual(state(early).state_reasons, ["consistency_findings"]);
  // The answer stays with the findings when its result is no longer the
  // head, because the next check needs it. It does not stop the flow then.
  const old = state([...start, followup("blocked", "F1=blocked", { reviewed_head_sha: HEAD, result_head_sha: NEWER })]);
  assert.deepEqual(old.state_reasons, ["consistency_findings"]);
  assert.deepEqual([old.consistency.findings[0].followup, old.consistency.followup.event, old.consistency.followup_for_current_head], ["blocked", "issue_comment:103", false]);
  // A blocked answer stops, as it does after a code review.
  assert.deepEqual(state([...start, followup("blocked", "F1=blocked", { reviewed_head_sha: HEAD })]).state_reasons, ["followup_blocked"]);
});

test("a check on record cannot be skipped when the base branch moves, whatever it decided", () => {
  const comments = [review("approved"), cleanup("clean"), consistency("changes_requested", { finding_statuses: "F1=open" })];
  const moved = state(comments, { base_sha: BASE2 });
  assert.deepEqual(moved.state_reasons, ["base_advanced"]);
  assert.equal(moved.ready_if_consistency_is_skipped, false);
  assert.deepEqual(moved.consistency.findings.map((f) => f.id), ["F1"]);
  // Another pull request was merged after an approving check: the check is
  // made again, also for a small change (acceptance test 47).
  const passed = state([review("approved"), cleanup("clean"), consistency("approved")], { base_sha: BASE2 });
  assert.deepEqual([passed.state, passed.state_reasons, passed.next], ["waiting_consistency", ["base_advanced"], "consistency"]);
  assert.equal(passed.ready_if_consistency_is_skipped, false);
  // Nor once the head moved after it: a check that was made stays wanted.
  const pushed = state([review("approved", "none", { head_sha: NEWER }), cleanup("clean", { before_head_sha: NEWER, after_head_sha: NEWER }), consistency("approved")], { pr: { ...snapshot().pr, head_sha: NEWER } });
  assert.deepEqual([pushed.state, pushed.state_reasons, pushed.ready_if_consistency_is_skipped], ["waiting_consistency", ["head_changed"], false]);
});

test("a revision request with nothing to push starts the review, the cleanup, and the check again", () => {
  const done = [review("approved"), cleanup("clean"), consistency("approved")];
  assert.equal(state(done).state, "ready");
  const asked = [...done, revisionRequest()];
  assert.deepEqual([state(asked).state, state(asked).state_reasons], ["waiting_fix", ["user_revision_requested"]]);
  // A code review of the same head can be asked for: a new workflow that
  // answers the request.
  assert.deepEqual([state(asked).request.code.workflow_id, state(asked).request.responds_to], ["new", "issue_comment:103"]);
  // A review of the same head, which the request carries, ends the wait.
  const reviewed = [...asked, review("approved", "none", { workflow_id: WF2 })];
  assert.deepEqual([state(reviewed).state, state(reviewed).state_reasons], ["approved_waiting_cleanup", ["no_record"]]);
  // The check before the request does not hold, though the pair is the same,
  // and a small change cannot skip it.
  const cleaned = [...reviewed, cleanup("clean")];
  const due = state(cleaned);
  assert.deepEqual([due.state, due.state_reasons, due.next, due.ready_if_consistency_is_skipped], ["waiting_consistency", ["user_revision_requested"], "consistency", false]);
  assert.equal(due.consistency.valid, false);
  assert.notEqual(due.request.consistency, null);
  assert.equal(state([...cleaned, consistency("approved", { workflow_id: WF2 })]).state, "ready");
});

test("a check that was done meanwhile withdraws the skip although both SHAs and the next step are the same", () => {
  const before = [review("approved"), cleanup("clean")];
  const meanwhile = [consistency("changes_requested", { finding_statuses: "F1=open" }), followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD })];
  const [first, second] = [state(before), state([...before, ...meanwhile])];
  assert.deepEqual([second.target.head_sha, second.target.base_sha], [first.target.head_sha, first.target.base_sha]);
  assert.deepEqual([first.next, second.next], ["consistency", "consistency"]);
  assert.deepEqual(second.later_feedback, []);
  assert.deepEqual([first.ready_if_consistency_is_skipped, second.ready_if_consistency_is_skipped], [true, false]);
});

test("what was ready is not ready once the head or the base branch moves", () => {
  const comments = [review("approved"), cleanup("clean"), consistency("approved")];
  assert.equal(state(comments).next, "final_confirmation");
  assert.equal(state(comments, { base_sha: BASE2 }).next, "consistency");
  assert.equal(state(comments, { pr: { ...snapshot().pr, head_sha: NEWER } }).next, "review");
});

test("a required user request stops until it is answered or withdrawn", () => {
  const base = [review("changes_requested", "F9=open")];
  const waiting = state([...base, userRequest("waiting", { items: "F9" })]);
  assert.equal(waiting.state, "stopped");
  assert.deepEqual(waiting.state_reasons, ["user_request_waiting"]);
  assert.equal(waiting.state_without_stop, "waiting_fix");
  assert.equal(waiting.review.latest.decision, "changes_requested");
  for (const result of ["answered", "withdrawn"]) {
    assert.equal(state([...base, userRequest("waiting"), userResult("decision", { state: result })]).state, "waiting_fix");
  }
});

test("a declined required request keeps the stop, also after the head moves", () => {
  const comments = [review("changes_requested", "F9=open"), userRequest("waiting", { head_sha: OLD }), userResult("decision", { state: "declined", head_sha: OLD })];
  const declined = state(comments);
  assert.equal(declined.state, "stopped");
  assert.deepEqual(declined.state_reasons, ["user_request_declined"]);
  assert.equal(state([...comments, userResult("decision", { head_sha: OLD })]).state, "waiting_fix");
});

test("a result that is about something else answers no request", () => {
  const asked = userRequest("waiting", { items: "F1,F2" });
  for (const other of [{ workflow_id: WF2 }, { workflow_id: "none" }, { items: "F1" }, { items: "none" }, { required: "no" }]) {
    for (const said of ["answered", "declined", "withdrawn"]) {
      const result = state([review("approved"), asked, userResult("decision", { state: said, items: "F1,F2", ...other })]);
      assert.deepEqual([result.state, result.state_reasons], ["stopped", ["user_request_waiting"]], JSON.stringify(other));
      assert.equal(result.user_requests[0].result_event, null);
      assert.deepEqual(result.diagnostics, [{ event: "issue_comment:102", problem: "user_request_result_mismatch" }]);
    }
  }
  // One that repeats what was asked counts, also after the head moved, and
  // a later one about something else does not take its place.
  const answer = userResult("decision", { items: "F2,F1", head_sha: NEWER });
  for (const more of [[], [userResult("decision", { state: "declined", workflow_id: WF2, items: "F1,F2" })]]) {
    const result = state([review("approved"), asked, answer, ...more]);
    assert.deepEqual([result.state, result.user_requests[0].state], ["approved_waiting_cleanup", "answered"]);
  }
});

test("an optional request, an untrusted result, and a result without a request do not change the stop", () => {
  const optional = state([review("approved"), userRequest("waiting", { required: "no" })]);
  assert.equal(optional.state, "approved_waiting_cleanup");
  assert.equal(optional.user_requests[0].blocking, false);
  const untrusted = state([userRequest("waiting"), { body: userResult("decision"), author: "outsider" }]);
  assert.equal(untrusted.state, "stopped");
  const orphan = state([userResult("decision")]);
  assert.equal(orphan.state, "waiting_review");
  // Before anything was reviewed there is no workflow to name.
  assert.deepEqual(computeStatus(snapshot([userRequest("waiting", { workflow_id: "none" })])).state_reasons, ["user_request_waiting"]);
  assert.equal(orphan.diagnostics[0].problem, "user_request_result_without_request");
  assert.equal(untrusted.user_requests[0].request_id, REQ);
});

test("a blocked review or follow-up stops", () => {
  assert.deepEqual(state([review("blocked")]).state_reasons, ["review_blocked"]);
  const blocked = state([review("changes_requested", "F1=open"), followup("blocked", "F1=blocked", { reviewed_head_sha: HEAD })]);
  assert.deepEqual(blocked.state_reasons, ["followup_blocked"]);
  const resumed = state([review("blocked"), review("changes_requested", "F1=open")]);
  assert.equal(resumed.state, "waiting_fix");
});

test("a formal review that requests changes on the approved head is not ignored", () => {
  const formal = {
    id: "pull_review:900",
    kind: "pull_review",
    rest_id: 900,
    node_id: "review900",
    author: "maintainer",
    author_type: "User",
    created_at: "2026-01-01T01:00:00Z",
    updated_at: null,
    edited: false,
    body: "Please change this.",
    review_state: "CHANGES_REQUESTED",
    commit_id: HEAD,
  };
  const base = snapshot([review("approved"), cleanup("clean")]);
  const result = computeStatus({ ...base, events: [...base.events, formal] });
  assert.equal(result.state, "waiting_fix");
  assert.deepEqual(result.state_reasons, ["formal_review_requests_changes"]);
  assert.deepEqual(result.later_feedback, ["pull_review:900"]);
  const old = computeStatus({ ...base, events: [...base.events, { ...formal, commit_id: OLD }] });
  assert.equal(old.state, "waiting_consistency");
  const approvedLater = { ...formal, id: "pull_review:901", rest_id: 901, created_at: "2026-01-01T02:00:00Z", review_state: "APPROVED" };
  const withdrawn = computeStatus({ ...base, events: [...base.events, formal, approvedLater] });
  assert.equal(withdrawn.state, "waiting_consistency");
  const outsider = computeStatus({ ...base, events: [...base.events, { ...formal, author: "outsider" }] });
  assert.equal(outsider.state, "waiting_consistency");
});

test("the user's revision request waits for the fix before anything else", () => {
  const result = state([review("approved"), cleanup("clean"), consistency("approved"), revisionRequest()]);
  assert.equal(result.state, "waiting_fix");
  assert.deepEqual(result.state_reasons, ["user_revision_requested"]);
  const pushed = state([review("approved", "none", { head_sha: OLD }), revisionRequest({ head_sha: OLD })]);
  assert.equal(pushed.state, "waiting_review");
  // One about an older head is not a reason to fix the approved one again.
  assert.equal(state([review("approved"), revisionRequest({ head_sha: OLD })]).state, "approved_waiting_cleanup");
});

test("a comment with two records, a malformed record, and an unknown record are reported and not used", () => {
  const result = state([`${review("approved")}\n\n${cleanup("clean")}`, review("approved", "none", { head_sha: "short" }), review("approved").replace(":v1", ":v9")]);
  assert.equal(result.state, "waiting_review");
  assert.deepEqual(result.diagnostics.map((item) => item.problem), ["multiple_records", "malformed_record", "unknown_record"]);
});

test("counts completed unchanged dispute rounds per finding", () => {
  const open = (extra) => review("changes_requested", "F1=open,F2=open", extra);
  const refuse = followup("not_applied", "F1=not_applied,F2=applied", { reviewed_head_sha: HEAD });
  const result = state([open(), refuse, open(), refuse, open()]);
  const rounds = Object.fromEntries(result.review.findings.map((f) => [f.id, f.unchanged_dispute_rounds]));
  assert.deepEqual(rounds, { F1: 2, F2: 0 });
});

test("counts the reviews in a row that asked for changes", () => {
  const no = (extra) => review("changes_requested", "F1=open", extra);
  const fix = followup("applied", "F1=applied", { reviewed_head_sha: HEAD });
  const count = (comments) => state(comments).review.changes_requested_in_a_row;
  assert.equal(count([]), 0);
  assert.equal(count([no()]), 1);
  assert.equal(count([no(), fix, no(), fix, no()]), 3);
  // Also over several workflows, and a question neither counts nor ends it.
  assert.equal(count([no(), no({ workflow_id: WF2 }), review("commented"), no()]), 3);
  // An approval, and a review that could not go on, start it again.
  assert.equal(count([no(), no(), review("approved")]), 0);
  assert.equal(count([no(), no(), review("approved"), no()]), 1);
  assert.equal(count([no(), review("blocked"), no()]), 1);
  // So does the user's answer to a required request, and nothing less.
  const said = (result, extra) => [no(), no(), no(), userRequest("waiting", extra), ...(result ? [userResult("decision", { state: result, ...extra })] : [])];
  for (const result of ["answered", "withdrawn"]) {
    assert.equal(count(said(result)), 0);
    assert.equal(count([...said(result), no()]), 1);
  }
  for (const other of [said(null), said("declined"), said("answered", { required: "no" })]) {
    assert.equal(count(other), 3);
  }
  // A post nobody can rely on changes nothing.
  assert.equal(count([no(), no(), { body: review("approved"), author: "outsider" }, no()]), 3);
});

test("a rework goes to the reviewer, then to the implementer, and back, before any approval counts", () => {
  // What the rules of a request ask for: the review that agrees keeps the
  // findings open, and the one that has seen the rework resolves them.
  const proposal = followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD });
  const carried = (head) => followup("applied", "F1=applied", { reviewed_head_sha: HEAD, result_head_sha: head });
  const moved = { pr: { ...snapshot().pr, head_sha: NEWER } };

  const no = review("changes_requested", "F1=open");
  const proposed = [no, no, no, proposal];
  assert.equal(state(proposed).next, "review");
  assert.equal(state(proposed).review.changes_requested_in_a_row, 3);
  const agreed = [...proposed, no];
  assert.equal(state(agreed).next, "followup");
  // Carried out on GitHub only, and with a push.
  assert.equal(state([...agreed, carried(HEAD)]).next, "review");
  assert.equal(state([...agreed, carried(NEWER)], moved).next, "review");
  assert.equal(state([...agreed, carried(HEAD), review("approved", "F1=resolved")]).next, "cleanup");
  // What stops the flow comes before an agreed rework.
  assert.equal(state([...agreed, userRequest("waiting")]).next, "user");
  assert.equal(state([...agreed, userRequest("waiting"), userResult("decision", { state: "declined" })]).next, "user");
  assert.equal(state([...agreed, userRequest("waiting"), userResult("decision")]).next, "followup");
  assert.equal(state(agreed, { events_truncated: true }).next, "user");
  assert.equal(state(agreed, { pr: { ...snapshot().pr, state: "closed" } }).next, "none");
  // The Skill acts on an agreement only while the review that gave it is the
  // newest one, and about the current head.
  const agreeing = `issue_comment:${100 + agreed.length - 1}`;
  const holds = (comments, overrides) => {
    const { review: { latest, for_current_head: current }, next } = state(comments, overrides);
    return [latest.event === agreeing && current, current, next];
  };
  assert.deepEqual(holds(agreed), [true, true, "followup"]);
  // Another push ends it, with and without a response.
  assert.deepEqual(holds(agreed, moved), [false, false, "review"]);
  assert.deepEqual(holds([...agreed, carried(NEWER)], moved), [false, false, "review"]);
  // A review of that push agrees to nothing by itself, though it is about the
  // current head. Nor does one more review of the same head.
  assert.deepEqual(holds([...agreed, review("changes_requested", "F1=open", { head_sha: NEWER })], moved), [false, true, "followup"]);
  assert.deepEqual(holds([...agreed, no]), [false, true, "followup"]);

  const check = consistency("changes_requested", { finding_statuses: "F1=open" });
  const asked = [review("approved"), cleanup("clean"), check, proposal];
  assert.equal(state(asked).next, "consistency");
  assert.equal(state([...asked, check]).next, "followup");
  assert.equal(state([...asked, check, userRequest("waiting")]).next, "user");
  // So it is with a check, which also ends with its base.
  const checked = `issue_comment:${100 + asked.length}`;
  const stands = (overrides, ...more) => {
    const { consistency: { record, valid }, next } = state([...asked, check, ...more], overrides);
    return [record.event === checked && valid, valid, next];
  };
  assert.deepEqual(stands(), [true, true, "followup"]);
  assert.deepEqual(stands({ base_sha: BASE2 }), [false, false, "consistency"]);
  assert.deepEqual(stands(moved), [false, false, "review"]);
  assert.deepEqual(stands({ base_sha: BASE2 }, consistency("changes_requested", { finding_statuses: "F1=open", base_sha: BASE2 })), [false, true, "followup"]);
  assert.equal(state([...asked, check, carried(HEAD)]).next, "consistency");
  assert.equal(state([...asked, check, carried(NEWER)], moved).next, "review");
  assert.equal(state([...asked, check, carried(HEAD), consistency("approved", { finding_statuses: "F1=resolved" })]).next, "final_confirmation");
});

test("counts the consistency checks in a row that asked for changes on their own", () => {
  const no = consistency("changes_requested", { finding_statuses: "F1=open" });
  const counts = (comments) => ((result) => [result.review.changes_requested_in_a_row, result.consistency.changes_requested_in_a_row])(state(comments));
  assert.deepEqual(counts([review("approved"), no, review("changes_requested", "F2=open"), review("approved"), no, no]), [0, 3]);
  assert.deepEqual(counts([no, no, consistency("needs_user_decision"), no]), [0, 1]);
  assert.deepEqual(counts([review("changes_requested", "F2=open"), no, no, userRequest("waiting"), userResult("decision"), no]), [0, 1]);
});

test("a merged or closed pull request needs nothing", () => {
  const merged = state([review("approved")], { pr: { ...snapshot().pr, state: "merged" } });
  assert.equal(merged.state, "merged");
  assert.equal(merged.next, "none");
  assert.equal(state([], { pr: { ...snapshot().pr, state: "closed" } }).state, "closed");
});

test("a fork or an author without push makes the pull request untrusted", () => {
  const fork = state([], { pr: { ...snapshot().pr, is_cross_repository: true, author: "outsider" } });
  assert.equal(fork.pr_trust.trusted, false);
  assert.deepEqual(fork.pr_trust.reasons, ["fork", "author_no_push_permission"]);
  assert.equal(state([]).pr_trust.trusted, true);
});

test("the line that names the agent changes nothing, nor did the one before it", () => {
  const signed = {
    reviewer: ["", "by.Spock", "Reviewer: Codex (model-x.1, reasoning effort: xhigh)", "Reviewer: Codex (model unknown)", "Reviewer: Claude (Model X 1)"],
    implementer: ["", "by.Scotty", "Implementer: Claude (Model X 1)", "Implementer: Codex (model unknown)", "Implementer: Claude (Model X 1)"],
  };
  const flows = [
    [["reviewer", review("changes_requested", "F1=open")]],
    [["reviewer", review("changes_requested", "F1=open", { head_sha: OLD })], ["implementer", followup("applied", "F1=applied")]],
    [["reviewer", review("commented")], ["implementer", "答えます。"]],
    [["reviewer", review("approved")], ["implementer", cleanup("clean")], ["reviewer", consistency("approved")]],
    [["reviewer", review("approved")], ["implementer", cleanup("clean")], ["reviewer", consistency("changes_requested", { finding_statuses: "F1=open" })]],
    [["reviewer", review("approved")], ["implementer", userRequest("waiting")]],
  ];
  const states = flows.map((flow) => {
    const [plain, ...others] = signed.reviewer.map((_, index) => state(flow.map(([role, body]) => `${body}\n\n${signed[role][index]}\n`)));
    for (const other of others) {
      assert.deepEqual(other, plain);
    }
    return plain.next;
  });
  assert.deepEqual(states, ["followup", "review", "review", "final_confirmation", "followup", "user"]);
});

test("the same records give the same answer, in any input order", () => {
  const comments = [review("changes_requested", "F1=open", { head_sha: OLD }), followup("applied", "F1=applied"), review("approved", "F1=resolved"), cleanup("clean"), consistency("approved")];
  const first = snapshot(comments);
  const shuffled = { ...first, events: [...first.events].reverse() };
  assert.deepEqual(computeStatus(shuffled), computeStatus(first));
  assert.equal(computeStatus(first).state, "ready");
  assert.equal(computeStatus(first).review.workflow_id, WF);
});

test("an answer of the helper after an approval that cannot be placed keeps the approval from counting, and its findings are carried", () => {
  // The helper posted it, but the request it answers is not the one the
  // records before it give: a post it was based on was edited or deleted.
  const unplaced = (body) => `${body}\n${requestIdLine("0".repeat(32))}\n`;
  const later = unplaced(review("changes_requested", "F1=open,F2=resolved", { workflow_id: WF2 }));
  const result = state([review("approved"), cleanup("clean"), later]);
  assert.deepEqual([result.state, result.state_reasons, result.next], ["waiting_review", ["later_answer_unverified"], "review"]);
  assert.equal(result.review.latest.event, "issue_comment:100");
  assert.deepEqual(result.review.unverified_answers, ["issue_comment:102"]);
  assert.equal(result.request.consistency, null);
  assert.deepEqual(result.request.code, { workflow_id: "new", previous_review: "issue_comment:102", carried: [{ event: "issue_comment:102", id: "F1", workflow_id: WF2 }] });
  assert.deepEqual(result.diagnostics.map((item) => item.problem), ["outdated_request"]);
  // In the workflow of the request, a finding keeps its ID.
  const same = state([review("changes_requested", "F1=open", { head_sha: OLD }), followup("applied", "F1=applied"), unplaced(review("changes_requested", "F1=resolved,F2=open"))]);
  assert.deepEqual([same.state, same.state_reasons, same.request.code.carried], ["waiting_review", ["followup_recorded"], [{ event: "issue_comment:102", id: "F2", workflow_id: WF }]]);
  // Before the approval, such an answer changes nothing: the approval came later.
  const earlier = state([unplaced(review("changes_requested", "F1=open", { workflow_id: WF2 })), review("approved"), cleanup("clean")]);
  assert.deepEqual([earlier.state, earlier.review.unverified_answers, earlier.request.code.carried], ["waiting_consistency", [], []]);
  // An answer that is used after it places the decision again.
  const placed = state([review("approved"), later, review("approved", "none", { workflow_id: "33333333-3333-4333-8333-333333333333" }), cleanup("clean")]);
  assert.deepEqual([placed.state, placed.review.unverified_answers], ["waiting_consistency", []]);
});

test("one finding that several answers left open is carried once, from the newest of them", () => {
  const unplaced = (body) => `${body}\n${requestIdLine("0".repeat(32))}\n`;
  const WF3 = "33333333-3333-4333-8333-333333333333";
  // Two answers of the same workflow that cannot be placed both leave F1
  // open; so does one of a third workflow, whose F1 is another finding.
  const comments = [
    review("approved"),
    cleanup("clean"),
    unplaced(review("changes_requested", "F1=open", { workflow_id: WF2 })),
    unplaced(review("changes_requested", "F1=open,F2=open", { workflow_id: WF2 })),
    unplaced(review("changes_requested", "F1=open", { workflow_id: WF3 })),
  ];
  const result = state(comments);
  assert.deepEqual(result.review.unverified_answers, ["issue_comment:102", "issue_comment:103", "issue_comment:104"]);
  assert.deepEqual(result.request.code.carried, [
    { event: "issue_comment:103", id: "F1", workflow_id: WF2 },
    { event: "issue_comment:103", id: "F2", workflow_id: WF2 },
    { event: "issue_comment:104", id: "F1", workflow_id: WF3 },
  ]);
  // A request written from it can be read.
  const header = `<!-- coding-agent-request:v1\nkind: code\nhead_sha: ${HEAD}\nmerge_base_sha: ${MERGE_BASE}\nprevious_review: ${result.request.code.previous_review}\nworkflow_id: new\nresponds_to: ${result.request.responds_to}\noutside_decision: ${result.request.outside_decision}\ncarried_findings: F1=issue_comment:103/F1,F2=issue_comment:103/F2,F3=issue_comment:104/F1\n-->\n\n本文\n`;
  assert.equal(parseRequest(header).carried.length, 3);
  // A finding passed over is carried from the newest post too.
  const passed = state([review("changes_requested", "F1=open", { workflow_id: WF2 }), review("approved", "none", { workflow_id: WF2 }), unplaced(review("changes_requested", "F1=open", { workflow_id: WF2 }))]);
  assert.deepEqual(passed.request.code.carried.filter(({ workflow_id, id }) => workflow_id === WF2 && id === "F1"), [{ event: "issue_comment:102", id: "F1", workflow_id: WF2 }]);
});

test("an answer that cannot be placed after an approval is told before a change of the merge base", () => {
  const unplaced = `${review("changes_requested", "F1=open", { workflow_id: WF2 })}\n${requestIdLine("0".repeat(32))}\n`;
  // The approval does not count at all, so that comes first.
  const result = state([review("approved"), cleanup("clean"), unplaced], { merge_base_sha: OLD });
  assert.deepEqual([result.state, result.state_reasons], ["waiting_review", ["later_answer_unverified"]]);
  assert.deepEqual(state([review("approved"), cleanup("clean")], { merge_base_sha: OLD }).state_reasons, ["merge_base_changed"]);
});

test("a consistency check after which an answer cannot be placed is not valid, and may not be skipped", () => {
  const unplaced = `${consistency("changes_requested", { finding_statuses: "F1=open" })}\n${requestIdLine("0".repeat(32))}\n`;
  const result = state([review("approved"), cleanup("clean"), consistency("approved"), unplaced]);
  assert.deepEqual([result.state, result.state_reasons, result.next, result.ready_if_consistency_is_skipped], ["waiting_consistency", ["later_answer_unverified"], "consistency", false]);
  assert.deepEqual([result.consistency.valid, result.consistency.unverified_answers], [false, ["issue_comment:103"]]);
  assert.deepEqual(result.request.consistency, { workflow_id: WF, previous_review: "issue_comment:103", carried: [{ event: "issue_comment:103", id: "F1", workflow_id: WF }] });
  // Without it, the check holds.
  assert.equal(state([review("approved"), cleanup("clean"), consistency("approved")]).state, "ready");
  // After a check that raised findings, those come first, and the answer is
  // still named: an agreement to a rework in that check does not hold.
  const raised = state([review("approved"), cleanup("clean"), consistency("changes_requested", { finding_statuses: "F1=open" }), unplaced]);
  assert.deepEqual([raised.state, raised.state_reasons, raised.consistency.valid, raised.consistency.unverified_answers], ["waiting_fix", ["consistency_findings"], true, ["issue_comment:103"]]);
});
