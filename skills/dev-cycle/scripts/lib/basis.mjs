// Join a PR to its formal Issues. The contents stay on GitHub. The request
// fixes what the implementer read, not whichever version exists at launch.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseMarkers, parseStatusList } from "./markers.mjs";
import { postedBasis, postedRequestId } from "./request.mjs";
import { reviewHistory, withoutRecord } from "./status.mjs";

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// An explicit PR settles the selection among several PRs. It never
// settles a required question, even on a closed Issue.
function incomplete({ status, snapshot }) {
  if (snapshot.events_truncated || status.user_requests.some((item) => item.blocking)) return true;

  // A well-formed result can still lack the request it answers. In that
  // case it is marked used, but cannot appear in user_requests.
  const unmatched = new Set(status.diagnostics
    .filter(({ problem }) => problem === "user_request_result_without_request" || problem === "user_request_result_mismatch")
    .map(({ event }) => event));
  const requests = new Map(status.user_requests.map((item) => [item.request_id, item]));
  const order = new Map(status.events.map((event, index) => [event.id, index]));
  const bodies = new Map(snapshot.events.map((event) => [event.id, event.body]));
  return status.events.some((event, index) => {
    if (event.reasons.includes("permission_unverified") && !event.reasons.includes("bot")) return true;
    if (!event.trusted || !event.records.includes("user-request") || (event.used && !unmatched.has(event.id))) return false;
    return parseMarkers(bodies.get(event.id)).some(({ type, data }) => {
      if (type !== "user-request" || (event.used && data.required !== "yes")) return false;
      // A correction is a new comment. Only a later accepted record for
      // this request, on the same side of the exchange, can replace it.
      const request = requests.get(data.request_id);
      if (!request || (data.required === "yes" && !request.required)) return true;
      const accepted = data.state === "waiting" ? request.request_event : request.result_event;
      return !(order.get(accepted) > index);
    });
  });
}

// A late edit to an earlier post can be invisible to responds_to. Include
// the discussion in admission, but don't expire an already verified
// approval for a greeting. Show changed discussions for the agent to read.
const optionalWait = (item) => !item.required && item.state === "waiting";

function discussion({ status, snapshot }) {
  const bodies = new Map(snapshot.events.map((event) => [event.id, event.body]));
  const optional = new Set(status.user_requests.filter(optionalWait).map((item) => item.request_event));
  return status.events.filter((event) => event.trusted &&
      (optional.has(event.id) || withoutRecord(event.records.length ? parseMarkers(bodies.get(event.id)) : [])))
    .map(({ id, author, review_state, commit_id }) => [id, author, review_state, commit_id, bodies.get(id)]);
}

async function conditions(read, readIssue) {
  const { status, snapshot } = read;
  const { issue_links: links, repository, number, base_ref, head_ref } = status.target;
  const badLink = status.diagnostics.some((d) => d.problem === "repeated_issue_link" || (!d.event && d.record === "issue-link"));
  if (!links.length && !badLink) return;
  if (badLink || !status.pr_trust.trusted || incomplete(read)) return null;

  const issues = [];
  const withoutBody = [];
  // A visible but untrusted answer cannot approve or be reposted.
  // Give a fresh request its own ID even when the old reviewer lost push.
  const rejected = new Set(status.events.filter((event) => !event.trusted).map((event) => event.id));
  const prior = snapshot.events.filter((event) => rejected.has(event.id) && postedRequestId(event.body)).map((event) => event.id);
  const comments = [discussion(read), prior];
  for (const { issue, scope } of links) {
    const linked = await readIssue(issue);
    const { target, user_requests } = linked.status;
    if (!target.issue_version || incomplete(linked)) return null;
    // The current-version flag derives from the version we already bind
    // and changes on the very edit a rework needs to recognize.
    const requests = user_requests.filter((item) => !optionalWait(item)).map(({ for_current_version, ...request }) => request);
    issues.push([issue, scope, target.state, target.issue_version, requests]);
    withoutBody.push(target.issue_version_without_body);
    comments.push(discussion(linked));
  }
  const { title, body } = snapshot.pr;
  const requirements = status.user_requests.filter((item) => !optionalWait(item));
  const termsFor = (values) => hash([repository.toLowerCase(), number, base_ref, head_ref, title, body, requirements, values]);
  const terms = termsFor(issues);
  // The rework procedure edits one Issue body after agreement. Identify
  // everything else separately. Only a full match can approve the PR.
  const edits = issues.map(([issue, , , version], index) => {
    const withVersion = (value) => termsFor(issues.map((row, i) => i === index ? row.with(3, value) : row));
    const rest = withoutBody[index];
    return { issue, version, rest, key: withVersion(["without_body", rest]), withVersion };
  });
  return { terms, edits, basis: hash([terms, comments]) };
}

// Record what this helper is about to send before GitHub can accept it.
// It can invalidate an earlier answer, never authorize this one. This
// evidence must outlive a change of conditions or of the preceding review.
function attempted(home, snapshot, kind, body) {
  const key = hash([snapshot.repository.toLowerCase(), snapshot.number, kind, body.replace(/\r\n?/g, "\n").trimEnd()]);
  return join(home, "logs", "attempted", key);
}

export async function noteAttempt(home, snapshot, kind, body) {
  try {
    await mkdir(join(home, "logs", "attempted"), { recursive: true });
    await writeFile(attempted(home, snapshot, kind, body), "", { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

async function sentBefore(home, snapshot, kind, event) {
  if (!postedBasis(event.body)) return false;
  try {
    await readFile(attempted(home, snapshot, kind, event.body));
    return true;
  } catch {
    return false;
  }
}

// Positive evidence of a completed round trip, not a cache of decisions.
// Lookup is by exact GitHub post, its author, content and the requirements
// it covered. Neither an old receipt nor a copied request ID can authorize
// a different post. A check also depends on the code review it followed.
function receipt(home, read, event, kind, terms = read.conditions.terms) {
  const { snapshot, status } = read;
  const review = kind === "consistency" ? status.review.latest?.event : null;
  const key = hash([snapshot.repository.toLowerCase(), snapshot.number, kind, review, terms,
    event.id, event.author, event.created_at, event.body.replace(/\r\n?/g, "\n").trimEnd()]);
  return join(home, "logs", "verified", key);
}

export async function noteVerified(home, read, event, kind, basis) {
  try {
    await mkdir(join(home, "logs", "verified"), { recursive: true });
    for (const edit of read.conditions.edits) {
      await writeFile(receipt(home, read, event, kind, edit.key), edit.version, { mode: 0o600 });
    }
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

// Evidence of a past post is not agreement. The implementer must match
// the proposal and check the actual edit history before carrying it out.
async function reworkBasis(home, read, event, kind) {
  for (const { key, rest, issue, version, withVersion } of read.conditions.edits) {
    try {
      const prior = await readFile(receipt(home, read, event, kind, key), "utf8");
      if (!rest || prior === version || !/^sha256:[a-f0-9]{64}$/.test(prior)) continue;
      const original = await readFile(receipt(home, read, event, kind, withVersion(prior)), "utf8");
      if (original === postedBasis(event.body)) {
        return { event: event.id, issue, issue_version: prior, issue_version_without_body: rest };
      }
    } catch {
      // No evidence of an otherwise identical set of conditions.
    }
  }
  return null;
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
    status.review.rework_basis = null;
    status.consistency.rework_basis = null;
  }
  const { review, consistency, final_reports: reports } = status;
  const usable = async (record, kind) => {
    const side = kind === "code" ? review : consistency;
    let later = current !== undefined && side.unverified_answers.length > 0;
    // A completed check must not disappear merely because its author
    // lost push access. Do not accept its decision or an older approval.
    if (current) {
      const type = kind === "code" ? "review" : "consistency-review";
      const byId = new Map(snapshot.events.map((event) => [event.id, event]));
      const seen = new Set();
      for (const item of status.events) {
        if (!item.records.includes(type)) continue;
        const event = byId.get(item.id);
        const id = postedRequestId(event.body);
        // Copying an already visible answer cannot veto a later review.
        if (id && !seen.has(id) && !item.trusted &&
            (await sentBefore(home, snapshot, kind, event) || await verified(home, read, event, kind))) {
          later = true;
        }
        if (item.id === record?.event) later = side.unverified_answers.length > 0;
        seen.add(id);
      }
    }
    if (!record) return !later;
    const event = snapshot.events.find((item) => item.id === record.event);
    const basis = postedBasis(event.body);
    if (!basis && current === undefined) return true;
    if (record.request_id && await verified(home, read, event, kind)) {
      if (basis !== current.basis) status.request.discussion_changed = true;
      return !later;
    }
    if (!later && current && record.request_id && basis && (kind === "code" || consistency.valid)) {
      const prior = await reworkBasis(home, read, event, kind);
      if (prior) {
        side.rework_basis = prior;
        status.request.discussion_changed = true;
      }
    }
    await retainOpen(home, read, kind, record);
    return false;
  };
  const code = await usable(review.latest, "code");
  const check = await usable(consistency.record, "consistency");
  // A required answer to this check is a new condition. Keep all other
  // stops, but do not ask the same question again while renewing approval.
  if (current && status.state_reasons.length === 1 && status.state_reasons[0] === "consistency_needs_user_decision" &&
      status.state_without_stop === "waiting_consistency") {
    const position = (id) => status.events.findIndex((event) => event.id === id);
    const asked = consistency.record;
    if (status.user_requests.some((item) => item.required && item.state === "answered" &&
        item.workflow_id === asked.workflow_id && item.head_sha === asked.head_sha &&
        position(item.request_event) > position(asked.event))) {
      status.state = status.state_without_stop;
      delete status.state_without_stop;
      status.next = "consistency";
      status.state_reasons = ["consistency_decision_answered"];
    }
  }
  if (current !== null && code && check) return;

  reports.outdated.push(...reports.current);
  reports.current = [];
  reports.basis.consistency_event = "none";
  if (!code || current === null) {
    reports.basis.review_event = null;
    status.request.consistency = null;
  }
  status.ready_if_consistency_is_skipped = false;
  if (consistency.valid && consistency.record?.decision === "approved") {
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
