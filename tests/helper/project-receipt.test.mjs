import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { readPullRequest } from "../../skills/dev-cycle/scripts/lib/read.mjs";
import { removeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { finalReport, followup } from "./fixtures.mjs";
import { clean, linked } from "./linked-lab.mjs";
import { lab, REPOSITORY, WORKFLOW } from "./review-lab.mjs";

async function useLegacyReceipt(through, home, code, checked) {
  // Keep the very same GitHub history and code approval. Reproduce the
  // receipt format of the last version without the project history check.
  const { snapshot, conditions } = await readPullRequest(through, { owner: "example", repo: "project", number: 7 }, { home });
  const event = snapshot.events.find((item) => item.id === checked.comment.id);
  const key = (kind) => createHash("sha256").update(JSON.stringify([REPOSITORY, 7, kind, code.comment.id, conditions.terms,
    event.id, event.author, event.created_at, event.body.replace(/\r\n?/g, "\n").trimEnd()])).digest("hex");
  const proof = (kind) => join(home, "logs", "verified", key(kind));
  await rename(proof("project-history-v1"), proof("consistency"));
}

test("a pre-history consistency receipt cannot authorize a linked final report after unregistering", async () => {
  await lab(async (context) => {
    const { home, world } = context;
    const { read, request, run, through } = await linked(context);
    await context.answers();
    const code = await run(await request());
    clean(world);
    await context.answers("approved", {}, "consistency-review");
    const checked = await run(await request("consistency"), "consistency");
    assert.equal(checked.result, "posted");
    const report = world.comment(finalReport((await read()).final_reports.basis));
    assert.deepEqual((await read()).final_reports.current, [`issue_comment:${report.id}`]);

    await useLegacyReceipt(through, home, code, checked);
    await removeProjectChat(REPOSITORY, { home });

    const after = await read();
    assert.equal(after.next, "consistency");
    assert.deepEqual(after.review.unverified_answers, []);
    assert.equal(after.consistency.valid, false);
    assert.equal(after.ready_if_consistency_is_skipped, false);
    assert.deepEqual(after.final_reports.current, []);
    assert.deepEqual(after.consistency.unverified_answers, [checked.comment.id]);
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    assert.equal((await read()).next, "final_confirmation");
  });
});

test("revoking a later legacy checker cannot hide an earlier unsupported resolution", async () => {
  await lab(async (context) => {
    const { home, world } = context;
    const { read, request, run, through, reviewer } = await linked(context);
    await context.answers();
    const code = await run(await request());
    clean(world);

    const check = async (decision, finding_statuses) => {
      await context.answers(decision, { finding_statuses }, "consistency-review");
      const checked = await run(await request("consistency"), "consistency");
      assert.equal(checked.result, "posted", checked.reason);
      return checked;
    };
    const first = await check("changes_requested", "F1=open");
    world.comment(followup("not_applied", "F1=not_applied", { workflow_id: WORKFLOW, reviewed_head_sha: world.head, result_head_sha: world.head }));
    const resolved = await check("approved", "F1=resolved");
    world.poster = "reviewer";
    const later = await check("approved", "none");
    for (const old of [first, resolved, later]) await useLegacyReceipt(through, home, code, old);

    const expected = [{ workflow_id: WORKFLOW, event: first.comment.id, id: "F1" }];
    assert.deepEqual((await read()).request.consistency.carried, expected);
    reviewer.push = false;
    world.poster = "maintainer";
    const after = await read();
    assert.equal(after.next, "consistency");
    assert.deepEqual(after.request.consistency.carried, expected);
    assert.equal(after.ready_if_consistency_is_skipped, false);

    const posts = context.gh.posted.length;
    const omitted = await run(await request("consistency"), "consistency");
    assert.deepEqual([omitted.result, omitted.reason, context.gh.posted.length], ["stale", "carried_findings_changed", posts]);
    const { review_basis, responds_to, outside_decision, consistency: { workflow_id, previous_review } } = after.request;
    const file = await context.request("consistency", { review_basis, responds_to, outside_decision, workflow_id, previous_review,
      carried_findings: `F1=${first.comment.id}/F1` });
    await context.answers("approved", { finding_statuses: "F1=resolved" }, "consistency-review");
    assert.equal((await run(file, "consistency")).result, "posted");
    assert.equal((await read()).next, "final_confirmation");
  });
});

test("a legacy check cannot vanish into a skipped check after permission loss", async () => {
  await lab(async (context) => {
    const { home, world } = context;
    const { read, request, run, through, reviewer } = await linked(context);
    await context.answers();
    const code = await run(await request());
    clean(world);
    const report = world.comment(finalReport((await read()).final_reports.basis));
    assert.deepEqual((await read()).final_reports.current, [`issue_comment:${report.id}`]);

    world.poster = "reviewer";
    await context.answers("changes_requested", { finding_statuses: "F1=open" }, "consistency-review");
    const checked = await run(await request("consistency"), "consistency");
    assert.equal(checked.result, "posted");
    await useLegacyReceipt(through, home, code, checked);
    reviewer.push = false;
    const after = await read();
    assert.equal(after.next, "consistency");
    assert.deepEqual(after.consistency.unverified_answers, [checked.comment.id]);
    assert.equal(after.ready_if_consistency_is_skipped, false);
    assert.deepEqual(after.final_reports.current, []);
    assert.deepEqual(after.final_reports.outdated, [`issue_comment:${report.id}`]);
  });
});
