import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { computeIssueStatus, computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { HEAD, REQ, checkRequest, marker, review, snapshot, userRequest, userResult } from "./fixtures.mjs";

// What `status` reads about an Issue, with comments given as for a pull
// request, and the pull requests that mention it.
function issueSnapshot(comments = [], { title = "Start from an Issue", body = "## 目的\n\nIssue から始める。", mentions = [], ...overrides } = {}) {
  const { events, permissions, edit_source } = snapshot(comments);
  return {
    repository: "example/project",
    number: 45,
    issue: { url: "https://github.com/example/project/issues/45", state: "open", state_reason: null, title, body },
    events,
    events_truncated: false,
    mentions,
    mentions_truncated: false,
    permissions,
    edit_source,
    ...overrides,
  };
}

const state = (comments, options) => computeIssueStatus(issueSnapshot(comments, options));
const version = (comments, options) => state(comments, options).target.issue_version;

const plan = (text = "実装方針") => `## 実装方針\n\n${text}\n\n${marker("issue-plan", { route: "plan" })}`;
const link = (issue, scope = "partial") => `## 対象 Issue\n\n- 実装対象: #${issue}\n\n${marker("issue-link", { issue, scope })}`;

// A pull request that mentions the Issue. With `body`, it was read in full,
// as `status` does for one whose body names the Issue in a link record.
function mention(number, { body = null, state = "open", ...pull } = {}) {
  return {
    number,
    url: `https://github.com/example/project/pull/${number}`,
    state,
    pull: body === null
      ? null
      : { url: `https://github.com/example/project/pull/${number}`, state, draft: false, head_ref: `feature-${number}`, is_cross_repository: false, author: "maintainer", author_type: "User", body, body_edited: false, ...pull },
  };
}

test("an open Issue without a linked pull request waits for its start", () => {
  const result = state([]);
  assert.equal(result.target.kind, "issue");
  assert.equal(result.target.state, "open");
  assert.match(result.target.issue_version, /^sha256:[0-9a-f]{64}$/);
  assert.equal(result.state, "waiting_start");
  assert.deepEqual(result.state_reasons, ["no_pull_request"]);
  assert.equal(result.next, "start");
  assert.deepEqual(result.pull_requests, { complete: true, current: null, linked: [], mentioned: [] });
});

test("the version follows the title, the body, the plans, and the decisions of the user that were taken", () => {
  const base = version([]);
  assert.equal(version([]), base, "the same records give the same version");
  assert.notEqual(version([], { title: "Another title" }), base);
  assert.notEqual(version([], { body: "## 目的\n\n別の目的。" }), base);

  const planned = version([plan()]);
  assert.notEqual(planned, base);
  // A plan written again, or an edited one, changes the version; the edit
  // makes the record untrusted, and its text is no longer the one agreed to.
  assert.notEqual(version([plan(), plan("新しい方針")]), planned);
  assert.notEqual(version([{ body: plan("編集した方針"), edited: true }]), planned);
  // A plan is identified by its comment, not only by its text.
  assert.notEqual(version([{ body: plan(), rest_id: 900, id: "issue_comment:900" }]), planned);

  // Nobody without push permission changes the version, and no bot does.
  // Reading an Issue stops with an error before an author's permission is
  // left unknown, so such a plan is never counted either.
  assert.equal(version([{ body: plan(), author: "outsider" }]), base);
  assert.equal(version([{ body: plan(), author: "helper[bot]", author_type: "Bot" }]), base);
  assert.equal(version([{ body: plan(), author: "stranger" }]), base);
  // A plan quoted as an example is not a plan, nor is a malformed one, nor
  // one that shares its comment with another record.
  assert.equal(version(["例:\n\n```html\n" + marker("issue-plan", { route: "plan" }) + "\n```"]), base);
  assert.equal(version([`## 実装方針\n\n${marker("issue-plan", { route: "direct" })}`]), base);
  assert.equal(version([`${plan()}\n\n${marker("issue-plan", { route: "split" })}`]), base);

  // A request, a declined one, or any other comment leaves it as it is.
  const asked = userRequest("waiting", { head_sha: base, workflow_id: "none" });
  const declined = userRequest("declined", { head_sha: base, workflow_id: "none" });
  assert.equal(version([asked, declined, "進めてください。"]), base);
  // A decision the user took changes it, and so does one whose requirement
  // the user changed.
  for (const said of ["answered", "withdrawn"]) {
    assert.notEqual(version([asked, userRequest(said, { head_sha: base, workflow_id: "none" })]), base, said);
  }
});

test("the version without the body follows everything but the body", () => {
  const without = (comments, options) => state(comments, options).target.issue_version_without_body;
  const base = without([]);
  assert.match(base, /^sha256:[0-9a-f]{64}$/);
  // It is another value than the version, and an edit of the body, which
  // changes the version, leaves it as it is.
  assert.notEqual(base, version([]));
  assert.notEqual(version([], { body: "## 目的\n\n別の目的。" }), version([]));
  assert.equal(without([], { body: "## 目的\n\n別の目的。" }), base);
  // The title, a plan, and a decision of the user that was taken change it,
  // as they change the version.
  assert.notEqual(without([], { title: "Another title" }), base);
  const planned = without([plan()]);
  assert.notEqual(planned, base);
  assert.notEqual(without([{ body: plan("編集した方針"), edited: true }]), planned);
  const asked = userRequest("waiting", { head_sha: version([]), workflow_id: "none" });
  const answered = userRequest("answered", { head_sha: version([]), workflow_id: "none" });
  const decided = without([asked, answered]);
  assert.notEqual(decided, base);
  // Whether a plan or a decision counts goes by who can push now: with the
  // same comments, the value changes when the author's permission does.
  const by = (author) => (body) => ({ body, author });
  assert.equal(without([by("outsider")(plan())]), base);
  assert.equal(without([by("outsider")(asked), by("outsider")(answered)]), base);
  assert.equal(without([by("maintainer")(plan())]), planned);
  // What leaves the version as it is leaves this one too.
  assert.equal(without([asked, userRequest("declined", { head_sha: version([]), workflow_id: "none" }), "進めてください。"]), base);
  // No version, no version without the body: records may be missing.
  assert.equal(state([], { events_truncated: true }).target.issue_version_without_body, null);
  // A closed Issue has both.
  const closed = computeIssueStatus({ ...issueSnapshot([]), issue: { ...issueSnapshot([]).issue, state: "closed", state_reason: "completed" } });
  assert.deepEqual([closed.state, closed.target.issue_version, closed.target.issue_version_without_body], ["closed", version([]), base]);
});

test("an answer of the user is for the current version until the version changes after it", () => {
  const base = version([]);
  const ask = (said, extra = {}) => userRequest(said, { workflow_id: "none", ...extra });
  const SECOND = "44444444-4444-4444-8444-444444444444";
  const answered = [ask("waiting", { head_sha: base }), ask("answered", { head_sha: base })];
  const decided = state(answered);
  // Recording the answer made it part of the version, and it is still the
  // answer for the version there is now.
  assert.notEqual(decided.target.issue_version, base);
  assert.equal(decided.user_requests[0].result_head_sha, base);
  assert.equal(decided.user_requests[0].for_current_version, true);

  // A plan, or a change of the body, after it makes it an answer for an
  // earlier version.
  assert.equal(state([...answered, plan()]).user_requests[0].for_current_version, false);
  assert.equal(state(answered, { body: "## 目的\n\n変わった目的。" }).user_requests[0].for_current_version, false);
  // So does a later decision, which is then the one for the current version.
  const later = state([...answered, ask("waiting", { request_id: SECOND, head_sha: decided.target.issue_version }), ask("answered", { request_id: SECOND, head_sha: decided.target.issue_version })]);
  assert.deepEqual(later.user_requests.map((request) => request.for_current_version), [false, true]);
  // A request that the user declined takes no decision, and changes nothing.
  const refused = state([...answered, ask("waiting", { request_id: SECOND, head_sha: decided.target.issue_version }), ask("declined", { request_id: SECOND, head_sha: decided.target.issue_version })]);
  assert.equal(refused.target.issue_version, decided.target.issue_version);
  assert.deepEqual(refused.user_requests.map((request) => request.for_current_version), [true, true]);
  // An answer recorded for any other version than the one before it is not
  // for the current version.
  assert.equal(state([ask("waiting", { head_sha: base }), ask("answered", { head_sha: decided.target.issue_version })]).user_requests[0].for_current_version, false);
});

test("an answer is for the current version only while no decision taken after it changed", () => {
  const base = version([]);
  const SECOND = "44444444-4444-4444-8444-444444444444";
  const THIRD = "55555555-5555-4555-8555-555555555555";
  const ask = (said, extra = {}) => userRequest(said, { workflow_id: "none", ...extra });
  const at = (rest_id, body) => ({ body, rest_id, id: `issue_comment:${rest_id}` });
  // A is answered, and B is answered for the version with A.
  const first = [at(901, ask("waiting", { head_sha: base })), at(902, ask("answered", { head_sha: base }))];
  const withA = state(first).target.issue_version;
  const both = [...first, at(903, ask("waiting", { request_id: SECOND, head_sha: withA })), at(904, ask("answered", { request_id: SECOND, head_sha: withA }))];
  const withAB = state(both).target.issue_version;
  assert.deepEqual(state(both).user_requests.map((request) => request.for_current_version), [false, true]);
  // The answer to A is then turned into a refusal: A is no longer part of
  // the version that B was given for, so B is not for the current version.
  const undone = state([...both, at(905, ask("declined", { head_sha: withAB }))]);
  assert.notEqual(undone.target.issue_version, withAB);
  assert.deepEqual(undone.user_requests.map((request) => [request.state, request.for_current_version]), [["declined", true], ["answered", false]]);
  // Another request that is declined without an earlier answer changes no
  // decision, and B stays the answer for the current version.
  const other = state([...both, at(905, ask("waiting", { request_id: THIRD, head_sha: withAB })), at(906, ask("declined", { request_id: THIRD, head_sha: withAB }))]);
  assert.equal(other.target.issue_version, withAB);
  assert.deepEqual(other.user_requests.map((request) => request.for_current_version), [false, true, true]);
});

test("an answer given again to the same request is for the version with the earlier answer", () => {
  const base = version([]);
  const ask = (said, extra = {}) => userRequest(said, { workflow_id: "none", ...extra });
  // The user answers, and then corrects the answer on the same request. The
  // version holds the newest answer only, and the corrected one was given
  // for the version that held the first.
  const first = [ask("waiting", { head_sha: base }), ask("answered", { head_sha: base })];
  const withFirst = state(first).target.issue_version;
  const corrected = (head_sha) => state([...first, { body: ask("answered", { head_sha }), rest_id: 950, id: "issue_comment:950" }]);
  const again = corrected(withFirst);
  assert.notEqual(again.target.issue_version, withFirst);
  assert.equal(again.user_requests.length, 1);
  assert.equal(again.user_requests[0].result_head_sha, withFirst);
  assert.equal(again.user_requests[0].for_current_version, true);
  // Given for the version before the first answer, it is not.
  assert.equal(corrected(base).user_requests[0].for_current_version, false);
  // Neither is it when the corrected answer is declined: the request then
  // took no decision, and the version is the one without any.
  const declined = state([...first, { body: ask("declined", { head_sha: withFirst }), rest_id: 950, id: "issue_comment:950" }]);
  assert.equal(declined.target.issue_version, base);
  assert.equal(declined.user_requests[0].state, "declined");
  // The refusal itself was given for the version just before it, and only
  // it changed the version since: it is for the current version. A required
  // request that is declined still stops the Issue.
  assert.equal(declined.user_requests[0].for_current_version, true);
  assert.equal(declined.state, "stopped");
  assert.deepEqual(declined.state_reasons, ["user_request_declined"]);
  // Without every comment there is no version, and nothing is for it.
  const unknown = state([...first, { body: ask("answered", { head_sha: withFirst }), rest_id: 950, id: "issue_comment:950" }], { events_truncated: true });
  assert.equal(unknown.target.issue_version, null);
  assert.deepEqual(unknown.user_requests.map((request) => request.for_current_version), [false]);
});

// A request that names two things to check, each answered by a result of its
// own, as posts with IDs that stay when one of them is edited.
const NONE = { workflow_id: "none" };
const CHECKS = "V1=not_checked,V2=not_checked";
const said = (checks, extra = {}) => userResult("verification", { ...NONE, checks, verified_sha: HEAD, ...extra });
function posted(contents) {
  const comments = [];
  for (const [index, content] of contents.entries()) {
    const head_sha = version(comments);
    comments.push({ body: content(head_sha), rest_id: 900 + index, id: `issue_comment:${900 + index}` });
  }
  return comments;
}
const versions = ({ target }) => [target.issue_version, target.issue_version_without_body];
const edited = (comments, index) => comments.map((comment, at) => (at === index ? { ...comment, edited: true } : comment));

test("the version follows every result that a thing to check goes by", () => {
  const SECOND = "44444444-4444-4444-8444-444444444444";
  const comments = posted([
    (head_sha) => checkRequest(CHECKS, { ...NONE, head_sha }),
    (head_sha) => said("V1=failed,V2=not_checked", { head_sha }),
    (head_sha) => said("V1=passed,V2=not_checked", { head_sha }),
    (head_sha) => said("V1=not_checked,V2=passed", { head_sha }),
    (head_sha) => userRequest("waiting", { ...NONE, request_id: SECOND, head_sha }),
    (head_sha) => userResult("decision", { ...NONE, request_id: SECOND, head_sha }),
  ]);
  const before = state(comments);
  assert.deepEqual(before.user_requests.map((request) => [request.state, request.for_current_version]), [["answered", false], ["answered", true]]);
  // The correction of V1 is edited, so V1 goes by the earlier result again.
  // The decision was taken on what is no longer so.
  const after = state(edited(comments, 2));
  assert.deepEqual([before, after].map((found) => found.user_requests[0].verified[0].result), ["passed", "failed"]);
  for (const [index, value] of versions(after).entries()) {
    assert.notEqual(value, versions(before)[index]);
  }
  assert.deepEqual(after.user_requests.map((request) => request.for_current_version), [false, false]);
  // The result that the correction replaced counts for nothing.
  const without = state(edited(comments, 1));
  assert.deepEqual(versions(without), versions(before));
  // A result that two things go by counts once (docs/helper.md gives the
  // digest).
  const whole = posted([(head_sha) => checkRequest(CHECKS, { ...NONE, head_sha }), (head_sha) => said("V1=passed,V2=passed", { head_sha })]);
  const { title, body } = issueSnapshot().issue;
  const content = JSON.stringify({ title, body, plans: [], decisions: [{ id: 901, body: whole[1].body }] });
  assert.equal(version(whole), `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`);
});

test("what was checked counts for the version while the rest waits, and when it is declined or no longer needed", () => {
  const ask = (head_sha) => checkRequest(CHECKS, { ...NONE, head_sha });
  const part = (head_sha) => said("V1=passed,V2=not_checked", { head_sha });
  const end = (name) => (head_sha) => said(CHECKS, { head_sha, state: name, verified_sha: "none" });
  const base = version([]);
  // Nothing was checked: neither the request nor a refusal changes it.
  assert.equal(version(posted([ask])), base);
  assert.equal(version(posted([ask, end("declined")])), base);
  const partial = state(posted([ask, part]));
  assert.deepEqual([partial.user_requests[0].state, partial.user_requests[0].for_current_version], ["partial", true]);
  assert.notEqual(partial.target.issue_version, base);
  for (const name of ["declined", "withdrawn"]) {
    const comments = posted([ask, part, end(name)]);
    const ended = state(comments);
    assert.deepEqual([ended.user_requests[0].state, ended.user_requests[0].verified[0].result, ended.user_requests[0].for_current_version], [name, "passed", true]);
    assert.notEqual(ended.target.issue_version, partial.target.issue_version);
    // What was checked is gone by still, so its loss shows.
    assert.notEqual(version(edited(comments, 1)), ended.target.issue_version);
  }
  // A whole answer that the user takes back changes the version too.
  const whole = posted([ask, (head_sha) => said("V1=passed,V2=passed", { head_sha }), end("declined")]);
  assert.notEqual(version(whole), version(whole.slice(0, 2)));
});

test("an answer to a part of an old request on an Issue keeps the stop when the rest is asked for first", () => {
  const REST = "77777777-7777-4777-8777-777777777777";
  const options = { mentions: [mention(21, { body: link(45, "full") })] };
  const old = (head_sha) => userRequest("waiting", { ...NONE, head_sha });
  const part = (head_sha) => said("none", { head_sha });
  const rest = (head_sha) => checkRequest("V1=not_checked", { ...NONE, request_id: REST, head_sha });
  const answer = (head_sha) => said("V1=passed", { request_id: REST, head_sha });
  const comments = posted([old, rest, part, answer]);
  for (const count of [1, 2, 3]) {
    const { next, state_reasons } = state(comments.slice(0, count), options);
    assert.deepEqual([next, state_reasons], ["user", ["user_request_waiting"]], count);
  }
  assert.equal(state(comments, options).next, "pull_request");
  // With the result alone the Issue would go on without the rest.
  assert.equal(state(posted([old, part]), options).next, "pull_request");
});

test("a required request on an Issue stops it until the user answers", () => {
  const current = version([]);
  const ask = (said, extra = {}) => userRequest(said, { head_sha: current, workflow_id: "none", ...extra });

  const waiting = state([ask("waiting")]);
  assert.equal(waiting.state, "stopped");
  assert.deepEqual(waiting.state_reasons, ["user_request_waiting"]);
  assert.equal(waiting.state_without_stop, "waiting_start");
  assert.equal(waiting.next, "user");
  assert.equal(waiting.user_requests[0].request_id, REQ);
  assert.equal(waiting.user_requests[0].for_current_version, true);

  const declined = state([ask("waiting"), ask("declined")]);
  assert.deepEqual(declined.state_reasons, ["user_request_declined"]);

  // When the comments could not be read to the end, the wait is still
  // reported, after the reason that comes first: there is no version to
  // record an answer for, and an answer may be among those not read.
  const unread = state([ask("waiting")], { events_truncated: true });
  assert.equal(unread.state, "stopped");
  assert.deepEqual(unread.state_reasons, ["events_incomplete", "user_request_waiting"]);
  assert.equal(unread.target.issue_version, null);

  const answered = state([ask("waiting"), ask("answered")]);
  assert.equal(answered.state, "waiting_start");
  assert.equal(answered.user_requests[0].result_head_sha, current);
  assert.equal(answered.user_requests[0].for_current_version, true);
  assert.notEqual(answered.target.issue_version, current);

  // After the Issue is edited, the answer is for an earlier version.
  const edited = state([ask("waiting"), ask("answered")], { body: "## 目的\n\n変わった目的。" });
  assert.equal(edited.state, "waiting_start");
  assert.equal(edited.user_requests[0].for_current_version, false);

  // An answer for the version that is current counts as such, also when the
  // request was made for an earlier one.
  const earlier = `sha256:${"0".repeat(64)}`;
  const later = state([ask("waiting", { head_sha: earlier }), ask("answered")]);
  assert.equal(later.user_requests[0].head_sha, earlier);
  assert.equal(later.user_requests[0].for_current_version, true);

  // A request that is not required does not stop anything.
  assert.equal(state([ask("waiting", { required: "no" })]).state, "waiting_start");
});

test("on an Issue, only trusted requests that name an Issue version, and plans, are records", () => {
  const current = version([]);
  // A request for the head of a pull request belongs on that pull request.
  const shaRequest = state([userRequest("waiting", { head_sha: HEAD })]);
  assert.equal(shaRequest.state, "waiting_start");
  assert.deepEqual(shaRequest.user_requests, []);
  assert.equal(shaRequest.diagnostics[0].problem, "not_an_issue_version");
  assert.equal(shaRequest.events[0].used, false);

  // An edited request, and one from outside, are not used.
  const edited = state([{ body: userRequest("waiting", { head_sha: current }), edited: true }]);
  assert.equal(edited.state, "waiting_start");
  assert.equal(edited.diagnostics[0].problem, "untrusted_record");
  assert.equal(state([{ body: userRequest("waiting", { head_sha: current }), author: "outsider" }]).state, "waiting_start");

  // A review record on an Issue decides nothing.
  const reviewed = state([review("changes_requested", "F1=open")]);
  assert.equal(reviewed.state, "waiting_start");
  assert.equal(reviewed.diagnostics[0].problem, "record_not_for_issue");

  // A plan is a record of the Issue.
  const planned = state([plan()]);
  assert.deepEqual(planned.diagnostics, []);
  assert.equal(planned.events[0].used, true);
});

test("only a pull request with a link record for the Issue is linked to it", () => {
  const result = state([], {
    mentions: [
      // It names the parent Epic, or the Issue only in passing.
      mention(16, { state: "merged" }),
      mention(20, { body: `親 Epic: #16、実装対象: #44\n\n${marker("issue-link", { issue: 44, scope: "full" })}` }),
      mention(21, { body: link(45, "partial") }),
    ],
  });
  assert.equal(result.state, "pull_request_open");
  assert.deepEqual(result.state_reasons, ["open_pull_request"]);
  assert.equal(result.next, "pull_request");
  assert.equal(result.pull_requests.current, 21);
  assert.deepEqual(result.pull_requests.linked, [
    { number: 21, url: "https://github.com/example/project/pull/21", state: "open", draft: false, head_ref: "feature-21", scope: "partial", trusted: true, reasons: [] },
  ]);
  assert.deepEqual(result.pull_requests.mentioned.map((item) => [item.number, item.state]), [[16, "merged"], [20, "open"]]);
});

// The ways a linked pull request cannot be trusted, each with its reason.
const UNTRUSTED = [
  [{ is_cross_repository: true }, ["fork"]],
  [{ author: "outsider" }, ["author_no_push_permission"]],
  [{ author: "stranger" }, ["author_permission_unverified"]],
  [{ author: "helper[bot]", author_type: "Bot" }, ["author_is_bot"]],
  // Its link record may not be the one its author wrote.
  [{ body_edited: true }, ["body_edited"]],
  [{ body_edited: null }, ["body_edit_status_unknown"]],
];
const merged = (number, scope = "partial", pull = {}) => mention(number, { body: link(45, scope), state: "merged", ...pull });
const opened = (number, scope = "partial", pull = {}) => mention(number, { body: link(45, scope), ...pull });
const linkedTo = (...mentions) => state([], { mentions });

test("next to merged parts, the Issue goes on with its one open pull request", () => {
  for (const [label, mentions, current] of [
    ["one merged part", [merged(21), opened(23, "full")], 23],
    ["two merged parts", [merged(21), merged(22), opened(24)], 24],
    // The open one need not be the newest.
    ["an open one before the merged part", [opened(20, "partial", { draft: true }), merged(21)], 20],
  ]) {
    const result = linkedTo(...mentions);
    assert.equal(result.state, "pull_request_open", label);
    assert.deepEqual(result.state_reasons, ["open_pull_request"], label);
    assert.equal(result.next, "pull_request", label);
    assert.equal(result.pull_requests.current, current, label);
    assert.ok(!("state_without_stop" in result), label);
  }
  // Every linked one is still listed, with what its record says.
  assert.deepEqual(linkedTo(merged(21), merged(22), opened(24)).pull_requests.linked.map((item) => [item.number, item.state, item.scope, item.trusted]), [
    [21, "merged", "partial", true],
    [22, "merged", "partial", true],
    [24, "open", "partial", true],
  ]);
  // A required request that waits stops it all the same.
  const current = version([]);
  const waiting = state([userRequest("waiting", { head_sha: current, workflow_id: "none" })], { mentions: [merged(21), opened(23)] });
  assert.deepEqual([waiting.state, waiting.state_reasons, waiting.state_without_stop], ["stopped", ["user_request_waiting"], "pull_request_open"]);
  // The stop names no pull request, and the edit of a merged part is still
  // there for the Skill to tell.
  const edited = state([userRequest("waiting", { head_sha: current, workflow_id: "none" })], { mentions: [merged(21, "partial", { body_edited: true }), opened(23)] });
  assert.deepEqual([edited.state_reasons, edited.next], [["user_request_waiting"], "user"]);
  assert.deepEqual(edited.pull_requests.linked.map((item) => [item.number, item.reasons]), [[21, ["body_edited"]], [23, []]]);
});

// A dedicated session that began from an Issue goes by `next` as well: the
// pull request alone stays named when the Issue stops (Issue #69).
test("the open pull request stays named while the Issue waits, was not read to the end, or is closed", () => {
  const mentions = [opened(23)];
  const closed = { ...issueSnapshot().issue, state: "closed", state_reason: "completed" };
  for (const [next, result] of [
    ["pull_request", state([], { mentions })],
    ["user", state([userRequest("waiting", { head_sha: version([]), workflow_id: "none" })], { mentions })],
    ["user", state([], { mentions, mentions_truncated: true })],
    ["none", state([], { mentions, issue: closed })],
  ]) {
    assert.deepEqual([result.next, result.pull_requests.current], [next, 23]);
  }
});

test("merged parts alone leave the Issue waiting for its start", () => {
  for (const mentions of [[merged(21), merged(22)], [merged(21), merged(22), merged(24)]]) {
    const result = linkedTo(...mentions);
    assert.equal(result.state, "waiting_start");
    assert.deepEqual(result.state_reasons, ["merged_pull_request"]);
    assert.equal(result.next, "start");
    assert.equal(result.pull_requests.current, null);
    assert.equal(result.pull_requests.linked.length, mentions.length);
  }
});

test("two open pull requests stop the Issue, whatever else is linked", () => {
  for (const mentions of [[opened(21), opened(22, "partial", { draft: true })], [merged(20), opened(21), opened(22)]]) {
    const two = linkedTo(...mentions);
    assert.equal(two.state, "stopped");
    assert.deepEqual(two.state_reasons, ["multiple_pull_requests"]);
    assert.equal(two.state_without_stop, "pull_request_open");
    assert.equal(two.next, "user");
    assert.equal(two.pull_requests.current, null);
  }
});

test("next to another, a closed pull request, or a merged one that is no part, stops the Issue", () => {
  const closed = (number) => mention(number, { body: link(45), state: "closed" });
  for (const [label, mentions, without] of [
    // What a merged one that did the whole left open is the user's to say.
    ["merged whole and open", [merged(21, "full"), opened(23)], "pull_request_open"],
    ["merged plan and open", [merged(21, "plan"), opened(23)], "pull_request_open"],
    ["closed and open", [closed(21), opened(23)], "pull_request_open"],
    ["merged part, closed, and open", [merged(20), closed(21), opened(23)], "pull_request_open"],
    ["merged part and closed", [merged(21), closed(22)], "waiting_start"],
    ["merged part and merged whole", [merged(21), merged(22, "full")], "waiting_start"],
    ["two closed", [closed(21), closed(22)], "waiting_start"],
    // A record that links nothing says nothing of a part.
    ["merged with a malformed record and open", [mention(21, { body: marker("issue-link", { issue: 45, scope: "done" }), state: "merged" }), opened(23)], "pull_request_open"],
  ]) {
    const result = linkedTo(...mentions);
    assert.equal(result.state, "stopped", label);
    assert.deepEqual(result.state_reasons, ["multiple_pull_requests"], label);
    assert.equal(result.state_without_stop, without, label);
    assert.equal(result.next, "user", label);
    assert.equal(result.pull_requests.current, null, label);
  }
});

test("an open pull request that cannot be trusted stops the Issue, also next to merged parts", () => {
  for (const [pull, reasons] of UNTRUSTED) {
    const result = linkedTo(opened(21, "partial", pull));
    assert.deepEqual(result.state_reasons, ["untrusted_open_pull_request"], reasons.join());
    assert.deepEqual(result.pull_requests.linked[0].reasons, reasons);
    assert.equal(result.pull_requests.current, null);

    const afterParts = linkedTo(merged(19), merged(20), opened(21, "partial", pull));
    assert.equal(afterParts.state, "stopped", reasons.join());
    assert.deepEqual(afterParts.state_reasons, ["untrusted_open_pull_request"], reasons.join());
    assert.equal(afterParts.state_without_stop, "pull_request_open");
    assert.equal(afterParts.pull_requests.current, null);
  }
});

// Which reasons a merged part may have is one list in status.mjs
// (REASONS_A_MERGED_PART_MAY_HAVE): an edited body, and no other.
test("a merged part whose body was edited still counts, and the edit is reported", () => {
  const edited = { body_edited: true };
  const withOpen = linkedTo(merged(21, "partial", edited), opened(23));
  assert.deepEqual([withOpen.state, withOpen.state_reasons, withOpen.next], ["pull_request_open", ["open_pull_request"], "pull_request"]);
  assert.equal(withOpen.pull_requests.current, 23);
  // The Skill tells the user of the edit from what is listed here.
  assert.deepEqual(withOpen.pull_requests.linked.map((item) => [item.number, item.state, item.trusted, item.reasons]), [[21, "merged", false, ["body_edited"]], [23, "open", true, []]]);

  const alone = linkedTo(merged(21, "partial", edited), merged(22));
  assert.deepEqual([alone.state, alone.state_reasons, alone.next], ["waiting_start", ["merged_pull_request"], "start"]);
  assert.deepEqual(linkedTo(merged(21, "partial", edited), merged(22, "partial", edited), opened(24)).pull_requests.current, 24);

  // The edit excuses nothing else: not another scope, not a second reason,
  // and not an open one that was edited.
  for (const [label, mentions, reasons] of [
    ["edited and whole", [merged(21, "full", edited), opened(23)], ["multiple_pull_requests"]],
    ["edited and of a fork", [merged(21, "partial", { ...edited, is_cross_repository: true }), opened(23)], ["multiple_pull_requests"]],
    ["edited and open", [merged(21, "partial", edited), opened(23, "partial", edited)], ["untrusted_open_pull_request"]],
  ]) {
    const result = linkedTo(...mentions);
    assert.deepEqual([result.state, result.state_reasons, result.pull_requests.current], ["stopped", reasons, null], label);
  }
});

test("a merged pull request that cannot be trusted for another reason is no part that is done", () => {
  for (const [pull, reasons] of UNTRUSTED.filter(([, reasons]) => reasons[0] !== "body_edited")) {
    const withOpen = linkedTo(merged(21, "partial", pull), opened(23));
    assert.equal(withOpen.state, "stopped", reasons.join());
    assert.deepEqual(withOpen.state_reasons, ["multiple_pull_requests"], reasons.join());
    assert.equal(withOpen.pull_requests.current, null);
    assert.deepEqual(withOpen.pull_requests.linked.map((item) => [item.number, item.trusted, item.reasons]), [[21, false, reasons], [23, true, []]]);

    const alone = linkedTo(merged(21, "partial", pull), merged(22));
    assert.deepEqual([alone.state, alone.state_reasons, alone.state_without_stop], ["stopped", ["multiple_pull_requests"], "waiting_start"], reasons.join());

    // The only linked one, it is listed as before, and the Issue waits.
    const single = linkedTo(merged(21, "partial", pull));
    assert.deepEqual([single.state, single.state_reasons], ["waiting_start", ["merged_pull_request"]], reasons.join());
  }
  // Five reasons are left: whether a body was edited must be known.
  assert.equal(UNTRUSTED.filter(([, reasons]) => reasons[0] !== "body_edited").length, 5);
});

test("one merged or closed linked pull request is listed, and the Issue waits for its start", () => {
  for (const [pullState, reason] of [["merged", "merged_pull_request"], ["closed", "closed_pull_request"]]) {
    const result = state([], { mentions: [mention(21, { body: link(45, "plan"), state: pullState })] });
    assert.equal(result.state, "waiting_start");
    assert.deepEqual(result.state_reasons, [reason]);
    assert.equal(result.pull_requests.current, null);
    assert.deepEqual(result.pull_requests.linked.map((item) => [item.number, item.state, item.scope]), [[21, pullState, "plan"]]);
  }
});

test("a pull request whose link record for the Issue is repeated or malformed is linked, and cannot be gone on with", () => {
  const unusable = (body) => state([], { mentions: [mention(21, { body })] });
  const twice = unusable(`${link(45)}\n\n${marker("issue-link", { issue: 45, scope: "full" })}`);
  assert.equal(twice.state, "stopped");
  assert.deepEqual(twice.state_reasons, ["untrusted_open_pull_request"]);
  assert.deepEqual(twice.pull_requests.linked.map((item) => [item.number, item.scope, item.reasons]), [[21, null, ["link_record_unusable"]]]);
  assert.deepEqual(twice.diagnostics, [{ pull_request: 21, problem: "repeated_issue_link", issue: 45 }]);

  const malformed = unusable(marker("issue-link", { issue: 45, scope: "done" }));
  assert.deepEqual(malformed.state_reasons, ["untrusted_open_pull_request"]);
  assert.deepEqual(malformed.diagnostics.map((item) => [item.problem, item.record]), [["malformed_record", "issue-link"]]);

  // A malformed record never leaves the other record of the same Issue in use.
  const mixed = unusable(`${link(45, "full")}\n\n${marker("issue-link", { issue: 45, scope: "ful" })}`);
  assert.deepEqual(mixed.state_reasons, ["untrusted_open_pull_request"]);
  assert.equal(mixed.pull_requests.linked[0].scope, null);
  assert.deepEqual(mixed.diagnostics.map((item) => item.problem), ["malformed_record", "repeated_issue_link"]);

  // A record of another Issue in the same body links that Issue only.
  const other = unusable(`${link(45)}\n\n${marker("issue-link", { issue: 44, scope: "nope" })}`);
  assert.equal(other.state, "pull_request_open");
  assert.equal(other.pull_requests.linked[0].scope, "partial");

  // A record quoted as an example links nothing.
  const quoted = unusable("```html\n" + marker("issue-link", { issue: 45, scope: "full" }) + "\n```");
  assert.equal(quoted.state, "waiting_start");
  assert.deepEqual(quoted.pull_requests.mentioned.map((item) => item.number), [21]);
});

test("lists that could not be read to the end stop the Issue, and no version is given without every comment", () => {
  const comments = state([], { events_truncated: true });
  assert.equal(comments.state, "stopped");
  assert.deepEqual(comments.state_reasons, ["events_incomplete"]);
  assert.equal(comments.target.issue_version, null);

  const mentions = state([], { mentions_truncated: true, mentions: [mention(21, { body: link(45) })] });
  assert.deepEqual(mentions.state_reasons, ["pull_requests_incomplete"]);
  assert.equal(mentions.pull_requests.complete, false);
  // The pull request that was found is still reported, and every comment was
  // read, so the version is known.
  assert.equal(mentions.pull_requests.current, 21);
  assert.equal(mentions.target.issue_version, version([]));

  // Next to merged parts too: another open one may be among those not read.
  const parts = state([], { mentions_truncated: true, mentions: [merged(20), opened(21)] });
  assert.deepEqual([parts.state, parts.state_reasons, parts.state_without_stop, parts.next], ["stopped", ["pull_requests_incomplete"], "pull_request_open", "user"]);
  assert.equal(parts.pull_requests.current, 21);
  const alone = state([], { mentions_truncated: true, mentions: [merged(20), merged(21)] });
  assert.deepEqual([alone.state, alone.state_reasons, alone.state_without_stop], ["stopped", ["pull_requests_incomplete"], "waiting_start"]);
  const both = state([], { mentions_truncated: true, mentions: [merged(20, "full"), opened(21)] });
  assert.deepEqual(both.state_reasons, ["pull_requests_incomplete", "multiple_pull_requests"]);
  assert.equal(both.pull_requests.current, null);
});

test("a closed Issue is reported as closed, whatever else there is", () => {
  const result = state([userRequest("waiting", { head_sha: version([]), workflow_id: "none" })], {
    issue: { url: "https://github.com/example/project/issues/45", state: "closed", state_reason: "completed", title: "t", body: "b" },
    mentions: [mention(21, { body: link(45) }), mention(22, { body: link(45) })],
  });
  assert.equal(result.state, "closed");
  assert.equal(result.target.state_reason, "completed");
  assert.equal(result.next, "none");
  assert.deepEqual(result.state_reasons, []);
});

test("the status of a pull request gives the Issues its body links to", () => {
  const withBody = (body) => computeStatus(snapshot([], { pr: { ...snapshot().pr, body } }));
  assert.deepEqual(withBody(`${link(45, "partial")}\n\n${marker("issue-link", { issue: 23, scope: "full" })}`).target.issue_links, [
    { issue: 45, scope: "partial" },
    { issue: 23, scope: "full" },
  ]);
  assert.deepEqual(withBody("Issue: #57").target.issue_links, []);
  const repeated = withBody(`${link(45)}\n\n${link(45, "full")}`);
  assert.deepEqual(repeated.target.issue_links, []);
  assert.deepEqual(repeated.diagnostics, [{ pull_request: 7, problem: "repeated_issue_link", issue: 45 }]);
  // A malformed record of the same Issue leaves the well-formed one unused too.
  const mixed = withBody(`${link(45, "full")}\n\n${marker("issue-link", { issue: 45, scope: "ful" })}\n\n${link(23)}`);
  assert.deepEqual(mixed.target.issue_links, [{ issue: 23, scope: "partial" }]);
  assert.deepEqual(mixed.diagnostics.map((item) => item.problem), ["malformed_record", "repeated_issue_link"]);
  assert.deepEqual(computeStatus(snapshot()).target.issue_links, []);
});

test("the status of a pull request gives the Issues its merge may close", () => {
  const target = (pr, found) => computeStatus(snapshot([], { pr: { ...snapshot().pr, ...pr }, closing: found })).target;
  const closing = (pr, found) => target(pr, found).closing_issues;
  const read = { commits: ["Add a part\n\nFixes #45", "Refs #16"], linked: [{ number: 46, repository: "example/project" }, { number: 9, repository: "other/project" }] };
  // A keyword in a commit message closes an Issue as one in the body does,
  // also when the body has a correct link record.
  assert.deepEqual(closing({ title: "Close #47", body: `${link(45)}\n\nresolves example/project#48, closes other/project#49` }, read), [45, 46, 47, 48]);
  assert.deepEqual(closing({ title: "t", body: link(45) }, { commits: ["Implement the status"], linked: [] }), []);
  // An Issue of another repository may be closed too: by a keyword with its
  // name or its URL, or by a link GitHub gives. It is given apart, once.
  const elsewhere = target({ title: "Close #47", body: "closes other/project#49, fixes https://github.com/Other/Project/issues/49, resolves https://github.com/other/project/issues/51" }, read);
  assert.deepEqual(elsewhere.closing_issues, [45, 46, 47]);
  assert.deepEqual(elsewhere.closing_issues_elsewhere, ["other/project#49", "other/project#51", "other/project#9"]);
  assert.deepEqual(target({ title: "t", body: "b" }, { commits: [], linked: [] }).closing_issues_elsewhere, []);
  // The name of this repository is compared without case.
  assert.deepEqual(target({ title: "t", body: "closes Example/Project#50" }, { commits: [], linked: [] }).closing_issues, [50]);
  // Unknown when the commits or the links could not be read in full.
  assert.equal(closing({ title: "t", body: "b" }, { commits: null, linked: [] }), null);
  assert.equal(closing({ title: "t", body: "b" }, { commits: [], linked: null }), null);
  assert.equal(target({ title: "t", body: "b" }, { commits: [], linked: null }).closing_issues_elsewhere, null);
  assert.equal(computeStatus(snapshot()).target.closing_issues, null);
  assert.equal(computeStatus(snapshot()).target.closing_issues_elsewhere, null);
});
