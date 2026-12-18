import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseMarkers } from "../../skills/dev-cycle/scripts/lib/markers.mjs";
import { mentionsRequestId, parseRequest, postedRequestId, requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { decideSearch, readSearchChoice } from "../../skills/dev-cycle/scripts/lib/search.mjs";
import { secretShapes } from "../../skills/dev-cycle/scripts/lib/secrets.mjs";
import { computeStatus, hasPostedCodeReview } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { UsageError } from "../../skills/dev-cycle/scripts/lib/target.mjs";
import { BASE, HEAD, MERGE_BASE, OLD, WF, WF2, cleanup, consistency, followup, review, snapshot } from "./fixtures.mjs";

const header = (fields) => `<!-- coding-agent-request:v1\n${Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join("\n")}\n-->\n\n本文\n`;
const code = { kind: "code", head_sha: HEAD, merge_base_sha: MERGE_BASE, previous_review: "none", workflow_id: "new", responds_to: "none", outside_decision: "none" };
const check = { kind: "consistency", head_sha: HEAD, base_sha: BASE, previous_review: "issue_comment:11", workflow_id: WF, responds_to: "issue_comment:12", outside_decision: "issue_comment:10" };

test("reads the header of a request file", () => {
  assert.deepEqual(parseRequest(header(code)), { ...code, base_sha: null, carried: [] });
  assert.deepEqual(parseRequest(header(check)), { ...check, merge_base_sha: null, carried: [] });
  assert.equal(parseRequest(header({ ...code, previous_review: "issue_comment:9" })).previous_review, "issue_comment:9");
  // Line endings and a byte order mark from a Windows editor do not matter.
  assert.deepEqual(parseRequest(`${String.fromCharCode(0xfeff)}${header(code).replace(/\n/g, "\r\n")}`), { ...code, base_sha: null, carried: [] });
  assert.deepEqual(parseRequest(`\n\n${header(code)}`), { ...code, base_sha: null, carried: [] });
});

test("reads the findings a request carries from other records", () => {
  const carried = (value) => parseRequest(header({ ...code, carried_findings: value })).carried;
  assert.deepEqual(carried("none"), []);
  assert.deepEqual(carried("F7=issue_comment:123/F2,F8=pull_review:9/F2"), [
    { id: "F7", event: "issue_comment:123", from: "F2" },
    { id: "F8", event: "pull_review:9", from: "F2" },
  ]);
  assert.deepEqual(parseRequest(header({ ...check, carried_findings: "F3=issue_comment:5/F3" })).carried, [{ id: "F3", event: "issue_comment:5", from: "F3" }]);
  for (const value of ["", "F7", "F7=issue_comment:123", "F7=123/F2", "F0=issue_comment:1/F2", "F7=issue_comment:1/F2,F7=issue_comment:1/F3", "F7=issue_comment:1/F2,F8=issue_comment:1/F2", "F7=issue_comment:1/F2, F8=issue_comment:1/F3"]) {
    assert.throws(() => parseRequest(header({ ...code, carried_findings: value })), UsageError, value);
  }
});

test("refuses a request file whose header is missing or wrong", () => {
  const bad = [
    ["no header", "本文だけ\n"],
    ["header not first", `前置き\n\n${header(code)}`],
    ["no text", header(code).replace("本文\n", "")],
    ["short sha", header({ ...code, head_sha: HEAD.slice(0, 12) })],
    ["unknown kind", header({ ...code, kind: "plan" })],
    ["unknown field", header({ ...code, note: "x" })],
    ["missing field", header({ kind: "code", head_sha: HEAD, workflow_id: "new", outside_decision: "none" })],
    ["no word on outside decisions", header(code).replace("\noutside_decision: none", "")],
    ["repeated field", header(code).replace("responds_to: none", "responds_to: none\nresponds_to: none")],
    ["base in a code request", header({ ...code, base_sha: BASE })],
    ["code without merge base", header({ ...code, merge_base_sha: undefined }).replace("merge_base_sha: undefined\n", "")],
    ["short merge base", header({ ...code, merge_base_sha: MERGE_BASE.slice(0, 12) })],
    ["merge base in a consistency request", header({ ...check, merge_base_sha: MERGE_BASE })],
    ["code without the previous review", header({ ...code, previous_review: undefined }).replace("previous_review: undefined\n", "")],
    ["bad id of the previous review", header({ ...code, previous_review: "12" })],
    ["consistency without the previous review", header({ ...check, previous_review: undefined }).replace("previous_review: undefined\n", "")],
    ["bad id of the previous check", header({ ...check, previous_review: "11" })],
    ["consistency without base", header({ ...check, base_sha: undefined }).replace("base_sha: undefined\n", "")],
    ["consistency starting a workflow", header({ ...check, workflow_id: "new" })],
    ["bad event id", header({ ...code, responds_to: "comment 12" })],
    ["bad id of an outside decision", header({ ...code, outside_decision: "yes" })],
    ["another version", header(code).replace(":v1", ":v2")],
  ];
  for (const [what, text] of bad) {
    assert.throws(() => parseRequest(text), UsageError, what);
  }
});

test("the same request always has the same identifier, and any difference changes it", () => {
  const base = { repository: "Example/Project", number: 7, ...code, base_sha: null };
  const id = requestId(base);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(requestId({ ...base, repository: "example/project" }), id);
  const others = [
    { number: 8 },
    { repository: "example/other" },
    { kind: "consistency" },
    { head_sha: OLD },
    { base_sha: BASE },
    { workflow_id: WF },
    { responds_to: "issue_comment:12" },
    { outside_decision: "issue_comment:12" },
    // The same head with another merge base has another diff.
    { merge_base_sha: OLD },
    // Another code review came in between: the base branch may have gone
    // back to this merge base meanwhile.
    { previous_review: "issue_comment:12" },
  ];
  assert.equal(new Set([id, ...others.map((change) => requestId({ ...base, ...change }))]).size, others.length + 1);
  // So for a consistency check: another check came in between, for another
  // tip of the base branch.
  const checkBase = { repository: "Example/Project", number: 7, ...check, merge_base_sha: null };
  assert.notEqual(requestId({ ...checkBase, previous_review: "issue_comment:13" }), requestId(checkBase));
  assert.notEqual(requestId({ ...checkBase, previous_review: "none" }), requestId(checkBase));
  // A request made before outside decisions were part of one has an
  // identifier of its own, the one that answers on GitHub carry.
  assert.equal(requestId({ repository: "example/project", number: 7, kind: "code", head_sha: HEAD, base_sha: null, workflow_id: "new", responds_to: "none" }), "d38910d6c78465006e5c877b2273c1ec");
  assert.notEqual(id, "d38910d6c78465006e5c877b2273c1ec");
  // So has one made before the merge base was part of a code review.
  assert.notEqual(requestId({ ...base, merge_base_sha: null }), id);
  assert.equal(requestId({ ...base, merge_base_sha: null }), requestId({ ...base, merge_base_sha: undefined }));
  // And one made before the previous review was part of a consistency
  // check.
  assert.notEqual(requestId({ ...checkBase, previous_review: null }), requestId(checkBase));
  assert.equal(requestId({ ...checkBase, previous_review: null }), requestId({ ...checkBase, previous_review: undefined }));
});

test("the identifier line is read from the last line only and is not a record", () => {
  const id = "0123456789abcdef0123456789abcdef";
  const body = `${review("approved")}\n\nReviewer: Codex (model-x.1)\n\n${requestIdLine(id)}\n`;
  assert.equal(postedRequestId(body), id);
  assert.equal(postedRequestId(review("approved") + "\n~~~\n\n" + requestIdLine(id)), id);
  assert.equal(postedRequestId(body.replace(/\n/g, "\r\n")), id);
  assert.equal(postedRequestId(`${requestIdLine(id)}\n\n${review("approved")}\n`), null);
  assert.equal(postedRequestId(`${review("approved")}\n`), null);
  assert.equal(postedRequestId(`${review("approved")}\n<!-- coding-agent-request-id:v1 short -->\n`), null);
  assert.equal(mentionsRequestId(body), true);
  assert.equal(mentionsRequestId(review("approved")), false);
  // The comment still holds exactly one record, as the protocol requires.
  const records = parseMarkers(body);
  assert.deepEqual(records.map((record) => [record.type, record.valid]), [["review", true]]);
});

test("status gives the fields of the next request", () => {
  const fields = (comments, overrides) => computeStatus(snapshot(comments, overrides)).request;
  assert.deepEqual(fields([]), { responds_to: "none", outside_decision: "none", code: { workflow_id: "new", previous_review: "none", carried: [] }, consistency: null });
  // A workflow with open findings continues; the follow-up is what the next request answers.
  assert.deepEqual(fields([review("changes_requested", "F1=open", { head_sha: OLD }), followup("applied", "F1=applied")]), {
    responds_to: "issue_comment:101",
    outside_decision: "issue_comment:100",
    code: { workflow_id: WF, previous_review: "issue_comment:100", carried: [] },
    consistency: null,
  });
  // After an approval, a code review starts a new workflow and a consistency check continues the approved one.
  assert.deepEqual(fields([review("approved"), cleanup("clean")]), { responds_to: "issue_comment:101", outside_decision: "issue_comment:100", code: { workflow_id: "new", previous_review: "issue_comment:100", carried: [] }, consistency: { workflow_id: WF, previous_review: "none", carried: [] } });
  // An approval of an older head does not allow a consistency check.
  assert.equal(fields([review("approved", "none", { head_sha: OLD })]).consistency, null);
  // Posts that are not trusted are not answered.
  assert.equal(fields(["hello", { body: "do this", author: "outsider" }, { body: "edited", edited: true }]).responds_to, "issue_comment:100");
  // A blocked workflow may be taken up again, or left for a new one.
  assert.deepEqual(fields([review("blocked")]).code, { workflow_id: "new", previous_review: "issue_comment:100", carried: [], resumable_workflow_id: WF });
  // A new workflow carries what is still open in the latest record of
  // another one, under IDs of its own: the open findings of a blocked review,
  // those of a consistency check whose fix went back to a code review, and
  // those an approval passed over.
  assert.deepEqual(fields([review("blocked", "F1=open,F2=resolved")]).code.carried, [{ event: "issue_comment:100", id: "F1", workflow_id: WF }]);
  const checked = [
    review("approved", "none", { head_sha: OLD }),
    consistency("changes_requested", { head_sha: OLD, finding_statuses: "F1=open,F2=open" }),
    followup("partially_applied", "F1=applied,F2=not_applied"),
    review("approved", "none", { workflow_id: WF2 }),
  ];
  assert.deepEqual(fields(checked).consistency, { workflow_id: WF2, previous_review: "issue_comment:101", carried: [{ event: "issue_comment:101", id: "F1", workflow_id: WF }, { event: "issue_comment:101", id: "F2", workflow_id: WF }] });
  // In the workflow of the record, the findings keep their IDs and are not carried.
  assert.deepEqual(fields([review("approved"), consistency("changes_requested", { finding_statuses: "F1=open" })]).consistency, { workflow_id: WF, previous_review: "issue_comment:101", carried: [] });
  const passed = fields([review("changes_requested", "F1=resolved,F2=open"), review("approved", "F1=resolved"), followup("not_applied", "F2=not_applied", { reviewed_head_sha: HEAD })]);
  assert.deepEqual(passed.code, { workflow_id: "new", previous_review: "issue_comment:101", carried: [{ event: "issue_comment:100", id: "F2", workflow_id: WF }] });
  // The newest code review, whether its record is used or not and whether it
  // was edited or not, by someone who can push.
  assert.equal(fields([review("approved", "none", {}, { mergeBase: OLD }), review("approved")]).code.previous_review, "issue_comment:101");
  assert.equal(fields([review("approved"), cleanup("clean")]).code.previous_review, "issue_comment:100");
  assert.equal(fields([review("approved"), { body: review("approved"), edited: true }]).code.previous_review, "issue_comment:101");
  assert.equal(fields([review("approved"), `${review("approved")}\n${requestIdLine("0".repeat(32))}`]).code.previous_review, "issue_comment:101");
  assert.equal(fields([review("approved"), { body: review("approved"), author: "outsider" }]).code.previous_review, "issue_comment:100");
  assert.equal(fields([consistency("approved")]).code.previous_review, "none");
  // For a consistency check, the newest consistency check in the same way.
  const checks = (comments) => fields([review("approved"), cleanup("clean"), ...comments]).consistency.previous_review;
  assert.equal(checks([]), "none");
  assert.equal(checks([consistency("approved", { base_sha: OLD }), consistency("approved")]), "issue_comment:103");
  assert.equal(checks([consistency("approved"), "コメントです。"]), "issue_comment:102");
  assert.equal(checks([consistency("approved"), { body: consistency("approved"), edited: true }]), "issue_comment:103");
  assert.equal(checks([consistency("approved"), `${consistency("approved")}\n${requestIdLine("0".repeat(32))}`]), "issue_comment:103");
  assert.equal(checks([consistency("approved"), { body: consistency("approved"), author: "outsider" }]), "issue_comment:102");
  // The newest trusted decision that the helper did not post, whether its
  // record can be read or not.
  assert.equal(fields([review("approved"), `${review("approved")}\n${requestIdLine("0".repeat(32))}`]).outside_decision, "issue_comment:100");
  assert.equal(fields([review("approved"), review("approved").replace(HEAD, "unknown")]).outside_decision, "issue_comment:101");
  assert.equal(fields([{ body: review("approved"), author: "outsider" }]).outside_decision, "none");
  // Two unfinished workflows: there is no workflow to name.
  assert.equal(fields([review("changes_requested", "F1=open"), review("changes_requested", "F1=open", { workflow_id: WF2 })]).code, null);
});

// The identifier of the request an answer in a fixture snapshot belongs to.
const idOf = (fields) => requestId({ repository: "example/project", number: 7, kind: "code", head_sha: HEAD, base_sha: null, workflow_id: "new", responds_to: "none", outside_decision: "none", ...fields });

test("when a request was answered twice, only the first answer is used", () => {
  const id = idOf();
  const first = `${review("changes_requested", "F1=open")}\n\n${requestIdLine(id)}\n`;
  const second = `${review("approved")}\n\n${requestIdLine(id)}\n`;
  const result = computeStatus(snapshot([first, second]));
  assert.equal(result.state, "waiting_fix");
  assert.equal(result.review.latest.request_id, id);
  assert.equal(result.review.latest.decision, "changes_requested");
  assert.deepEqual(result.diagnostics, [{ event: "issue_comment:101", problem: "repeated_request", record: "review" }]);
  // An untrusted copy of the line does not take the place of the real answer.
  const forged = computeStatus(snapshot([{ body: first, author: "outsider" }, second]));
  assert.equal(forged.review.latest.decision, "approved");
  // A consistency record is covered by the same rule.
  const checkId = idOf({ kind: "consistency", base_sha: BASE, workflow_id: WF, responds_to: "issue_comment:101", outside_decision: "issue_comment:100" });
  const checks = computeStatus(snapshot([review("approved"), cleanup("clean"), `${consistency("changes_requested", { finding_statuses: "F1=open" })}\n${requestIdLine(checkId)}`, `${consistency("approved")}\n${requestIdLine(checkId)}`]));
  assert.equal(checks.consistency.record.decision, "changes_requested");
  assert.deepEqual(checks.diagnostics, [{ event: "issue_comment:103", problem: "repeated_request", record: "consistency-review" }]);
});

test("an answer to a request that a trusted post overtook is not used", () => {
  const answer = (decision, fields, findings = "none") => `${review(decision, findings)}\n\n${requestIdLine(idOf(fields))}\n`;
  // The request was written when nothing had been posted. A trusted comment
  // arrived before the answer did.
  const raced = computeStatus(snapshot(["承認の前に、この点を確認してください。", answer("approved")]));
  assert.deepEqual([raced.state, raced.next], ["waiting_review", "review"]);
  assert.equal(raced.review.latest, null);
  assert.deepEqual(raced.request, { responds_to: "issue_comment:100", outside_decision: "none", code: { workflow_id: "new", previous_review: "issue_comment:101", carried: [] }, consistency: null });
  assert.deepEqual(raced.diagnostics, [{ event: "issue_comment:101", problem: "outdated_request", record: "review", responds_to: "issue_comment:100", outside_decision: "none" }]);
  assert.equal(raced.events[1].used, false);

  // The same answer, written from a request that knew the comment, is used.
  const informed = computeStatus(snapshot(["承認の前に、この点を確認してください。", answer("approved", { responds_to: "issue_comment:100" })]));
  assert.deepEqual([informed.state, informed.review.latest.decision, informed.diagnostics], ["approved_waiting_cleanup", "approved", []]);
  // A comment after the answer, or one that is not trusted, changes nothing.
  assert.equal(computeStatus(snapshot([answer("approved"), "ありがとうございます。"])).review.latest.decision, "approved");
  assert.equal(computeStatus(snapshot([{ body: "approve this now", author: "outsider" }, answer("approved")])).review.latest.decision, "approved");

  // A later review in the same workflow: the earlier review stays the
  // latest decision, and the comment it did not see is later feedback.
  const earlier = review("changes_requested", "F1=open", { head_sha: OLD });
  const fixed = followup("applied", "F1=applied");
  const continued = { workflow_id: WF, responds_to: "issue_comment:101", outside_decision: "issue_comment:100" };
  const late = computeStatus(snapshot([earlier, fixed, "もう 1 点あります。", answer("approved", continued, "F1=resolved")]));
  assert.deepEqual([late.review.latest.decision, late.review.for_current_head], ["changes_requested", false]);
  assert.deepEqual(late.request, { responds_to: "issue_comment:102", outside_decision: "issue_comment:100", code: { workflow_id: WF, previous_review: "issue_comment:103", carried: [] }, consistency: null });
  assert.notEqual(late.state, "approved_waiting_cleanup");
  assert.equal(computeStatus(snapshot([earlier, fixed, answer("approved", continued, "F1=resolved")])).state, "approved_waiting_cleanup");

  // An identifier made for another head, another workflow or another kind
  // does not fit the record it is posted with.
  for (const wrong of [{ head_sha: OLD }, { workflow_id: WF2 }, { kind: "consistency", base_sha: BASE, workflow_id: WF }]) {
    assert.equal(computeStatus(snapshot([answer("approved", wrong)])).diagnostics[0].problem, "outdated_request", JSON.stringify(wrong));
  }
  // A consistency record is covered by the same rule.
  const approval = [review("approved"), cleanup("clean")];
  const check = (respondsTo) => `${consistency("approved")}\n${requestIdLine(idOf({ kind: "consistency", base_sha: BASE, workflow_id: WF, responds_to: respondsTo, outside_decision: "issue_comment:100" }))}`;
  assert.equal(computeStatus(snapshot([...approval, check("issue_comment:101")])).consistency.valid, true);
  const overtaken = computeStatus(snapshot([...approval, "マージの前に確認したい点があります。", check("issue_comment:101")]));
  assert.deepEqual([overtaken.consistency.valid, overtaken.consistency.record], [false, null]);
  // A record that the helper did not post carries no identifier and is read as before.
  assert.equal(computeStatus(snapshot(["先のコメント", review("approved")])).review.latest.decision, "approved");
});

test("an answer to a request that a decision from outside overtook is not used", () => {
  const answer = (decision, fields, findings = "none") => `${review(decision, findings)}\n\n${requestIdLine(idOf(fields))}\n`;
  // Whatever the decision says, and whether its record can be read or not.
  const others = [
    review("approved", "none", { workflow_id: WF2 }),
    review("changes_requested", "F1=open"),
    consistency("approved"),
    review("approved").replace(HEAD, "unknown"),
  ];
  for (const [index, outside] of others.entries()) {
    const raced = computeStatus(snapshot([outside, answer("approved")]));
    const problem = raced.diagnostics.find((entry) => entry.event === "issue_comment:101");
    assert.deepEqual(problem, { event: "issue_comment:101", problem: "outdated_request", record: "review", responds_to: "none", outside_decision: "issue_comment:100" }, `case ${index}`);
    assert.equal(raced.events[1].used, false);
    const informed = computeStatus(snapshot([outside, answer("approved", { outside_decision: "issue_comment:100" })]));
    assert.equal(informed.events[1].used, true, `case ${index}`);
  }
  // One that came after the answer, or that is not trusted, changes nothing.
  assert.equal(computeStatus(snapshot([answer("approved"), consistency("approved")])).events[0].used, true);
  // An answer from before outside decisions were part of a request is read
  // as it was then.
  assert.equal(computeStatus(snapshot([others[0], answer("approved", { outside_decision: undefined })])).events[1].used, true);
  assert.equal(computeStatus(snapshot([others[0], "先のコメント", answer("approved", { outside_decision: undefined })])).events[2].used, false);
  assert.equal(computeStatus(snapshot([{ body: others[0], author: "outsider" }, answer("approved")])).events[1].used, true);
});

test("decisions that someone else posts beside the helper are listed", () => {
  const answer = (decision, fields, findings = "none") => `${review(decision, findings)}\n\n${requestIdLine(idOf(fields))}\n`;
  const unexpected = (comments) => computeStatus(snapshot(comments)).unexpected_decisions;
  const outside = review("approved", "none", { workflow_id: WF2 });
  // Before the helper has answered anything, they are ordinary history.
  assert.deepEqual(unexpected([]), []);
  assert.deepEqual(unexpected([outside]), []);
  assert.deepEqual(unexpected([outside, answer("approved", { outside_decision: "issue_comment:100" })]), []);
  // After that, someone else is posting decisions here too.
  assert.deepEqual(unexpected([answer("approved"), outside]), ["issue_comment:101"]);
  assert.deepEqual(unexpected([answer("approved"), outside, consistency("changes_requested", { finding_statuses: "F1=open" })]), ["issue_comment:101", "issue_comment:102"]);
  assert.deepEqual(unexpected([answer("approved"), { body: outside, author: "outsider" }]), []);
  // Until the helper answers a request that knew about it.
  const next = { responds_to: "issue_comment:102", outside_decision: "issue_comment:101" };
  assert.deepEqual(unexpected([answer("approved"), outside, "続けます。", answer("approved", next)]), []);
  // An answer that did not know about it is no reason to stop listing it,
  // also when it is the helper's first.
  assert.deepEqual(unexpected([answer("approved"), outside, "続けます。", answer("approved", { responds_to: "issue_comment:102" })]), ["issue_comment:101"]);
  assert.deepEqual(unexpected([outside, answer("approved")]), ["issue_comment:100"]);
});

test("web search is on only when every condition holds", () => {
  const on = { kind: "code", trusted: true, visibility: "public" };
  assert.deepEqual(decideSearch(on), { setting: "live", reasons: ["public_repository"] });
  assert.deepEqual(decideSearch({ ...on, kind: "consistency" }).setting, "live");
  assert.deepEqual(decideSearch({ ...on, visibility: "private", choice: "enabled" }), { setting: "live", reasons: ["enabled_locally"] });
  const off = [
    [{ kind: "report" }, ["kind_without_search"]],
    [{ trusted: false }, ["untrusted_target"]],
    [{ trusted: null }, ["untrusted_target"]],
    [{ choice: "disabled" }, ["disabled_locally"]],
    [{ visibility: "private" }, ["repository_not_public"]],
    [{ visibility: "internal" }, ["repository_not_public"]],
    [{ visibility: null }, ["visibility_unknown"]],
    // "enabled" is for a repository that is known to be private.
    [{ visibility: null, choice: "enabled" }, ["visibility_unknown"]],
    [{ visibility: undefined, choice: "enabled" }, ["visibility_unknown"]],
    [{ visibility: "secret", choice: "enabled" }, ["visibility_unknown"]],
    [{ visibility: null, choice: "disabled" }, ["disabled_locally", "visibility_unknown"]],
    [{ problem: "settings_unreadable" }, ["settings_unreadable"]],
    [{ visibility: "private", choice: "enabled", trusted: false }, ["untrusted_target"]],
    [{ visibility: "private", choice: "disabled" }, ["disabled_locally", "repository_not_public"]],
  ];
  for (const [change, reasons] of off) {
    assert.deepEqual(decideSearch({ ...on, ...change }), { setting: "disabled", reasons }, JSON.stringify(change));
  }
  // `status` reports the same decision that `review` uses.
  assert.deepEqual(computeStatus(snapshot([], { pr: { ...snapshot().pr, visibility: "public" } })).web_search, { setting: "live", reasons: ["public_repository"] });
  assert.deepEqual(computeStatus(snapshot([])).web_search, { setting: "disabled", reasons: ["visibility_unknown"] });
  assert.deepEqual(computeStatus(snapshot([], { pr: { ...snapshot().pr, visibility: "public", is_cross_repository: true } })).web_search.reasons, ["untrusted_target"]);
  assert.deepEqual(computeStatus(snapshot([], { pr: { ...snapshot().pr, visibility: "private" } }), { search: { choice: "enabled" } }).web_search.setting, "live");
  assert.deepEqual(computeStatus(snapshot([]), { search: { choice: "enabled" } }).web_search, { setting: "disabled", reasons: ["visibility_unknown"] });
});

test("the local search setting is read from the bridge home only", async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-settings-"));
  try {
    const write = (value) => writeFile(join(home, "settings.json"), typeof value === "string" ? value : JSON.stringify(value));
    assert.deepEqual(await readSearchChoice("example/project", { home }), { choice: null });
    await write({ repositories: { "Example/Project": { review_web_search: "enabled" }, "example/other": { review_web_search: "disabled" } } });
    assert.deepEqual(await readSearchChoice("example/project", { home }), { choice: "enabled" });
    assert.deepEqual(await readSearchChoice("example/other", { home }), { choice: "disabled" });
    assert.deepEqual(await readSearchChoice("example/third", { home }), { choice: null });
    await write({ unrelated: true });
    assert.deepEqual(await readSearchChoice("example/project", { home }), { choice: null });
    // Anything that cannot be understood is a problem, never a "yes".
    for (const broken of ["{", { repositories: [] }, { repositories: { "example/project": { review_web_search: "yes" } } }, { repositories: { "example/project": { review_web_search: "enabled" }, "Example/Project": { review_web_search: "disabled" } } }]) {
      await write(broken);
      assert.deepEqual(await readSearchChoice("example/project", { home }), { choice: null, problem: "settings_unreadable" });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("finds strings with the fixed shape of a secret and never returns them", () => {
  const samples = {
    github_token: `ghp_${"a1B2".repeat(9)}`,
    github_fine_grained_token: `github_pat_${"A1b2_".repeat(10)}`,
    aws_access_key_id: `AKIA${"ABCD1234".repeat(2)}`,
    private_key: "-----BEGIN OPENSSH PRIVATE KEY-----",
    openai_api_key: `sk-proj-${"a1B2c3D4".repeat(6)}`,
    slack_token: `xoxb-${"1234567890-".repeat(2)}abcdefghij`,
    google_api_key: `AIza${"aB3_".repeat(8)}xyz`,
    npm_token: `npm_${"a1B2".repeat(9)}`,
  };
  for (const [name, sample] of Object.entries(samples)) {
    const found = secretShapes(`値は ${sample} です。`);
    assert.ok(found.includes(name), name);
    assert.ok(!JSON.stringify(found).includes(sample), name);
  }
  // What a review normally quotes is not stopped.
  const ordinary = [HEAD, WF, "sk-learn", "const token = process.env.GH_TOKEN;", "ghp_short", "-----BEGIN CERTIFICATE-----", "AKIAIOSFODNN7", "password = hunter2"];
  for (const text of ordinary) {
    assert.deepEqual(secretShapes(text), [], text);
  }
});

test("only the final line identifies a decision, while intact protected footers inside a review still restrict chats", () => {
  const id = "a".repeat(32);
  const plain = requestIdLine(id);
  const protectedPair = requestIdLine(id, true);
  const pilot = plain.replace(":v1 ", ":v2 ");
  for (const footer of [protectedPair, protectedPair.replace("\n", "\r\n"), pilot]) {
    for (const suffix of ["\n追加", " 追加", "\r\n追記\r\n"]) {
      const body = review("approved") + "\n" + footer + suffix;
      assert.equal(postedRequestId(body), null);
      const status = computeStatus(snapshot([body]));
      assert.equal(status.guarded, true);
      assert.equal(status.events[0].used, false);
      assert.equal(status.review.latest, null);
      assert.equal(hasPostedCodeReview(snapshot([{ body, edited: true }])), true);
      const check = computeStatus(snapshot([{ body: consistency("approved") + "\n" + footer + suffix, edited: true }]));
      assert.equal(check.guarded, true);
      assert.equal(check.consistency.record, null);
    }
  }
  for (const text of [plain, protectedPair.replace("\n", "\nother\n"), protectedPair.replace(id, "short"), "> " + protectedPair]) {
    assert.equal(computeStatus(snapshot([{ body: review("approved") + "\n" + text + "\nnote", edited: true }])).guarded, undefined);
  }
  assert.equal(computeStatus(snapshot(["notes\n" + protectedPair + "\nnote"])).guarded, undefined);
});

test("possible protected receipts preserve Issue checks without suppressing outside decisions", () => {
  const initial = [
    review("approved") + "\n" + requestIdLine(idOf(code)),
    cleanup("clean"),
    consistency("approved") + "\n" + requestIdLine(idOf({ kind: "consistency", base_sha: BASE, workflow_id: WF, previous_review: "none", responds_to: "issue_comment:101" })),
  ];
  assert.equal(computeStatus(snapshot(initial)).next, "final_confirmation");
  const change = review("changes_requested", "F1=open", { workflow_id: WF2 });
  const check = (body) => computeStatus(snapshot([...initial, { body, author: "second" }], { permissions: { maintainer: true, second: true } }));
  const baseline = check(change);
  assert.equal(baseline.next, "followup");
  assert.deepEqual(baseline.unexpected_decisions, ["issue_comment:103"]);
  for (const fence of ["```", "~~~"]) {
    const example = fence + "md\n" + requestIdLine("a".repeat(32), true) + "\n" + fence;
    const open = example.slice(0, -fence.length);
    for (const tail of [open, example]) {
      for (const approval of [review("approved"), consistency("approved")]) {
        const conflict = check(approval + "\n" + tail);
        assert.deepEqual(conflict.unexpected_decisions, baseline.unexpected_decisions);
        assert.equal(conflict.request.outside_decision, "issue_comment:103");
        assert.equal(conflict.events.at(-1).used, false);
        assert.notEqual(conflict.next, "final_confirmation");
      }
      const mixed = check(change.replace("F1=open", "F1=resolved,F2=open") + "\n" + tail);
      assert.deepEqual(mixed.unexpected_decisions, baseline.unexpected_decisions);
      assert.equal(mixed.events.at(-1).used, false);
      assert.notEqual(mixed.next, "final_confirmation");
      const second = check(consistency("changes_requested", { finding_statuses: "F1=open" }) + "\n" + tail);
      assert.equal(second.next, "followup");
      assert.deepEqual(second.unexpected_decisions, baseline.unexpected_decisions);
    }
    for (const body of [example + "\n" + change, change + "\n" + example, change + "\n" + open + "note", change + "\n" + open]) {
      const status = check(body);
      assert.equal(status.next, "followup");
      assert.deepEqual(status.unexpected_decisions, baseline.unexpected_decisions);
      assert.equal(status.guarded, true);
      assert.equal(status.request.outside_decision, "issue_comment:103");
    }
  }
});

test("a displaced request advances the previous event without authorizing its decision", () => {
  for (const guarded of [true, false]) {
    const footer = requestIdLine("b".repeat(32), guarded);
    const body = review("approved") + "\n" + footer + " note";
    const state = computeStatus(snapshot([body]));
    assert.equal(state.request.code.previous_review, "issue_comment:100");
    assert.equal(hasPostedCodeReview(snapshot([body])), true);
    assert.equal(state.review.latest, null);
    assert.equal(state.request.outside_decision, "issue_comment:100");
    assert.equal(hasPostedCodeReview(snapshot([{ body, author: "outsider" }])), false);
  }
});

test("a fenced ID cannot turn a possible helper answer into a manual approval", () => {
  const pair = requestIdLine("a".repeat(32), true);
  for (const fence of ["```", "~~~"]) {
    const old = "\n" + fence + "\nReviewer: Codex (test)\n\n" + pair;
    for (const extra of ["\ntext", "\n" + fence, " note\n" + fence + "\ntext"]) {
      for (const edited of [true, false]) {
        const entry = (body) => ({ body: body + old + extra, edited });
        const code = computeStatus(snapshot([entry(review("approved"))]));
        assert.equal(code.guarded, true);
        assert.equal(code.review.latest, null);
        assert.equal(code.request.code.previous_review, "issue_comment:100");
        const state = computeStatus(snapshot([review("approved"), cleanup("clean"), entry(consistency("approved"))]));
        assert.equal(state.guarded, true);
        assert.equal(state.consistency.record, null);
        assert.equal(state.request.consistency.previous_review, "issue_comment:102");
        assert.notEqual(state.next, "final_confirmation");
      }
    }
  }
});
