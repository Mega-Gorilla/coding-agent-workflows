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
export function carriedFindings(value) {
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

const FIELDS = {
  kind: (value) => (value in KINDS ? null : `must be one of ${Object.keys(KINDS).join(", ")}`),
  head_sha: (value) => (SHA.test(value) ? null : "must be a complete 40-character lowercase SHA"),
  base_sha: (value) => (SHA.test(value) ? null : "must be a complete 40-character lowercase SHA"),
  workflow_id: (value) => (value === "new" || UUID.test(value) ? null : "must be a lowercase UUID or new"),
  responds_to: (value) => (EVENT.test(value) ? null : "must be none or a typed REST event id"),
  outside_decision: (value) => (EVENT.test(value) ? null : "must be none or a typed REST event id"),
  carried_findings: (value) => (carriedFindings(value) ? null : "must be none or a list such as F7=issue_comment:123/F2, naming each ID and each finding once"),
};

// Which fields each kind has. A consistency check depends on the tip of the
// base branch as well, and always continues the workflow that was approved.
const REQUIRED = {
  code: ["kind", "head_sha", "workflow_id", "responds_to", "outside_decision"],
  consistency: ["kind", "head_sha", "base_sha", "workflow_id", "responds_to", "outside_decision"],
};
// Fields a request may leave out. Without `carried_findings`, it carries none.
const OPTIONAL = ["carried_findings"];

// A file saved by a Windows editor may start with a byte order mark.
export const withoutByteOrderMark = (text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

// Reads the header of a request file. Returns its fields, with base_sha null
// for a code review. Throws a UsageError that names what is wrong; the
// request text is not returned, because the whole file is what Codex is
// given.
export function parseRequest(text) {
  const normalized = withoutByteOrderMark(String(text ?? "")).replace(/\r\n?/g, "\n");
  const match = HEADER.exec(normalized.replace(/^\s*\n/, ""));
  if (!match) {
    throw new UsageError("the request file must start with a coding-agent-request:v1 header");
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
    throw new UsageError(`invalid request header: ${problems.join("; ")}`);
  }
  const rest = normalized.replace(/^\s*\n/, "").slice(match[0].length);
  if (rest.trim() === "") {
    throw new UsageError("the request file has a header but no request text");
  }
  return {
    kind: data.kind,
    head_sha: data.head_sha,
    base_sha: data.base_sha ?? null,
    workflow_id: data.workflow_id,
    responds_to: data.responds_to,
    outside_decision: data.outside_decision,
    carried: carriedFindings(data.carried_findings ?? "none"),
  };
}

// The identifier of one request: 32 lowercase hexadecimal characters. Without
// `outside_decision` it is the identifier of a request made before that was
// part of one. Answers to such requests are still on GitHub.
export function requestId({ repository, number, kind, head_sha: head, base_sha: base, workflow_id: workflow, responds_to: respondsTo, outside_decision: outside }) {
  const parts = [kind, `${repository.toLowerCase()}#${number}`, workflow, head, base ?? "-", respondsTo];
  parts.unshift(`coding-agent-request:${outside === undefined ? "v1" : "v2"}`);
  if (outside !== undefined) {
    parts.push(outside);
  }
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 32);
}

// The line the helper adds below the answer it posts. It is one line on
// purpose: the multi-line records of the protocol are not affected by it, and
// a comment still holds exactly one record.
export const requestIdLine = (id) => `<!-- coding-agent-request-id:v1 ${id} -->`;

const ID_LINE = /^<!-- coding-agent-request-id:v1 ([0-9a-f]{32}) -->$/;
const ANY_ID_LINE = /<!--\s*coding-agent-request-id\b/i;

// The request identifier of a posted comment: the one on its last line, or
// null. Only the last line counts, because that is where the helper puts it.
export function postedRequestId(body) {
  const lines = String(body ?? "").replace(/\r\n?/g, "\n").trimEnd().split("\n");
  return ID_LINE.exec(lines.at(-1) ?? "")?.[1] ?? null;
}

// Whether a text mentions a request identifier line anywhere. An answer from
// Codex must not: the line is added by the helper alone.
export const mentionsRequestId = (text) => ANY_ID_LINE.test(String(text ?? ""));
