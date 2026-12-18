// Join a PR to its formal Issues. The contents stay on GitHub. The request
// fixes what the implementer read, not whichever version exists at launch.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseStatusList } from "./markers.mjs";
import { postedBasis, postedRequestId } from "./request.mjs";
import { reviewHistory } from "./status.mjs";

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// An explicit PR settles the selection among several PRs. It never
// settles a required question, even on a closed Issue.
function incomplete({ status, snapshot }) {
  return snapshot.events_truncated || snapshot.mentions_truncated ||
    status.user_requests.some((item) => item.blocking) ||
    status.events.some((item) =>
      (item.reasons.includes("permission_unverified") && !item.reasons.includes("bot")) ||
      (item.trusted && !item.used && item.records.includes("user-request")));
}

// A late edit to an earlier post can be invisible to responds_to. Include
// the discussion in admission, but don't expire an already verified
// approval for a greeting. Show changed discussions for the agent to read.
function discussion({ status, snapshot }) {
  const bodies = new Map(snapshot.events.map((event) => [event.id, event.body]));
  return status.events.filter((event) => event.trusted && !event.records.length)
    .map(({ id, author, review_state, commit_id }) => [id, author, review_state, commit_id, bodies.get(id)]);
}

async function conditions(read, readIssue) {
  const { status, snapshot } = read;
  const { issue_links: links, repository, number, base_ref, head_ref } = status.target;
  const badLink = status.diagnostics.some((d) => d.problem === "repeated_issue_link" || (!d.event && d.record === "issue-link"));
  if (!links.length && !badLink) return;
  if (badLink || !status.pr_trust.trusted || incomplete(read)) return null;

  const issues = [];
  // A visible but untrusted answer cannot approve or be reposted.
  // Give a fresh request its own ID even when the old reviewer lost push.
  const rejected = new Set(status.events.filter((event) => !event.trusted).map((event) => event.id));
  const prior = snapshot.events.filter((event) => rejected.has(event.id) && postedRequestId(event.body)).map((event) => event.id);
  const comments = [discussion(read), prior];
  for (const { issue, scope } of links) {
    const linked = await readIssue(issue);
    const { target, user_requests } = linked.status;
    if (!target.issue_version || incomplete(linked)) return null;
    issues.push([issue, scope, target.state, target.issue_version, user_requests]);
    comments.push(discussion(linked));
  }
  const { title, body } = snapshot.pr;
  const terms = hash([repository.toLowerCase(), number, base_ref, head_ref, title, body, status.user_requests, issues]);
  return { terms, basis: hash([terms, comments]) };
}

// Positive evidence of a completed round trip, not a cache of decisions.
// Lookup is by exact GitHub post, its author, content and the requirements
// it covered. Neither an old receipt nor a copied request ID can authorize
// a different post. A check also depends on the code review it followed.
function receipt(home, read, event, kind) {
  const { snapshot, status, conditions } = read;
  const review = kind === "consistency" ? status.review.latest?.event : null;
  const key = hash([snapshot.repository.toLowerCase(), snapshot.number, kind, review, conditions.terms,
    event.id, event.author, event.created_at, event.body.replace(/\r\n?/g, "\n").trimEnd()]);
  return join(home, "logs", "verified", key);
}

export async function noteVerified(home, read, event, kind, basis) {
  try {
    await mkdir(join(home, "logs", "verified"), { recursive: true });
    await writeFile(receipt(home, read, event, kind), basis, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export async function verified(home, read, event, kind) {
  const basis = postedBasis(event.body);
  if (!basis || !read.conditions) return false;
  try {
    return await readFile(receipt(home, read, event, kind), "utf8") === basis;
  } catch {
    return false;
  }
}

// A verdict that has lost its evidence cannot resolve an older finding.
// Keep the original event for the header, including across workflow changes.
async function retainOpen(home, read, kind, latest) {
  const side = kind === "code" ? read.status.review : read.status.consistency;
  const fields = read.status.request[kind];
  if (!side.unverified_answers.includes(latest.event)) side.unverified_answers.push(latest.event);
  if (!fields) return;
  const type = kind === "code" ? "review" : "consistency-review";
  const carried = new Map(fields.carried.map((item) => [item.workflow_id + "/" + item.id, item]));
  const seen = new Set();
  for (const record of reviewHistory(read.snapshot, type)) {
    const { data, event } = record;
    for (const { id, status } of parseStatusList(data.finding_statuses)) {
      if (status !== "open") continue;
      const same = data.workflow_id === fields.workflow_id;
      if (same && side.findings.some((item) => item.id === id && item.status === "open")) continue;
      const key = data.workflow_id + "/" + id;
      if (!seen.has(key)) carried.set(key, { id, event: event.id, workflow_id: data.workflow_id });
      seen.add(key);
    }
    // A verified review has already accounted for earlier carried IDs.
    if (record.request_id && await verified(home, read, event, kind)) break;
  }
  fields.carried = [...carried.values()];
}

export async function checkLinkedIssues(read, readIssue, home) {
  const { status, snapshot } = read;
  if (snapshot.pr.state !== "open") return;
  const current = await conditions(read, readIssue);
  if (current !== undefined) {
    read.conditions = current;
    status.request.review_basis = current?.basis ?? null;
    status.request.discussion_changed = false;
  }
  const { review, consistency, final_reports: reports } = status;
  const usable = async (record, kind) => {
    if (!record) return true;
    const event = snapshot.events.find((item) => item.id === record.event);
    const basis = postedBasis(event.body);
    if (!basis && current === undefined) return true;
    if (record.request_id && await verified(home, read, event, kind)) {
      if (basis !== current.basis) status.request.discussion_changed = true;
      return true;
    }
    await retainOpen(home, read, kind, record);
    return false;
  };
  const code = await usable(review.latest, "code");
  const check = await usable(consistency.record, "consistency");
  if (current !== null && code && check) return;

  reports.outdated.push(...reports.current);
  reports.current = [];
  reports.basis.consistency_event = "none";
  if (!code || current === null) {
    reports.basis.review_event = null;
    status.request.consistency = null;
  }
  status.ready_if_consistency_is_skipped = false;
  if (consistency.record?.decision === "approved") {
    consistency.valid = false;
    consistency.reason = "review_basis_unverified";
  }
  if (current === null) {
    if (status.state !== "stopped") {
      status.state_without_stop = status.state;
      status.state_reasons = [];
    }
    status.state_reasons.push("linked_issue_blocked");
    status.state = "stopped";
    status.next = "user";
  } else if (!code && ["cleanup", "consistency", "final_confirmation"].includes(status.next)) {
    status.state = "waiting_review";
    status.next = "review";
    status.state_reasons = ["review_basis_unverified"];
  } else if (!check && status.next === "final_confirmation") {
    status.state = "waiting_consistency";
    status.next = "consistency";
    status.state_reasons = ["review_basis_unverified"];
  }
}
