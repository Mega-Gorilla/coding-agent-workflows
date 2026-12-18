import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { readPullRequest } from "../../skills/dev-cycle/scripts/lib/read.mjs";
import { removeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { finalReport } from "./fixtures.mjs";
import { clean, linked } from "./linked-lab.mjs";
import { lab, REPOSITORY } from "./review-lab.mjs";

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
