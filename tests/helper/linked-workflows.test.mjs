import assert from "node:assert/strict";
import { test } from "node:test";
import { consistency, followup, review, WF2 } from "./fixtures.mjs";
import { clean, linked } from "./linked-lab.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

test("a check must name both F1 findings when the latest check belongs to another workflow", async () => {
  await lab(async (context) => {
    const { read, request, run, starts } = await linked(context);
    const { world } = context;
    const { head, base } = world;
    await context.answers();
    assert.equal((await run(await request())).result, "posted");
    clean(world);
    await context.answers("changes_requested", { finding_statuses: "F1=open" }, "consistency-review");
    const first = await run(await request("consistency"), "consistency");
    assert.equal(first.result, "posted");
    const reply = (workflow_id) => world.comment(followup("not_applied", "F1=not_applied", { workflow_id, reviewed_head_sha: head, result_head_sha: head }));
    reply(WORKFLOW);

    // An older helper also called its finding F1. Its code approval then
    // disappears, so the next check is back in the original workflow.
    const approval = world.comment(review("approved", "none", { workflow_id: WF2, head_sha: head }, { mergeBase: base }));
    const second = world.comment(consistency("changes_requested", { workflow_id: WF2, head_sha: head, base_sha: base, finding_statuses: "F1=open" }));
    reply(WF2);
    world.comments = world.comments.filter((item) => item !== approval);

    const seen = await read();
    const { review_basis, responds_to, outside_decision, consistency: check } = seen.request;
    const a = first.comment.id;
    const b = `issue_comment:${second.id}`;
    assert.deepEqual([seen.consistency.record.workflow_id, check.workflow_id, check.previous_review], [WF2, WORKFLOW, b]);
    assert.ok(seen.consistency.unverified_answers.includes(b));
    assert.deepEqual([...check.carried].sort((x, y) => x.event.localeCompare(y.event)), [
      { workflow_id: WORKFLOW, event: a, id: "F1" },
      { workflow_id: WF2, event: b, id: "F1" },
    ]);
    const file = (carried_findings) => context.request("consistency", {
      review_basis, responds_to, outside_decision, workflow_id: check.workflow_id, previous_review: check.previous_review, carried_findings,
    });
    const before = await starts();
    const incomplete = await run(await file(`F2=${b}/F1`), "consistency");
    assert.deepEqual([incomplete.result, incomplete.reason, await starts()], ["stale", "carried_findings_changed", before]);

    const both = await file(`F1=${a}/F1,F2=${b}/F1`);
    for (const [resolved, missing] of [["F1", "F2"], ["F2", "F1"]]) {
      await context.answers("approved", { finding_statuses: `${resolved}=resolved` }, "consistency-review");
      const refused = await run(both, "consistency");
      assert.deepEqual([refused.result, refused.reason, refused.detail], ["invalid_output", "open_finding_not_named", `open findings not named: ${missing}`]);
      assert.deepEqual((await read()).request.consistency.carried, check.carried);
    }
    assert.equal(context.gh.posted.length, 2);
    await context.answers("approved", { finding_statuses: "F1=resolved,F2=resolved" }, "consistency-review");
    assert.equal((await run(both, "consistency")).result, "posted");
    const done = await read();
    assert.deepEqual([done.next, done.request.consistency.carried], ["final_confirmation", []]);
  });
});
