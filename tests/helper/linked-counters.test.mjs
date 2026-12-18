import assert from "node:assert/strict";
import { test } from "node:test";
import { computeStatus, updateReviewCounters } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { followup, HEAD, review, snapshot, WF2 } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

test("a historical resolution in a request for changes ends the dispute only when verified", () => {
  const open = review("changes_requested", "F1=open");
  const reply = followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD });
  const partial = review("changes_requested", "F1=resolved,F2=open");
  const data = snapshot([open, reply, open, partial, review("changes_requested", "F1=open,F2=open")]);
  const counts = (verified) => {
    const status = computeStatus(data);
    updateReviewCounters(data, status, new Set(verified));
    return [status.review.changes_requested_in_a_row, ...status.review.findings.map((item) => item.unchanged_dispute_rounds)];
  };
  assert.deepEqual(counts([]), [4, 1, 0]);
  assert.deepEqual(counts(["issue_comment:103"]), [4, 0, 0]);
});

test("an old receipt for a decision that no longer matches its request cannot end either count", () => {
  const open = review("changes_requested", "F1=open");
  const reply = followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD });
  const outdated = (body, digit) => `${body}\n${requestIdLine(digit.repeat(32))}\n`;
  const resolution = outdated(review("changes_requested", "F1=resolved,F2=open"), "0");
  const approval = outdated(review("approved", "F1=resolved,F2=resolved"), "1");
  const data = snapshot([open, reply, open, resolution, approval, open]);
  const status = computeStatus(data);
  updateReviewCounters(data, status, new Set(["issue_comment:103", "issue_comment:104"]));
  assert.deepEqual([status.review.changes_requested_in_a_row, status.review.findings[0].unchanged_dispute_rounds], [4, 1]);
});

for (const kind of ["code", "consistency"]) {
  async function disputed(context) {
    const pr = await linked(context);
    if (kind === "consistency") {
      await context.answers();
      assert.equal((await pr.run(await pr.request())).result, "posted");
      clean(context.world);
    }
    const type = kind === "code" ? "review" : "consistency-review";
    const counts = async () => {
      const status = await pr.read();
      const side = kind === "code" ? status.review : status.consistency;
      const finding = side.findings.find(({ id }) => id === "F1");
      return [side.changes_requested_in_a_row, finding.unchanged_dispute_rounds, finding.status];
    };
    const { head } = context.world;
    const reply = followup("not_applied", "F1=not_applied", { workflow_id: WORKFLOW, reviewed_head_sha: head, result_head_sha: head });
    const question = context.world.comment("この場合も確認してください。");
    await context.answers("changes_requested", { finding_statuses: "F1=open" }, type);
    const first = await pr.run(await pr.request(kind), kind);
    assert.equal(first.result, "posted");
    for (let i = 0; i < 2; i++) {
      context.world.comment(reply);
      assert.equal((await pr.run(await pr.request(kind), kind)).result, "posted");
    }
    assert.deepEqual(await counts(), [3, 2, "open"]);
    return { ...pr, type, counts, question, first };
  }

  test(`editing the comment the first ${kind} review answered preserves both counts`, async () => {
    await lab(async (context) => {
      const { counts, question, first, read } = await disputed(context);
      question.body = "別の場合も確認してください。";
      context.world.edited.add(question.node_id);
      const seen = await read();
      assert.ok(seen.diagnostics.some((entry) => entry.event === first.comment.id && entry.problem === "outdated_request"));
      assert.deepEqual(await counts(), [3, 2, "open"]);
    });
  });

  test(`an unconfirmed ${kind} approval cannot reset the change or dispute count`, async () => {
    await lab(async (context) => {
      const { comment, read, request, run, type, counts } = await disputed(context);

      await context.answers("approved", { finding_statuses: "F1=resolved" }, type);
      context.world.beforePost = () => comment("追加の条件も確認してください。");
      stale(await run(await request(kind), kind), "after_post");
      context.world.beforePost = null;
      assert.deepEqual(await counts(), [3, 2, "open"]);

      // Only the approval that passes the post check resolves the dispute.
      const { review_basis, responds_to, outside_decision, [kind]: { workflow_id, previous_review, carried } } = (await read()).request;
      const carried_findings = carried.map(({ id, event }) => `${id}=${event}/${id}`).join(",");
      const file = await context.request(kind, { review_basis, responds_to, outside_decision, workflow_id, previous_review, carried_findings });
      await context.answers("approved", { workflow_id: kind === "code" ? WF2 : WORKFLOW, finding_statuses: "F1=resolved" }, type);
      assert.equal((await run(file, kind)).result, "posted");
      assert.deepEqual(await counts(), [0, 0, "resolved"]);
    });
  });
}
