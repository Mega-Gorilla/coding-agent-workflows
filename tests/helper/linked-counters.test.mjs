import assert from "node:assert/strict";
import { test } from "node:test";
import { computeStatus, updateReviewCounters } from "../../skills/dev-cycle/scripts/lib/status.mjs";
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

for (const kind of ["code", "consistency"]) {
  test(`an unconfirmed ${kind} approval cannot reset the change or dispute count`, async () => {
    await lab(async (context) => {
      const { comment, read, request, run } = await linked(context);
      if (kind === "consistency") {
        await context.answers();
        assert.equal((await run(await request())).result, "posted");
        clean(context.world);
      }
      const type = kind === "code" ? "review" : "consistency-review";
      const counts = async () => {
        const status = await read();
        const side = kind === "code" ? status.review : status.consistency;
        const finding = side.findings.find(({ id }) => id === "F1");
        return [side.changes_requested_in_a_row, finding.unchanged_dispute_rounds, finding.status];
      };
      const { head } = context.world;
      const reply = followup("not_applied", "F1=not_applied", { workflow_id: WORKFLOW, reviewed_head_sha: head, result_head_sha: head });
      await context.answers("changes_requested", { finding_statuses: "F1=open" }, type);
      for (let i = 0; i < 3; i++) {
        if (i) context.world.comment(reply);
        assert.equal((await run(await request(kind), kind)).result, "posted");
      }
      assert.deepEqual(await counts(), [3, 2, "open"]);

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
