// Decides the state of a pull request, or of an Issue, from a snapshot of its
// GitHub records. This module is pure: it reads nothing and keeps nothing, so
// the same records always give the same answer.

import { createHash } from "node:crypto";
import { CARRIED_LINE, isIssueNumber, isIssueVersion, parseMarkers, parseStatusList, statedMergeBase, statedValue } from "./markers.mjs";
import { carriedFindings, KINDS, requestFooters, requestId } from "./request.mjs";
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
  } else {
    if (event.author_type === "Bot") {
      reasons.push("bot");
    }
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
  return { event: record.event.id, created_at: record.event.created_at, ...(record.request_id ? { request_id: record.request_id } : {}), ...(record.guarded ? { guarded: true } : {}), ...record.data };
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
function withoutRecord(markers) {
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
function possibleRequestIds(snapshot, marker, before, body, guarded = false) {
  const kind = KIND_OF_RECORD[marker.type];
  const workflows = kind === "code" ? [marker.data.workflow_id, "new"] : [marker.data.workflow_id];
  const mergeBase = kind === "code" ? statedMergeBase(body, marker.data.head_sha) : null;
  return workflows.flatMap((workflow) => {
    const fields = {
      repository: snapshot.repository,
      number: snapshot.number,
      kind,
      head_sha: marker.data.head_sha,
      base_sha: kind === "consistency" ? marker.data.base_sha : null,
      workflow_id: workflow,
      responds_to: before.responds_to,
    };
    const ids = guarded ? [] : [requestId({ ...fields, outside_decision: before.outside_decision }), requestId(fields)];
    if (kind === "consistency") {
      return [requestId({ ...fields, guarded, outside_decision: before.outside_decision, previous_review: before.previous_check }), ...ids];
    }
    return mergeBase === null ? ids : [requestId({ ...fields, guarded, outside_decision: before.outside_decision, merge_base_sha: mergeBase, previous_review: before.previous_review }), ...ids];
  });
}

// Reads every post in time order. A record is used only when its post is
// trusted, holds exactly one record, and that record is known and well formed.
// Everything else is reported in `diagnostics`.
function readRecords(snapshot) {
  const diagnostics = [];
  const records = [];
  // Answers the helper posted whose request is not the one the records before
  // them give. They are not used, but they were decisions all the same.
  const unverified = [];
  let protectedPost = false;
  let protectChats = false;
  const answered = new Set();
  // Every trusted post that decides something, and whether the helper posted
  // it. Only the helper adds the line with the identifier of a request.
  const decisions = [];
  // What a request written at this point is based on: the newest trusted
  // post so far that is not from the review side, which it responds to, the
  // newest decision that came from outside the helper, and the newest review
  // of each kind there is. A final confirmation report is nothing to respond
  // to: it is written for the user, and says nothing to the reviewer.
  const basis = { responds_to: "none", outside_decision: "none", previous_review: "none", previous_check: "none" };
  const events = [...snapshot.events].sort(byTime).map((event) => {
    const reasons = distrust(event, snapshot.permissions);
    const markers = event.kind === "issue_comment" ? parseMarkers(event.body) : [];
    const before = { ...basis };
    const decides = markers.some((marker) => REVIEW_SIDE.includes(marker.type));
    const footers = decides ? requestFooters(event.body) : null;
    const receipt = footers?.receipt;
    const posted = receipt?.id ?? null;
    // A former reviewer can lose push access. A protected receipt can
    // only restrict chat use, never make the decision trusted. Also
    // recognize a pilot ID without a flag while it still matches.
    const guardedIds = footers?.ids.size && markers.length === 1 && markers[0].valid
      ? possibleRequestIds(snapshot, markers[0], before, event.body, true) : [];
    const guardedId = guardedIds.includes(posted);
    const matchesGuard = guardedIds.some((id) => footers.ids.has(id));
    if (footers?.guarded || matchesGuard) protectChats = true;
    // A fenced ID could be an example OR an old helper footer. Preserve
    // outside objections that only open findings. No ambiguous post can
    // authorize a resolution, an approval or the use of an old chat.
    const [candidate] = markers;
    const onlyNewFindings = footers?.fencedOnly && !reasons.length && markers.length === 1 && candidate.valid &&
      candidate.data.decision === "changes_requested" && !matchesGuard &&
      parseStatusList(candidate.data.finding_statuses).every(({ status }) => status === "open");
    if (footers?.displaced && !onlyNewFindings && !reasons.length) {
      // We cannot attribute this post to the helper. It can interrupt an
      // in-flight request even though it cannot settle a single finding.
      basis.outside_decision = event.id;
      decisions.push({ event: event.id, by_helper: false, used: false });
      reasons.push("misplaced_request");
      if (markers.length === 1 && candidate.valid) unverified.push({ type: candidate.type, data: candidate.data, event });
    }
    // A failed permission lookup must not unprotect the PR. The decision
    // itself still needs all trust and request checks below.
    if (footers?.guarded && event.author && event.author_type !== "Bot" && snapshot.permissions[event.author] !== false) {
      protectedPost = true;
    }
    if (reasons.length === 0 && !isReport(markers)) {
      if (!decides) {
        basis.responds_to = event.id;
      } else if (posted === null) {
        // Also when the record is malformed: a request written before it
        // did not know about it.
        basis.outside_decision = event.id;
      }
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
        // The flag survives a change of basis. An unmarked pilot footer
        // can prove protection only by a matching ID.
        const guarded = guardedId || receipt?.guarded === true;
        if (posted !== null && answered.has(posted)) {
          diagnostics.push({ event: event.id, problem: "repeated_request", record: marker.type });
        } else if (posted !== null && !guardedId && (guarded || !possibleRequestIds(snapshot, marker, before, event.body).includes(posted))) {
          diagnostics.push({ event: event.id, problem: "outdated_request", record: marker.type, responds_to: before.responds_to, outside_decision: before.outside_decision });
          unverified.push({ type: marker.type, data: marker.data, event });
        } else {
          if (posted !== null) {
            answered.add(posted);
          }
          summary.used = true;
          records.push({ type: marker.type, data: marker.data, event, request_id: posted, guarded });
        }
      }
    }
    if (reasons.length === 0 && decides) {
      decisions.push({ event: event.id, by_helper: posted !== null, used: summary.used });
    }
    return { event, summary, markers, footers };
  });
  if (snapshot.events_truncated) {
    diagnostics.push({ problem: "events_truncated" });
  }
  if (snapshot.edit_source !== "graphql") {
    diagnostics.push({ problem: "edit_status_from_rest_timestamps" });
  }
  return { events, records, diagnostics, decisions, basis, unverified, protectChats, guarded: protectedPost || records.some((record) => record.guarded) };
}

// Include untrusted receipts for restricting chat use only. Decisions
// still come exclusively from readRecords' accepted records.
export function chatInputs(discussion) {
  const { events, protectChats } = readRecords(discussion);
  const receipts = new Map();
  for (const { event, markers, footers } of events) {
    if (!footers?.ids.size) continue;
    const kinds = new Set(markers.map(({ type }) => KIND_OF_RECORD[type]).filter(Boolean));
    const receipt = { ids: footers.ids, kinds };
    receipts.set(event.id, receipt);
    // More records or more diff ranges can obscure the original answer.
    // Keep the identity of the post for restrictions, never for approval.
    const [marker] = markers;
    if (markers.length !== 1 || !marker.valid || footers.displaced || !footers.receipt) continue;
    receipt.posted = footers.receipt.id;
    receipt.data = marker.data;
    if (marker.type === "review") receipt.mergeBase = statedMergeBase(event.body, marker.data.head_sha);
  }
  return { receipts, protectChats: discussion.events_truncated || protectChats };
}

// The records the status is decided from, oldest first: one per trusted post
// that holds exactly one well-formed record.
export function usedRecords(snapshot) {
  return readRecords(snapshot).records;
}

// The finding IDs that the records of one workflow use: its reviews, its
// consistency checks, and the answers to them. Nothing for a new workflow.
export function idsInWorkflow(records, workflowId) {
  const ids = new Set();
  for (const record of records) {
    if (workflowId !== "new" && record.data.workflow_id === workflowId && typeof record.data.finding_statuses === "string") {
      parseStatusList(record.data.finding_statuses).forEach(({ id }) => ids.add(id));
    }
  }
  return ids;
}

// The answer that was posted for a request, or null. When a request was
// answered more than once, this is the first answer.
export function answerTo(snapshot, requestId) {
  return usedRecords(snapshot).find((record) => record.request_id === requestId) ?? null;
}

const EDIT_REASONS = ["edited", "edit_status_unknown", "misplaced_request"];

// Whether the helper posted a code review on the pull request before, used
// or not. A temporary chat wrote it. An edit makes a post unfit to decide
// anything, but the chat was there all the same.
export function hasPostedCodeReview(snapshot) {
  return readRecords(snapshot).events.some(({ summary, footers }) => summary.reasons.every((reason) => EDIT_REASONS.includes(reason)) &&
    summary.records.includes("review") && footers.ids.size > 0);
}

// Every workflow id that appears in a record on the pull request, whether
// the record is used or not. A review that starts a new workflow must not
// take one of these.
export function knownWorkflowIds(snapshot) {
  const ids = new Set();
  for (const event of snapshot.events) {
    for (const marker of parseMarkers(event.body)) {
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

// A posted decision of ANY kind can be invalidated after publication. The
// public record alone cannot prove which resolutions survived verification.
// When retrying, recover each previously open ID once per workflow, along
// with the answer to its last open occurrence. Current opens already have
// mandatory handling. This does not reopen findings or trigger a review.
function previousFindings(decisions, records, latest) {
  const followups = records.filter((record) => record.type === "followup");
  const pending = new Map();
  const transferred = new Set();
  const sources = new Map();
  for (const record of decisions) {
    const { workflow_id, head_sha, finding_statuses } = record.data;
    const findings = parseStatusList(finding_statuses);
    // Only a placed helper response can establish an alias. Require the
    // exact earlier source, a fresh destination and a verdict for that ID.
    const line = record.request_id && statedValue(record.event.body, CARRIED_LINE);
    const mappings = (line && carriedFindings(line)) || [];
    // Match request admission. An overtaken verdict can contribute an
    // unresolved finding, but only accepted records reserve destination
    // IDs. Include both kinds of review and their follow-ups up to this point.
    const used = mappings.length ? idsInWorkflow(records.filter((other) => after(record, other)), workflow_id) : null;
    for (const { id, event, from } of mappings) {
      const origin = sources.get(event + "/" + from);
      const target = workflow_id + "/" + id;
      const old = pending.get(origin);
      if (!old || old.event !== event || old.workflow_id === workflow_id || used.has(id) ||
          !findings.some((finding) => finding.id === id)) continue;
      transferred.add(origin);
      pending.delete(origin);
      // Keep the destination even when the very first decision about
      // the transferred finding marked it resolved and may be stale.
      pending.set(target, { id, event: record.event.id, workflow_id, head_sha, followup: old.followup,
        source: { event, id: from, workflow_id: old.workflow_id } });
    }
    for (const { id, status } of findings) {
      const identity = workflow_id + "/" + id;
      sources.set(record.event.id + "/" + id, identity);
      if (status !== "open") continue;
      transferred.delete(identity);
      if (record === latest) {
        pending.delete(identity);
        continue;
      }
      const reply = followups.findLast((other) => after(other, record) && other.data.workflow_id === workflow_id &&
        other.data.reviewed_head_sha === head_sha &&
        parseStatusList(other.data.finding_statuses).some((item) => item.id === id && item.status !== "blocked"));
      pending.set(identity, { id, event: record.event.id, workflow_id, head_sha, followup: reply?.event.id ?? null });
    }
  }
  return { restored: [...pending.values()], transferred };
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

// Whether this round's cleanup is done. `compare` lists the SHAs whose place
// in the history of the head still has to be looked up.
function cleanupState(snapshot, cleanupRecord, boundary, ancestry) {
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
  const compare = [];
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
  } else {
    const sha = cleanupRecord.data.after_head_sha;
    const relation = sha === head ? "identical" : ancestry[sha];
    if (relation === undefined) {
      compare.push(sha);
      cleanup.reason = "history_not_checked";
    } else if (relation === "identical" || relation === "ahead") {
      cleanup.done = true;
    } else if (relation === "unknown") {
      cleanup.reason = "history_unverified";
    } else {
      cleanup.reason = "not_in_current_history";
    }
  }
  return { cleanup, compare };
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
// request does not tell when the answers came one by one. An answer of version 1
// does not say what kind it is, nor what was checked. Other answers check
// nothing. On an Issue there is no head to compare with.
function verifiedBy({ request, result, checked }, head) {
  const entry = (check, status, record) => {
    const named = record?.data.verified_sha ?? "unknown";
    const sha = named === "unknown" ? null : named;
    const relation = sha === null ? "unknown" : sha === head ? "same" : "different";
    return { check, result: status, verified_sha: sha, verified_head: record && head !== null ? relation : null, ...recordedAt(record, head) };
  };
  const checks = checksOf(request);
  if (checks.length > 0) {
    return checks.map(({ id }) => entry(id, checked.get(id)?.status ?? "not_checked", checked.get(id)?.record ?? null));
  }
  const answered = result?.data.state === "answered" && ["verification", undefined].includes(result.data.answer_kind);
  return answered ? [entry(null, null, result)] : [];
}

// Requests to the user. A result is a later record with the same request id
// that repeats what was asked: a result about something else answers
// nothing. The head may have moved on since, which `head_moved_since_result`
// and `verified` show and which stops nothing. While an answer leaves out
// something the request names, the request is `partial`, and goes on waiting
// for the rest. `head` is null on an Issue.
function userRequestStates(requestRecords, diagnostics, head = null) {
  const subject = (record) => [record.data.workflow_id, record.data.required, ...record.data.items.split(",").sort(), ...checksOf(record).map(({ id }) => id).sort()].join(" ");
  const requests = new Map();
  for (const record of requestRecords) {
    const id = record.data.request_id;
    if (record.data.state === "waiting") {
      if (requests.has(id)) {
        diagnostics.push({ event: record.event.id, problem: "repeated_user_request" });
      } else {
        requests.set(id, { request: record, result: null, checked: new Map() });
      }
    } else if (!requests.has(id)) {
      diagnostics.push({ event: record.event.id, problem: "user_request_result_without_request" });
    } else if (subject(record) !== subject(requests.get(id).request)) {
      diagnostics.push({ event: record.event.id, problem: "user_request_result_mismatch" });
    } else {
      const entry = requests.get(id);
      entry.result = record;
      for (const { id: check, status } of checksOf(record).filter((item) => item.status !== "not_checked")) {
        entry.checked.set(check, { status, record });
      }
    }
  }
  return [...requests.values()].map((entry) => {
    const { request, result, checked } = entry;
    const recorded = result ? result.data.state : "waiting";
    const state = recorded === "answered" && checked.size < checksOf(request).length ? "partial" : recorded;
    const required = request.data.required === "yes";
    return {
      request_id: request.data.request_id,
      workflow_id: request.data.workflow_id,
      head_sha: request.data.head_sha,
      items: request.data.items,
      required,
      state,
      blocking: required && (WAITING.includes(state) || state === "declined"),
      answer_kind: result?.data.answer_kind ?? null,
      verified: verifiedBy(entry, head),
      request_event: request.event.id,
      ...recordedAt(result, head),
    };
  });
}

// Counts, per finding, how many times in a row the sequence "review keeps it
// open, follow-up answers not_applied, review keeps it open" has completed.
// This is the shape of the history only; whether the reasons were the same is
// for the agents to judge.
function disputeRounds(workflow) {
  const rounds = new Map();
  const state = new Map();
  const entries = [
    ...workflow.reviews.map((record) => ({ kind: "review", record })),
    ...workflow.followups.map((record) => ({ kind: "followup", record })),
  ].sort((a, b) => byTime(a.record.event, b.record.event));
  for (const { kind, record } of entries) {
    for (const { id, status } of parseStatusList(record.data.finding_statuses)) {
      const previous = state.get(id) ?? { open: false, answer: null };
      if (kind === "followup") {
        state.set(id, { ...previous, answer: status });
      } else if (status === "open") {
        if (previous.open && previous.answer === "not_applied") {
          rounds.set(id, (rounds.get(id) ?? 0) + 1);
        } else if (previous.answer !== null) {
          rounds.set(id, 0);
        }
        state.set(id, { open: true, answer: null });
      } else {
        rounds.set(id, 0);
        state.set(id, { open: false, answer: null });
      }
    }
  }
  return rounds;
}

// How many of the newest reviews in a row asked for changes. An approval, a
// review that could not go on, and the user's answer to a required request
// start the count again; a question changes nothing. What follows from the
// number is for the agents to decide.
function changesRequestedInARow(reviews, lastDecided) {
  let count = 0;
  for (const record of [...reviews].reverse()) {
    const { decision } = record.data;
    if ((lastDecided && !after(record, lastDecided)) || !["changes_requested", "commented"].includes(decision)) {
      break;
    }
    count += decision === "changes_requested" ? 1 : 0;
  }
  return count;
}

// Findings of the latest review, with the implementer's latest answer.
function findingStates({ workflow, latestReview, answer }) {
  if (!latestReview) {
    return [];
  }
  const rounds = disputeRounds(workflow);
  const answers = new Map(answer ? parseStatusList(answer.data.finding_statuses).map((item) => [item.id, item.status]) : []);
  return parseStatusList(latestReview.data.finding_statuses).map((item) => ({
    id: item.id,
    status: item.status,
    followup: answers.get(item.id) ?? null,
    unchanged_dispute_rounds: rounds.get(item.id) ?? 0,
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
function stopReasons({ snapshot, selection, cleanupRecord, consistency, consistencyRecord, userRequests }) {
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
  if (consistency.valid && ["needs_user_decision", "blocked"].includes(consistencyRecord.data.decision)) {
    stops.push(`consistency_${consistencyRecord.data.decision}`);
  }
  if (userRequests.some((request) => request.blocking && WAITING.includes(request.state))) {
    stops.push("user_request_waiting");
  }
  if (userRequests.some((request) => request.blocking && request.state === "declined")) {
    stops.push("user_request_declined");
  }
  return stops;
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

function recheck(records, unplaced, type, side, latest) {
  if (!side) return [];
  const history = [...records, ...unplaced].filter((item) => item.type === type).sort((a, b) => byTime(a.event, b.event));
  const { restored, transferred } = previousFindings(history, records, latest);
  const remaining = side.carried.filter((entry) => !transferred.has(entry.workflow_id + "/" + entry.id));
  side.carried = carriedFrom(null, side.workflow_id, [], [...remaining, ...restored]);
  return restored;
}

// Even a regular approval can fail the local check after publication.
// Restore its inputs without turning an untrusted copy into a handoff.
export function restoreFindings({ snapshot, status }, kind) {
  const { records, unverified } = readRecords(snapshot);
  const side = kind === "code" ? status.review : status.consistency;
  const event = kind === "code" ? side.latest.event : side.record.event;
  const latest = records.find((item) => item.event.id === event && item.type === KINDS[kind].record);
  side.recheck = recheck(records, unverified, KINDS[kind].record, status.request[kind], latest);
}

export function computeStatus(snapshot, { ancestry = {}, projectChat = { registered: false }, search = {}, guarded = false } = {}) {
  const head = snapshot.pr.head_sha;
  const { events, records, diagnostics, decisions, basis, unverified: unplaced, guarded: protectedPR } = readRecords(snapshot);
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
  const reviewedFrom = latestReview ? statedMergeBase(latestReview.event.body, latestReview.data.head_sha) : null;
  const unverified = { code: unverifiedAfter("review", latestReview) };
  const approvalCovers = Boolean(latestReview && latestReview.data.head_sha === head && mergeBase && reviewedFrom === mergeBase && unverified.code.length === 0);

  // Posts after the latest review record that carry no record of their own.
  // The agents read these; the helper only lists them. A final confirmation
  // report is not among them: it asks for nothing and answers no question.
  const later = events
    .filter(({ event, summary, markers }) => summary.trusted && withoutRecord(markers) && (!anchor || byTime(event, anchor.event) > 0));
  const blockingReview = blockingFormalReview(later, head);

  // Cleanup. Only records after the user's latest revision request count.
  const boundary = of("revision-request").at(-1) ?? null;
  const cleanupRecord = of("cleanup").filter((record) => !boundary || after(record, boundary)).at(-1) ?? null;
  const { cleanup, compare } = cleanupState(snapshot, cleanupRecord, boundary, ancestry);

  const consistencyRecord = consistencyReviews.at(-1) ?? null;
  unverified.consistency = unverifiedAfter("consistency-review", consistencyRecord);
  const consistency = consistencyState(snapshot, consistencyReviews, of("followup"), unverified.consistency, boundary);
  const userRequests = userRequestStates(of("user-request"), diagnostics, head);
  // The user's latest answer to a required request.
  const decided = userRequests.filter((request) => request.required && ["answered", "withdrawn"].includes(request.state)).map((request) => request.result_event);
  const lastDecided = of("user-request").filter((record) => decided.includes(record.event.id)).at(-1) ?? null;
  const closing = closingIssues(snapshot);

  // Keep the same checks if the other implementation agent takes over.
  guarded ||= protectedPR;
  const request = requestFields({ snapshot, basis, selection, skipped, consistency, approvalCovers, unverified });
  const codeRecheck = guarded ? recheck(records, unplaced, "review", request.code, latestReview) : [];
  const consistencyRecheck = guarded ? recheck(records, unplaced, "consistency-review", request.consistency, consistencyRecord) : [];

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
    ...(guarded ? { guarded: true } : {}),
    pr_trust: pullRequestTrust(snapshot),
    state: null,
    state_reasons: [],
    next: null,
    project_chat: projectChat,
    request,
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
      ...(guarded ? { recheck: codeRecheck } : {}),
      unverified_answers: unverified.code.map((record) => record.event.id),
      changes_requested_in_a_row: changesRequestedInARow(of("review"), lastDecided),
    },
    followup: { latest: reference(answer), for_current_head: answerIsCurrent },
    cleanup,
    consistency: { ...consistency, ...(guarded ? { recheck: consistencyRecheck } : {}), changes_requested_in_a_row: changesRequestedInARow(consistencyReviews, lastDecided) },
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

  const stops = stopReasons({ snapshot, selection, cleanupRecord, consistency, consistencyRecord, userRequests });
  const [state, reason] = flowState({ head, mergeBase, reviewedFrom, selection, skipped, unverified: unverified.code, later, blockingReview, boundary, cleanup, consistency, consistencyRecord });
  const step = state === "waiting_fix" && reason === "question_open" ? "answer" : NEXT[state];
  if (stops.length > 0) {
    result.state = "stopped";
    result.state_reasons = stops;
    result.state_without_stop = state;
    if (guarded && stops.length === 1 && stops[0] === "consistency_needs_user_decision") {
      // Only the implementer can verify an answer. Never clear the stop on a comment.
      result.resume_after_answer = step;
    }
  } else {
    result.state = state;
    result.state_reasons = [reason];
  }
  result.next = stops.length > 0 ? NEXT.stopped : step;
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
  if (compare.length > 0) {
    result.needs = { compare };
  }
  return result;
}

// The plans of an Issue that its version is computed from, in the order they
// were posted: every comment that holds one well-formed plan record
// (`coding-agent-issue-plan:v1`) and nothing else, by an author who can push
// and is not a bot, so that nobody outside changes the version. An edited
// plan stays in: its text changed, and so does the version.
function planComments(snapshot) {
  return [...snapshot.events]
    .sort(byTime)
    .filter((event) => {
      if (event.kind !== "issue_comment" || event.author_type === "Bot" || !event.author || snapshot.permissions[event.author] !== true) {
        return false;
      }
      const markers = parseMarkers(event.body);
      return markers.length === 1 && markers[0].type === "issue-plan" && markers[0].valid;
    })
    .map((event) => ({ id: event.rest_id, body: event.body }));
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

// The state of an Issue: whether it is open, its version, the pull requests
// linked to it, and the requests to the user posted on it. The helper decides
// neither the size nor the plan; that is for the Skill.
export function computeIssueStatus(snapshot) {
  const { events, records, diagnostics } = readRecords(snapshot);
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
  const requestStates = userRequestStates(requests, diagnostics);
  // The decisions of the user that were taken: the result of each request
  // that the user answered, or whose requirement the user changed, in the
  // order the results were posted. A request the user declined took none.
  // A later result of the same request replaces the earlier one, except for
  // what the user checked: each thing goes by a result of its own
  // (`verified`), and every one of those counts, once each. They count as
  // well while the rest waits or was declined, next to the newest result,
  // so that a change of what is gone by always changes the version.
  const results = new Map(requests.map((record) => [record.event.id, record]));
  const takenIn = (states) => {
    const taken = states.flatMap((request) => {
      const checked = request.verified.map((item) => item.result_event).filter((id) => id !== null);
      return checked.length > 0 || ["answered", "withdrawn"].includes(request.state) ? [...checked, request.result_event] : [];
    });
    return [...new Set(taken)].map((id) => results.get(id)).sort((a, b) => byTime(a.event, b.event));
  };
  const taken = takenIn(requestStates);
  const plans = planComments(snapshot);
  const texts = (decisions) => decisions.map(({ event }) => ({ id: event.rest_id, body: event.body }));
  const versionWith = (decisions) => versionOf(snapshot.issue, plans, texts(decisions));
  // Later records may be missing, and so may plans and decisions.
  const version = snapshot.events_truncated ? null : versionWith(taken);
  const withoutBody = snapshot.events_truncated ? null : versionWithoutBody(snapshot.issue, plans, texts(taken));
  // The version at a record: the decisions that the records posted before
  // it, or up to and including it, had taken, with the title, the body, and
  // the plans there are now.
  const versionAt = (record, { including }) => {
    const posted = requests.filter((other) => (including ? byTime(other.event, record.event) <= 0 : byTime(other.event, record.event) < 0));
    return versionWith(takenIn(userRequestStates(posted, [])));
  };
  // A decision that was taken is part of the version from then on, so
  // recording it changes the version, and so does a result that replaces
  // one. The record that a request was last answered with (its result, or
  // the request itself while it waits) is for the current version when it
  // was given for the version just before it, and nothing after it changed
  // the version: the version with it is still the current one. A change of
  // the title, the body, or the plans after it shows in the version before
  // it, which is computed with the ones there are now.
  const userRequests = requestStates.map((request) => {
    let current = false;
    if (version !== null) {
      const last = results.get(request.result_event ?? request.request_event);
      current = last.data.head_sha === versionAt(last, { including: false }) && versionAt(last, { including: true }) === version;
    }
    return { ...request, for_current_version: current };
  });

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
  if (userRequests.some((request) => request.blocking && WAITING.includes(request.state))) {
    stops.push("user_request_waiting");
  }
  if (userRequests.some((request) => request.blocking && request.state === "declined")) {
    stops.push("user_request_declined");
  }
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
