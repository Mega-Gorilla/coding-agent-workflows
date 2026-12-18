// The implementation agent reads the actual discussions and decides what
// they mean. Bind its request to that reading, including ordinary comments
// that are outside issue_version. Never return comment bodies to the CLI.
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseMarkers } from "./markers.mjs";
import { requiresIndependentChats, restoreFindings } from "./status.mjs";

const incomplete = ({ problem }) => ["events_truncated", "not_an_issue_version", "repeated_user_request",
  "user_request_result_without_request", "user_request_result_mismatch"].includes(problem);

// A v2 record must start at the first character. A misplaced copy counts
// for nothing. Only release the hold when a later, accepted repost carries
// the very same fields. Never repair a record or infer a user's answer.
function corrected(status, index, bodies) {
  const markers = parseMarkers(bodies.get(status.events[index].id)?.trimStart());
  const [old] = markers;
  if (markers.length !== 1 || !old.valid || old.type !== "user-request") return false;
  // The latest answer can cover a different check. Look through the
  // accepted history, including partial results superseded since then.
  return status.events.slice(index + 1).some((item) => {
    if (!item.trusted || !item.used || !item.records.includes("user-request")) return false;
    const [next] = parseMarkers(bodies.get(item.id));
    return next?.valid && next.type === old.type && next.version === old.version && isDeepStrictEqual(next.data, old.data);
  });
}

function blocked({ status, snapshot }) {
  if (status.diagnostics.some(incomplete) || status.user_requests.some((item) => item.blocking)) return true;
  const bodies = new Map(snapshot.events.map(({ id, body }) => [id, body]));
  return status.events.some((event, index) =>
    (event.reasons.includes("permission_unverified") && !event.reasons.includes("bot")) ||
    (event.records.includes("user-request") && event.trusted && !event.used && !corrected(status, index, bodies)));
}

// A direct PR invocation settles selection only. A merged plan beside
// the implementation is one reason the Issue cannot auto-select a PR.
function explicitPull(status, linked, scope) {
  if (linked.next !== "user") return true;
  const selection = ["untrusted_open_pull_request", "multiple_pull_requests"];
  return status.pr_trust.trusted && linked.state_reasons.length > 0 &&
    linked.state_reasons.every((reason) => selection.includes(reason)) &&
    linked.pull_requests.linked.some((pull) => pull.number === status.target.number && pull.scope === scope &&
      pull.state === "open" && pull.reasons.every((reason) => reason === "body_edited"));
}

export async function handoffState(read, readIssue) {
  const { status, snapshot } = read;
  if (!status.pr_trust.trusted || blocked(read) || status.diagnostics.some((item) =>
    (!item.event && item.record === "issue-link") || item.problem === "repeated_issue_link")) return null;
  const { repository, number, base_ref, head_ref } = status.target;
  const { title, body } = snapshot.pr;
  const digest = createHash("sha256");
  // A later reply can hide a change to an earlier premise from responds_to.
  // Reviews, cleanups and final reports must not invalidate themselves.
  const posts = new Map(snapshot.events.map((item) => [item.id, item]));
  const separate = ["review", "consistency-review", "cleanup", "final-report"];
  const feedback = status.events.filter((item) => item.trusted &&
    !(item.used && item.records.length === 1 && separate.includes(item.records[0])))
    .map(({ id, author, review_state, commit_id }) => [id, author, review_state, commit_id, posts.get(id)?.body]);
  digest.update(JSON.stringify([repository, number, base_ref, head_ref, title, body, status.user_requests, feedback]));
  const issues = [];
  for (const { issue, scope } of status.target.issue_links) {
    const linked = await readIssue(issue);
    if (!linked || !linked.status.target.issue_version || blocked(linked) || !explicitPull(status, linked.status, scope)) return null;
    const { issue_version, state } = linked.status.target;
    const entry = { issue, scope, issue_version };
    issues.push(entry);
    const bodies = new Map(linked.snapshot.events.map(({ id, body }) => [id, body]));
    const comments = linked.status.events.filter((item) => item.trusted).map(({ id, author }) => [id, author, bodies.get(id)]);
    // An explicit PR settles only the selection the implementer saw. A
    // competing PR or a change in its scope/head needs a new assessment.
    const pulls = new Map(linked.snapshot.mentions?.map((item) => [item.number, item.pull]));
    const links = linked.status.pull_requests?.linked.map((link) =>
      [link, link.number === number ? null : pulls.get(link.number)]);
    digest.update(JSON.stringify([entry, state, linked.status.user_requests, comments, links]));
  }
  return { sha: digest.digest("hex"), issues };
}

// An interrupted post can look like an approval on GitHub. Its request ID
// identifies it even after an implementer switch. A log can only corroborate
// a trusted decision, never supply one. Protected approvals require proof.
async function witnessed(home, status, record, kind, protectChats) {
  if (!record?.request_id || record.decision !== "approved") return true;
  const { target, handoff } = status;
  const required = record.guarded || protectChats;
  const logs = join(home, "logs");
  const suffix = "-" + kind + "-" + target.number + "-" + record.request_id.slice(0, 8) + "-";
  const entries = await readdir(logs, { withFileTypes: true }).catch(() => []);
  let confirmed = false;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.includes(suffix)) continue;
    try {
      const run = JSON.parse(await readFile(join(logs, entry.name, "result.json"), "utf8"));
      if (run.kind !== kind || run.decision !== record.decision || run.workflow_id !== record.workflow_id ||
          run.request_id !== record.request_id || run.comment?.id !== record.event ||
          run.target?.repository?.toLowerCase() !== target.repository.toLowerCase() ||
          run.target.number !== target.number || run.target.head_sha !== record.head_sha ||
          (kind === "code" ? run.diff?.merge_base !== status.review.merge_base_sha : run.target.base_sha !== record.base_sha)) continue;
      // The post that introduced protection may have been edited or removed
      // since. A known race for this exact answer still rules it out.
      if (run.result === "stale" && run.stage === "after_post" && run.reason === "handoff_changed") return false;
      if (run.result === "posted" && run.independence_verified === true &&
          (!record.guarded || (handoff && run.handoff_sha === handoff.sha)) &&
          record.head_sha === target.head_sha && (kind === "code" ? run.diff?.merge_base === target.merge_base_sha :
            record.base_sha === target.base_sha)) confirmed = true;
    } catch {
      // A partial or unreadable result proves nothing.
    }
  }
  return !required || confirmed;
}

// Apply to both CLI status and review admission. Do not use this to verify
// the comment we just posted: its own result cannot exist yet.
export async function checkHandoff(read, readIssue, home) {
  const { status } = read;
  if (status.target.state !== "open") return;
  const protectChats = requiresIndependentChats(read.snapshot);
  if (status.guarded) status.handoff = await handoffState(read, readIssue);
  const handoffBlocked = status.handoff === null;
  const code = await witnessed(home, status, status.review.latest, "code", protectChats);
  const check = await witnessed(home, status, status.consistency.record, "consistency", protectChats);
  if (!handoffBlocked && code && check) return;
  if (!status.guarded && !code) restoreFindings(read, "code");
  if (!status.guarded && !check) restoreFindings(read, "consistency");

  const reports = status.final_reports;
  reports.outdated.push(...reports.current);
  reports.current = [];
  if (!code || handoffBlocked) {
    reports.basis.review_event = null;
    status.request.consistency = null;
  }
  reports.basis.consistency_event = "none";
  status.ready_if_consistency_is_skipped = false;
  if (status.consistency.record?.decision === "approved") {
    status.consistency.valid = false;
    status.consistency.reason = "handoff_unverified";
  }
  if (handoffBlocked) {
    if (status.state !== "stopped") {
      status.state_without_stop = status.state;
      status.state_reasons = [];
    }
    delete status.resume_after_answer;
    status.state = "stopped";
    status.state_reasons.push("handoff_blocked");
    status.next = "user";
  } else if (!code && ["cleanup", "consistency"].includes(status.resume_after_answer)) {
    status.resume_after_answer = "review";
  } else if (!code && ["cleanup", "consistency", "final_confirmation"].includes(status.next)) {
    status.state = "waiting_review";
    status.state_reasons = ["handoff_unverified"];
    status.next = "review";
  } else if (!check && status.next === "final_confirmation") {
    status.state = "waiting_consistency";
    status.state_reasons = ["handoff_unverified"];
    status.next = "consistency";
  }
}
