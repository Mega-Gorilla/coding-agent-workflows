// The implementation agent reads the actual discussions and decides what
// they mean. Bind its request to that reading, including ordinary comments
// that are outside issue_version. Never return comment bodies to the CLI.
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseMarkers } from "./markers.mjs";
import { chatInputs, restoreFindings } from "./status.mjs";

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

// GitHub may have returned a comment ID before its lists contain the
// post. Look for failures independently of those lists. Only a matching
// visible receipt can support a decision.
export async function chatEvidence(snapshot, home) {
  const { protectChats, receipts } = chatInputs(snapshot);
  const races = new Set();
  const verified = new Map();
  const pending = new Set();
  const unreadable = new Set();
  if (!home) return { protectChats, races, verified, pending, unreadable };
  const logs = join(home, "logs");
  // An installation without logs is ordinary. A failed lookup, including
  // an incomplete result inside a known log directory, can hide a race.
  let entries;
  try {
    entries = await readdir(logs, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") unreadable.add("*");
    return { protectChats: protectChats || unreadable.size > 0, races, verified, pending, unreadable };
  }
  const visible = new Set();
  for (const { ids } of receipts.values()) {
    for (const id of ids) visible.add(id);
  }
  let unlisted = false;
  for (const entry of entries) {
    const [, kind, number, prefix] = entry.name.split("-");
    if (number !== String(snapshot.number) || !["code", "consistency"].includes(kind) || !/^[a-f0-9]{8}$/.test(prefix)) continue;
    if (!entry.isDirectory()) {
      unreadable.add(prefix);
      continue;
    }
    try {
      const run = JSON.parse(await readFile(join(logs, entry.name, "result.json"), "utf8"));
      if (!run?.result || !run.request_id || !run.target) {
        unreadable.add(prefix);
        continue;
      }
      if (run.target.repository?.toLowerCase() !== snapshot.repository.toLowerCase() || run.target.number !== snapshot.number ||
          run.kind !== kind || !/^[a-f0-9]{32}$/.test(run.request_id) || !run.request_id.startsWith(prefix)) continue;
      const event = run.comment?.id;
      if (!/^issue_comment:[1-9][0-9]*$/.test(event)) continue;
      const receipt = receipts.get(event);
      const matches = receipt?.kinds.has(kind) && receipt.ids.has(run.request_id);
      const changed = run.reason === "handoff_changed" || (run.reason === "outside_decision" && run.handoff_changed === true);
      // GitHub gave this run a comment ID, but verification may have
      // stopped before the guard could even be compared. Older failures
      // have neither a stage nor a handoff flag. None can prove success.
      const unverified = run.result === "failed" && run.reason === "post_not_verified";
      if (unverified || (run.result === "stale" && run.stage === "after_post" && changed)) {
        pending.add(run.request_id);
        if (matches) races.add(event);
        else if (!visible.has(run.request_id)) unlisted = true;
      }
      if (!matches) continue;
      // Success additionally needs one intact answer and the exact versions.
      if (run.result !== "posted" || run.independence_verified !== true || run.request_id !== receipt.posted ||
          run.decision !== receipt.data.decision || run.workflow_id !== receipt.data.workflow_id ||
          run.target.head_sha !== receipt.data.head_sha ||
          (run.kind === "code" ? run.diff?.merge_base !== receipt.mergeBase : run.target.base_sha !== receipt.data.base_sha)) continue;
      verified.set(event, run.handoff_sha ?? null);
    } catch {
      unreadable.add(prefix);
    }
  }
  return { protectChats: protectChats || unlisted || unreadable.size > 0 || races.size > 0, races, verified, pending, unreadable };
}

// A request can settle some findings while opening others. Use the
// same proof for all helper verdicts, both on restart and on replay.
export function confirmedDecision({ status, evidence }, event, guarded) {
  if (!evidence || evidence.races.has(event)) return false;
  if (!guarded && !evidence.protectChats) return true;
  return evidence.verified.has(event) &&
    (!guarded || (status.handoff && evidence.verified.get(event) === status.handoff.sha));
}

function witnessed(read, record, kind) {
  if (!record?.request_id) return true;
  if (!confirmedDecision(read, record.event, record.guarded)) return false;
  if (record.decision !== "approved" || !(record.guarded || read.evidence.protectChats)) return true;
  const { status } = read;
  return record.head_sha === status.target.head_sha &&
    (kind === "code" ? status.review.merge_base_sha === status.target.merge_base_sha : record.base_sha === status.target.base_sha);
}

// Apply to both CLI status and review admission. Do not use this to verify
// the comment we just posted: its own result cannot exist yet.
export async function checkHandoff(read, readIssue, home) {
  const { status } = read;
  if (status.target.state !== "open") return;
  read.evidence = await chatEvidence(read.snapshot, home);
  if (status.guarded) status.handoff = await handoffState(read, readIssue);
  const handoffBlocked = status.handoff === null;
  const code = witnessed(read, status.review.latest, "code");
  const check = witnessed(read, status.consistency.record, "consistency");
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
