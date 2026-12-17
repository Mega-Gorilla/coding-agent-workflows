// The implementation agent reads the actual discussions and decides what
// they mean. Bind its request to that reading, including ordinary comments
// that are outside issue_version. Never return comment bodies to the CLI.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseMarkers } from "./markers.mjs";

const incomplete = ({ problem }) => ["events_truncated", "not_an_issue_version", "repeated_user_request",
  "user_request_result_without_request", "user_request_result_mismatch"].includes(problem);

// A v2 record must start at the first character. A misplaced copy counts
// for nothing. Only release the hold when a later, accepted repost carries
// the very same fields. Never repair a record or infer a user's answer.
function corrected(status, index, bodies) {
  const markers = parseMarkers(bodies.get(status.events[index].id)?.trimStart());
  const [old] = markers;
  if (markers.length !== 1 || !old.valid || old.type !== "user-request") return false;
  const request = status.user_requests.find((item) => item.request_id === old.data.request_id);
  const id = old.data.state === "waiting" ? request?.request_event : request?.result_event;
  if (!status.events.slice(index + 1).some((item) => item.id === id && item.trusted && item.used)) return false;
  const [next] = parseMarkers(bodies.get(id));
  return next?.valid && next.type === old.type && next.version === old.version && isDeepStrictEqual(next.data, old.data);
}

function blocked({ status, snapshot }) {
  if (status.diagnostics.some(incomplete) || status.user_requests.some((item) => item.blocking)) return true;
  const bodies = new Map(snapshot.events.map(({ id, body }) => [id, body]));
  return status.events.some((event, index) => event.records.includes("user-request") &&
    (event.reasons.includes("permission_unverified") ||
      (event.trusted && !event.used && !corrected(status, index, bodies))));
}

// Issue-to-PR auto-selection distrusts an edited body. Here the caller
// already named the PR. No other stop or trust failure is waived.
function explicitPull(status, linked, scope) {
  if (linked.next !== "user") return true;
  return status.pr_trust.trusted && linked.state_reasons.length === 1 &&
    linked.state_reasons[0] === "untrusted_open_pull_request" &&
    linked.pull_requests.linked.some((pull) => pull.number === status.target.number && pull.scope === scope &&
      pull.state === "open" && pull.reasons.length === 1 && pull.reasons[0] === "body_edited");
}

export async function handoffState(read, readIssue) {
  const { status, snapshot } = read;
  if (!status.pr_trust.trusted || blocked(read) || status.diagnostics.some((item) =>
    (!item.event && item.record === "issue-link") || item.problem === "repeated_issue_link")) return null;
  const { repository, number, base_ref, head_ref } = status.target;
  const { title, body } = snapshot.pr;
  const digest = createHash("sha256");
  digest.update(JSON.stringify([repository, number, base_ref, head_ref, title, body, status.user_requests]));
  const issues = [];
  for (const { issue, scope } of status.target.issue_links) {
    const linked = await readIssue(issue);
    if (!linked || !linked.status.target.issue_version || blocked(linked) || !explicitPull(status, linked.status, scope)) return null;
    const { issue_version, state } = linked.status.target;
    const entry = { issue, scope, issue_version };
    issues.push(entry);
    const bodies = new Map(linked.snapshot.events.map(({ id, body }) => [id, body]));
    const comments = linked.status.events.filter((item) => item.trusted).map(({ id, author }) => [id, author, bodies.get(id)]);
    digest.update(JSON.stringify([entry, state, linked.status.user_requests, comments]));
  }
  return { sha: digest.digest("hex"), issues };
}
