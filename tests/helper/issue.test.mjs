import assert from "node:assert/strict";
import { test } from "node:test";
import { computeIssueStatus, computeStatus, issueVersion } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { HEAD, REQ, marker, review, snapshot, userRequest } from "./fixtures.mjs";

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
const version = (comments, options) => issueVersion(issueSnapshot(comments, options));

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
      : { url: `https://github.com/example/project/pull/${number}`, state, draft: false, head_ref: `feature-${number}`, is_cross_repository: false, author: "maintainer", author_type: "User", body, ...pull },
  };
}

test("an open Issue without a linked pull request waits for its start", () => {
  const result = state([]);
  assert.equal(result.target.kind, "issue");
  assert.equal(result.target.state, "open");
  assert.match(result.target.issue_version, /^sha256:[0-9a-f]{64}$/);
  assert.equal(result.state, "waiting_start");
  assert.deepEqual(result.state_reasons, ["no_open_pull_request"]);
  assert.equal(result.next, "start");
  assert.deepEqual(result.pull_requests, { complete: true, current: null, linked: [], mentioned: [] });
});

test("the version follows the title, the body, and the plans, and not requests to the user", () => {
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

  // Nobody without push permission changes the version, and no bot does. An
  // author whose permission could not be checked does, so that a failed
  // check never changes it.
  assert.equal(version([{ body: plan(), author: "outsider" }]), base);
  assert.equal(version([{ body: plan(), author: "helper[bot]", author_type: "Bot" }]), base);
  assert.notEqual(version([{ body: plan(), author: "stranger" }]), base);
  // A plan quoted as an example is not a plan.
  assert.equal(version(["例:\n\n```html\n" + marker("issue-plan", { route: "plan" }) + "\n```"]), base);

  // Recording a request, its answer, or any other comment leaves it as it is.
  const asked = userRequest("waiting", { head_sha: base, workflow_id: "none" });
  const answered = userRequest("answered", { head_sha: base, workflow_id: "none" });
  assert.equal(version([asked, answered, "進めてください。"]), base);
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

  const answered = state([ask("waiting"), ask("answered")]);
  assert.equal(answered.state, "waiting_start");
  assert.equal(answered.user_requests[0].result_head_sha, current);
  assert.equal(answered.user_requests[0].for_current_version, true);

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

test("two open linked pull requests, or one that cannot be trusted, stop the Issue", () => {
  const two = state([], { mentions: [mention(21, { body: link(45) }), mention(22, { body: link(45), draft: true })] });
  assert.equal(two.state, "stopped");
  assert.deepEqual(two.state_reasons, ["multiple_open_pull_requests"]);
  assert.equal(two.state_without_stop, "pull_request_open");
  assert.equal(two.pull_requests.current, null);

  for (const [pull, reasons] of [
    [{ is_cross_repository: true }, ["fork"]],
    [{ author: "outsider" }, ["author_no_push_permission"]],
    [{ author: "stranger" }, ["author_permission_unverified"]],
    [{ author: "helper[bot]", author_type: "Bot" }, ["author_is_bot"]],
  ]) {
    const result = state([], { mentions: [mention(21, { body: link(45), ...pull })] });
    assert.deepEqual(result.state_reasons, ["untrusted_open_pull_request"], reasons.join());
    assert.deepEqual(result.pull_requests.linked[0].reasons, reasons);
    assert.equal(result.pull_requests.current, null);
  }
});

test("merged and closed linked pull requests are listed and do not decide the state", () => {
  const result = state([], { mentions: [mention(21, { body: link(45, "plan"), state: "merged" }), mention(22, { body: link(45), state: "closed" })] });
  assert.equal(result.state, "waiting_start");
  assert.deepEqual(result.pull_requests.linked.map((item) => [item.number, item.state, item.scope]), [[21, "merged", "plan"], [22, "closed", "partial"]]);

  // One merged and one open: the open one is the current one.
  const open = state([], { mentions: [mention(21, { body: link(45), state: "merged" }), mention(23, { body: link(45, "full") })] });
  assert.equal(open.state, "pull_request_open");
  assert.equal(open.pull_requests.current, 23);
});

test("a repeated or malformed link record links nothing", () => {
  const twice = state([], { mentions: [mention(21, { body: `${link(45)}\n\n${marker("issue-link", { issue: 45, scope: "full" })}` })] });
  assert.equal(twice.state, "waiting_start");
  assert.deepEqual(twice.pull_requests.mentioned.map((item) => item.number), [21]);
  assert.deepEqual(twice.diagnostics, [{ pull_request: 21, problem: "repeated_issue_link", issue: 45 }]);

  const malformed = state([], { mentions: [mention(21, { body: marker("issue-link", { issue: 45, scope: "done" }) })] });
  assert.equal(malformed.state, "waiting_start");
  assert.equal(malformed.diagnostics[0].problem, "malformed_record");
  assert.equal(malformed.diagnostics[0].record, "issue-link");

  // A record quoted as an example links nothing either.
  const quoted = state([], { mentions: [mention(21, { body: "```html\n" + marker("issue-link", { issue: 45, scope: "full" }) + "\n```" })] });
  assert.equal(quoted.state, "waiting_start");
});

test("lists that could not be read to the end stop the Issue, and no version is given without every comment", () => {
  const comments = state([], { events_truncated: true });
  assert.equal(comments.state, "stopped");
  assert.deepEqual(comments.state_reasons, ["events_incomplete"]);
  assert.equal(comments.target.issue_version, null);

  const mentions = state([], { mentions_truncated: true, mentions: [mention(21, { body: link(45) })] });
  assert.deepEqual(mentions.state_reasons, ["pull_requests_incomplete"]);
  assert.equal(mentions.pull_requests.complete, false);
  // The pull request that was found is still reported.
  assert.equal(mentions.pull_requests.current, 21);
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
  assert.deepEqual(computeStatus(snapshot()).target.issue_links, []);
});
