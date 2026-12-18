import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRequest, finalReport, userRequest, WF2 } from "./fixtures.mjs";
import { clean, linked } from "./linked-lab.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

async function checked(context, decision) {
  const pr = await linked(context);
  await context.answers();
  assert.equal((await pr.run(await pr.request())).result, "posted");
  clean(context.world);
  await context.answers(decision, {}, "consistency-review");
  assert.equal((await pr.run(await pr.request("consistency"), "consistency")).result, "posted");
  return pr;
}

test("a dedicated session can act on an answered consistency decision without asking the user again", async () => {
  await lab(async (context) => {
    const { read, request, run } = await checked(context, "needs_user_decision");
    const decision = (state) => userRequest(state, { workflow_id: WORKFLOW, head_sha: context.world.head });
    assert.equal((await read()).next, "user");
    context.world.comment(decision("waiting"));
    assert.equal((await read()).next, "user");
    context.world.comment(decision("answered"));
    const answered = await read();
    assert.equal(answered.user_requests.at(-1).state, "answered");
    assert.equal(answered.next, "review");
    assert.equal(answered.request.consistency, null);
    await context.answers("approved", { workflow_id: WF2 });
    assert.equal((await run(await request())).result, "posted");
    assert.equal((await read()).next, "consistency");
    await context.answers("approved", { workflow_id: WF2 }, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    assert.equal((await read()).next, "final_confirmation");
  });
});

for (const where of ["pr", "issue"]) {
  test(`a pending optional verification on the ${where} changes the discussion, not the two confirmed approvals`, async () => {
    await lab(async (context) => {
      const { read, comment } = await checked(context, "approved");
      const before = await read();
      const report = context.world.comment(finalReport(before.final_reports.basis));
      const fields = where === "pr" ? { workflow_id: WORKFLOW, head_sha: context.world.head }
        : { workflow_id: "none", head_sha: (await read(45)).target.issue_version };
      const optional = checkRequest("V1=not_checked", { ...fields, required: "no" });
      if (where === "pr") context.world.comment(optional);
      else comment(optional);
      const pending = await read();
      assert.equal((await read(where === "pr" ? 7 : 45)).user_requests.at(-1).blocking, false);
      assert.equal(pending.next, "final_confirmation");
      assert.equal(pending.consistency.valid, true);
      assert.deepEqual(pending.final_reports.current, [`issue_comment:${report.id}`]);
      assert.notEqual(pending.request.review_basis, before.request.review_basis);
      assert.equal(pending.request.discussion_changed, true);
    });
  });
}
