// The request file given to `review`, and the request identifier.
//
// A request file starts with a header that says what the request was written
// against. The helper compares it with what GitHub says now, and starts Codex
// only when they agree. The rest of the file is the request text, which the
// helper passes on unchanged.
//
// The request identifier is computed from the header and the target. The same
// request always gives the same identifier, and every value in it can be read
// again from GitHub, so nothing has to be remembered locally to recognize a
// request that was already answered.

import { createHash } from "node:crypto";
import { UsageError } from "./target.mjs";

// The kinds of request, and the record that the answer to each must carry.
// `plan` (the pre-review of an issue) is reserved for a later stage.
export const KINDS = {
  code: { record: "review" },
  consistency: { record: "consistency-review" },
};
export const RESERVED_KINDS = ["plan"];

const SHA = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT = /^(?:none|(?:issue_comment|pull_review|review_comment):[1-9][0-9]*)$/;
const HEADER = /^<!-- coding-agent-request:v1[ \t]*\n([\s\S]*?)\n-->[ \t]*(?:\n|$)/;
const CARRIED = /^(F[1-9][0-9]*)=((?:issue_comment|pull_review|review_comment):[1-9][0-9]*)\/(F[1-9][0-9]*)$/;

// The findings a request carries from records of other workflows, or that a
// later approval passed over: "none", or a list such as
// "F7=issue_comment:123/F2", which gives the finding F2 of that post the ID F7
// in this request. Returns [{ id, event, from }], or null when the value is
// not such a list, or names an ID or a finding twice.
function carriedFindings(value) {
  if (value === "none") {
    return [];
  }
  const found = value.split(",").map((part) => CARRIED.exec(part));
  if (found.some((match) => !match)) {
    return null;
  }
  const list = found.map(([, id, event, from]) => ({ id, event, from }));
  const distinct = (key) => new Set(list.map(key)).size === list.length;
  return distinct((item) => item.id) && distinct((item) => `${item.event}/${item.from}`) ? list : null;
}

const BASIS = /^[a-f0-9]{64}$/;
const FIELDS = {
  resume_from: (value) => (BASIS.test(value) ? null : "must be the 64-character digest of the original stop"),
  review_basis: (value) => (BASIS.test(value) ? null : "must be a 64-character lowercase SHA-256 digest"),
  kind: (value) => (value in KINDS ? null : `must be one of ${Object.keys(KINDS).join(", ")}`),
  head_sha: (value) => (SHA.test(value) ? null : "must be a complete 40-character lowercase SHA"),
  base_sha: (value) => (SHA.test(value) ? null : "must be a complete 40-character lowercase SHA"),
  merge_base_sha: (value) => (SHA.test(value) ? null : "must be a complete 40-character lowercase SHA"),
  previous_review: (value) => (EVENT.test(value) ? null : "must be none or a typed REST event id"),
  workflow_id: (value) => (value === "new" || UUID.test(value) ? null : "must be a lowercase UUID or new"),
  responds_to: (value) => (EVENT.test(value) ? null : "must be none or a typed REST event id"),
  outside_decision: (value) => (EVENT.test(value) ? null : "must be none or a typed REST event id"),
  carried_findings: (value) => (carriedFindings(value) ? null : "must be none or a list such as F7=issue_comment:123/F2, naming each ID and each finding once"),
};

// Which fields each kind has. A code review depends on the merge base as
// well, where the whole diff of the pull request starts: when the base branch
// changes, the same head can have another diff. A consistency check depends
// on the tip of the base branch, and always continues the workflow that was
// approved. Both name the newest review of their kind before them, so that a
// review asked for again after the base branch went back is not taken for the
// one answered then: another review came in between.
const REQUIRED = {
  code: ["kind", "head_sha", "merge_base_sha", "previous_review", "workflow_id", "responds_to", "outside_decision"],
  consistency: ["kind", "head_sha", "base_sha", "previous_review", "workflow_id", "responds_to", "outside_decision"],
};
// Fields a request may leave out. Without `carried_findings`, it carries none.
const OPTIONAL = ["carried_findings", "review_basis", "resume_from"];

// A file saved by a Windows editor may start with a byte order mark.
export const withoutByteOrderMark = (text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

// A header of another form is often one that an older text of the Skill asks
// for, in a session that read it before an update.
const READ_AGAIN = "if the Skill was updated after you read it, read SKILL.md and references/request.md again";

// Reads the header of a request file. Returns its fields, with base_sha null
// for a code review, and merge_base_sha null for a consistency check. Throws a UsageError that names what is wrong; the
// request text is not returned, because the whole file is what Codex is
// given.
export function parseRequest(text) {
  const normalized = withoutByteOrderMark(String(text ?? "")).replace(/\r\n?/g, "\n");
  const match = HEADER.exec(normalized.replace(/^\s*\n/, ""));
  if (!match) {
    throw new UsageError(`the request file must start with a coding-agent-request:v1 header; ${READ_AGAIN}`);
  }
  const data = {};
  const problems = [];
  for (const line of match[1].split("\n")) {
    const field = /^([a-z_]+): (.*)$/.exec(line);
    if (!field) {
      problems.push(`line is not "key: value": ${JSON.stringify(line.slice(0, 40))}`);
    } else if (!(field[1] in FIELDS)) {
      problems.push(`unknown field ${field[1]}`);
    } else if (field[1] in data) {
      problems.push(`repeats field ${field[1]}`);
    } else {
      data[field[1]] = field[2];
      const problem = FIELDS[field[1]](field[2]);
      if (problem) {
        problems.push(`${field[1]} ${problem}`);
      }
    }
  }
  const required = REQUIRED[data.kind] ?? REQUIRED.code;
  for (const name of required) {
    if (!(name in data)) {
      problems.push(`missing field ${name}`);
    }
  }
  for (const name of Object.keys(data)) {
    if (!required.includes(name) && !OPTIONAL.includes(name)) {
      problems.push(`${name} does not belong in a ${data.kind} request`);
    }
  }
  if (problems.length === 0 && data.kind === "consistency" && data.workflow_id === "new") {
    problems.push("a consistency check continues an approved workflow and cannot start a new one");
  }
  if (problems.length > 0) {
    throw new UsageError(`invalid request header: ${problems.join("; ")}; ${READ_AGAIN}`);
  }
  const rest = normalized.replace(/^\s*\n/, "").slice(match[0].length);
  if (rest.trim() === "") {
    throw new UsageError("the request file has a header but no request text");
  }
  return {
    kind: data.kind,
    head_sha: data.head_sha,
    base_sha: data.base_sha ?? null,
    merge_base_sha: data.merge_base_sha ?? null,
    previous_review: data.previous_review ?? null,
    workflow_id: data.workflow_id,
    responds_to: data.responds_to,
    outside_decision: data.outside_decision,
    ...(data.resume_from ? { resume_from: data.resume_from } : {}),
    ...(data.review_basis ? { review_basis: data.review_basis } : {}),
    carried: carriedFindings(data.carried_findings ?? "none"),
  };
}

// The identifier of one request: 32 lowercase hexadecimal characters. Without
// `outside_decision` it is the identifier of a request made before that was
// part of one, and without `previous_review` (and for a code review
// `merge_base_sha`) that of a request made before those were. Answers to such
// requests are still on GitHub. With the merge base, a review that the same
// head needs again after the base branch changed is another request than the
// one answered before. With the newest review of the same kind before it, so
// is one needed after the base branch went back: the review about the other
// base came in between.
export function requestId({ repository, number, kind, head_sha: head, base_sha: base, merge_base_sha: mergeBase = null, previous_review: previousReview = null, workflow_id: workflow, responds_to: respondsTo, outside_decision: outside, review_basis: basis, resume_from: stop }) {
  const parts = [kind, `${repository.toLowerCase()}#${number}`, workflow, head, base ?? "-", respondsTo];
  const third = mergeBase !== null || previousReview !== null;
  // Keep the final v1 ID line. Old readers cannot place a v4/v5 ID and
  // therefore cannot promote its answer, including a race during POST.
  parts.unshift(`coding-agent-request:${stop ? "v5" : basis ? "v4" : third ? "v3" : outside === undefined ? "v1" : "v2"}`);
  if (stop) parts.push(stop);
  if (basis) parts.push(basis);
  if (outside !== undefined) {
    parts.push(outside);
  }
  if (third) {
    if (kind === "code") {
      parts.push(mergeBase);
    }
    parts.push(previousReview ?? "none");
  }
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 32);
}

// The line the helper adds below the answer it posts. It is one line on
// purpose: the multi-line records of the protocol are not affected by it, and
// a comment still holds exactly one record.
export const requestIdLine = (id) => `<!-- coding-agent-request-id:v1 ${id} -->`;

const ID_LINE = /^<!-- coding-agent-request-id:v1 ([0-9a-f]{32}) -->$/;
const ANY_ID_LINE = /<!--\s*coding-agent-(?:request-id|review-basis)\b/i;

// Only an unquoted line at the left margin can be a footer. An edit can
// append text to the ID or leave only a fragment. Neither can approve a
// review. Conflicting IDs cannot establish a known retransmission either.
export function requestFooter(body, plain, edited) {
  const lines = plain.split("\n");
  let end = body.trimEnd().split("\n").length - 1;
  if (edited) {
    const ids = lines.map((line) => ID_LINE.exec(line.trimEnd())?.[1]);
    end = new Set(ids.filter(Boolean)).size === 1 ? ids.findIndex(Boolean) : -1;
    if (end >= 0) body = body.split("\n").slice(0, end + 1).join("\n");
  }
  const id = ID_LINE.exec(lines[end]?.trimEnd() ?? "")?.[1] ?? null;
  const basis = id && (/^<!-- coding-agent-review-basis:v1 ([a-f0-9]{64}) -->$/.exec(lines[end - 1])?.[1] ?? null);
  const mapping = id && /^<!-- coding-agent-reviewed-findings:v1 (.+) -->$/.exec(lines[end - (basis ? 2 : 1)]);
  const fragment = /^<!--[ \t]*coding-agent-(?:request-id|review-basis)\b/im.test(plain);
  return { id, basis, body, fragment, carried: mapping && carriedFindings(mapping[1]) || [] };
}

// Keep the checked mapping even without a linked Issue. The ID assigned
// in another workflow does not identify the original finding on its own.
export function carriedLine(request) {
  if (!request.carried.length) return "";
  const fields = request.carried.map(({ id, event, from }) => `${id}=${event}/${from}`);
  return `<!-- coding-agent-reviewed-findings:v1 ${fields.join(",")} -->\n`;
}

// The request identifier of a posted comment: the one on its last line, or
// null. Only the last line counts, because that is where the helper puts it.
export function postedRequestId(body) {
  const lines = String(body ?? "").replace(/\r\n?/g, "\n").trimEnd().split("\n");
  return ID_LINE.exec(lines.at(-1) ?? "")?.[1] ?? null;
}

// Whether a text mentions a request identifier line anywhere. An answer from
// Codex must not: the line is added by the helper alone.
export const mentionsRequestId = (text) => ANY_ID_LINE.test(String(text ?? ""));
