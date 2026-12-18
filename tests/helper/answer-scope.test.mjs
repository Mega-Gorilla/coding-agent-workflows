import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseMarkers } from "../../skills/dev-cycle/scripts/lib/markers.mjs";
import { computeIssueStatus, computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { BASE, HEAD, MERGE_BASE, NEWER, OLD, REQ, WF, WF2, checkRequest, cleanup, consistency, marker, review, snapshot, userRequest, userResult } from "./fixtures.mjs";

// What an answer of the user covers (Issue #71): the commit the user checked,
// what was checked on it, and whether the head moved since.

// A commit that was never pushed.
const LOCAL = "9".repeat(40);
const approved = review("approved");
const state = (comments, head = HEAD) => computeStatus(snapshot(comments, { pr: { ...snapshot().pr, head_sha: head } }));
const only = (comments, head) => state(comments, head).user_requests[0];
const passed = (verified_sha, extra = {}) => userResult("verification", { checks: "V1=passed", verified_sha, ...extra });

test("the second version of a request to the user names what to check, and its results what was checked", () => {
  const valid = (body) => {
    const [found, ...more] = parseMarkers(body);
    assert.deepEqual([found.type, found.version, found.known, more], ["user-request", 2, true, []]);
    return found.valid;
  };
  for (const body of [
    checkRequest("V1=not_checked,V2=not_checked"),
    passed(LOCAL),
    passed("unknown"),
    userResult("verification", { checks: "V1=failed,V2=not_checked", verified_sha: HEAD }),
    // An answer to a request of version 1, which names nothing to check.
    userResult("verification", { verified_sha: HEAD }),
    userResult("decision"),
    userResult("criteria_change"),
    userResult("operation"),
    userResult("verification", { checks: "V1=not_checked", state: "declined" }),
    userResult("criteria_change", { checks: "V1=not_checked", state: "withdrawn" }),
    userResult("decision", { state: "declined" }),
  ]) {
    assert.equal(valid(body), true, body);
  }
  for (const body of [
    // A request that names nothing to check is of version 1.
    checkRequest("none"),
    checkRequest("V1=not_checked", { answer_kind: "decision" }),
    // Nothing was checked yet.
    checkRequest("V1=passed"),
    checkRequest("V1=not_checked", { verified_sha: HEAD }),
    // Each thing once, by an ID of its own kind, with a known result.
    checkRequest("V1=not_checked,V1=not_checked"),
    checkRequest("F1=not_checked"),
    passed(HEAD, { checks: "V1=works" }),
    // A check says on which commit, or that this is not known.
    passed("none"),
    passed("abc1234"),
    userResult("verification"),
    // An answer that checked none of it is no answer.
    userResult("verification", { checks: "V1=not_checked", verified_sha: HEAD }),
    // Nothing else says that something was checked.
    userResult("decision", { verified_sha: HEAD }),
    userResult("decision", { checks: "V1=passed" }),
    userResult("verification", { checks: "V1=passed", state: "declined" }),
    userResult("verification", { checks: "V1=not_checked", verified_sha: HEAD, state: "withdrawn" }),
    userResult("approval"),
  ]) {
    assert.equal(valid(body), false, body);
  }
  // The first version takes none of the new fields, and only this record has
  // a second one.
  assert.equal(parseMarkers(userRequest("answered", { verified_sha: HEAD }))[0].valid, false);
  assert.equal(parseMarkers(review("approved").replace(":v1", ":v2"))[0].known, false);
  assert.equal(parseMarkers(marker("user-request", {}, 3))[0].known, false);
});

test("a type with the name of what every object has is unknown, like any other", () => {
  for (const type of ["constructor", "valueof"]) {
    for (const version of [1, 2]) {
      assert.deepEqual(parseMarkers(marker(type, { a: "b" }, version)).map(({ known, valid }) => [known, valid]), [[false, false]]);
    }
  }
});

test("a push after the answer shows, and stops nothing", () => {
  const comments = [approved, checkRequest("V1=not_checked", { items: "F1" }), passed(HEAD, { items: "F1" })];
  const before = state(comments);
  assert.deepEqual(before.user_requests[0], {
    request_id: REQ,
    workflow_id: WF,
    head_sha: HEAD,
    items: "F1",
    required: true,
    state: "answered",
    blocking: false,
    answer_kind: "verification",
    verified: [{ check: "V1", result: "passed", verified_sha: HEAD, verified_head: "same", result_head_sha: HEAD, head_moved_since_result: false, result_event: "issue_comment:102" }],
    result_head_sha: HEAD,
    head_moved_since_result: false,
    request_event: "issue_comment:101",
    result_event: "issue_comment:102",
  });
  const after = state(comments, NEWER);
  const [request] = after.user_requests;
  assert.deepEqual([request.state, request.blocking, request.head_moved_since_result], ["answered", false, true]);
  assert.deepEqual([request.verified[0].verified_sha, request.verified[0].verified_head], [HEAD, "different"]);
  // What comes next is what it would be without the request.
  const without = state([approved], NEWER);
  assert.deepEqual([after.state, after.state_reasons, after.next], [without.state, without.state_reasons, without.next]);
});

test("a push before the answer shows too: the answer is for the commit the user checked", () => {
  // Asked on OLD, and the head moved to HEAD before the user answered.
  const request = only([approved, checkRequest("V1=not_checked", { head_sha: OLD }), passed(OLD)]);
  assert.equal(request.head_moved_since_result, false);
  assert.deepEqual([request.head_sha, request.result_head_sha], [OLD, HEAD]);
  assert.deepEqual([request.verified[0].verified_sha, request.verified[0].verified_head], [OLD, "different"]);
});

test("the four versions are told apart, also when the user checked a commit that was not pushed", () => {
  const comments = [approved, checkRequest("V1=not_checked", { head_sha: OLD }), passed(LOCAL)];
  const status = state(comments, NEWER);
  const [request] = status.user_requests;
  assert.deepEqual([request.head_sha, request.verified[0].verified_sha, request.result_head_sha, status.target.head_sha], [OLD, LOCAL, HEAD, NEWER]);
  assert.equal(request.verified[0].verified_head, "different");
  // Once that commit is pushed, it is the head the user checked.
  assert.equal(only(comments, LOCAL).verified[0].verified_head, "same");
  // A build that cannot be told is not taken for any version.
  const unknown = only([approved, checkRequest("V1=not_checked"), passed("unknown")]);
  assert.deepEqual([unknown.state, unknown.verified[0].result, unknown.verified[0].verified_sha, unknown.verified[0].verified_head], ["answered", "passed", null, "unknown"]);
});

test("an answer to a part of a required request keeps the stop until the rest is answered", () => {
  const asked = checkRequest("V1=not_checked,V2=not_checked");
  const part = userResult("verification", { checks: "V1=passed,V2=not_checked", verified_sha: HEAD });
  const first = state([approved, asked, part]);
  assert.deepEqual([first.state, first.state_reasons, first.next], ["stopped", ["user_request_waiting"], "user"]);
  assert.deepEqual([first.user_requests[0].state, first.user_requests[0].blocking], ["partial", true]);
  assert.deepEqual(first.user_requests[0].verified, [
    { check: "V1", result: "passed", verified_sha: HEAD, verified_head: "same", result_head_sha: HEAD, head_moved_since_result: false, result_event: "issue_comment:102" },
    { check: "V2", result: "not_checked", verified_sha: null, verified_head: null, result_head_sha: null, head_moved_since_result: null, result_event: null },
  ]);
  // The rest is checked on a later commit. Each keeps its own.
  const rest = userResult("verification", { checks: "V2=failed,V1=not_checked", verified_sha: NEWER, head_sha: NEWER });
  const second = state([approved, asked, part, rest], NEWER);
  assert.notEqual(second.state, "stopped");
  assert.equal(second.user_requests[0].state, "answered");
  assert.deepEqual(second.user_requests[0].verified.map((item) => [item.check, item.result, item.verified_sha, item.verified_head]), [["V1", "passed", HEAD, "different"], ["V2", "failed", NEWER, "same"]]);
  // A later result for the same thing takes the place of the earlier one.
  const again = only([approved, asked, part, rest, userResult("verification", { checks: "V1=failed,V2=not_checked", verified_sha: NEWER })], NEWER);
  assert.deepEqual(again.verified.map((item) => [item.result, item.verified_sha]), [["failed", NEWER], ["failed", NEWER]]);
  // The user can end it: the rest is not needed, or the user will not do it.
  const none = { checks: "V1=not_checked,V2=not_checked" };
  const withdrawn = state([approved, asked, part, userResult("criteria_change", { ...none, state: "withdrawn" })]);
  assert.deepEqual([withdrawn.state, withdrawn.user_requests[0].state], ["approved_waiting_cleanup", "withdrawn"]);
  assert.deepEqual(withdrawn.user_requests[0].verified.map((item) => item.result), ["passed", "not_checked"]);
  assert.deepEqual(state([approved, asked, part, userResult("verification", { ...none, state: "declined" })]).state_reasons, ["user_request_declined"]);
  // An optional one stops nothing, and what is left can be read.
  const optional = state([approved, checkRequest("V1=not_checked,V2=not_checked", { required: "no" }), userResult("verification", { checks: "V1=passed,V2=not_checked", verified_sha: HEAD, required: "no" })]);
  assert.deepEqual([optional.state, optional.user_requests[0].state, optional.user_requests[0].blocking], ["approved_waiting_cleanup", "partial", false]);
});

test("a push between two answers shows for the thing that was answered before it", () => {
  const asked = checkRequest("V1=not_checked,V2=not_checked", { head_sha: OLD });
  const first = (head_sha, verified_sha) => userResult("verification", { checks: "V1=passed,V2=not_checked", verified_sha, head_sha });
  const second = userResult("verification", { checks: "V1=not_checked,V2=passed", verified_sha: HEAD });
  // The same commit was checked both times. Only whether it was pushed when
  // the first answer was recorded is another.
  for (const verified_sha of [HEAD, "unknown"]) {
    for (const [head_sha, moved] of [[HEAD, false], [OLD, true]]) {
      const status = state([approved, asked, first(head_sha, verified_sha), second]);
      const [request] = status.user_requests;
      assert.deepEqual(request.verified.map((item) => [item.check, item.result_head_sha, item.head_moved_since_result]), [["V1", head_sha, moved], ["V2", HEAD, false]]);
      assert.deepEqual([request.state, request.result_head_sha, request.head_moved_since_result], ["answered", HEAD, false]);
      assert.equal(status.state, "approved_waiting_cleanup");
    }
  }
});

// Text that an agent may write around a record. GitHub starts no code block
// at the "~~~" inside the block of HTML, while the helper reads one there.
const HTML = "<details>\n~~~\n</details>\n\n";
const shown = (record) => `${HTML}~~~\n${record}\n~~~\n`;

test("a record of the second version starts its comment, and what the text holds changes nothing", () => {
  const asked = checkRequest("V1=not_checked");
  const waits = (comments) => {
    const status = state([approved, ...comments]);
    assert.deepEqual([status.state_reasons, status.user_requests.length, status.user_requests[0]?.state], [["user_request_waiting"], 1, "waiting"], comments.at(-1));
    return status.diagnostics;
  };
  // Below the request stands text of any kind, also an example of its answer.
  for (const text of [HTML, "~~~\nopen", shown(passed(HEAD)), passed(HEAD), shown(review("approved")), userRequest("answered"), shown(userRequest("waiting"))]) {
    assert.deepEqual(waits([`${asked}\n\n${text}`]), [], text);
    // The same below a result: it stays the answer it is.
    const answered = state([approved, asked, `${passed(HEAD)}\n\n${text}`]);
    assert.deepEqual([answered.user_requests.map((request) => request.state), answered.diagnostics], [["answered"], []], text);
  }
  // A result further down answers nothing, whatever stands before it.
  const misplaced = [{ event: "issue_comment:102", problem: "malformed_record", record: "user-request", detail: ["record must be the first lines of the comment"] }];
  for (const before of ["\n", "The user checked it.\n\n"]) {
    assert.deepEqual(waits([asked, `${before}${passed(HEAD)}`]), misplaced);
  }
  assert.deepEqual(waits([asked, shown(passed(HEAD))]), misplaced);
  // Nor is a request there one. It is reported.
  const below = state([approved, `Please check.\n\n${asked}`]);
  assert.deepEqual([below.user_requests, below.diagnostics.map((item) => item.problem)], [[], ["malformed_record"]]);
  // A malformed record at the top is reported, and nothing below it is used.
  const broken = parseMarkers(`${asked.replace("V1=not_checked", "V1")}\n\n${passed(HEAD)}`);
  assert.deepEqual(broken.map((item) => item.valid), [false]);
  // A record of the first version is read where it stood before.
  assert.deepEqual(only([approved, `Please decide.\n\n${userRequest("waiting")}`]).state, "waiting");
  assert.deepEqual(state([approved, `${userRequest("waiting")}\n\n${userRequest("answered")}`]).diagnostics.map((item) => item.problem), ["multiple_records"]);
});

test("an answer to a part of a request of the first version keeps the stop when the rest is asked for first", () => {
  const REST = "77777777-7777-4777-8777-777777777777";
  const old = userRequest("waiting");
  const fields = { request_id: REST };
  const check = checkRequest("V1=not_checked", fields);
  const other = userRequest("waiting", fields);
  for (const [part, rest, answer] of [
    // What is left is a check, a decision, or an operation.
    [userResult("verification", { verified_sha: HEAD }), check, passed(HEAD, fields)],
    [userResult("decision"), other, userResult("decision", fields)],
    [userResult("verification", { verified_sha: HEAD }), other, userResult("operation", fields)],
  ]) {
    const steps = [approved, old, rest, part, answer];
    for (const count of [2, 3, 4]) {
      assert.deepEqual(state(steps.slice(0, count)).state_reasons, ["user_request_waiting"], count);
    }
    const done = state(steps);
    assert.deepEqual([done.state, done.diagnostics], ["approved_waiting_cleanup", []]);
    assert.deepEqual(done.user_requests.map((request) => [request.state, request.blocking]), [["answered", false], ["answered", false]]);
  }
  // A decision that is asked for as a check could never be answered.
  for (const checks of ["none", "V1=not_checked", "V1=passed"]) {
    assert.deepEqual(state([approved, check, userResult("decision", { ...fields, checks })]).state_reasons, ["user_request_waiting"]);
  }
  const part = userResult("verification", { verified_sha: HEAD });
  // The other way round the stop would end in between: the first version
  // names nothing that could be left.
  assert.deepEqual(only([approved, old, part]).state, "answered");
});

test("the count of reviews in a row starts again with a whole answer, not with a part of one", () => {
  const asks = Array.from({ length: 2 }, () => review("changes_requested", "F1=open"));
  const asked = checkRequest("V1=not_checked,V2=not_checked");
  const count = (checks) => state([...asks, asked, userResult("verification", { checks, verified_sha: HEAD })]).review.changes_requested_in_a_row;
  assert.equal(count("V1=passed,V2=not_checked"), 2);
  assert.equal(count("V1=passed,V2=passed"), 0);
});

test("a result that does not name the same things to check answers nothing", () => {
  const asked = checkRequest("V1=not_checked,V2=not_checked");
  for (const result of [
    passed(HEAD),
    userResult("verification", { checks: "V1=passed,V3=passed", verified_sha: HEAD }),
    userResult("verification", { checks: "V1=passed,V2=passed,V3=not_checked", verified_sha: HEAD }),
    userResult("verification", { verified_sha: HEAD }),
    userResult("decision"),
    userResult("verification", { checks: "V1=passed,V2=passed", verified_sha: HEAD, workflow_id: WF2 }),
    // From a session that knows the first version only.
    userRequest("answered"),
    userRequest("withdrawn"),
  ]) {
    const status = state([approved, asked, result]);
    assert.deepEqual([status.state, status.state_reasons, status.user_requests[0].state], ["stopped", ["user_request_waiting"], "waiting"], result);
    assert.deepEqual(status.diagnostics, [{ event: "issue_comment:102", problem: "user_request_result_mismatch" }]);
  }
  // Nor does one with things to check answer a request that names none.
  assert.equal(only([approved, userRequest("waiting"), passed(HEAD)]).state, "waiting");
});

test("a decision is answered for good, and says whether the head moved since", () => {
  for (const kind of ["decision", "criteria_change", "operation"]) {
    const comments = [approved, userRequest("waiting"), userResult(kind)];
    const request = only(comments, NEWER);
    assert.deepEqual([request.state, request.blocking, request.answer_kind, request.verified, request.head_moved_since_result], ["answered", false, kind, [], true]);
  }
  // A check that a request of the first version asked for has no ID.
  const request = only([approved, userRequest("waiting"), userResult("verification", { verified_sha: OLD })]);
  assert.deepEqual(request.verified, [{ check: null, result: null, verified_sha: OLD, verified_head: "different", result_head_sha: HEAD, head_moved_since_result: false, result_event: "issue_comment:102" }]);
});

test("a result of the first version stays an answer, and what it covers is not known", () => {
  for (const head of [HEAD, NEWER]) {
    const status = state([approved, userRequest("waiting"), userRequest("answered")], head);
    const [request] = status.user_requests;
    assert.notEqual(status.state, "stopped");
    assert.deepEqual([request.state, request.blocking, request.answer_kind], ["answered", false, null]);
    assert.deepEqual(request.verified, [{ check: null, result: null, verified_sha: null, verified_head: "unknown", result_head_sha: HEAD, head_moved_since_result: head !== HEAD, result_event: "issue_comment:102" }]);
    assert.equal(request.head_moved_since_result, head !== HEAD);
  }
  // Without an answer there is nothing to tell the range of.
  for (const more of [[], [userRequest("declined")], [userRequest("withdrawn")]]) {
    const request = only([approved, userRequest("waiting"), ...more]);
    assert.deepEqual([request.verified, request.head_moved_since_result], [[], more.length === 0 ? null : false]);
  }
});

test("an answer on an Issue says what it covers, with no head to compare with", () => {
  const version = `sha256:${"0".repeat(64)}`;
  const on = (comments) => computeIssueStatus({ repository: "example/project", number: 7, issue: { title: "T", body: "B", state: "open", state_reason: null, url: "https://github.com/example/project/issues/7" }, mentions: [], mentions_truncated: false, events: snapshot(comments).events, events_truncated: false, permissions: { maintainer: true }, edit_source: "graphql" });
  const fields = { workflow_id: "none", head_sha: version };
  const waiting = on([userRequest("waiting", fields)]);
  const decided = on([userRequest("waiting", fields), userResult("decision", { ...fields, head_sha: waiting.target.issue_version })]);
  assert.deepEqual([decided.state, decided.user_requests[0].state, decided.user_requests[0].answer_kind, decided.user_requests[0].for_current_version, decided.user_requests[0].head_moved_since_result], ["waiting_start", "answered", "decision", true, null]);
  // The decision is part of the version, as one of the first version is.
  assert.notEqual(decided.target.issue_version, waiting.target.issue_version);
  const part = on([checkRequest("V1=not_checked,V2=not_checked", fields), userResult("verification", { ...fields, checks: "V1=passed,V2=not_checked", verified_sha: OLD })]);
  assert.deepEqual([part.state, part.state_reasons, part.user_requests[0].state], ["stopped", ["user_request_waiting"], "partial"]);
  const [checked] = part.user_requests[0].verified;
  assert.deepEqual([checked.verified_sha, checked.verified_head, checked.result_head_sha, checked.head_moved_since_result], [OLD, null, version, null]);
});

// Read a released helper from this repository into a temporary folder.
const LAST_WITHOUT = "20fd44dced2a06e8273cd308fa6c462fcc465fb3";
async function oldHelper(t, commit = LAST_WITHOUT) {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const lib = "skills/dev-cycle/scripts/lib/";
  let files;
  try {
    files = git("ls-tree", "--name-only", commit, lib).trim().split("\n").map((path) => [path.slice(lib.length), git("show", `${commit}:${path}`)]);
  } catch {
    return null;
  }
  const folder = mkdtempSync(join(tmpdir(), "answer-scope-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, "lib"));
  for (const [name, text] of files) {
    writeFileSync(join(folder, "lib", name), text);
  }
  return import(pathToFileURL(join(folder, "lib", "status.mjs")).href);
}

test("the helper of 0.15.3 takes no new record for an answer, and does not see a request of the second version", async (t) => {
  const old = await oldHelper(t);
  if (old === null) {
    t.skip("the history of this repository cannot be read here");
    return;
  }
  const read = (comments) => {
    const { state: name, state_reasons, user_requests, diagnostics } = old.computeStatus(snapshot([approved, cleanup("clean"), ...comments]));
    return { name, state_reasons, answers: user_requests.map((request) => request.state), problems: diagnostics.map(({ event, problem }) => [event, problem]) };
  };
  // A result of the second version leaves a request of the first waiting.
  for (const kind of ["decision", "criteria_change", "operation"]) {
    assert.deepEqual(read([userRequest("waiting"), userResult(kind)]), { name: "stopped", state_reasons: ["user_request_waiting"], answers: ["waiting"], problems: [["issue_comment:103", "unknown_record"]] });
  }
  // A request of the second version does not stop it, which is why every
  // computer is updated first (docs/migration.md). It is only reported.
  const asked = checkRequest("V1=not_checked");
  assert.deepEqual(read([asked]), { name: "waiting_consistency", state_reasons: ["no_record"], answers: [], problems: [["issue_comment:102", "unknown_record"]] });
  assert.deepEqual(read([asked, passed(HEAD)]).answers, []);
  // This helper stops for it.
  assert.deepEqual(state([approved, cleanup("clean"), asked]).state_reasons, ["user_request_waiting"]);
});

test("0.17.2 sets protected approvals aside and both versions reject an overtaken answer", async (t) => {
  const old = await oldHelper(t, "108e69ef15be8b48b548d970d23f7923c9c0df2a");
  if (old === null) return t.skip("the history of this repository cannot be read here");
  for (const kind of ["code", "consistency"]) {
    const code = kind === "code";
    const earlier = requestId({ repository: "example/project", number: 7, kind: "code", head_sha: HEAD,
      workflow_id: "new", merge_base_sha: MERGE_BASE, responds_to: "none", outside_decision: "none", previous_review: "none" });
    const prior = code ? [] : [approved + "\n\n" + requestIdLine(earlier), cleanup("clean")];
    const fields = {
      repository: "example/project", number: 7, kind, head_sha: HEAD, previous_review: "none",
      ...(code ? { workflow_id: "new", merge_base_sha: MERGE_BASE, responds_to: "none", outside_decision: "none" }
        : { workflow_id: WF, base_sha: BASE, responds_to: "issue_comment:101", outside_decision: "none" }),
    };
    const retry = code ? "review" : "consistency";
    const next = code ? "cleanup" : "final_confirmation";
    for (const guarded of [true, false]) {
      const id = requestId({ ...fields, guarded });
      const answer = (code ? approved : consistency("approved")) + "\n\n" + requestIdLine(id, guarded);
      for (const extra of [["new comment"], []]) {
        const data = snapshot([...prior, ...extra, answer]);
        const legacy = old.computeStatus(data);
        assert.equal(legacy.next, guarded || extra.length ? retry : next, kind);
        assert.equal(legacy.events.at(-1).used, !guarded && !extra.length);
        assert.deepEqual(legacy.unexpected_decisions, []);
        const current = computeStatus(data);
        assert.equal(current.next, extra.length ? retry : next);
        assert.equal(current.events.at(-1).used, !extra.length);
        assert.equal(Boolean(current.guarded), guarded);
      }
    }
  }
});
