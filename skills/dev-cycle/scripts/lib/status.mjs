// Derive PR or Issue state from the supplied snapshot and delivery evidence.
// Only callers perform I/O. Parsed history is shared within a single snapshot.

import { createHash } from "node:crypto";
import { adoptedDecisions, confirmingReply, digest as bodyHash, stopFingerprint } from "./delivery.mjs";
import { isIssueNumber, isIssueVersion, markersIn, parseMarkers, parseStatusList, requestText, statedMergeBase, withoutFences } from "./markers.mjs";
import { KINDS, requestFooter, requestId } from "./request.mjs";
import { decideSearch } from "./search.mjs";

export const SCHEMA = "coding-agent-bridge/status:v1";

const DOC_EXTENSIONS = [".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc"];

const NEXT = {
  waiting_review: "review",
  waiting_fix: "followup",
  approved_waiting_cleanup: "cleanup",
  waiting_consistency: "consistency",
  ready: "final_confirmation",
  stopped: "user",
  merged: "none",
  closed: "none",
  // Only for an Issue.
  pull_request_open: "pull_request",
  waiting_start: "start",
};

function byTime(a, b) {
  if (a.created_at !== b.created_at) {
    return String(a.created_at) < String(b.created_at) ? -1 : 1;
  }
  return a.rest_id - b.rest_id;
}

function after(record, other) {
  return byTime(record.event, other.event) > 0;
}

// Why a post cannot be relied on. An empty list means it is trusted.
function distrust(event, permissions) {
  const reasons = [];
  if (!event.author) {
    reasons.push("no_author");
  } else if (event.author_type === "Bot") {
    reasons.push("bot");
  } else {
    const push = permissions[event.author];
    if (push === false) {
      reasons.push("no_push_permission");
    } else if (push !== true) {
      reasons.push("permission_unverified");
    }
  }
  if (event.edited === true) {
    reasons.push("edited");
  } else if (event.edited !== false) {
    reasons.push("edit_status_unknown");
  }
  return reasons;
}

function isDocument(path) {
  const name = path.toLowerCase();
  return DOC_EXTENSIONS.some((extension) => name.endsWith(extension));
}

function reference(record) {
  if (!record) {
    return null;
  }
  return { event: record.event.id, created_at: record.event.created_at, ...(record.request_id ? { request_id: record.request_id } : {}), ...record.data };
}

// The records that answer a request made through the helper.
const REVIEW_SIDE = ["review", "consistency-review"];
const KIND_OF_RECORD = Object.fromEntries(Object.entries(KINDS).map(([kind, { record }]) => [record, kind]));

// A final confirmation report (references/final-confirmation.md): a post
// whose one record is a well-formed report record. Only such a post is set
// apart from the posts the agents read and answer, and only when it is
// trusted. A record of that type that is malformed, of a version not known,
// or one of several, sets nothing apart, so that it cannot hide what the post
// says.
const REPORT = "final-report";

function isReport(markers) {
  return markers.length === 1 && markers[0].type === REPORT && markers[0].valid;
}

// Whether a post is read as one without a record: it holds none, or only
// report records that make no report.
export function withoutRecord(markers) {
  return markers.every((marker) => marker.type === REPORT) && !isReport(markers);
}

// The identifiers a request for this answer can have, given the posts that
// came before the answer. An identifier is made from what the request was
// written from, and all of it can be read from GitHub: the record gives the
// kind, the versions and the workflow, and the posts before the answer give
// the post it responds to and the newest decision from outside the helper.
// A code review may also be the first of its workflow, written with "new".
// Its merge base is the one its answer says the decision is for, which the
// helper checked against the request before posting it. Requests made before
// outside decisions, or merge bases, were part of them say nothing about
// those, so their answers are read as they were then.
function possibleRequestIds(snapshot, marker, before, reviewBasis, reviewedFrom, { priorTargets = [], alternateBase } = {}) {
  const kind = KIND_OF_RECORD[marker.type];
  const workflows = kind === "code" ? [marker.data.workflow_id, "new"] : [marker.data.workflow_id];
  const mergeBases = kind === "code"
    ? [...new Set([reviewedFrom, alternateBase].filter(Boolean))]
    : [null];
  const idsFor = (responds_to) => workflows.flatMap((workflow) => {
    const fields = {
      repository: snapshot.repository,
      number: snapshot.number,
      kind,
      head_sha: marker.data.head_sha,
      base_sha: kind === "consistency" ? marker.data.base_sha : null,
      workflow_id: workflow,
      responds_to,
    };
    const codeStop = kind === "code" && before.codeStop?.workflow === workflow;
    const stop = codeStop ? before.codeStop : before.stop;
    const resumesCheck = codeStop || (kind === "consistency" && stop && stop.head === fields.head_sha && stop.base === fields.base_sha);
    const ids = mergeBases.flatMap((merge_base_sha) => {
      const request = { ...fields, review_basis: reviewBasis, outside_decision: before.outside_decision,
        merge_base_sha, previous_review: kind === "code" ? before.previous_review : before.previous_check };
      // A check on the blocked version must identify its actual stop.
      // An older ID naming only the latest delivery cannot prove this.
      if (resumesCheck) return [requestId({ ...request, resume_from: stop.fingerprint })];
      // A code review may be needed to restore the preceding approval.
      const candidates = [requestId(request)];
      if (kind === "code" && stop) candidates.push(requestId({ ...request, resume_from: stop.fingerprint }));
      return candidates;
    });
    return reviewBasis || resumesCheck ? ids : [...ids, requestId({ ...fields, outside_decision: before.outside_decision }), requestId(fields)];
  });
  return [before.responds_to, ...priorTargets].flatMap(idsFor);
}

// Reads every post in time order. A record is used only when its post is
// trusted, holds exactly one record, and that record is known and well formed.
// Everything else is reported in `diagnostics`.
// Only share the parsed history for this particular GitHub read. A later
// read has its own snapshot, including fresh permissions and edited bodies.
const histories = new WeakMap();
export function readRecords(snapshot, posts, deliveries) {
  if (!histories.has(snapshot)) histories.set(snapshot, parseHistory(snapshot, posts, deliveries));
  return histories.get(snapshot);
}

export function parsePosts(snapshot) {
  return [...snapshot.events].sort(byTime).map((event) => {
    const reasons = distrust(event, snapshot.permissions);
    const body = event.kind === "issue_comment" ? String(event.body ?? "").replace(/\r\n?/g, "\n") : "";
    const plain = withoutFences(body);
    const markers = markersIn(plain);
    const footer = requestFooter(body, plain, event.edited !== false);
    // Only an intact single answer can use a positive delivery match.
    // Displaced answers are classified below by matching the request ID.
    const kind = !reasons.length && markers.length === 1 && markers[0].valid ? KIND_OF_RECORD[markers[0].type] : null;
    return { event, reasons, body, plain, markers, footer, kind };
  });
}

function parseHistory(snapshot, posts = parsePosts(snapshot), deliveries) {
  const diagnostics = [];
  const records = [];
  // Answers the helper posted whose request is not the one the records before
  // them give. They are not used, but they were decisions all the same.
  const unverified = [];
  const answered = new Set();
  const lastReview = new Map();
  const reviewsByEvent = new Map();
  // A withheld resolution cannot retire the original reply targets.
  // Keep those separate from the review that directs the workflow.
  const pending = new Map();
  function rememberReview(event, { type, data }, open, withheld) {
    const current = { event, type, data, answers: open };
    reviewsByEvent.set(event.id, current);
    if (!withheld || !pending.has(data.workflow_id)) pending.set(data.workflow_id, []);
    if (open.size) pending.get(data.workflow_id).push(current);
    return current;
  }
  const lostReplies = new Map();
  const footers = new Map();
  // Capture the replies available before each review. A later follow-up
  // cannot change the proof for an earlier resolution.
  const repliesAt = new Map();
  const sentIds = new Set(deliveries?.sentIds);
  const untrustedQuestions = new Map();
  const adoptedQuestions = new Map();
  for (const { request, result, kind } of adoptedDecisions(deliveries, snapshot.issue ? snapshot.number : undefined)) {
    if (!request?.body_hash) continue;
    const saved = adoptedQuestions.get(request.id) ?? { ...request, results: new Map() };
    saved.results.set(result.id, { result, kind });
    adoptedQuestions.set(request.id, saved);
  }
  const displaced = new Map();
  const priorTargets = [];
  let sinceTarget = 0;
  // Every trusted post that decides something, and whether the helper posted
  // it. Only the helper adds the line with the identifier of a request.
  const decisions = [];
  // What a request written at this point is based on: the newest trusted
  // post so far that is not from the review side, which it responds to, the
  // newest decision that came from outside the helper, and the newest review
  // of each kind there is. A final confirmation report is nothing to respond
  // to: it is written for the user, and says nothing to the reviewer.
  const basis = { responds_to: "none", outside_decision: "none", previous_review: "none", previous_check: "none" };
  // A trusted report or handoff names the exact earlier comment. An
  // identical request ID, marker or workflow alone proves no such link.
  const sources = new Set();
  const questionsByHash = new Map();
  for (const { event, reasons, body, markers, footer, kind, reviewSource } of posts) {
    if (reviewSource) sources.add(event.id);
    if (reasons.length) continue;
    const [question] = markers;
    if (adoptedQuestions.size && markers.length === 1 && question.valid && question.type === "user-request" &&
        question.data.state === "waiting" && question.data.required === "yes") {
      questionsByHash.set(bodyHash(body), markers);
    }
    if (isReport(markers)) {
      const { review_event, consistency_event } = markers[0].data;
      sources.add(review_event);
      sources.add(consistency_event);
    }
    if (kind && footer.id) for (const item of footer.carried ?? []) sources.add(item.event);
  }
  const events = posts.map(({ event, reasons, body, plain, markers, footer, lostFirst, lostEvidence, measurements, replies, replySource, referenced }) => {
    footers.set(event.id, footer);
    const summary = {
      id: event.id,
      author: event.author,
      created_at: event.created_at,
      trusted: reasons.length === 0,
      reasons,
      records: markers.map((marker) => marker.type),
      used: false,
    };
    if (event.kind === "pull_review") {
      summary.review_state = event.review_state;
      summary.commit_id = event.commit_id;
    }
    // Keep untrusted posts visible, without reserving IDs or making
    // them candidates for a reply. Unknown permissions are not a denial.
    // Only a matched local delivery can let a Bot post displace a verdict.
    if ((reasons.includes("bot") && !referenced) || (reasons.includes("no_push_permission") && !referenced && !sources.has(event.id))) {
      for (const marker of markers) diagnostics.push({ event: event.id, problem: "untrusted_record", record: marker.type, detail: reasons });
      return { event, summary, markers: [], ignored: true };
    }
    // Use the very same scope to place a helper answer and to assess its approval.
    const scopeOf = (marker) => marker.type === "review" ? statedMergeBase(footer.body, marker.data.head_sha) : null;
    const decides = markers.some((marker) => REVIEW_SIDE.includes(marker.type));
    // An edited ID can prevent a duplicate send. A bare ID pasted into a
    // new comment is not evidence of a post.
    if (footer.id && (decides || footer.basis || event.edited !== false)) sentIds.add(footer.id);
    // A rejected question cannot authorize an answer, but may be its target.
    // Only an intact unedited question can rule out a different subject.
    if (reasons.length || markers.length !== 1 || !markers[0].valid) {
      // An edit can erase or change the original ID. An exact trusted copy
      // identifies the lost question; only a later reissue and reply can clear it.
      const saved = adoptedQuestions.get(event.id);
      const original = event.edited === true && saved && saved.author === event.author && saved.created_at === event.created_at
        ? questionsByHash.get(saved.body_hash) : undefined;
      for (const { type, data, valid } of original ?? markers) {
        if (type !== "user-request" || data.state?.trim() !== "waiting") continue;
        const id = data.request_id?.trim();
        const lost = untrustedQuestions.get(id) ?? [];
        const scope = markers.length === 1 && event.edited === false ? requestScope(data, body, plain) : {};
        if (original) scope.adopted = saved;
        // A malformed field cannot rule out a candidate by itself. The full
        // target still identifies a later, correctly formatted copy.
        if (!valid) delete scope.subject;
        lost.push({ event: event.id, ...scope });
        untrustedQuestions.set(id, lost);
      }
    }
    const before = { ...basis };
    const posted = decides ? footer.id : null;
    if (reasons.length === 0 && !isReport(markers)) {
      if (!decides) {
        // A PR comment can arrive between the last check and POST.
        // Retain earlier targets only to identify a superseded answer.
        sinceTarget = priorTargets.push(basis.responds_to);
        basis.responds_to = event.id;
      } else if (posted === null) {
        // Also when the record is malformed: a request written before it
        // did not know about it.
        basis.outside_decision = event.id;
      }
    } else if (!decides && !isReport(markers) && reasons.some((reason) => reason === "no_push_permission" || EDIT_REASONS.includes(reason))) {
      // An edit or loss of permission can hide the post a request answered.
      priorTargets.push(event.id);
    }
    // A review asked for after another one of its kind is another request,
    // also when nothing else changed: the base branch may have gone back
    // meanwhile. The review counts whether its record is used or not, and
    // also once it is edited, so that an edit does not make the answers after
    // it unknown; only who posted it matters.
    if (reasons.every((reason) => EDIT_REASONS.includes(reason))) {
      if (markers.some((marker) => marker.type === "review")) {
        basis.previous_review = event.id;
      }
      if (markers.some((marker) => marker.type === "consistency-review")) {
        basis.previous_check = event.id;
      }
    }
    // Negative evidence only. Even when edits break a finding list or add
    // another record, an original request ID can identify the PR and kind.
    // Never use these extra candidates to accept a decision.
    if (reasons.length) {
      for (const { type, data } of markers) {
        if (type !== "followup") continue;
        const workflow = data.workflow_id?.trim();
        const prior = lastReview.get(workflow)?.data;
        if (!prior) continue;
        // An edited SHA cannot rule out a reply to an open finding in this workflow.
        const named = new Set(parseStatusList(data.finding_statuses ?? "none").map(({ id }) => id.trim()));
        const affected = [...named].filter((id) => pending.get(workflow)?.some((source) => source.answers.has(id)));
        if (prior.head_sha !== data.reviewed_head_sha && !(event.edited !== false && affected.length)) continue;
        const lost = lostReplies.get(workflow) ?? new Map();
        // An unidentified reply cannot be repaired by guessing a finding.
        if (!affected.length) lost.set(null, null);
        for (const id of affected) lost.set(id, null);
        lostReplies.set(workflow, lost);
      }
    }
    // The delimiters may be gone. Unquoted review fields before an intact
    // request footer can reserve the ID, never supply a verdict.
    const remainder = !decides && event.edited === true && footer.id ? withoutFences(footer.body) : "";
    const fragment = /^(?:decision|head_sha):/m.test(remainder) && /^finding_statuses:/m.test(remainder);
    if (sources.has(event.id) && event.edited !== false) displaced.set(event.id, null);
    if ((decides || fragment) && reasons.length > 0) {
      const { id } = footer;
      if (id !== null && !answered.has(id)) {
        const alternateBase = event.edited === false ? null : snapshot.merge_base_sha;
        // Older request formats do not bind a review basis.
        const candidates = footer.basis ? priorTargets : priorTargets.slice(sinceTarget);
        const matches = markers.filter((marker) => marker.known && REVIEW_SIDE.includes(marker.type) &&
          possibleRequestIds(snapshot, marker, before, footer.basis, scopeOf(marker), { priorTargets: candidates, alternateBase }).includes(id));
        if (matches.length) {
          const kinds = new Set(matches.map((marker) => KIND_OF_RECORD[marker.type]));
          displaced.set(event.id, kinds.size === 1 ? KIND_OF_RECORD[matches[0].type] : null);
        }
        // An edit can change even the head used to compute this ID.
        // A later answer to that exact ID cannot replace the earlier post.
        if (matches.length || event.edited === true) answered.add(id);
      }
    }
    if (markers.length > 1) {
      diagnostics.push({ event: event.id, problem: "multiple_records" });
    } else if (markers.length === 1) {
      const marker = markers[0];
      if (!marker.known) {
        diagnostics.push({ event: event.id, problem: "unknown_record", detail: marker.errors });
      } else if (!marker.valid) {
        diagnostics.push({ event: event.id, problem: "malformed_record", record: marker.type, detail: marker.errors });
      } else if (reasons.length > 0) {
        diagnostics.push({ event: event.id, problem: "untrusted_record", record: marker.type, detail: reasons });
      } else {
        // The helper marks each answer it posts with the identifier of the
        // request. When two runs answered the same request, only the first
        // answer counts.
        //
        // The identifier also says what the request was based on. When a
        // newer trusted post, or a decision from outside, was already there
        // before the answer, the answer was written without it and must not
        // become the latest decision: it is not used, and the post stays
        // unanswered.
        const reviewedFrom = scopeOf(marker);
        const missingSource = (source, finding) => diagnostics.push({ event: event.id, problem: "unverified_finding_source",
          record: marker.type, source, finding, replies: [...(replies ?? [])] });
        if (posted !== null && answered.has(posted)) {
          diagnostics.push({ event: event.id, problem: "repeated_request", record: marker.type });
        } else if (posted !== null && (lostFirst || !possibleRequestIds(snapshot, marker, before, footer.basis, reviewedFrom).includes(posted))) {
          diagnostics.push({ event: event.id, problem: "outdated_request", record: marker.type, responds_to: before.responds_to, outside_decision: before.outside_decision });
          // A stale verdict cannot redirect replies from an accepted review,
          // but its open findings still need replies when carried forward.
          const open = new Map();
          for (const { id, status } of parseStatusList(marker.data.finding_statuses)) {
            if (status === "open") open.set(id, null);
            else {
              const item = footer.carried.find((entry) => entry.id === id);
              const source = item?.event ?? replySource;
              if (source && !reviewsByEvent.has(source)) missingSource(source, item?.from ?? id);
            }
          }
          if (open.size) rememberReview(event, marker, open, true);
          if (!lastReview.has(marker.data.workflow_id)) lastReview.set(marker.data.workflow_id, { data: marker.data });
          unverified.push({ type: marker.type, data: marker.data, event });
        } else {
          if (posted !== null) answered.add(posted);
          summary.used = true;
          const record = { type: marker.type, data: marker.data, event, request_id: posted };
          // A repeated delivery advances previous_review or previous_check
          // above, but never replaces the stop the user chose to resume.
          if (marker.type === "review") {
            basis.codeStop = marker.data.decision === "blocked"
              ? { workflow: marker.data.workflow_id, fingerprint: stopFingerprint(event) } : null;
          }
          if (marker.type === "consistency-review") {
            basis.stop = marker.data.decision === "blocked"
              ? { head: marker.data.head_sha, base: marker.data.base_sha, fingerprint: stopFingerprint(event) } : null;
          }
          // A revision starts a new cleanup and consistency round. It
          // cannot lift a code review stop on the same workflow.
          if (marker.type === "revision-request") basis.stop = null;
          if (marker.type === "review") record.reviewedFrom = reviewedFrom;
          if (posted) record.carried = footer.carried;
          if (decides) {
            // Duplicate and overtaken posts can advance the request without
            // changing which review the receipt says was answered.
            const last = lastReview.get(marker.data.workflow_id);
            const prior = replySource ? reviewsByEvent.get(replySource) : last;
            const answers = prior?.type === marker.type && prior.data.workflow_id === marker.data.workflow_id ? prior.answers : null;
            // A direct re-review can reconsider a lost intermediate decision
            // only with an earlier finding of the same kind and actual replies.
            const previous = marker.type === "review" ? before.previous_review : before.previous_check;
            const reconsidered = new Set();
            if (replySource && !prior && replySource === previous && last?.type === marker.type && last.answers.size) {
              for (const [id, reply] of last.answers) if (replies.has(reply)) reconsidered.add(id);
              for (const row of records) {
                if (row.replyTo !== last.event.id || !replies.has(row.event.id) || row.data.status === "blocked") continue;
                for (const { id, status } of parseStatusList(row.data.finding_statuses)) if (status !== "blocked") reconsidered.add(id);
              }
            }
            const open = new Map();
            for (const { id, status } of parseStatusList(marker.data.finding_statuses)) {
              if (status === "open") open.set(id, null);
              else {
                // A retry can renumber an open finding after a withheld
                // approval. Use the original review, including split replies.
                const source = record.carried?.find((item) => item.id === id);
                const original = source && reviewsByEvent.get(source.event);
                const required = source ? original?.answers : answers;
                const from = source?.from ?? id;
                const missing = source ? original?.type !== marker.type || !required.has(from)
                  : replySource && prior?.type !== marker.type && !reconsidered.has(id);
                if (missing) missingSource(source?.event ?? replySource, from);
                if (missing || (replies && required?.has(from) && !replies.has(required.get(from)))) {
                  (record.unconfirmed ??= new Set()).add(id);
                  lostEvidence = true;
                }
              }
            }
            // Only a review that actually used each replacement can resolve
            // the findings without another round. Never undo a receipt loss.
            const lost = lostReplies.get(marker.data.workflow_id);
            if (lost && [...lost.values()].some((reply) => !reply || !replies?.has(reply.event.id) ||
                reply.data.result_head_sha !== marker.data.head_sha)) lostEvidence = true;
            lostReplies.delete(marker.data.workflow_id);
            const current = rememberReview(event, marker, open, lostEvidence);
            if (!lostEvidence || open.size) lastReview.set(marker.data.workflow_id, current);
            if (basis.replies) repliesAt.set(event.id, basis.replies);
          }
          if (marker.type === "followup") {
            const { workflow_id, reviewed_head_sha } = marker.data;
            const last = lastReview.get(workflow_id);
            if (last?.data.head_sha === reviewed_head_sha) record.replyTo = last.event?.id;
            if (marker.data.status !== "blocked") {
              const lost = lostReplies.get(workflow_id);
              const items = parseStatusList(marker.data.finding_statuses);
              for (const source of pending.get(workflow_id) ?? []) {
                if (source.data.head_sha !== reviewed_head_sha) continue;
                for (const { id, status } of items) {
                  if (status === "blocked" || !source.answers.has(id)) continue;
                  source.answers.set(id, event.id);
                  (record.replySources ??= new Set()).add(source.event.id);
                  if (lost?.has(id)) lost.set(id, record);
                }
              }
            }
            // Bind the actual reply, not an inferred link to an older
            // review that a later independent decision may supersede.
            basis.replies = digest([basis.replies, event.id, event.author, event.created_at, body]);
          }
          if (marker.type === "user-request") {
            const { data } = marker;
            if (data.state === "waiting") {
              Object.assign(record, requestScope(data, body, plain));
              // A trusted reissue of the exact adopted question rules out
              // that edited source as a separate target for later replies.
              const lost = untrustedQuestions.get(data.request_id);
              if (lost?.length && data.required === "yes") {
                const hash = bodyHash(body);
                // Earlier replies still refer to these candidates. They can
                // be reassessed once we know which new answers were accepted.
                for (const item of lost) if (item.adopted?.body_hash === hash) item.reissue = record;
                untrustedQuestions.set(data.request_id, lost.filter((item) => !item.reissue));
              }
            } else {
              record.subject = requestSubject(data);
              record.lost = untrustedQuestions.get(data.request_id)?.filter(({ subject }) => !subject || subject === record.subject);
            }
          }
          records.push(record);
        }
      }
    }
    if (reasons.length === 0 && decides) {
      decisions.push({ event: event.id, by_helper: posted !== null, used: summary.used });
    }
    return { event, summary, markers, lostEvidence, measurements };
  });
  if (snapshot.events_truncated) {
    diagnostics.push({ problem: "events_truncated" });
  }
  if (snapshot.edit_source !== "graphql") {
    diagnostics.push({ problem: "edit_status_from_rest_timestamps" });
  }
  const history = { events, records, diagnostics, decisions, basis, unverified, displaced, sentIds, footers, repliesAt };
  // The accepted answers determine the Issue version as they are matched.
  // On a PR, keep their diagnostics separate until workflow selection.
  if (snapshot.issue) {
    history.questions = issueQuestions(snapshot, records, events, diagnostics);
  } else if (snapshot.pr) {
    history.questionDiagnostics = [];
    history.questions = userRequestStates(records.filter(({ type }) => type === "user-request"), history.questionDiagnostics, snapshot.pr.head_sha, events);
    history.cleanup = currentCleanup(snapshot, records);
  }
  return history;
}

// Map a superseding event to its review kind. Never use this for approval.
export function displacedAnswers(snapshot) {
  return readRecords(snapshot).displaced;
}

// The records the status is decided from, oldest first: one per trusted post
// that holds exactly one well-formed record.
export function usedRecords(snapshot) {
  return readRecords(snapshot).records;
}

// Later reviews may rely on replies to several earlier reviews.
export function replyEvents(snapshot, carried, answered) {
  const sources = new Set(carried.map((item) => item.event));
  if (answered) sources.add(answered.event);
  return usedRecords(snapshot).filter((row) => row.type === "followup" &&
    (sources.has(row.replyTo) || (row.replySources && [...row.replySources].some((id) => sources.has(id)))))
    .map((row) => row.event.id);
}

// Include trusted answers whose requests no longer match history. A later
// unconfirmed resolution cannot bury their findings.
export function reviewHistory(snapshot, type) {
  const { records, unverified } = readRecords(snapshot);
  return [...records, ...unverified].filter((item) => item.type === type).sort((a, b) => byTime(b.event, a.event));
}

// The answer that was posted for a request, or null. When a request was
// answered more than once, this is the first answer.
export function answerTo(snapshot, requestId) {
  return usedRecords(snapshot).find((record) => record.request_id === requestId) ?? null;
}

const EDIT_REASONS = ["edited", "edit_status_unknown"];

// Reserve workflow IDs from project records, never from unrelated copies.
export function knownWorkflowIds(snapshot) {
  const ids = new Set();
  for (const { markers } of readRecords(snapshot).events) {
    for (const marker of markers) {
      if (typeof marker.data.workflow_id === "string") {
        ids.add(marker.data.workflow_id);
      }
    }
  }
  return ids;
}

// Whether the pull request itself can be trusted: not from a fork, and by an
// author who can push and is not a bot.
function pullRequestTrust(snapshot) {
  return trustOf(snapshot.pr, snapshot.permissions);
}

function trustOf(pr, permissions) {
  const authorPush = pr.author ? permissions[pr.author] : null;
  const reasons = [];
  if (pr.is_cross_repository) {
    reasons.push("fork");
  }
  if (authorPush === false) {
    reasons.push("author_no_push_permission");
  } else if (authorPush !== true) {
    reasons.push("author_permission_unverified");
  }
  if (pr.author_type === "Bot") {
    reasons.push("author_is_bot");
  }
  return { trusted: reasons.length === 0, reasons };
}

// The Issues a pull request body names in link records
// (references/issue-link.md). `links` is [{ issue, scope }]. `unusable`
// lists the Issues that records name but that no record links: one of their
// records is malformed, or two records name the same Issue. Which Issue a
// record names is read from a malformed record too, so that it never leaves
// another record for the same Issue in use.
function issueLinks(body, diagnostics, where) {
  const records = parseMarkers(body).filter((marker) => marker.type === "issue-link");
  const named = (marker) => (isIssueNumber(marker.data.issue) ? Number(marker.data.issue) : null);
  const unusable = new Set();
  const counts = new Map();
  for (const marker of records) {
    const issue = named(marker);
    if (!marker.valid) {
      diagnostics.push({ ...where, problem: "malformed_record", record: "issue-link", detail: marker.errors });
      if (issue !== null) {
        unusable.add(issue);
      }
    }
    if (issue !== null) {
      counts.set(issue, (counts.get(issue) ?? 0) + 1);
    }
  }
  for (const [issue, count] of counts) {
    if (count > 1) {
      diagnostics.push({ ...where, problem: "repeated_issue_link", issue });
      unusable.add(issue);
    }
  }
  const links = records.filter((marker) => marker.valid && !unusable.has(named(marker))).map((marker) => ({ issue: named(marker), scope: marker.data.scope }));
  return { links, unusable: [...unusable] };
}

// A closing keyword and the Issue it names: #12, owner/name#12, or the URL of
// an Issue. It matches more than GitHub may act on, never less.
const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:#|(?:https?:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/issues\/))0*([1-9][0-9]*)\b/gi;

// The Issues that the merge of the pull request may close: those GitHub
// links to it for closing, and those named after a closing keyword in its
// title, its body, or the message of one of its commits. Returns the numbers
// of those in this repository, and those in any other repository as
// "owner/name#12": GitHub may close an Issue of another repository too.
// null when the commits or the links could not be read in full.
function closingIssues(snapshot) {
  const closing = snapshot.closing;
  if (!closing || closing.commits === null || closing.linked === null) {
    return null;
  }
  const numbers = [];
  const elsewhere = new Map();
  const add = (name, number) => {
    if (!name || name.toLowerCase() === snapshot.repository.toLowerCase()) {
      numbers.push(number);
    } else {
      // Names of repositories are compared without case, as GitHub does;
      // the first spelling found is given.
      const key = `${name.toLowerCase()}#${number}`;
      if (!elsewhere.has(key)) {
        elsewhere.set(key, `${name}#${number}`);
      }
    }
  };
  for (const item of closing.linked) {
    add(item.repository, item.number);
  }
  for (const text of [snapshot.pr.title, snapshot.pr.body, ...closing.commits]) {
    for (const match of String(text ?? "").matchAll(CLOSING)) {
      add(match[1], Number(match[2]));
    }
  }
  return {
    here: [...new Set(numbers.filter(Number.isInteger))].sort((a, b) => a - b),
    elsewhere: [...elsewhere.values()].sort(),
  };
}

// What the header of the next request must say, so that the request and
// GitHub agree and the same request always gets the same identifier.
// `responds_to` is the newest trusted post that is not itself an answer from
// the review side: a follow-up, a reply, a cleanup record, and so on.
// `outside_decision` is the newest decision the helper did not post.
// The findings the next request carries from other records, each named by
// the post that holds it, its ID there, and the workflow of that post: those
// still open in the latest record when that is of another workflow than the
// request, every one that a later approval passed over, and those still open
// in an answer after the latest record that cannot be placed. The request
// gives each an ID in its header, and the helper posts no answer that leaves
// one of them out.
function carriedFrom(latest, workflowId, findings, passed, unverified = []) {
  const open = latest && latest.workflow_id !== workflowId ? findings.filter((finding) => finding.status === "open").map(({ id }) => ({ event: latest.event, id, workflow_id: latest.workflow_id })) : [];
  const skipped = passed.map(({ event, id, workflow_id }) => ({ event, id, workflow_id }));
  const unplaced = unverified.flatMap((record) =>
    parseStatusList(record.data.finding_statuses)
      .filter((finding) => finding.status === "open")
      .map(({ id }) => ({ event: record.event.id, id, workflow_id: record.data.workflow_id })),
  );
  // One finding of one workflow is carried once, from the newest post that
  // left it open: a request can give it one ID only. The findings passed over
  // come before the latest record, and the answers that cannot be placed
  // after it. The same ID in another workflow is another finding.
  const key = (entry) => `${entry.workflow_id}\n${entry.id}`;
  const newest = new Map([...skipped, ...open, ...unplaced].map((entry) => [key(entry), entry]));
  return [...open, ...skipped, ...unplaced].filter((entry) => newest.get(key(entry)) === entry);
}

function requestFields({ snapshot, basis, selection, skipped, consistency, approvalCovers, unverified }) {
  const { workflow, latestReview, ambiguous } = selection;
  const decision = latestReview ? latestReview.data.decision : null;
  const unfinished = Boolean(workflow) && (decision === null || decision === "changes_requested" || decision === "commented");
  let code = null;
  if (!ambiguous) {
    code = { workflow_id: unfinished ? workflow.id : "new", previous_review: basis.previous_review };
    const latest = latestReview ? { event: latestReview.event.id, workflow_id: latestReview.data.workflow_id } : null;
    code.carried = carriedFrom(latest, code.workflow_id, latestReview ? parseStatusList(latestReview.data.finding_statuses) : [], skipped, unverified.code);
    if (decision === "blocked") {
      // A blocked workflow may be taken up again when the user says so.
      code.resumable_workflow_id = workflow.id;
    }
  }
  const approvedHere = decision === "approved" && approvalCovers;
  return {
    responds_to: basis.responds_to,
    outside_decision: basis.outside_decision,
    code,
    consistency: approvedHere && snapshot.base_sha ? { workflow_id: workflow.id, previous_review: basis.previous_check, carried: carriedFrom(consistency.record, workflow.id, consistency.findings, consistency.passed_over, unverified.consistency) } : null,
  };
}

// The decisions from outside that came after the helper's last answer, on a
// pull request where the helper has answered before. Someone else is posting
// decisions here too. An answer that is not used does not count as the last
// one, because it did not know the decision it was overtaken by. What was
// there before the helper's first answer is ordinary history.
function unexpectedDecisions(decisions) {
  if (!decisions.some((decision) => decision.by_helper)) {
    return [];
  }
  const last = decisions.findLastIndex((decision) => decision.by_helper && decision.used);
  return decisions.slice(last + 1).filter((decision) => !decision.by_helper).map((decision) => decision.event);
}

// Findings that one decision left open and that later decisions passed over.
// A later decision deals with a finding when it names it in the same
// workflow, or when it came after a follow-up that answered that finding and
// is about a version with that answer. Otherwise nothing shows that it ever
// saw the finding, as when two sessions post decisions side by side, and an
// approval must not hide it. That the head or the base branch moved since
// does not show it either. `current` is the decision in effect; its own
// findings are handled as usual.
function passedOver(decisions, followups, current, head) {
  const found = [];
  for (const record of decisions) {
    const { workflow_id, head_sha } = record.data;
    const later = decisions.filter((other) => after(other, record));
    if (record === current || later.length === 0) {
      continue;
    }
    const named = new Set(later.filter((other) => other.data.workflow_id === workflow_id).flatMap((other) => parseStatusList(other.data.finding_statuses)).map((item) => item.id));
    // An answer that led to another head counts only once the head moved.
    const replies = followups.filter(
      (other) => after(other, record) && other.data.workflow_id === workflow_id && other.data.reviewed_head_sha === head_sha && (other.data.result_head_sha === head || head_sha !== head),
    );
    for (const { id, status } of parseStatusList(record.data.finding_statuses)) {
      if (status !== "open" || named.has(id)) {
        continue;
      }
      // A follow-up answers only the findings it names, and one that it
      // calls blocked has no answer yet.
      const answers = replies.filter((other) => parseStatusList(other.data.finding_statuses).some((item) => item.id === id && item.status !== "blocked"));
      // The version with the answer is its result or what the head is now.
      // A late decision about the version before the fix did not see it.
      const seen = (answer) => later.some((other) => after(other, answer) && [answer.data.result_head_sha, head].includes(other.data.head_sha));
      if (!answers.some(seen)) {
        found.push({ id, event: record.event.id, workflow_id, head_sha, followup: answers.at(-1)?.event.id ?? null });
      }
    }
  }
  return found;
}

// Picks the review workflow to continue, its latest review, and the follow-up
// that answers that review.
function selectWorkflow(reviews, followups, head, diagnostics) {
  const workflows = new Map();
  for (const record of [...reviews, ...followups]) {
    const id = record.data.workflow_id;
    if (!workflows.has(id)) {
      workflows.set(id, { id, reviews: [], followups: [] });
    }
    workflows.get(id)[record.type === "review" ? "reviews" : "followups"].push(record);
  }
  // A workflow that is not finished is the one to continue, even when another
  // workflow was approved before it started.
  const unfinished = [...workflows.values()].filter((workflow) => {
    const last = workflow.reviews.at(-1);
    return !last || last.data.decision === "changes_requested" || last.data.decision === "commented";
  });
  const newest = reviews.at(-1) ?? followups.at(-1) ?? null;
  const workflow = unfinished.length === 1 ? unfinished[0] : newest ? workflows.get(newest.data.workflow_id) : null;
  const latestReview = workflow ? workflow.reviews.at(-1) ?? null : null;

  // The follow-up that answers that review: later than it, and written about
  // the head the review was about. It describes the present only while its
  // result is still the current head.
  const candidates = workflow ? workflow.followups.filter((record) => !latestReview || after(record, latestReview)) : [];
  const matching = candidates.filter((record) => !latestReview || record.data.reviewed_head_sha === latestReview.data.head_sha);
  for (const record of candidates) {
    if (!matching.includes(record)) {
      diagnostics.push({ event: record.event.id, problem: "followup_for_another_head" });
    }
  }
  const answer = matching.at(-1) ?? null;
  return {
    workflow,
    ambiguous: unfinished.length > 1,
    latestReview,
    answer,
    answerIsCurrent: Boolean(answer && answer.data.result_head_sha === head),
    // The record that later posts are measured against.
    anchor: latestReview ?? reviews.at(-1) ?? null,
  };
}

// The formal review that still requests changes on this head, if any. A
// reviewer's later approval or a dismissal replaces their earlier request.
function blockingFormalReview(later, head) {
  const formal = new Map();
  for (const { event } of later) {
    if (event.kind === "pull_review" && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(event.review_state)) {
      formal.set(event.author, event);
    }
  }
  return [...formal.values()]
    .filter((event) => event.review_state === "CHANGES_REQUESTED" && event.commit_id === head)
    .at(-1) ?? null;
}

// Only a cleanup after the latest revision request belongs to this round.
// Find the one commit, if any, to compare before deciding the PR state.
function currentCleanup(snapshot, records) {
  const boundary = records.findLast(({ type }) => type === "revision-request") ?? null;
  const cleanupRecord = records.findLast((record) => record.type === "cleanup" && (!boundary || after(record, boundary))) ?? null;
  const head = snapshot.pr.head_sha;
  const paths = snapshot.files.paths;
  const docsOnly = paths.length > 0 && snapshot.files.complete === true && paths.every(isDocument);
  const cleanup = {
    exempt: docsOnly ? "docs_only" : null,
    done: false,
    reason: null,
    record: reference(cleanupRecord),
    pending_items: [],
    round_started_by: boundary ? boundary.event.id : null,
  };
  let compare = null;
  if (cleanupRecord) {
    cleanup.pending_items = parseStatusList(cleanupRecord.data.cleanup_items)
      .filter((item) => item.status === "deferred" || item.status === "needs_decision" || item.status === "blocked");
  }
  if (docsOnly) {
    cleanup.done = true;
  } else if (!cleanupRecord) {
    cleanup.reason = "no_record";
  } else if (cleanupRecord.data.status === "blocked") {
    cleanup.reason = "blocked";
  } else if (cleanupRecord.data.after_head_sha === head) {
    cleanup.done = true;
  } else {
    compare = cleanupRecord.data.after_head_sha;
  }
  return { boundary, cleanupRecord, cleanup, compare };
}

function cleanupState({ cleanup, compare }, ancestry) {
  if (!compare) return cleanup;
  const relation = ancestry[compare];
  if (relation === "identical" || relation === "ahead") return { ...cleanup, done: true };
  const reason = relation === undefined ? "history_not_checked" : relation === "unknown" ? "history_unverified" : "not_in_current_history";
  return { ...cleanup, reason };
}

// The consistency check by the project chat is valid only for this head and
// for the current tip of the base branch. Its findings are followed the same
// way as those of a code review: the implementer's answer is a follow-up of
// the same workflow, posted later and written about the same head. It stays
// with the findings when the head moves on, because the next check needs it,
// but only while its result is the current head does it decide the state.
function consistencyState(snapshot, reviews, followups, unverified, boundary) {
  const head = snapshot.pr.head_sha;
  const latestReview = reviews.at(-1) ?? null;
  const consistency = { valid: false, reason: null, record: reference(latestReview), findings: [], followup: null, followup_for_current_head: false, passed_over: [], unverified_answers: unverified.map((record) => record.event.id) };
  if (!latestReview) {
    consistency.reason = "no_record";
    return consistency;
  }
  const { workflow_id, head_sha, base_sha } = latestReview.data;
  const same = (record) => record.data.workflow_id === workflow_id;
  const workflow = { reviews: reviews.filter(same), followups: followups.filter(same) };
  const answer = workflow.followups
    .filter((record) => after(record, latestReview) && record.data.reviewed_head_sha === head_sha)
    .at(-1) ?? null;
  consistency.findings = findingStates({ workflow, latestReview, answer });
  consistency.followup = reference(answer);
  consistency.followup_for_current_head = Boolean(answer && answer.data.result_head_sha === head);
  consistency.passed_over = passedOver(reviews, followups, latestReview, head);
  if (head_sha !== head) {
    consistency.reason = "head_changed";
  } else if (!snapshot.base_sha) {
    consistency.reason = "base_unknown";
  } else if (base_sha !== snapshot.base_sha) {
    consistency.reason = "base_advanced";
  } else if (boundary && !after(latestReview, boundary)) {
    // The user asked for changes after this check. What the user asked for
    // may change what the pull request is for, also when nothing is pushed,
    // so the check is made again, as the review and the cleanup are.
    consistency.reason = "user_revision_requested";
  } else if (unverified.length > 0 && latestReview.data.decision === "approved") {
    // A later check was answered for a request the records do not give. It
    // may have raised something, so the approval does not hold. A check that
    // raised findings still has them to fix.
    consistency.reason = "later_answer_unverified";
  } else {
    consistency.valid = true;
  }
  return consistency;
}

// A request that still waits for an answer, or for the rest of one.
const WAITING = ["waiting", "partial"];

export function requestStops(requests, unresolved) {
  const reasons = [];
  if (unresolved.length) reasons.push("user_request_ambiguous");
  if (requests.some((item) => item.blocking && WAITING.includes(item.state))) reasons.push("user_request_waiting");
  if (requests.some((item) => item.blocking && item.state === "declined")) reasons.push("user_request_declined");
  return reasons;
}

// The things a request asks the user to check, or a result speaks of, as
// [{ id, status }]. A record of version 1 names none.
const checksOf = ({ data }) => parseStatusList(data.checks ?? "none");

// Which result it is, the head at which it was posted, and whether the head
// moved since. `head` is null on an Issue.
const recordedAt = (result, head) => ({
  result_head_sha: result ? result.data.head_sha : null,
  head_moved_since_result: result && head !== null ? result.data.head_sha !== head : null,
  result_event: result ? result.event.id : null,
});

// What the user checked, and on which commit: one entry for each thing the
// request names, or one for the whole answer when it names none. Each thing
// goes by the newest result that says it was checked, so that two of them
// can be checked on two commits. `verified_head` compares that commit with
// the head there is now, and nothing more: what changed in between, and
// whether it matters, is for the agent to find out. Each entry also says at
// which head its own result was posted, which the newest result of the
// request does not tell when the answers came one by one. On an Issue
// there is no head to compare with.
function verifiedBy({ request, result, checked }, head) {
  const entry = (check, status, record) => {
    const named = record?.data.verified_sha ?? "unknown";
    const sha = named === "unknown" ? null : named;
    const relation = sha === null ? "unknown" : sha === head ? "same" : "different";
    return { check, result: status, verified_sha: sha, verified_head: record && head !== null ? relation : null, ...recordedAt(record, head) };
  };
  const checks = checksOf(request);
  if (checks.length > 0) {
    return checks.map(({ id }) => {
      const check = checked.get(id);
      return entry(id, check?.status ?? "not_checked", check?.record ?? null);
    });
  }
  const answered = result?.data.state === "answered" && result.data.answer_kind === "verification";
  return answered ? [entry(null, null, result)] : [];
}

// These fields are repeated by the answer, even after a change of head.
function requestSubject(data) {
  return JSON.stringify([data.workflow_id, data.required, data.items?.split(",").sort(), checksOf({ data }).map(({ id }) => id).sort()]);
}

function requestScope(data, body, plain) {
  const subject = requestSubject(data);
  return { subject, target: JSON.stringify([subject, data.head_sha, requestText(body, plain)]) };
}

// A reply accepted before a later collision remains attributable.
const correctionAfter = (since) => ({ request, ambiguous, last }) =>
  (!ambiguous || last) && after(request, since);

// Only an explicit answer can reuse a measurement from another request.
// Copies keep the original object, so references to it count as one source.
function recordChecks(entry, peers, record, changedChecks, refusal) {
  const checks = checksOf(record);
  if (record.data.state !== "answered" || !checks.length) return false;
  const prior = new Map();
  for (const other of peers) {
    if (other === entry) continue;
    for (const [id, source] of other.checked) {
      prior.set(id, prior.has(id) && prior.get(id) !== source ? null : source);
    }
  }
  let replay = true;
  for (const { id, status } of checks) {
    const source = entry.checked.get(id) ?? prior.get(id);
    // Conflicting origins leave the check open and require fresh review.
    if (status === "not_checked" && (entry.result || source !== null)) continue;
    const sha = record.data.verified_sha;
    if (source?.status === status && sha !== "unknown" && source.record.data.verified_sha === sha &&
        (!refusal || after(source.record, refusal))) {
      entry.checked.set(id, source);
    } else {
      if (source !== undefined) changedChecks.add(record.event.id);
      if (status !== "not_checked") entry.checked.set(id, { status, record });
      replay = false;
    }
  }
  return replay;
}

// A malformed entry supplies no answer. Only a later accepted post for
// the same request can correct it. Allow separator padding in this lookup.
function corrected(data, event, requests) {
  const subject = requestSubject({
    ...data,
    checks: data.checks?.replace(/[ \t]*,[ \t]*/g, ","),
    items: data.items?.replace(/[ \t]*,[ \t]*/g, ","),
  });
  const entry = requests.get(data.request_id + "/" + subject) ?? requests.get(data.request_id);
  if (entry?.request.subject !== subject) return false;
  return data.state?.trim() === "waiting" ? after(entry.request, { event }) :
    entry.result && after({ event }, entry.request) && after(entry.result, { event });
}

// Only the old reply paired with this edited question in a verified
// receipt can lose its hold. It never becomes an answer to the reissue.
function reconfirmedReply({ event, lost }, answers) {
  if (lost?.length !== 1 || !lost[0].reissue) return;
  const { adopted, reissue } = lost[0];
  const saved = adopted.results.get(event.id);
  if (!saved) return;
  const { result, kind } = saved;
  if (result.author !== event.author || result.created_at !== event.created_at || result.body_hash !== bodyHash(event.body)) return;
  const reply = confirmingReply(kind, answers.get(reissue.event.id));
  if (reply && after(reply, reissue)) return reply;
}

function withdrawals({ request, replies }) {
  return new Map([...replies].filter(([kind, reply]) => request.data.required === "yes" &&
    ["verification", "operation"].includes(kind) && reply.data.state === "withdrawn"));
}

// Match replies by ID and subject before comparing measurements. A change
// of posting head alone is harmless. On an Issue there is no head.
function userRequestStates(requestRecords, diagnostics, head, events, accepted) {
  const requests = new Map();
  // Trusted copies of a question share the same accepted replies.
  const answers = new Map();
  const targets = new Map();
  const unmatched = [];
  const routed = new Map();
  let lastFailure = null;
  const changedChecks = new Set();
  for (const record of requestRecords) {
    // A PR answer can name a different commit, never an Issue version.
    if (head !== null && isIssueVersion(record.data.head_sha)) {
      diagnostics.push({ event: record.event.id, problem: "not_a_pull_request_sha", record: record.type });
      events.find(({ event }) => event === record.event).summary.used = false;
      continue;
    }
    const id = record.data.request_id;
    // Distinct optional checks can share a number. The answer repeats
    // the subject, but not the instructions, so keep different operations
    // within a subject competing for the same reply.
    const original = requests.get(id)?.request;
    const separate = original?.data.required === "no" && record.data.required === "no" &&
      record.data.answer_kind === "verification" && record.subject !== original.subject;
    const key = separate ? id + "/" + record.subject : id;
    const first = requests.get(key);
    const ambiguous = record.lost?.some(({ target }) => !target || target !== first?.request.target);
    if (record.data.state === "waiting") {
      if (first) {
        const diagnostic = { event: record.event.id, problem: "repeated_user_request" };
        diagnostics.push(diagnostic);
        if (record.target !== first.request.target) {
          diagnostic.conflicts_with = first.request.event.id;
          first.collisions.push({ diagnostic, record });
          if (record.subject === first.request.subject) first.ambiguous ??= record;
        } else {
          answers.set(record.event.id, answers.get(first.request.event.id));
        }
      } else {
        const entry = { request: record, result: null, outcome: null, checked: new Map(), collisions: [], replies: new Map() };
        answers.set(record.event.id, entry.replies);
        if (separate) diagnostics.push({ event: record.event.id, problem: "repeated_user_request", conflicts_with: original.event.id });
        requests.set(key, entry);
        if (!targets.has(record.target)) targets.set(record.target, []);
        targets.get(record.target).push(entry);
        routed.set(record, entry);
      }
    } else if (!first || ambiguous || first.ambiguous || record.subject !== first.request.subject) {
      const diagnostic = { event: record.event.id, problem: first ? "user_request_result_mismatch" : "user_request_result_without_request" };
      diagnostics.push(diagnostic);
      // Only requests already present at the time of this answer compete.
      const matches = first?.collisions.filter((other) => other.record.subject === record.subject) ?? [];
      unmatched.push({ first, record, diagnostic, ambiguous, matches });
    } else {
      routed.set(record, first);
      if (record.data.answer_kind) first.last = record;
    }
  }
  const unresolved = [];
  const missing = [];
  const failures = [];
  const optional = [];
  const waits = new Map();
  const replays = new Set();
  for (const first of requests.values()) for (const { record, diagnostic } of first.collisions) {
    // A resend can arrive after the correction. Keep every post for
    // diagnostics, but look for corrections from the first copy onward.
    first.corrections ??= new Map();
    if (!first.corrections.has(record.target)) {
      first.corrections.set(record.target, targets.get(record.target)?.filter(correctionAfter(record)) ?? []);
    }
    // A later copy cannot undo the handoff of the outstanding work.
    const [second] = first.corrections.get(record.target);
    const required = record.data.required === "yes" || first.request.data.required === "yes";
    if (!required) optional.push(record.event.id);
    if (!second) {
      if (required) unresolved.push(record.event.id);
      continue;
    }
    diagnostic.corrected_by = second.request.data.request_id;
    if (record.data.required === "yes" && after(second.request, record)) waits.set(record.event.id, second.request.event.id);
    if (record.subject === first.request.subject) {
      first.reissue ??= targets.get(first.request.target).find(correctionAfter(first.ambiguous));
      if (first.reissue) diagnostic.reissued_as = first.reissue.request.data.request_id;
    }
  }
  // Carry a refusal or the need to reconfirm a legacy answer to a unique
  // correction. Process both in posting order, even after the ID changed.
  for (const item of unmatched) {
    const { first, record, ambiguous, matches } = item;
    const target = matches[0]?.record.target;
    const replacements = first?.corrections?.get(target);
    if (ambiguous || first?.request.subject === record.subject || replacements?.length !== 1 ||
        !matches.every((other) => other.record.target === target)) continue;
    item.replacement = replacements[0];
    if (record.data.required === "yes" && (record.data.state === "declined" || !record.data.answer_kind)) {
      routed.set(record, item.replacement);
    }
  }
  for (const record of requestRecords) {
    const entry = routed.get(record);
    if (!entry) continue;
    const { state, answer_kind, required } = record.data;
    const id = entry.request.event.id;
    if (state === "waiting") {
      accepted?.(record, id);
      continue;
    }
    if (!answer_kind) {
      diagnostics.push({ event: record.event.id, problem: "legacy_user_result" });
      if (required === "yes") {
        entry.legacy = true;
        entry.replies.delete("decision");
      }
      continue;
    }
    if (record.data.request_id !== entry.request.data.request_id) {
      entry.replies.set(answer_kind, record);
      continue;
    }
    const previous = entry.checked.size;
    const prior = entry.replies.get("verification");
    const refusal = required === "yes" && prior?.data.state === "declined" ? prior : null;
    const repeated = recordChecks(entry, targets.get(entry.request.target), record, changedChecks, refusal);
    // A refusal names no item. Keep it until each item has a new result
    // or the user explicitly withdraws the requirement.
    const reanswer = refusal && answer_kind === "verification" && state === "answered";
    const partial = reanswer &&
      checksOf(record).some(({ id }) => !entry.checked.has(id) || !after(entry.checked.get(id).record, refusal));
    // The last explicit reply settles this refusal even if every measurement
    // came from another request. Keep those sources in entry.checked.
    const replay = repeated && (!reanswer || partial);
    if (!replay && !partial) entry.replies.set(answer_kind, record);
    if (answer_kind === "decision") entry.legacy = false;
    if (required === "yes" && ["decision", "criteria_change"].includes(answer_kind)) {
      entry.policy = state === "declined" ? null : record;
    }
    // A replay can finish an open check, but cannot move an already
    // settled request past a review or restart the review count.
    const completed = entry.outcome?.result.data.state !== "withdrawn" &&
      entry.checked.size > previous && entry.checked.size === checksOf(entry.request).length;
    entry.result = record;
    if (!replay || completed) entry.settled = record;
    if (!replay) {
      entry.outcome = { result: record, checked: new Map(entry.checked) };
      if ([...entry.checked.values()].some((item) => item.record === record && item.status === "failed")) lastFailure = record;
    }
    accepted?.(record, id, replay ? undefined : entry.checked, entry.policy, withdrawals(entry));
  }
  for (const { first, record, diagnostic, ambiguous, matches, replacement } of unmatched) {
    const { data, subject, event } = record;
    const original = first?.request.subject === subject;
    const failed = checksOf(record).filter(({ status }) => status === "failed");
    if (failed.length) {
      failures.push(event.id);
      if (!lastFailure || after(record, lastFailure)) lastFailure = record;
      diagnostic.failed = failed.map(({ id }) => ({ check: id, verified_sha: data.verified_sha }));
    } else if (ambiguous && !matches.length && data.state !== "declined") {
      const reply = reconfirmedReply(record, answers);
      if (reply) {
        diagnostic.reconfirmed_by = reply.event.id;
        continue;
      }
    }
    if (replacement && (routed.has(record) || (replacement.result && after(replacement.result, record)))) continue;
    if (matches.length || ambiguous || (!first && data.required === "yes" && data.state === "declined")) {
      diagnostic.candidates = [
        ...(original ? [first.request.event.id] : []),
        ...matches.map((other) => other.record.event.id),
        ...(record.lost ?? []).map((other) => other.event),
      ];
      if (data.required === "yes" || (diagnostic.candidates.length > 1 && !failed.length && data.state === "answered")) unresolved.push(event.id);
    } else if (data.required === "yes") {
      // Reusing an ID in another workflow cannot supply the missing request.
      missing.push(event.id);
    }
  }
  for (const { summary, markers, event } of events) {
    if (!summary.trusted || summary.used) continue;
    if (markers.some(({ type, data }) => type === "user-request" && !corrected(data, event, requests))) missing.push(event.id);
  }
  const describe = (entry) => {
    const { request, result, checked, reissue, policy } = entry;
    const required = request.data.required === "yes";
    // Keep the latest post visible for read-back, but only a reply of
    // the same kind can release a required refusal.
    const declines = required ? [...entry.replies.values()]
      .filter(({ data }) => data.state === "declined")
      .map(({ data, event }) => ({ answer_kind: data.answer_kind ?? null, result_event: event.id })) : [];
    // A replay updates the displayed reply, not the terms of the request.
    const recorded = declines.length ? "declined" : entry.legacy ? "waiting" : (entry.outcome?.result ?? result)?.data.state ?? "waiting";
    const withdrawn = withdrawals(entry);
    const state = recorded === "answered" && checked.size < checksOf(request).length ? "partial" : recorded;
    return {
      request_id: request.data.request_id,
      workflow_id: request.data.workflow_id,
      head_sha: request.data.head_sha,
      items: request.data.items,
      required,
      state,
      blocking: required && ((WAITING.includes(state) && (!reissue || entry.legacy)) || state === "declined"),
      ...(declines.length && { outstanding_declines: declines }),
      ...(policy && policy !== result && { policy_result: { answer_kind: policy.data.answer_kind, result_event: policy.event.id } }),
      ...(withdrawn.size && { withdrawn_results: [...withdrawn].map(([answer_kind, reply]) =>
        ({ answer_kind, result_event: reply.event.id })) }),
      answer_kind: result?.data.answer_kind ?? null,
      verified: verifiedBy(entry, head),
      request_event: request.event.id,
      ...recordedAt(result, head),
    };
  };
  // Keep prior results, including partial failures. A reissue transfers
  // only the outstanding work, never a refusal.
  const states = [];
  const effective = [];
  let lastDecided = null;
  for (const entry of requests.values()) {
    const { request, result, outcome, reissue, settled } = entry;
    const latest = describe(entry);
    const { required, state } = latest;
    // A replacement takes over the wait. Hiding the original request
    // must not validate resolutions posted before that handoff.
    if (required) {
      const end = WAITING.includes(state) ? reissue?.request : settled;
      waits.set(request.event.id, state === "declined" ? undefined : end?.event.id);
      // A reply can complete an answer containing new evidence even if
      // its own checks are replays. Count from completion in either order.
      if (outcome && ["answered", "withdrawn"].includes(state) && (!lastDecided || after(settled, lastDecided))) {
        lastDecided = settled;
      }
    }
    if (reissue && !result && !entry.legacy) continue;
    states.push(latest);
    if (!result || outcome?.result === result) effective.push(latest);
    else if (outcome) effective.push(describe({ ...entry, ...outcome }));
    else if (!required) optional.push(request.event.id);
    // This wait was real, but every check reused a known measurement.
    else if (state === "answered") replays.add(request.event.id);
  }
  const failedAfter = (event) => lastFailure && byTime(lastFailure.event, event) > 0;
  return { states, effective, answers, lastDecided, unresolved, missing, failures, optional, failedAfter, waits, replays, changedChecks };
}

// Counts, per finding, how many times in a row the sequence "review keeps it
// open, follow-up answers not_applied, review keeps it open" has completed.
// This is the shape of the history only; whether the reasons were the same is
// for the agents to judge.
function disputeRounds({ reviews, followups }, workflowId, verifiedEvents) {
  const workflows = new Map();
  const byEvent = new Map();
  const entries = [...reviews, ...followups].sort((a, b) => byTime(a.event, b.event));
  for (const { type, data, event, request_id, carried, replyTo } of entries) {
    const open = workflows.get(data.workflow_id) ?? new Map();
    workflows.set(data.workflow_id, open);
    const verified = verifiedEvents?.has(event.id);
    if (verified && request_id) {
      // Move the dispute and any pending answer only from the exact open
      // finding named in the verified handoff, even when its ID changes.
      for (const { id, event: source, from } of carried) {
        const earlier = byEvent.get(source);
        const prior = earlier?.get(from);
        if (prior?.event !== source) continue;
        earlier.delete(from);
        open.set(id, prior);
      }
    }
    if (type !== "followup") byEvent.set(event.id, open);
    for (const { id, status } of parseStatusList(data.finding_statuses)) {
      const prior = open.get(id);
      if (type === "followup") {
        if (prior) prior.answer = status;
        if (prior && prior.event === replyTo) prior.followup = status;
      } else if (status === "open") {
        let rounds = prior?.rounds ?? 0;
        if (prior?.answer) rounds = prior.answer === "not_applied" ? rounds + 1 : 0;
        open.set(id, { event: event.id, rounds });
      } else if (!verifiedEvents || verified) {
        // A finding stays in the map, even at zero rounds, until resolved.
        open.delete(id);
      }
    }
  }
  return workflows.get(workflowId) ?? new Map();
}

// How many of the newest reviews in a row asked for changes. An approval, a
// review that could not go on, and the user's answer to a required request
// start the count again; a question changes nothing. What follows from the
// number is for the agents to decide.
function changesRequestedInARow(reviews, lastDecided, verifiedEvents) {
  let count = 0;
  for (const record of [...reviews].reverse()) {
    const { decision } = record.data;
    if (decision === "approved" && verifiedEvents && !verifiedEvents.has(record.event.id)) continue;
    if ((lastDecided && !after(record, lastDecided)) || !["changes_requested", "commented"].includes(decision)) {
      break;
    }
    count += decision === "changes_requested" ? 1 : 0;
  }
  return count;
}

// On a linked PR a trusted request for changes still counts, but approval
// and resolution only reset the counts once the post has been verified.
export function updateReviewCounters(snapshot, status, verifiedEvents, issueDecisions = []) {
  // As in reviewHistory, keep trusted findings even when an edit prevents
  // matching a request. An old receipt cannot validate such a resolution.
  const { records, unverified, questions } = readRecords(snapshot);
  const history = [...records, ...unverified].sort((a, b) => byTime(a.event, b.event));
  const of = (type) => history.filter((record) => record.type === type);
  const placed = new Set(records.map((record) => record.event.id));
  const confirmed = new Set([...verifiedEvents].filter((id) => placed.has(id)));
  let { lastDecided } = questions;
  for (const answer of issueDecisions) {
    if (!lastDecided || after(answer, lastDecided)) lastDecided = answer;
  }
  const update = (side, type, workflowId) => {
    const reviews = of(type);
    const counted = reviews.filter((record) => placed.has(record.event.id) || record.data.decision === "changes_requested");
    side.changes_requested_in_a_row = changesRequestedInARow(counted, lastDecided, confirmed);
    const disputes = disputeRounds({ reviews, followups: of("followup") }, workflowId, confirmed);
    for (const finding of side.findings) {
      const prior = disputes.get(finding.id);
      if (prior && finding.status !== "open") {
        finding.status = "open";
        finding.followup = prior.followup ?? null;
      }
      finding.unchanged_dispute_rounds = prior?.rounds ?? 0;
    }
  };
  update(status.review, "review", status.review.workflow_id);
  update(status.consistency, "consistency-review", status.consistency.record?.workflow_id);
}

// Findings of the latest review, with the implementer's latest answer.
function findingStates({ workflow, latestReview, answer }) {
  if (!latestReview) {
    return [];
  }
  const disputes = disputeRounds(workflow, latestReview.data.workflow_id);
  const answers = new Map(answer ? parseStatusList(answer.data.finding_statuses).map((item) => [item.id, item.status]) : []);
  return parseStatusList(latestReview.data.finding_statuses).map((item) => ({
    id: item.id,
    status: latestReview.unconfirmed?.has(item.id) ? "open" : item.status,
    followup: answers.get(item.id) ?? null,
    unchanged_dispute_rounds: disputes.get(item.id)?.rounds ?? 0,
  }));
}

// The final confirmation reports on the pull request. A report is for one
// head, one tip of the base branch, and the branch the pull request goes
// into, and it names the records it was written from: the code review, the
// consistency check, or `none` when that was skipped, and the user's latest
// revision request, or `none`. `basis` gives what a report written now has
// to name; without a review, or while the tip of the base branch is not
// known, no report can. `current` lists the reports that name exactly that,
// oldest first: the same report is not posted twice, and a report for the
// same versions that was written from other records is another one.
// `outdated` lists every other report. Only the shape, the author, the
// versions, and the records named are looked at here; what a report says is
// for the agent to get right.
function finalReports(snapshot, reports, { latestReview, consistencyRecord, boundary }) {
  const basis = {
    head_sha: snapshot.pr.head_sha,
    base_sha: snapshot.base_sha ?? null,
    base_ref: snapshot.pr.base_ref,
    review_event: latestReview ? latestReview.event.id : null,
    consistency_event: consistencyRecord ? consistencyRecord.event.id : "none",
    revision_event: boundary ? boundary.event.id : "none",
  };
  const fields = Object.keys(basis);
  const isCurrent = (record) => fields.every((field) => record.data[field] === basis[field]);
  const ids = (records) => records.map((record) => record.event.id);
  return { basis, current: ids(reports.filter(isCurrent)), outdated: ids(reports.filter((record) => !isCurrent(record))) };
}

// Conditions that stop the flow until the user acts.
function stopReasons({ snapshot, selection, cleanupRecord, consistency, consistencyRecord, userRequests, unresolved }) {
  const { latestReview, answer, answerIsCurrent } = selection;
  const stops = [];
  if (snapshot.events_truncated) {
    // Later records may be missing, so nothing can be decided from the rest.
    stops.push("events_incomplete");
  }
  if (selection.ambiguous) {
    stops.push("ambiguous_workflow");
  }
  if (latestReview && latestReview.data.decision === "blocked") {
    stops.push("review_blocked");
  }
  if ((answerIsCurrent && answer.data.status === "blocked") || (consistency.followup_for_current_head && consistency.followup.status === "blocked")) {
    stops.push("followup_blocked");
  }
  if (cleanupRecord && cleanupRecord.data.status === "blocked") {
    stops.push("cleanup_blocked");
  }
  if (consistency.valid && consistencyRecord.data.decision === "blocked") {
    stops.push("consistency_blocked");
  }
  // Neither v1 nor v2 identifies the check an answer belongs to. A later
  // review, a push, or an answer in the same workflow cannot settle it.
  const pending = reviewHistory(snapshot, "consistency-review")
    .filter(({ data }) => data.decision === "needs_user_decision").reverse();
  if (pending.length) {
    consistency.pending_decisions = pending.map(({ event }) => event.id);
    stops.push("consistency_needs_user_decision");
  }
  return stops.concat(requestStops(userRequests, unresolved));
}

// The state the records lead to when nothing stops the flow, with its reason.
function flowState({ head, mergeBase, reviewedFrom, selection, skipped, unverified, later, blockingReview, boundary, cleanup, consistency, consistencyRecord }) {
  const { latestReview, answer, answerIsCurrent } = selection;
  const unanswered = (findings) => findings.some((finding) => !finding.followup);
  if (!latestReview) {
    return ["waiting_review", answer ? "followup_awaiting_review" : "no_review_record"];
  }
  const decision = latestReview.data.decision;
  if (decision === "changes_requested" || decision === "commented") {
    if (answer) {
      return ["waiting_review", answerIsCurrent ? "followup_recorded" : "head_changed_after_followup"];
    }
    if (latestReview.data.head_sha !== head) {
      // The review is about an older head. The current head has no review,
      // so going back to fix the older one would be the wrong next step.
      return ["waiting_review", "head_changed_without_followup"];
    }
    if (decision === "changes_requested") {
      return ["waiting_fix", "findings_open"];
    }
    const replied = later.some(({ event }) => event.kind === "issue_comment");
    return replied ? ["waiting_review", "answer_recorded"] : ["waiting_fix", "question_open"];
  }
  if (decision === "blocked") {
    return ["waiting_review", "review_blocked"];
  }
  // This approval does not cover findings it passed over. They are answered
  // first, so that the next decision sees the answers.
  if (unanswered(skipped)) {
    return ["waiting_fix", "passed_over_findings"];
  }
  // The helper posted another answer after this approval, for a request the
  // records before it do not give: a post that request was based on was
  // edited or deleted, or a newer one overtook it. Its decision may have
  // been anything, so the approval does not count until a review is placed
  // after it. The findings it left open are carried.
  if (unverified.length > 0) {
    return ["waiting_review", "later_answer_unverified"];
  }
  // An approval is for the diff from the merge base its answer names. When
  // the base branch changed, the same head can have changes it did not see,
  // or fewer. A review that names none, or a merge base that cannot be read,
  // shows nothing of the kind, so the whole diff is reviewed again. This comes
  // before a new head: a review of what was pushed since, such as a cleanup,
  // would leave the rest of the new diff unseen.
  if (!mergeBase) {
    return ["waiting_review", "merge_base_unknown"];
  }
  if (reviewedFrom === null) {
    return ["waiting_review", "review_scope_unknown"];
  }
  if (reviewedFrom !== mergeBase) {
    return ["waiting_review", "merge_base_changed"];
  }
  if (latestReview.data.head_sha !== head) {
    return ["waiting_review", "head_changed_after_approval"];
  }
  if (blockingReview) {
    return ["waiting_fix", "formal_review_requests_changes"];
  }
  if (boundary && boundary.data.head_sha === head && after(boundary, latestReview)) {
    return ["waiting_fix", "user_revision_requested"];
  }
  if (skipped.length > 0) {
    return ["waiting_review", "passed_over_findings_answered"];
  }
  if (!cleanup.done) {
    return ["approved_waiting_cleanup", cleanup.reason];
  }
  const raised = consistency.valid && consistencyRecord.data.decision === "changes_requested";
  if (raised && !consistency.followup_for_current_head) {
    return ["waiting_fix", "consistency_findings"];
  }
  if (unanswered(consistency.passed_over)) {
    return ["waiting_fix", "passed_over_consistency_findings"];
  }
  if (raised) {
    // Answered without a push: the head is the same, so the project chat
    // has to look at the answer. Going back to a fix would ask for the same
    // answer again.
    return ["waiting_consistency", "consistency_answered"];
  }
  if (consistency.valid && consistencyRecord.data.decision === "approved") {
    return consistency.passed_over.length > 0 ? ["waiting_consistency", "passed_over_findings_answered"] : ["ready", "approved_cleaned_and_consistent"];
  }
  return ["waiting_consistency", consistency.reason];
}

export function computeStatus(snapshot, { ancestry = {}, projectChat = { registered: false }, search = {} } = {}) {
  const head = snapshot.pr.head_sha;
  const { events, records, diagnostics: initial, decisions, basis, unverified: unplaced, questions, questionDiagnostics, cleanup: round } = readRecords(snapshot);
  const diagnostics = [...initial];
  const of = (type) => records.filter((record) => record.type === type);
  // Answers that cannot be placed and came after the record in effect.
  const unverifiedAfter = (type, record) => unplaced.filter((item) => item.type === type && (!record || after(item, record)));

  const consistencyReviews = of("consistency-review");
  // A follow-up in a workflow that has only consistency checks answers a
  // check. It does not start a code review.
  const inWorkflow = (reviews) => (record) => reviews.some((other) => other.data.workflow_id === record.data.workflow_id);
  const codeFollowups = of("followup").filter((record) => inWorkflow(of("review"))(record) || !inWorkflow(consistencyReviews)(record));
  const selection = selectWorkflow(of("review"), codeFollowups, head, diagnostics);
  const { workflow, latestReview, answer, answerIsCurrent, anchor } = selection;
  const skipped = passedOver(of("review"), of("followup"), latestReview, head);
  // The merge base the latest code review says it was about, and whether
  // that is the whole diff there is now.
  const mergeBase = snapshot.merge_base_sha ?? null;
  const reviewedFrom = latestReview?.reviewedFrom ?? null;
  const unverified = { code: unverifiedAfter("review", latestReview) };
  const approvalCovers = Boolean(latestReview && latestReview.data.head_sha === head && mergeBase && reviewedFrom === mergeBase && unverified.code.length === 0);

  // Posts after the latest review record that carry no record of their own.
  // The agents read these; the helper only lists them. A final confirmation
  // report is not among them: it asks for nothing and answers no question.
  const later = events
    .filter(({ event, summary, markers }) => summary.trusted && withoutRecord(markers) && (!anchor || byTime(event, anchor.event) > 0));
  const blockingReview = blockingFormalReview(later, head);

  const { boundary, cleanupRecord, compare } = round;
  const cleanup = cleanupState(round, ancestry);

  const consistencyRecord = consistencyReviews.at(-1) ?? null;
  unverified.consistency = unverifiedAfter("consistency-review", consistencyRecord);
  const consistency = consistencyState(snapshot, consistencyReviews, of("followup"), unverified.consistency, boundary);
  diagnostics.push(...questionDiagnostics);
  const { states: userRequests, unresolved, lastDecided } = questions;
  const closing = closingIssues(snapshot);

  const result = {
    schema: SCHEMA,
    target: {
      kind: "pr",
      repository: snapshot.repository,
      number: snapshot.number,
      url: snapshot.pr.url,
      state: snapshot.pr.state,
      draft: snapshot.pr.draft,
      base_ref: snapshot.pr.base_ref,
      base_sha: snapshot.base_sha,
      merge_base_sha: mergeBase,
      head_ref: snapshot.pr.head_ref,
      head_sha: head,
      issue_links: issueLinks(snapshot.pr.body, diagnostics, { pull_request: snapshot.number }).links,
      closing_issues: closing?.here ?? null,
      closing_issues_elsewhere: closing?.elsewhere ?? null,
    },
    pr_trust: pullRequestTrust(snapshot),
    state: null,
    state_reasons: [],
    next: null,
    project_chat: projectChat,
    request: requestFields({ snapshot, basis, selection, skipped, consistency, approvalCovers, unverified }),
    // Whether a review of this pull request may use web search. `review`
    // starts Codex with exactly this setting.
    web_search: decideSearch({ kind: "code", trusted: pullRequestTrust(snapshot).trusted, visibility: snapshot.pr.visibility ?? null, choice: search.choice ?? null, problem: search.problem ?? null }),
    review: {
      workflow_id: workflow ? workflow.id : null,
      latest: reference(latestReview),
      for_current_head: Boolean(latestReview && latestReview.data.head_sha === head),
      merge_base_sha: reviewedFrom,
      findings: findingStates(selection),
      passed_over: skipped,
      unverified_answers: unverified.code.map((record) => record.event.id),
      changes_requested_in_a_row: changesRequestedInARow(of("review"), lastDecided),
    },
    followup: { latest: reference(answer), for_current_head: answerIsCurrent },
    cleanup,
    consistency: { ...consistency, changes_requested_in_a_row: changesRequestedInARow(consistencyReviews, lastDecided) },
    user_requests: userRequests,
    later_feedback: later.map(({ event }) => event.id),
    final_reports: finalReports(snapshot, of(REPORT), { latestReview, consistencyRecord, boundary }),
    unexpected_decisions: unexpectedDecisions(decisions),
    events: events.map(({ summary }) => summary),
    diagnostics,
  };

  if (snapshot.pr.state !== "open") {
    result.state = snapshot.pr.state === "merged" ? "merged" : "closed";
    result.next = NEXT[result.state];
    return result;
  }

  const stops = stopReasons({ snapshot, selection, cleanupRecord, consistency: result.consistency, consistencyRecord, userRequests, unresolved });
  if (stops.includes("review_blocked")) result.request.resume_from = stopFingerprint(selection.latestReview.event);
  else if (stops.includes("consistency_blocked")) result.request.resume_from = basis.stop.fingerprint;
  const [state, reason] = flowState({ head, mergeBase, reviewedFrom, selection, skipped, unverified: unverified.code, later, blockingReview, boundary, cleanup, consistency, consistencyRecord });
  if (stops.length > 0) {
    result.state = "stopped";
    result.state_reasons = stops;
    result.state_without_stop = state;
  } else {
    result.state = state;
    result.state_reasons = [reason];
  }
  result.next = NEXT[result.state];
  if (result.state === "waiting_fix" && reason === "question_open") {
    result.next = "answer";
  }
  if (result.state === "waiting_consistency") {
    // Everything else is in place. A small change may skip this check; that
    // choice belongs to the entry Skill, not to the helper. Once a check is on
    // record, skipping is not offered again, whatever it decided: a check that
    // raised something would be dropped, and one that approved was made for a
    // head and a base branch that have changed since, or before the user asked
    // for changes. Nor is it offered after a check whose answer cannot be
    // placed: what it raised is not known.
    result.ready_if_consistency_is_skipped = !consistencyRecord && consistency.passed_over.length === 0 && consistency.unverified_answers.length === 0;
  }
  if (compare && ancestry[compare] === undefined) {
    result.needs = { compare: [compare] };
  }
  return result;
}

// The plans of an Issue that its version is computed from, in the order they
// were posted: every comment that holds one well-formed plan record
// (`coding-agent-issue-plan:v1`) and nothing else, by an author who can push
// and is not a bot, so that nobody outside changes the version. An edited
// plan stays in: its text changed, and so does the version.
function planComments(snapshot, events) {
  return events
    .filter(({ event, markers }) => event.author_type !== "Bot" && event.author && snapshot.permissions[event.author] === true &&
      markers.length === 1 && markers[0].type === "issue-plan" && markers[0].valid)
    .map(({ event }) => ({ id: event.rest_id, body: event.body }));
}

const digest = (value) => `sha256:${createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex")}`;

// A version of an Issue: a digest of its title, its body, its plans, and the
// decisions of the user that were taken, each list in the order it was posted.
function versionOf(issue, plans, decisions) {
  return digest({ title: issue.title, body: issue.body, plans, decisions });
}

// The same without the body. Whoever edited the body, and nothing else, finds
// this one as it was: a rework tells by it that only its own edit changed the
// version. It never stands in for the version.
function versionWithoutBody(issue, plans, decisions) {
  return digest({ title: issue.title, plans, decisions });
}

// Whether a pull request linked to an Issue can be gone on with: it can be
// trusted as a pull request, its link record is usable, and its body was
// never edited, so that the record is the one its author wrote when the
// pull request was opened.
function linkTrust(pull, permissions, usable) {
  const { reasons } = trustOf(pull, permissions);
  if (pull.body_edited === true) {
    reasons.push("body_edited");
  } else if (pull.body_edited !== false) {
    reasons.push("body_edit_status_unknown");
  }
  if (!usable) {
    reasons.push("link_record_unusable");
  }
  return { trusted: reasons.length === 0, reasons };
}

// The reasons of `linkTrust` that do not keep a merged pull request from
// counting as a part that is done: an edited body, and no other. The open
// one that the Issue goes on with must be trusted itself, and is reviewed
// and confirmed, so a rewritten record of a merged one can do no more than
// let that open one go on. The edit is still reported in its `reasons`.
// Whether a body was edited must be known. This list is the one place to
// change that.
const REASONS_A_MERGED_PART_MAY_HAVE = new Set(["body_edited"]);

// Whether a linked pull request is a part of the Issue that is done: it is
// merged, its record says it did a part, and nothing but the reasons above
// speaks against the record. Next to such ones, the Issue goes on by itself.
function isMergedPart(pull) {
  return pull.state === "merged" && pull.scope === "partial" && pull.reasons.every((reason) => REASONS_A_MERGED_PART_MAY_HAVE.has(reason));
}

function issueQuestions(snapshot, records, events, diagnostics) {
  const unused = (record, problem) => {
    diagnostics.push({ event: record.event.id, problem, record: record.type });
    events.find(({ event }) => event.id === record.event.id).summary.used = false;
  };
  // On an Issue, only requests to the user that name a version of an Issue,
  // and plans, are records of their own.
  const requests = [];
  for (const record of records) {
    if (record.type === "user-request") {
      if (isIssueVersion(record.data.head_sha)) {
        requests.push(record);
      } else {
        unused(record, "not_an_issue_version");
      }
    } else if (record.type !== "issue-plan") {
      unused(record, "record_not_for_issue");
    }
  }
  // Derive the Issue version as requests and answers are accepted. A
  // result replaces the previous one, retaining the event of each checked
  // item, once, even if the rest was declined. A refusal alone takes no
  // decision. Never replay a prefix of the history to infer an answer.
  const plans = planComments(snapshot, events);
  const taken = new Map();
  // Explicit replies may cite the same measurement on several requests.
  const decisions = () => [...new Set([...taken.values()].flat())].sort(byTime).map((event) => ({ id: event.rest_id, body: event.body }));
  let version = snapshot.events_truncated ? null : versionOf(snapshot.issue, plans, []);
  const givenFor = new Map();
  const questions = userRequestStates(requests, diagnostics, null, events, ({ data, event }, requestEvent, checked, policy, withdrawals) => {
    if (!version) return;
    const before = version;
    if (checked) {
      const used = new Set([...checked.values()].map(({ record }) => record.event));
      if (used.size || data.state !== "declined") used.add(event);
      if (policy) used.add(policy.event);
      for (const reply of withdrawals?.values() ?? []) used.add(reply.event);
      taken.set(requestEvent, [...used]);
      version = versionOf(snapshot.issue, plans, decisions());
    }
    // Even a replay that leaves the version intact has its own posting
    // version. Compare the latest reply with the version just before it.
    givenFor.set(requestEvent, data.head_sha === before ? version : null);
  });
  const withoutBody = version && versionWithoutBody(snapshot.issue, plans, decisions());
  const userRequests = questions.states.map((request) => ({
    ...request, for_current_version: version !== null && givenFor.get(request.request_event) === version,
  }));
  return { ...questions, states: userRequests, version, withoutBody };
}

// The state of an Issue: whether it is open, its version, the pull requests
// linked to it, and the requests to the user posted on it. The helper decides
// neither the size nor the plan; that is for the Skill.
export function computeIssueStatus(snapshot, deliveries) {
  const { events, diagnostics: initial, questions } = readRecords(snapshot, undefined, deliveries);
  const diagnostics = [...initial];
  const { states: userRequests, version, withoutBody } = questions;

  // A pull request is linked only when its body has a link record for this
  // Issue. Any other mention, as of a parent Epic, is listed and not used.
  const linked = [];
  const mentioned = [];
  for (const mention of [...snapshot.mentions].sort((a, b) => a.number - b.number)) {
    const pull = mention.pull;
    const found = pull ? issueLinks(pull.body, diagnostics, { pull_request: mention.number }) : null;
    const link = found?.links.find((item) => item.issue === snapshot.number);
    if (link || found?.unusable.includes(snapshot.number)) {
      linked.push({
        number: mention.number,
        url: pull.url,
        state: pull.state,
        draft: pull.draft,
        head_ref: pull.head_ref,
        scope: link ? link.scope : null,
        ...linkTrust(pull, snapshot.permissions, Boolean(link)),
      });
    } else {
      mentioned.push({ number: mention.number, url: mention.url, state: mention.state });
    }
  }
  const open = linked.filter((pull) => pull.state === "open");
  // With several linked ones, the Issue goes on by itself only when at most
  // one is open and every other is a merged part. Which of two open ones to
  // go on with, and what a closed one, a merged one that did the whole, or
  // one whose record cannot be relied on means, is the user's to say.
  const several = linked.length > 1 && (open.length > 1 || linked.some((pull) => pull.state !== "open" && !isMergedPart(pull)));
  const current = open.length === 1 && open[0].trusted && !several ? open[0].number : null;

  const result = {
    schema: SCHEMA,
    target: {
      kind: "issue",
      repository: snapshot.repository,
      number: snapshot.number,
      url: snapshot.issue.url,
      state: snapshot.issue.state,
      state_reason: snapshot.issue.state_reason,
      issue_version: version,
      issue_version_without_body: withoutBody,
    },
    state: null,
    state_reasons: [],
    next: null,
    pull_requests: { complete: !snapshot.mentions_truncated, current, linked, mentioned },
    user_requests: userRequests,
    events: events.map(({ summary }) => summary),
    diagnostics,
  };
  if (snapshot.issue.state !== "open") {
    result.state = "closed";
    result.next = NEXT.closed;
    return result;
  }
  const stops = [];
  if (snapshot.events_truncated) {
    stops.push("events_incomplete");
  }
  if (snapshot.mentions_truncated) {
    // A pull request of this Issue may be among those not read.
    stops.push("pull_requests_incomplete");
  }
  if (several) {
    stops.push("multiple_pull_requests");
  } else if (open.length === 1 && !open[0].trusted) {
    stops.push("untrusted_open_pull_request");
  }
  stops.push(...requestStops(userRequests, questions.unresolved));
  // Without a pull request that is open, the Issue waits for its start, and
  // the reason says whether the linked ones were merged or closed. Several
  // that do not stop the Issue are merged parts, all of them.
  const [state, reason] = open.length > 0 ? ["pull_request_open", "open_pull_request"] : ["waiting_start", linked.length > 0 ? `${linked[0].state}_pull_request` : "no_pull_request"];
  if (stops.length > 0) {
    result.state = "stopped";
    result.state_reasons = stops;
    result.state_without_stop = state;
  } else {
    result.state = state;
    result.state_reasons = [reason];
  }
  result.next = NEXT[result.state];
  return result;
}
