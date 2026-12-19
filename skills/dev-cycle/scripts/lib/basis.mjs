// Join a PR to its formal Issues. The contents stay on GitHub. The request
// fixes what the implementer read, not whichever version exists at launch.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseStatusList } from "./markers.mjs";
import { displacedAnswers, readRecords, reviewHistory, updateReviewCounters, withoutRecord } from "./status.mjs";

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// An explicit PR settles the selection among several PRs. It never
// settles a required question, even on a closed Issue.
function incomplete({ status, snapshot }, orphanFailures) {
  const { questions } = readRecords(snapshot);
  const stops = status.user_requests.filter((item) => item.blocking).map((item) => item.result_event ?? item.request_event);
  for (const event of status.events) {
    if (event.reasons.includes("permission_unverified") && !event.reasons.includes("bot")) stops.push(event.id);
  }
  if (questions) {
    orphanFailures.push(...questions.failures);
    stops.push(...questions.missing, ...questions.unresolved);
  }
  return stops;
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

async function conditions(read, readIssue, home) {
  const { status, snapshot } = read;
  const { issue_links: links, repository, number, base_ref, head_ref } = status.target;
  const badLink = status.diagnostics.some((d) => d.problem === "repeated_issue_link" || (!d.event && d.record === "issue-link"));
  if (!links.length && !badLink) return;
  const orphanFailures = [];
  // Record every affected target before deciding whether the review may
  // proceed. A block on the PR does not discharge any of its Issues.
  const blocked = [];
  function collectStops(target, unavailable) {
    const ids = incomplete(target, orphanFailures);
    if (unavailable || target.snapshot.events_truncated || ids.length) {
      const { kind, number } = target.status.target;
      const reasons = target.status.state === "stopped" ? [...target.status.state_reasons] : [];
      if (unavailable && kind === "pr") reasons.push(badLink ? "invalid_issue_link" : "untrusted_pull_request");
      if (!reasons.length) reasons.push(ids.length ? "unverified_record" : "events_incomplete");
      blocked.push({ kind, number, reasons, events: [...new Set(ids)] });
    }
  }
  collectStops(read, badLink || !status.pr_trust.trusted);

  const issues = [];
  const withoutBody = [];
  // A later, now untrusted answer cannot authorize anything. It can
  // displace an older result and let a new request use a distinct ID.
  const { displaced, footers, events, unverified } = readRecords(snapshot);
  const prior = [];
  const later = new Set();
  const seen = new Set();
  const previous = new Map();
  const superseded = new Set();
  const unplaced = new Set(unverified.map(({ event }) => event.id));
  for (const { event, summary } of events) {
    const { id, body, basis, fragment } = footers.get(event.id);
    const code = summary.records.includes("review");
    const check = summary.records.includes("consistency-review");
    const kind = displaced.get(event.id) ?? (code === check ? null : code ? "code" : "consistency");
    if (summary.used && kind) {
      // A different code review already retired its predecessor's check.
      // Its verified handoff remains part of that earlier history.
      if (kind === "code") previous.delete("consistency");
      previous.set(kind, event.id);
      later.delete(kind);
    }
    if (id && seen.has(id)) continue;
    if (id && (summary.used || displaced.has(event.id))) seen.add(id);
    if (!summary.trusted) {
      // Before the first review there is no approval to displace. After
      // it, an unmatched ID may have lost its target, on old clients too.
      // Only a known replay can be ruled out by its ID alone.
      const edited = event.edited !== false && (code || check || fragment);
      const answer = id && (code || check || basis) && (previous.size > 0 ||
        (basis && kind && await sentBefore(home, snapshot, kind, { ...event, body })));
      if (!edited && !answer && !displaced.has(event.id)) {
        // An unplaced complete footer can still prevent a duplicate send.
        if (id && basis && !kind) prior.push(event.id);
        continue;
      }
      prior.push(event.id);
    } else if (!unplaced.has(event.id)) continue;
    // A fresh review can clear the hold. It must still account for the
    // findings the displaced answer claimed to resolve.
    for (const affected of kind ? [kind] : ["code", "consistency"]) {
      later.add(affected);
      if (previous.has(affected)) superseded.add(previous.get(affected));
    }
  }
  const comments = [discussion(read), prior];
  for (const { issue, scope } of links) {
    const linked = await readIssue(issue);
    const { target, user_requests } = linked.status;
    collectStops(linked, !target.issue_version);
    // The current-version flag derives from the version we already bind
    // and changes on the very edit a rework needs to recognize.
    const requests = user_requests.filter((item) => !optionalWait(item)).map(({ for_current_version, ...request }) => request);
    issues.push([issue, scope, target.state, target.issue_version, requests]);
    withoutBody.push(target.issue_version_without_body);
    comments.push(discussion(linked));
  }
  if (blocked.length) {
    status.blocked_targets = blocked;
    return null;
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
  return { terms, termsAt, edits, later, superseded, basis: hash([terms, comments]) };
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
async function retainOpen(home, read, kind, latest, checked = new Set(), reviews) {
  const type = kind === "code" ? "review" : "consistency-review";
  const open = new Map();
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
    const proved = request_id && (!reviews || previous) && !read.conditions?.superseded.has(event.id) &&
      await verified(home, atCheck, event, kind);
    if (proved) {
      checked.add(event.id);
      // Remove only the sources explicitly carried by this verified
      // answer. Its own open findings are added below under their new IDs.
      const carried = new Set(mapping.map((item) => item.event + "/" + item.from));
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
    const { basis } = readRecords(snapshot).footers.get(event.id);
    if (!basis && current === undefined) {
      // Without linked Issues there is no terms hash to invalidate.
      const { questions } = readRecords(snapshot);
      return record.decision !== "approved" || (!questions.unresolved.length && !questions.failedAfter(event));
    }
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
