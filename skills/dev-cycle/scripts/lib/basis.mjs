// Join a PR to its formal Issues. The contents stay on GitHub. The request
// fixes what the implementer read, not whichever version exists at launch.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { commentNumber, confirmed, deliveryHistory, hadAttempt, latestPath, latestProof, missingDecisions, userReferences } from "./delivery.mjs";
import { approvesOrResolves, parseStatusList } from "./markers.mjs";
import { displacedAnswers, parsePosts, readRecords, requestStops, reviewHistory, updateReviewCounters, withoutRecord } from "./status.mjs";

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// An explicit PR settles the selection among several PRs. It never
// settles a required question, even on a closed Issue.
export function conditionStops(read, deliveries = read.deliveries) {
  const { status, snapshot } = read;
  const { missing = [], unresolved = [], failures = [], answers } = readRecords(snapshot).questions ?? {};
  const reasons = requestStops(status.user_requests, unresolved);
  const events = status.user_requests.filter((item) => item.blocking).flatMap((item) =>
    item.outstanding_declines?.map((reply) => reply.result_event) ?? [item.result_event ?? item.request_event]);
  const unknown = status.events.filter((event) => event.reasons.includes("permission_unverified"));
  if (snapshot.events_truncated) reasons.push("events_incomplete");
  if (unknown.length) reasons.push("permission_unverified");
  const decisions = missingDecisions(read, deliveries, answers);
  if (missing.length || decisions.length) reasons.push("unverified_record");
  events.push(...unknown.map((event) => event.id), ...missing, ...unresolved, ...decisions);
  return { reasons, events: [...new Set(events)], failures };
}

// A late edit to an earlier post can be invisible to responds_to. Include
// the discussion in admission, but don't expire an already verified
// approval for a greeting. Show changed discussions for the agent to read.
const optionalWait = (item) => !item.required && (item.state === "waiting" ||
  (item.state === "declined" && item.answer_kind === "verification" &&
    item.verified.every((check) => check.result === "not_checked")));

function discussion({ status, snapshot }) {
  const { events, questions } = readRecords(snapshot);
  const optional = new Set(status.user_requests.filter(optionalWait).flatMap((item) => [item.request_event, item.result_event]));
  for (const id of questions?.optional ?? []) optional.add(id);
  return events.filter(({ summary, markers }) => summary.trusted && (optional.has(summary.id) || withoutRecord(markers)))
    .map(({ summary: { id, author, review_state, commit_id }, event }) => [id, author, review_state, commit_id, event.body]);
}

async function reviewChanges({ status, snapshot, deliveries }, home) {
  // A later, now untrusted answer cannot authorize anything. It can
  // displace an older result and let a new request use a distinct ID.
  const { displaced, footers, events, unverified, questions } = readRecords(snapshot);
  const { waits, replays, changedChecks } = questions;
  const prior = [];
  const later = new Set();
  const seen = new Map();
  const { missing, copies } = deliveries ?? await deliveryHistory(home, snapshot, parsePosts(snapshot));
  const previous = new Map();
  const superseded = new Set();
  const accepted = new Set();
  // Resolving a wait allows a new review. It does not let the previous
  // review cover a decision made after it, even when there is no Issue.
  const pending = new Set();
  const decisions = new Set(changedChecks);
  // Losing the original request cannot undo a reported failure.
  const failures = new Set(questions.failures);
  const resolutions = new Set();
  for (const item of questions.effective) {
    if (item.policy_result) decisions.add(item.policy_result.result_event);
    for (const reply of item.withdrawn_results ?? []) decisions.add(reply.result_event);
    for (const check of item.verified) if (check.result === "failed") failures.add(check.result_event);
    if (item.state === "withdrawn" || (item.state === "answered" &&
        (item.answer_kind === "criteria_change" || (item.required && !["verification", "operation"].includes(item.answer_kind))))) {
      decisions.add(item.result_event);
    }
  }
  let awaitingDecision = false;
  const disputedChecks = [];
  const unplaced = new Set(unverified.map(({ event }) => event.id));
  for (const { event, summary, markers, lostEvidence, measurements, ignored } of events) {
    if (ignored) continue;
    // An answer permits a new review, never a resolution posted while
    // this or another required request was still waiting.
    pending.delete(event.id);
    if (waits.has(event.id)) pending.add(waits.get(event.id));
    // A finding can have disappeared from the latest verdict after an
    // intermediate resolution. Recheck earlier resolutions as well.
    if (failures.has(event.id)) for (const id of resolutions) superseded.add(id);
    // A completed replay can preserve a review made before the wait.
    // The pending set still rejects every verdict made during it.
    if ((waits.has(event.id) && !replays.has(event.id)) || decisions.has(event.id)) {
      for (const source of previous.values()) {
        if (source.resolves) superseded.add(source.id);
      }
    }
    const { id, body, basis, fragment } = footers.get(event.id);
    // A rejected retest may expose an earlier success on a different SHA
    // as well as an earlier failure. Only use it to withhold a decision.
    if (!summary.trusted && !summary.reasons.includes("bot")) {
      for (const { type, data } of markers) {
        if (type !== "user-request" || data.answer_kind?.trim() !== "verification" || data.state?.trim() !== "answered") continue;
        const item = status.user_requests.find((q) => q.request_id === data.request_id?.trim() && q.workflow_id === data.workflow_id?.trim());
        if (item) disputedChecks.push(...item.verified.filter((check) => check.result_event));
      }
    }
    const code = summary.records.includes("review");
    const check = summary.records.includes("consistency-review");
    // Only the original request can establish the kind after an edit.
    const single = event.edited === false && markers.length === 1 && markers[0].valid;
    const kind = displaced.get(event.id) ?? (!single || code === check ? null : code ? "code" : "consistency");
    // Losing the post a review answered does not erase the wait it raced.
    if (kind && (summary.used || unplaced.has(event.id)) && (awaitingDecision || pending.size)) superseded.add(event.id);
    if (summary.used && kind) {
      // A different code review already retired its predecessor's check.
      // Its verified handoff remains part of that earlier history.
      if (kind === "code") previous.delete("consistency");
      const resolves = approvesOrResolves(markers[0].data);
      if (resolves) resolutions.add(event.id);
      previous.set(kind, { id: event.id, resolves });
      later.delete(kind);
      // A review basis binds every measurement in the terms. Without
      // one, check each post regardless of earlier approvals.
      const missing = !basis && disputedChecks.some((check) =>
        !measurements?.some((ref) => ref.id === check.result_event && ref.check === check.check));
      if (lostEvidence || missing) superseded.add(event.id);
      else if (!basis) accepted.add(event.id);
    }
    if (status.consistency.pending_decisions?.includes(event.id)) awaitingDecision = true;
    // An edit can replace a different request ID with a known one.
    // Require the recorded pair of posts or a verbatim copy through
    // the original footer before ignoring an edited duplicate.
    const copy = copies?.get(event.id);
    if (copy && seen.get(copy.request_id) === copy.posted_comment_id) continue;
    if (id && seen.has(id) && (event.edited === false ||
        (!displaced.has(event.id) && footers.get(seen.get(id)).body.trimEnd() === body.trimEnd()))) continue;
    if (id && (summary.used || displaced.has(event.id))) seen.set(id, event.id);
    if (!summary.trusted) {
      // An edit before the first review may be a copy from another PR.
      // Give the retry a fresh basis without invalidating a nonexistent decision.
      const edited = event.edited !== false && (code || check || fragment);
      const answer = id && (code || check || basis) && (previous.size > 0 ||
        (basis && kind && await sentBefore(home, snapshot, kind, id, { ...event, body })));
      // Outside decisions have no helper ID. Lost permission makes one
      // unusable, not evidence that it never displaced an earlier approval.
      const outside = !id && single && (code || check) && !summary.reasons.includes("bot") && previous.size;
      if (!(edited && previous.size) && !answer && !outside && !displaced.has(event.id)) {
        if (id && (edited || (basis && !kind))) prior.push(event.id);
        continue;
      }
      prior.push(event.id);
    } else if (!unplaced.has(event.id)) continue;
    // A fresh review can clear the hold. It must still account for the
    // findings the displaced answer claimed to resolve.
    for (const affected of kind ? [kind] : ["code", "consistency"]) {
      later.add(affected);
      if (previous.has(affected)) superseded.add(previous.get(affected).id);
    }
  }
  // Losing the target or starting a new code workflow cannot erase the
  // delivery of a later check. Its receipt can displace, never approve.
  for (const [kind, lost] of missing) {
    const source = kind === "code" ? status.review.latest : status.consistency.record;
    // A later, different request must still pass its own eligibility
    // checks below. An uncertain send has no ID to compare it with.
    if (lost && source?.request_id && source.request_id !== lost.request_id &&
        commentNumber(source.event) > commentNumber(lost.posted_comment_id) &&
        !superseded.has(source.event)) continue;
    later.add(kind);
    if (source) superseded.add(source.event);
  }
  for (const event of superseded) accepted.delete(event);
  return { prior, later, superseded, accepted };
}

async function conditions(read, readIssue, prior, issueDecisions) {
  const { status, snapshot } = read;
  const { issue_links: links, repository, number, base_ref, head_ref } = status.target;
  const badLink = status.diagnostics.some((d) => d.problem === "repeated_issue_link" || (!d.event && d.record === "issue-link"));
  const orphanFailures = [];
  // Record every affected target before deciding whether the review may
  // proceed. A block on the PR does not discharge any of its Issues.
  const blocked = [];
  function collectStops(target, unavailable) {
    const { kind, number } = target.status.target;
    const { reasons, events, failures } = conditionStops(target, read.deliveries);
    orphanFailures.push(...failures);
    if (unavailable && kind === "pr") reasons.push(badLink ? "invalid_issue_link" : "untrusted_pull_request");
    if (unavailable && !reasons.length) reasons.push("events_incomplete");
    if (reasons.length) blocked.push({ kind, number, reasons, events });
  }
  collectStops(read, badLink || (links.length && !status.pr_trust.trusted));
  // The last comment cannot identify an earlier measurement or one of
  // several replies. Bind the same inputs with and without a linked Issue.
  const { questions, basis: { replies } } = readRecords(snapshot);
  const requirements = questions.effective.filter((item) => !optionalWait(item));
  const answered = requirements.some((q) => q.state === "answered" || q.state === "withdrawn" ||
    q.verified.some((check) => check.result !== "not_checked"));
  const noTerms = !links.length && !badLink && !answered && !orphanFailures.length;
  if (noTerms && !replies) {
    if (blocked.length) status.blocked_targets = blocked;
    return;
  }

  const issues = [];
  const issueReferences = [];
  const withoutBody = [];
  const comments = [discussion(read), prior];
  if (replies) comments.push(replies);
  for (const { issue, scope } of links) {
    const linked = await readIssue(issue);
    const { target } = linked.status;
    collectStops(linked, !target.issue_version);
    issueReferences.push(...userReferences(linked));
    // The current-version flag derives from the version we already bind
    // and changes on the very edit a rework needs to recognize.
    const { effective, lastDecided } = readRecords(linked.snapshot).questions;
    const requests = effective.filter((item) => !optionalWait(item));
    // A later wait can block review without undoing an earlier answer.
    if (lastDecided && target.issue_version && !badLink && status.pr_trust.trusted) issueDecisions.push(lastDecided);
    issues.push([issue, scope, target.state, target.issue_version, requests]);
    withoutBody.push(target.issue_version_without_body);
    comments.push(discussion(linked));
  }
  if (blocked.length) {
    status.blocked_targets = blocked;
    return null;
  }
  const { title, body } = snapshot.pr;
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
  return { terms, termsAt, edits, issueReferences, noTerms, basis: hash([terms, comments]) };
}

const pending = (body) => hash(["pending", body.replace(/\r\n?/g, "\n").trimEnd()]);
const unused = hash("no consistency check");

function hasEarlierReview(snapshot) {
  if (reviewHistory(snapshot, "review").length || reviewHistory(snapshot, "consistency-review").length) return true;
  return displacedAnswers(snapshot).size > 0;
}

export async function noteAttempt(home, snapshot, kind, body, reference = pending(body)) {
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
    await writeFile(latestPath(home, snapshot, kind), reference, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

async function sentBefore(home, snapshot, kind, id, event) {
  const proof = await latestProof(home, snapshot, kind);
  return proof === pending(event.body) || proof === confirmed(event) || hadAttempt(home, snapshot, kind, id, event.body);
}

// Positive evidence of a completed round trip, not a cache of decisions.
// Lookup is by exact GitHub post, its author, content and the requirements
// it covered. Neither an old receipt nor a copied request ID can authorize
// a different post. A check also depends on the code review it followed.
function receipt(home, read, event, kind, terms = read.conditions.terms) {
  const { snapshot, status } = read;
  const review = kind === "consistency" ? status.review.latest?.event : null;
  const replies = readRecords(snapshot).repliesAt.get(event.id);
  const key = hash([snapshot.repository.toLowerCase(), snapshot.number, kind, review, terms, ...(replies ? [replies] : []),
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
  const { basis } = readRecords(read.snapshot).footers.get(event.id);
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
      if (original === readRecords(read.snapshot).footers.get(event.id).basis) {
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
async function retainOpen(home, read, kind, latestEvent, checked, reviews, changes, unlinked) {
  // Older unlinked answers did not record renumbering. Keep computeStatus's
  // attribution and add only sources whose resolution has lost effect.
  if (unlinked && !changes.superseded.size) return { missing: false };
  const type = kind === "code" ? "review" : "consistency-review";
  const open = new Map();
  const restored = new Set();
  for (const { data, event, request_id, carried: mapping } of reviewHistory(read.snapshot, type).reverse()) {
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
    const superseded = changes.superseded.has(event.id);
    const proved = unlinked ? checked.has(event.id)
      : !superseded && request_id && (!reviews || previous) && await verified(home, atCheck, event, kind);
    if (proved) checked.add(event.id);
    if (mapping?.length && (proved || superseded)) {
      // Only a confirmed answer can replace these sources with its own IDs.
      const named = new Set(findings.map((item) => item.id));
      const carried = new Set(mapping.filter((item) => named.has(item.id)).map((item) => item.event + "/" + item.from));
      for (const [source, item] of open) {
        if (!carried.has(item.event + "/" + item.id)) continue;
        if (proved) open.delete(source);
        else restored.add(item);
      }
    }
    for (const { id, status } of findings) {
      if (status === "open") open.set(key(id), { id, event: event.id, workflow_id });
      else if (proved) open.delete(key(id));
      // A review during a wait can raise a finding but cannot resolve
      // one. Carry both even if the next answer silently omits one.
      if (superseded && open.has(key(id))) restored.add(open.get(key(id)));
    }
    // An unconfirmed approval cannot discharge findings it omitted.
    if (superseded && data.decision === "approved") {
      for (const item of open.values()) restored.add(item);
    }
  }
  const fields = read.status.request[kind];
  if (!fields) return { missing: false };
  const carried = new Map(fields.carried.map((item) => [item.workflow_id + "/" + item.id, item]));
  let missing = false;
  for (const [key, item] of open) {
    if (unlinked && !restored.has(item)) continue;
    if (item.event !== latestEvent) missing = true;
    if (item.event !== latestEvent || item.workflow_id !== fields.workflow_id) carried.set(key, item);
  }
  return { carried: [...carried.values()], missing };
}

export async function checkLinkedIssues(read, readIssue, home) {
  const { status, snapshot } = read;
  if (snapshot.pr.state !== "open") return;
  // A broken local record cannot be repaired by interpreting older answers.
  // Stop this PR before using any approval, including a final report.
  if (read.deliveries?.errors?.length) {
    status.record_errors = read.deliveries.errors;
    status.record_recovery = "Stop this PR. Keep the original files. Ask the user before recovery, then verify the delivery, versions, permissions and required decisions again.";
    if (status.state !== "stopped") status.state_reasons = [];
    status.state_reasons.unshift("record_damaged");
    status.state = "stopped";
    status.next = "user";
    status.request.code = status.request.consistency = null;
    status.ready_if_consistency_is_skipped = status.consistency.valid = false;
    status.consistency.reason = "record_damaged";
    const reports = status.final_reports;
    reports.outdated.push(...reports.current);
    reports.current = [];
    reports.basis.review_event = null;
    reports.basis.consistency_event = "none";
    return;
  }
  const changes = await reviewChanges(read, home);
  const issueDecisions = [];
  const current = await conditions(read, readIssue, changes.prior, issueDecisions);
  if (current !== undefined) {
    read.conditions = current;
    status.request.review_basis = current?.basis ?? null;
    status.request.discussion_changed = false;
    status.review.rework_basis = null;
    status.consistency.rework_basis = null;
  }
  const { review, consistency, final_reports: reports } = status;
  // A first reply to a consistency finding binds the *next* request.
  // It does not retrospectively add terms to the earlier code review.
  const checked = current === undefined || current?.noTerms ? changes.accepted : new Set();
  const usable = async (record, kind) => {
    const side = kind === "code" ? review : consistency;
    const proof = current ? await latestProof(home, snapshot, kind) : null;
    const unplaced = side.unverified_answers.length > 0 || changes.later.has(kind);
    // A trusted reply can select a workflow whose review lost permission.
    // Its next request still has to carry findings from earlier workflows.
    const basis = record && readRecords(snapshot).footers.get(record.event).basis;
    const event = record && snapshot.events.find((item) => item.id === record.event);
    const unbound = !basis && (current === undefined ||
      (current?.noTerms && record && !readRecords(snapshot).repliesAt.has(record.event)));
    const displaced = current && !unbound && event && proof !== confirmed(event);
    const later = unplaced || displaced;
    const reviews = kind === "consistency" ? reviewsForChecks(status.events, checked) : null;
    const followsCurrent = !reviews || reviews.get(record?.event) === review.latest?.event;
    // A displaced linked verdict cannot resolve findings. An older
    // verified handoff belongs to its own code review and stays intact.
    if (displaced && followsCurrent && proof !== unused) changes.superseded.add(event.id);
    const { carried, missing } = await retainOpen(home, read, kind, record?.event, checked, reviews, changes, unbound);
    if (carried) status.request[kind].carried = carried;
    if (!record) return !unplaced && !missing && (!current || kind === "code" || proof === unused);
    if (!later && !missing && followsCurrent && checked.has(record.event) && (!current || current.termsAt(record.head_sha) === current.terms)) {
      if (unbound) {
        const { questions } = readRecords(snapshot);
        return record.decision !== "approved" || (!questions.unresolved.length && !questions.failedAfter(event));
      }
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
    if (!side.unverified_answers.includes(record.event) && (current !== undefined || !side.unverified_answers.length)) {
      side.unverified_answers.push(record.event);
    }
    return false;
  };
  const code = await usable(review.latest, "code");
  const check = await usable(consistency.record, "consistency");
  // Recompute the safeguards for long-running reviews with the same
  // historical evidence as the open findings.
  if (current !== undefined || changes.superseded.size) updateReviewCounters(snapshot, status, checked, issueDecisions);
  const blocked = status.blocked_targets;
  // A blocked check still identifies the workflow when its code
  // approval (or just the proof behind it) is no longer usable.
  if ((!code || !status.request.consistency) && status.request.code && status.state_reasons.includes("consistency_blocked")) {
    const stop = consistency.record;
    const position = (event) => status.events.findIndex((item) => item.id === event);
    const olderApproval = !code && review.latest?.decision === "approved" && position(review.latest.event) < position(stop.event);
    if (!review.workflow_id || review.workflow_id === stop.workflow_id || olderApproval) {
      status.request.code.resumable_workflow_id = stop.workflow_id;
    }
  }
  if (!blocked && code && check && !consistency.pending_decisions?.length) return;

  reports.outdated.push(...reports.current);
  reports.current = [];
  reports.basis.consistency_event = "none";
  if (!code || blocked) {
    reports.basis.review_event = null;
    status.request.consistency = null;
  }
  if (current !== undefined || status.next === "consistency" || status.next === "final_confirmation") {
    status.ready_if_consistency_is_skipped = false;
  }
  // A proved rework may continue across its own Issue edit. The
  // approval itself, if any, is never usable after the edit.
  if (consistency.valid && (consistency.record?.decision === "approved" || (!check && !consistency.rework_basis))) {
    consistency.valid = false;
    consistency.reason = "review_basis_unverified";
  }
  if (blocked) {
    if (status.state !== "stopped") {
      status.state_without_stop = status.state;
      status.state_reasons = [];
    }
    const reasons = current === null && status.target.issue_links.length ? ["linked_issue_blocked"] : blocked[0].reasons;
    status.state_reasons = [...new Set([...status.state_reasons, ...reasons])];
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
