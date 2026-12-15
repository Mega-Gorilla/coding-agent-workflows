// Builders for synthetic GitHub records. Nothing here talks to GitHub.

export const HEAD = "a".repeat(40);
export const OLD = "b".repeat(40);
export const NEWER = "c".repeat(40);
export const BASE = "d".repeat(40);
export const BASE2 = "e".repeat(40);
// Where the whole diff of the pull request starts: the merge base of the
// head and the tip of the base branch.
export const MERGE_BASE = "f".repeat(40);
export const WF = "11111111-1111-4111-8111-111111111111";
export const WF2 = "22222222-2222-4222-8222-222222222222";
export const REQ = "33333333-3333-4333-8333-333333333333";

export function marker(type, fields, version = 1) {
  const lines = Object.entries(fields).map(([key, value]) => `${key}: ${value}`);
  return `<!-- coding-agent-${type}:v${version}\n${lines.join("\n")}\n-->`;
}

// A code review names the whole diff its decision is for, from the merge base
// to its head. `mergeBase: null` leaves the line out, as a review from before
// it was asked for.
export const review = (decision, findings = "none", extra = {}, { mergeBase = MERGE_BASE } = {}) => {
  const record = marker("review", { workflow_id: WF, origin_event_id: "none", decision, head_sha: HEAD, finding_statuses: findings, ...extra });
  return mergeBase === null ? record : `### 確認した範囲\n\n- PR 全体の差分: ${mergeBase}..${extra.head_sha ?? HEAD}\n\n${record}`;
};

export const followup = (status, findings = "none", extra = {}) =>
  marker("followup", {
    workflow_id: WF,
    origin_event_id: "none",
    status,
    reviewed_head_sha: OLD,
    result_head_sha: HEAD,
    finding_statuses: findings,
    ...extra,
  });

export const cleanup = (status, extra = {}) =>
  marker("cleanup", { status, before_head_sha: HEAD, after_head_sha: HEAD, cleanup_items: "none", ...extra });

export const consistency = (decision, extra = {}) =>
  marker("consistency-review", { workflow_id: WF, decision, head_sha: HEAD, base_sha: BASE, finding_statuses: "none", ...extra });

export const userRequest = (state, extra = {}) =>
  marker("user-request", { workflow_id: WF, request_id: REQ, head_sha: HEAD, items: "none", required: "yes", state, ...extra });

// Version 2 of it: a request that names what to check, and every result.
// `checks` is a list such as "V1=passed,V2=not_checked".
export const checkRequest = (checks, extra = {}) =>
  marker("user-request", { workflow_id: WF, request_id: REQ, head_sha: HEAD, items: "none", required: "yes", answer_kind: "verification", checks, verified_sha: "none", state: "waiting", ...extra }, 2);

export const userResult = (answer_kind, extra = {}) =>
  marker("user-request", { workflow_id: WF, request_id: REQ, head_sha: HEAD, items: "none", required: "yes", answer_kind, checks: "none", verified_sha: "none", state: "answered", ...extra }, 2);

export const revisionRequest = (extra = {}) => marker("revision-request", { head_sha: HEAD, ...extra });

// The record of final confirmation material. By default it is written from
// the first three comments of a snapshot: a code review, a cleanup, and a
// consistency check, with no request of the user for changes.
export const finalReport = (extra = {}) =>
  marker("final-report", { head_sha: HEAD, base_sha: BASE, base_ref: "main", review_event: "issue_comment:100", consistency_event: "issue_comment:102", revision_event: "none", ...extra });

// A snapshot of an open pull request with code changes and no records.
// `comments` is a list of bodies or of { body, ...event overrides }, in order.
export function snapshot(comments = [], overrides = {}) {
  const events = comments.map((entry, index) => {
    const item = typeof entry === "string" ? { body: entry } : entry;
    return {
      id: `issue_comment:${100 + index}`,
      kind: "issue_comment",
      rest_id: 100 + index,
      node_id: `node${index}`,
      author: "maintainer",
      author_type: "User",
      created_at: `2026-01-01T00:${String(index).padStart(2, "0")}:00Z`,
      updated_at: `2026-01-01T00:${String(index).padStart(2, "0")}:00Z`,
      edited: false,
      ...item,
    };
  });
  return {
    repository: "example/project",
    number: 7,
    pr: {
      url: "https://github.com/example/project/pull/7",
      state: "open",
      draft: false,
      base_ref: "main",
      head_ref: "feature",
      head_sha: HEAD,
      is_cross_repository: false,
      author: "maintainer",
      author_type: "User",
    },
    base_sha: BASE,
    merge_base_sha: MERGE_BASE,
    files: { paths: ["src/app.js", "README.md"], complete: true },
    events,
    events_truncated: false,
    permissions: { maintainer: true, outsider: false, stranger: null, "helper[bot]": true },
    edit_source: "graphql",
    ...overrides,
  };
}
