// Join a PR to its formal Issues. The contents stay on GitHub. The request
// fixes what the implementer read, not whichever version exists at launch.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseMarkers, parseStatusList } from "./markers.mjs";
import { mentionsRequestId, originalFooter, postedBasis, postedCarried, postedRequestId } from "./request.mjs";
import { displacedAnswers, requestSubject, reviewHistory, updateReviewCounters, withoutRecord } from "./status.mjs";

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// An explicit PR settles the selection among several PRs. It never
// settles a required question, even on a closed Issue.
function incomplete({ status, snapshot }, orphanFailures) {
  if (snapshot.events_truncated || status.user_requests.some((item) => item.blocking)) return true;

  // A repeated request or unmatched result can be marked used without
  // contributing to user_requests.
  const unmatched = new Map(status.diagnostics
    .filter(({ problem }) => ["repeated_user_request", "user_request_result_without_request", "user_request_result_mismatch"].includes(problem))
    .map((item) => [item.event, item]));
  const order = new Map(status.events.map((event, index) => [event.id, index]));
  const bodies = new Map(snapshot.events.map((event) => [event.id, event.body]));
  const requests = new Map(status.user_requests.map((item) => {
    const body = bodies.get(item.request_event);
    const { data } = parseMarkers(body)[0];
    return [item.request_id, { ...item, subject: requestSubject(data) }];
  }));
  const corrections = new Map();
  const sameResult = (item, data) => {
    // A decision's text cannot be inferred from its "answered" marker.
    if (data.answer_kind !== "verification" || data.checks === "none" || data.state !== "answered" ||
        item?.state !== "answered" || item.answer_kind !== "verification" || item.subject !== requestSubject(data)) return false;
    return parseStatusList(data.checks).every(({ id, status }) => status === "not_checked" ||
      item.verified.some((v) => v.check === id && v.result === status && (v.verified_sha ?? "unknown") === data.verified_sha));
  };
  return status.events.some((event, index) => {
    if (event.reasons.includes("permission_unverified") && !event.reasons.includes("bot")) return true;
    if (!event.trusted || !event.records.includes("user-request") || (event.used && !unmatched.has(event.id))) return false;
    return parseMarkers(bodies.get(event.id)).some(({ type, data }) => {
      if (type !== "user-request") return false;
      let request = requests.get(data.request_id);
      // Ignore separator padding only when looking for a later correction.
      // This never admits a malformed result as an answer.
      const subject = requestSubject(event.used ? data : {
        ...data,
        checks: data.checks?.replace(/[ \t]*,[ \t]*/g, ","),
        items: data.items?.replace(/[ \t]*,[ \t]*/g, ","),
      });
      const key = JSON.stringify([data.request_id, subject]);
      if (event.used && data.state === "waiting") {
        const collision = unmatched.get(event.id);
        if (!collision.conflicts_with) return false;
        // Only a proven collision can connect an unmatched result to a
        // different ID. A lost question leaves no such evidence.
        if (!collision.corrected_by) return true;
        corrections.set(key, collision);
        return false;
      }
      if (event.used) {
        const collision = corrections.get(key);
        if (collision && (collision.reissued_as || request?.subject === subject)) {
          // An ambiguous replay must agree with both answers, even if
          // the first check had already been completed under the old ID.
          return ![collision.reissued_as ?? data.request_id, collision.corrected_by].every((id) => sameResult(requests.get(id), data));
        }
        if (data.required !== "yes") {
          // Losing the question does not erase an observed failure.
          if (data.checks?.includes("=failed")) orphanFailures.push(event.id);
          return false;
        }
        request = requests.get(collision?.corrected_by);
      } else if (request?.subject !== subject || (data.state !== "waiting" && order.get(request.request_event) >= index)) return true;
      if (!request) return true;
      const accepted = data.state === "waiting" ? request.request_event : request.result_event;
      return !(order.get(accepted) > index);
    });
  });
}

// A late edit to an earlier post can be invisible to responds_to. Include
// the discussion in admission, but don't expire an already verified
// approval for a greeting. Show changed discussions for the agent to read.
const optionalWait = (item) => !item.required && (item.state === "waiting" ||
  (item.state === "declined" && item.answer_kind === "verification" &&
    item.verified.every((check) => check.result === "not_checked")));

function discussion({ status, snapshot }) {
  const bodies = new Map(snapshot.events.map((event) => [event.id, event.body]));
  const optional = new Set(status.user_requests.filter(optionalWait).flatMap((item) => [item.request_event, item.result_event]));
  return status.events.filter((event) => event.trusted &&
      (optional.has(event.id) || withoutRecord(event.records.length ? parseMarkers(bodies.get(event.id)) : [])))
    .map(({ id, author, review_state, commit_id }) => [id, author, review_state, commit_id, bodies.get(id)]);
}

// A complete footer, or the ID left on an edited reply, can stop a
// duplicate send even if no decision survives. A bare ID pasted into a
// new comment is not evidence of a post.
export function sentRequestId(event) {
  if (event.edited !== false) return postedRequestId(originalFooter(event.body));
  return postedBasis(event.body) ? postedRequestId(event.body) : null;
}

async function conditions(read, readIssue, home) {
  const { status, snapshot } = read;
  const { issue_links: links, repository, number, base_ref, head_ref } = status.target;
  const badLink = status.diagnostics.some((d) => d.problem === "repeated_issue_link" || (!d.event && d.record === "issue-link"));
  if (!links.length && !badLink) return;
  const orphanFailures = [];
  if (badLink || !status.pr_trust.trusted || incomplete(read, orphanFailures)) return null;

  const issues = [];
  const withoutBody = [];
  // A later, now untrusted answer cannot authorize anything. It can
  // displace an older result and let a new request use a distinct ID.
  const displaced = displacedAnswers(snapshot);
  const prior = [];
  const later = new Set();
  const seen = new Set();
  const byId = new Map(snapshot.events.map((event) => [event.id, event]));
  for (const item of status.events) {
    // Only damage after the selected answer can put that answer on hold.
    if (item.id === status.review.latest?.event) later.delete("code");
    if (item.id === status.consistency.record?.event) later.delete("consistency");
    const event = byId.get(item.id);
    const original = event.edited === false ? event : { ...event, body: originalFooter(event.body) };
    const id = postedRequestId(original.body);
    const kind = displaced.get(item.id) ?? (item.records.includes("review") ? "code" :
      item.records.includes("consistency-review") ? "consistency" : null);
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    if (item.trusted) continue;
    if (kind && (displaced.has(item.id) || (id && await sentBefore(home, snapshot, kind, original)))) {
      prior.push(item.id);
      later.add(kind);
    } else if (event.edited !== false && (kind || mentionsRequestId(event.body))) {
      // A lost kind can hide either review. Restart with code and do
      // not skip the project check until it too has been confirmed.
      if (kind !== "consistency") later.add("code");
      if (kind !== "code") later.add("consistency");
      prior.push(item.id);
    } else if (!kind && sentRequestId(event)) {
      prior.push(item.id);
    }
  }
  const comments = [discussion(read), prior];
  for (const { issue, scope } of links) {
    const linked = await readIssue(issue);
    const { target, user_requests } = linked.status;
    if (!target.issue_version || incomplete(linked, orphanFailures)) return null;
    // The current-version flag derives from the version we already bind
    // and changes on the very edit a rework needs to recognize.
    const requests = user_requests.filter((item) => !optionalWait(item)).map(({ for_current_version, ...request }) => request);
    issues.push([issue, scope, target.state, target.issue_version, requests]);
    withoutBody.push(target.issue_version_without_body);
    comments.push(discussion(linked));
  }
  const { title, body } = snapshot.pr;
  const requirements = status.user_requests.filter((item) => !optionalWait(item));
  const termsFor = (values, requests = requirements) => hash([repository.toLowerCase(), number, base_ref, head_ref, title, body, requests, values, ...orphanFailures]);
  const terms = termsFor(issues);
  // Old receipts include comparisons with the head at review time.
  // Reproduce only those comparisons, keeping every answer and SHA.
  const termsAt = (head) => {
    if (head === snapshot.pr.head_sha || !requirements.length) return terms;
    const moved = (item) => item.result_head_sha && item.result_head_sha !== head;
    return termsFor(issues, requirements.map((item) => ({
      ...item, head_moved_since_result: moved(item),
      verified: item.verified.map((check) => ({
        ...check, head_moved_since_result: moved(check),
        verified_head: !check.verified_sha ? check.verified_head : check.verified_sha === head ? "same" : "different",
      })),
    })));
  };
  // The rework procedure edits one Issue body after agreement. Identify
  // everything else separately. Only a full match can approve the PR.
  const edits = issues.map(([issue, , , version], index) => {
    const withVersion = (value) => termsFor(issues.map((row, i) => i === index ? row.with(3, value) : row));
    const rest = withoutBody[index];
    return { issue, version, rest, key: withVersion(["without_body", rest]), withVersion };
  });
  return { terms, termsAt, edits, later, basis: hash([terms, comments]) };
}

// The newest attempt displaces the previous proof *before* the POST.
// Retaining only an old per-event receipt after a crash can never revive
// it. This is a local check on GitHub records, not a stored verdict.
function latestPath(home, snapshot, kind) {
  return join(home, "logs", "latest", hash([snapshot.repository.toLowerCase(), snapshot.number, kind]));
}

const confirmed = (event) => hash([event.id, event.author, event.created_at, event.body.replace(/\r\n?/g, "\n").trimEnd()]);
const pending = (body) => hash(["pending", body.replace(/\r\n?/g, "\n").trimEnd()]);
const unused = hash("no consistency check");

async function latestProof(home, snapshot, kind) {
  try {
    return await readFile(latestPath(home, snapshot, kind), "utf8");
  } catch {
    return null;
  }
}

// Record what this helper is about to send before GitHub can accept it.
// It can invalidate an earlier answer, never authorize this one. This
// evidence must outlive a change of conditions or of the preceding review.
function attempted(home, snapshot, kind, body) {
  const key = hash([snapshot.repository.toLowerCase(), snapshot.number, kind, body.replace(/\r\n?/g, "\n").trimEnd()]);
  return join(home, "logs", "attempted", key);
}

function hasEarlierReview(snapshot) {
  if (reviewHistory(snapshot, "review").length || reviewHistory(snapshot, "consistency-review").length) return true;
  return displacedAnswers(snapshot).size > 0;
}

export async function noteAttempt(home, snapshot, kind, body) {
  try {
    await mkdir(join(home, "logs", "latest"), { recursive: true });
    if (kind === "code" && !hasEarlierReview(snapshot)) {
      // An absent check is eligible for skipping only on a fresh flow.
      try {
        await writeFile(latestPath(home, snapshot, "consistency"), unused, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    await writeFile(latestPath(home, snapshot, kind), pending(body), { mode: 0o600 });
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
    const proof = await latestProof(home, snapshot, kind);
    if (proof === pending(event.body) || proof === confirmed(event)) return true;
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
  let temporary;
  try {
    const directory = join(home, "logs", "verified");
    await mkdir(directory, { recursive: true });
    for (const edit of read.conditions.edits) {
      await writeFile(receipt(home, read, event, kind, edit.key), edit.version, { mode: 0o600 });
    }
    await writeFile(latestPath(home, read.snapshot, kind), confirmed(event), { mode: 0o600 });
    // History uses this receipt even after a later attempt replaces latest.
    // Publish it only once all writes, including the receipt itself, succeeded.
    temporary = join(directory, `${randomUUID()}.tmp`);
    await writeFile(temporary, basis, { flag: "wx", mode: 0o600 });
    await rename(temporary, receipt(home, read, event, kind));
    return true;
  } catch {
    if (temporary) await rm(temporary, { force: true }).catch(() => {});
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

// Replay each handoff against the verified code review that preceded the
// check. The receipt binds both posts, even across a later code approval.
function reviewsForChecks(events, checked) {
  const reviews = new Map();
  let previous;
  for (const { id, used, records } of events) {
    if (!used) continue;
    if (records.includes("review")) previous = id;
    if (records.includes("consistency-review") && checked.has(previous)) reviews.set(id, previous);
  }
  return reviews;
}

// A later approval can omit findings resolved earlier. Replay the evidence
// for each one so losing an intermediate resolution restores its source.
async function retainOpen(home, read, kind, latest, checked = new Set(), reviews) {
  const type = kind === "code" ? "review" : "consistency-review";
  const open = new Map();
  for (const { data, event, request_id } of reviewHistory(read.snapshot, type).reverse()) {
    const { workflow_id } = data;
    const findings = parseStatusList(data.finding_statuses);
    const key = (id) => workflow_id + "/" + id;
    const previous = reviews?.get(event.id);
    // Only history uses the original head and preceding code approval.
    const atCheck = {
      snapshot: read.snapshot,
      status: previous ? { review: { latest: { event: previous } } } : read.status,
      conditions: read.conditions && { terms: read.conditions.termsAt(data.head_sha) },
    };
    const proved = request_id && (!reviews || previous) && await verified(home, atCheck, event, kind);
    if (proved) {
      checked.add(event.id);
      // Remove only the sources explicitly carried by this verified
      // answer. Its own open findings are added below under their new IDs.
      const carried = new Set(postedCarried(event.body).map((item) => item.event + "/" + item.from));
      for (const [source, item] of open) {
        if (carried.has(item.event + "/" + item.id)) open.delete(source);
      }
    }
    for (const { id, status } of findings) {
      if (status === "open") open.set(key(id), { id, event: event.id, workflow_id });
      else if (proved) open.delete(key(id));
    }
  }
  const fields = read.status.request[kind];
  if (!fields) return { missing: false };
  const carried = new Map(fields.carried.map((item) => [item.workflow_id + "/" + item.id, item]));
  for (const [key, item] of open) {
    if (item.event !== latest.event || item.workflow_id !== fields.workflow_id) carried.set(key, item);
  }
  return { carried: [...carried.values()], missing: [...open.values()].some((item) => item.event !== latest.event) };
}

export async function checkLinkedIssues(read, readIssue, home) {
  const { status, snapshot } = read;
  if (snapshot.pr.state !== "open") return;
  const current = await conditions(read, readIssue, home);
  if (current !== undefined) {
    read.conditions = current;
    status.request.review_basis = current?.basis ?? null;
    status.request.discussion_changed = false;
    status.review.rework_basis = null;
    status.consistency.rework_basis = null;
  }
  const { review, consistency, final_reports: reports } = status;
  const checked = new Set();
  const usable = async (record, kind) => {
    const side = kind === "code" ? review : consistency;
    const proof = current ? await latestProof(home, snapshot, kind) : null;
    const unplaced = current !== undefined && (side.unverified_answers.length > 0 || current?.later.has(kind));
    if (!record) return !unplaced && (!current || kind === "code" || proof === unused);
    const event = snapshot.events.find((item) => item.id === record.event);
    const later = unplaced || (current && proof !== confirmed(event));
    const basis = postedBasis(event.body);
    if (!basis && current === undefined) return true;
    const reviews = kind === "consistency" ? reviewsForChecks(status.events, checked) : null;
    // Publish the handoff only after checking the complete history. An
    // earlier lookup cannot tell which older findings were resolved.
    const { carried, missing } = await retainOpen(home, read, kind, record, checked, reviews);
    if (carried) status.request[kind].carried = carried;
    // A historical handoff can still count after its approval expires.
    const followsCurrent = !reviews || reviews.get(record.event) === review.latest?.event;
    if (!later && !missing && followsCurrent && checked.has(record.event) && current.termsAt(record.head_sha) === current.terms) {
      if (basis !== current.basis) status.request.discussion_changed = true;
      return true;
    }
    if (!later && current && record.request_id && basis && (kind === "code" || consistency.valid)) {
      const prior = await reworkBasis(home, read, event, kind);
      if (prior) {
        side.rework_basis = prior;
        status.request.discussion_changed = true;
      }
    }
    if (!side.unverified_answers.includes(record.event)) side.unverified_answers.push(record.event);
    return false;
  };
  const code = await usable(review.latest, "code");
  const check = await usable(consistency.record, "consistency");
  // Recompute the safeguards for long-running reviews with the same
  // historical evidence as the open findings.
  if (current !== undefined) updateReviewCounters(snapshot, status, checked);
  if (current !== null && code && check) return;

  reports.outdated.push(...reports.current);
  reports.current = [];
  reports.basis.consistency_event = "none";
  if (!code || current === null) {
    reports.basis.review_event = null;
    status.request.consistency = null;
  }
  status.ready_if_consistency_is_skipped = false;
  // A proved rework may continue across its own Issue edit. The
  // approval itself, if any, is never usable after the edit.
  if (consistency.valid && (consistency.record?.decision === "approved" || (!check && !consistency.rework_basis))) {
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
