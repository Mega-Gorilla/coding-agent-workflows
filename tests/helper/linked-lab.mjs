import assert from "node:assert/strict";
import { status } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { marker, userRequest, userResult } from "./fixtures.mjs";
import { REPOSITORY } from "./review-lab.mjs";

// Pull request #7 implements Issue #45. The next implementer reads GitHub
// without the first one's chat registration or other local notes.
export async function linked(context) {
  const comments = [];
  const reviewer = { push: true };
  const issue = { html_url: `https://github.com/${REPOSITORY}/issues/45`, title: "Issue", body: "目的", state: "open" };
  const source = { number: 7, state: "open", html_url: `https://github.com/${REPOSITORY}/pull/7`, pull_request: {}, repository: { full_name: REPOSITORY } };
  const link = (scope) => {
    source.body = `対象: #45\n\n${marker("issue-link", { issue: 45, scope })}`;
  };
  link("partial");
  const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  const through = async (args, options) => {
    switch (args.at(-1).split("?")[0]) {
      case `repos/${REPOSITORY}/pulls/7`:
        return ok({ ...JSON.parse((await context.gh(args, options)).stdout), node_id: "PR_7", body: source.body });
      case `repos/${REPOSITORY}/issues/45`:
        return ok(issue);
      case `repos/${REPOSITORY}/issues/45/comments`:
        return ok(comments);
      case `repos/${REPOSITORY}/issues/45/timeline`:
        return ok([{ event: "cross-referenced", source: { type: "issue", issue: source } }]);
      case `repos/${REPOSITORY}/collaborators/reviewer/permission`:
        return ok({ user: { permissions: reviewer } });
      default:
        return context.gh(args, options);
    }
  };
  const read = (number = 7, home = context.home) => status(through, { target: { number } }, { home, projectChat: () => ({ registered: false }), searchChoice: () => ({}) });
  const version = (await read(45)).target.issue_version;
  const comment = (body) => {
    const id = 400 + comments.length;
    const at = `2026-01-01T00:0${comments.length}:00Z`;
    comments.push({ id, node_id: `IC_${id}`, created_at: at, updated_at: at, user: { login: "maintainer", type: "User" }, body });
  };
  const fields = { workflow_id: "none", head_sha: version };
  const record = (state) => comment(state === "waiting" ? userRequest(state, fields) : userResult("decision", { ...fields, state }));
  const request = async (kind = "code") => {
    const { review_basis, resume_from, responds_to, outside_decision, [kind]: { workflow_id, previous_review } } = (await read()).request;
    assert.match(review_basis, /^[a-f0-9]{64}$/);
    return context.request(kind, { review_basis, workflow_id, previous_review, responds_to, outside_decision, ...(resume_from ? { resume_from } : {}) });
  };
  const run = (file, kind = "code", options = {}) => context.run(file, kind, { through, ...options });
  const starts = async () => (await context.calls()).filter((call) => call.args[0] === "exec").length;
  return { comment, comments, issue, link, read, record, request, reviewer, run, starts, through };
}

export function stale(result, stage) {
  assert.deepEqual([result.result, result.reason, result.stage], ["stale", "review_basis_changed", stage]);
}

export function clean(world) {
  world.comment(marker("cleanup", { status: "clean", before_head_sha: world.head, after_head_sha: world.head, cleanup_items: "none" }));
}
