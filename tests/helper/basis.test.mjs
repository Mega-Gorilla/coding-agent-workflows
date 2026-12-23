import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLinkedIssues } from "../../skills/dev-cycle/scripts/lib/basis.mjs";
import { computeStatus, computeIssueStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { marker, review, snapshot, userRequest, userResult, WF2 } from "./fixtures.mjs";

const link = (issue) => marker("issue-link", { issue, scope: "partial" });

function linked(number, comments) {
  const { events, permissions, edit_source } = snapshot(comments);
  const data = { repository: "example/project", number, issue: { title: "Title", body: "Body", state: "open" },
    events, permissions, edit_source, mentions: [], mentions_truncated: false, events_truncated: false };
  return { snapshot: data, status: computeIssueStatus(data) };
}

async function joinIssues(posts, issues, body = issues.map((issue) => link(issue.snapshot.number)).join("\n\n")) {
  const data = snapshot(posts);
  data.pr.body = body;
  const status = computeStatus(data);
  await checkLinkedIssues({ snapshot: data, status }, (number) => issues.find((item) => item.snapshot.number === number));
  return status;
}

test("the second linked Issue can block an explicit PR, and malformed links never bypass the check", async () => {
  const first = linked(45, []);
  const version = linked(46, []).status.target.issue_version;
  const other = linked(46, [userRequest("waiting", { head_sha: version, workflow_id: "none" })]);
  const result = await joinIssues([], [first, other]);
  assert.equal(result.next, "user");
  assert.equal(result.request.review_basis, null);
  const repeated = await joinIssues([], [first, first]);
  assert.equal(repeated.next, "user");
  assert.equal(repeated.request.review_basis, null);
});

test("report every blocked target and remove only the waits that have cleared", async () => {
  const at = (issue, ...states) => {
    const fields = { head_sha: linked(issue, []).status.target.issue_version, workflow_id: "none" };
    return linked(issue, states.map((state) => state === "waiting" ? userRequest(state, fields) : userResult("decision", { ...fields, state })));
  };
  const first = at(45, "waiting");
  const second = at(46, "waiting", "declined");
  const blocked = await joinIssues([userRequest("waiting")], [first, second]);
  assert.deepEqual(blocked.blocked_targets, [
    { kind: "pr", number: 7, reasons: ["user_request_waiting"], events: ["issue_comment:100"] },
    { kind: "issue", number: 45, reasons: ["user_request_waiting"], events: ["issue_comment:100"] },
    { kind: "issue", number: 46, reasons: ["user_request_declined"], events: ["issue_comment:101"] },
  ]);
  const held = await joinIssues([], [at(45, "waiting", "answered"), second]);
  assert.deepEqual(held.blocked_targets, blocked.blocked_targets.slice(2));
  assert.deepEqual([held.next, held.request.review_basis], ["user", null]);
  const clear = await joinIssues([], [at(45, "waiting", "answered"), at(46, "waiting", "declined", "answered")]);
  assert.deepEqual([clear.next, clear.blocked_targets], ["review", undefined]);
});

test("an approval without evidence cannot hide an open finding even if its source request became outdated", async () => {
  const missing = review("changes_requested", "F1=open") + "\n<!-- coding-agent-request-id:v1 " + "a".repeat(32) + " -->";
  const approval = review("approved", "F1=resolved", { workflow_id: WF2 });
  const status = await joinIssues([missing, approval], [linked(45, [])]);
  assert.equal(status.next, "review");
  assert.deepEqual(status.request.code.carried.map(({ event, id }) => [event, id]), [["issue_comment:100", "F1"]]);
});
