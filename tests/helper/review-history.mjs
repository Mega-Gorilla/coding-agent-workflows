// Simulate the delivery and read-back of helper comments without running Git,
// GitHub or a model. Deleting a comment must not renumber later events.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLinkedIssues, noteAttempt, noteVerified } from "../../skills/dev-cycle/scripts/lib/basis.mjs";
import { beginDelivery, checkDeliveries } from "../../skills/dev-cycle/scripts/lib/delivery.mjs";
import { requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { computeIssueStatus, computeStatus, parsePosts, readRecords, replyEvents } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { marker, snapshot } from "./fixtures.mjs";

export async function history(t, linked = false) {
  const home = await mkdtemp(join(tmpdir(), "review-history-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const permissions = { ...snapshot().permissions, reviewer: true };
  const comments = [];
  let count = 0;
  function add(body, author = "maintainer") {
    const event = snapshot([...Array(count++).fill(""), { body, author }]).events.at(-1);
    comments.push(event);
    return event;
  }
  async function read(dir) {
    const data = snapshot(comments, { permissions });
    if (linked) data.pr.body = marker("issue-link", { issue: 45, scope: "partial" });
    const posts = parsePosts(data);
    await checkDeliveries(dir, data, posts);
    readRecords(data, posts);
    const input = { snapshot: data, status: computeStatus(data) };
    await checkLinkedIssues(input, (number) => {
      const issue = { ...snapshot(), number, issue: { title: "Conditions", body: "Scope", state: "open" }, mentions: [] };
      return { snapshot: issue, status: computeIssueStatus(issue) };
    }, dir);
    return input;
  }
  async function post(kind, answer, { author, dir = home, stage = "read_back", resume = false } = {}) {
    const input = await read(dir);
    const { target, request: fields } = input.status;
    const { repository, number, head_sha, base_sha, merge_base_sha } = target;
    assert.ok(fields[kind]);
    const request = { repository, number, head_sha, kind, ...fields, ...fields[kind],
      ...(kind === "code" ? { merge_base_sha } : { base_sha }) };
    if (resume) request.workflow_id = fields.code.resumable_workflow_id;
    const id = requestId(request);
    const footer = (request.review_basis ? "\n<!-- coding-agent-review-basis:v1 " + request.review_basis + " -->" : "") + "\n" + requestIdLine(id);
    const body = answer + footer;
    // Include the sources of carried findings, but keep the older
    // single-reply receipt for the direct review to exercise that format.
    const replies = replyEvents(input.snapshot, request.carried);
    const receipt = await beginDelivery(dir, { ...input, request, id, body, replies, now: () => new Date() });
    assert.ok(receipt.info.saved);
    if (request.review_basis) assert.ok(await noteAttempt(dir, input.snapshot, kind, body));
    const event = add(body, author);
    if (stage !== "attempted") await receipt.acknowledged(event.id);
    if (stage === "read_back") {
      const back = await read(dir);
      await receipt.readBack(event);
      if (request.review_basis) assert.ok(await noteVerified(dir, back, event, kind, request.review_basis));
    }
    assert.ok(receipt.info.saved);
    return { event, footer, id };
  }
  return { home, comments, add, post, permissions, read: async (dir = home) => (await read(dir)).status };
}
