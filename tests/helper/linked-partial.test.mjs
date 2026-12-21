import assert from "node:assert/strict";
import { readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { finalReport, followup, WF2 } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

async function partial(context, kind) {
  const { home, world } = context;
  const pr = await linked(context);
  const { read, request, run } = pr;
  if (kind === "consistency") {
    await context.answers();
    assert.equal((await run(await request())).result, "posted");
    clean(world);
  }
  const type = kind === "code" ? "review" : "consistency-review";
  const raise = async (id, finding_statuses) => {
    await context.answers("changes_requested", { finding_statuses }, type);
    const result = await run(await request(kind), kind);
    assert.equal(result.result, "posted");
    world.comment(followup("not_applied", `${id}=not_applied`, { workflow_id: WORKFLOW, reviewed_head_sha: world.head, result_head_sha: world.head }));
    return { event: result.comment.id, id, workflow_id: WORKFLOW };
  };
  const first = await raise("F1", "F1=open");
  const verified = join(home, "logs", "verified");
  const before = await readdir(verified);
  const issued = (await read()).request.review_basis;
  const second = await raise("F2", "F1=resolved,F2=open");
  const { review_basis, [kind]: fields } = (await read()).request;
  assert.deepEqual(fields.carried, []);
  // Lose only the second review's receipt. Keep the code approval,
  // the earlier finding and the records of all attempts intact.
  const receipts = [];
  for (const name of await readdir(verified)) {
    const path = join(verified, name);
    if (!before.includes(name) && await readFile(path, "utf8") === issued) receipts.push(path);
  }
  assert.equal(receipts.length, 1);
  return { ...pr, type, first, second, review_basis, receipt: receipts[0] };
}

test("another workflow must account for a lost resolution and may renumber it", async () => {
  await lab(async (context) => {
    const { read, request, run, first, receipt, review_basis } = await partial(context, "code");
    await context.answers("approved", { finding_statuses: "F2=resolved" });
    assert.equal((await run(await request())).result, "posted");
    // A new ID in another workflow is not proof of a handoff.
    await context.answers("approved", { workflow_id: WF2, finding_statuses: "F7=resolved" });
    assert.equal((await run(await request())).result, "posted");
    assert.deepEqual((await read()).request.code.carried, []);

    await rename(receipt, join(context.home, "lost-receipt"));
    const seen = await read();
    assert.equal(seen.next, "review");
    const { responds_to, outside_decision, code: { previous_review, carried } } = seen.request;
    assert.deepEqual(carried, [first]);
    const carried_findings = `F8=${first.event}/F1`;
    const file = await context.request("code", { previous_review, responds_to, outside_decision, review_basis, carried_findings });
    await context.answers("approved", { workflow_id: "33333333-3333-4333-8333-333333333333", finding_statuses: "F8=resolved" });
    assert.equal((await run(file)).result, "posted");
    assert.deepEqual((await read()).request.code.carried, []);
  });
});

for (const kind of ["code", "consistency"]) {
  for (const repeat of [false, true]) {
    test(`a ${kind} approval ${repeat ? "repeating" : "omitting"} F1 after a partial resolution loses proof`, async () => {
      await lab(async (context) => {
        const { home, world } = context;
        const { read, request, run, starts, type, first, second, receipt } = await partial(context, kind);
        await context.answers("approved", { finding_statuses: repeat ? "F1=resolved,F2=resolved" : "F2=resolved" }, type);
        const file = await request(kind);
        assert.equal((await run(file, kind)).result, "posted");
        if (kind === "code") {
          clean(world);
          await context.answers("approved", {}, "consistency-review");
          assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
        }
        const report = `issue_comment:${world.comment(finalReport((await read()).final_reports.basis)).id}`;
        const before = await read();
        assert.deepEqual([before.next, before.final_reports.current], ["final_confirmation", [report]]);

        const count = [await starts(), context.gh.posted.length];
        const lost = join(home, "lost-receipt");
        for (const loss of ["receipt", "edit"]) {
          if (loss === "receipt") {
            await rename(receipt, lost);
          } else {
            await rename(lost, receipt);
            const comment = world.comments.find((item) => `issue_comment:${item.id}` === second.event);
            comment.body = comment.body.replace("F1=resolved,", "");
            world.edited.add(comment.node_id);
          }
          const seen = await read();
          // A repeated resolution can cover a missing local receipt while
          // the intermediate review still shows that only F2 was open.
          // After an edit, this round's F2 reply cannot account for F1.
          const confirmed = repeat && loss === "receipt";
          assert.deepEqual(seen.request[kind].carried, confirmed ? [] : [first]);
          if (confirmed) {
            assert.deepEqual([seen.next, seen.final_reports.current], ["final_confirmation", [report]]);
            assert.equal((await run(file, kind)).result, "duplicate");
          } else {
            const side = kind === "code" ? seen.review : seen.consistency;
            if (repeat) assert.equal(side.findings.find(({ id }) => id === "F1")?.status, "open");
            assert.equal(seen.next, kind === "code" ? "review" : "consistency");
            assert.equal(seen.ready_if_consistency_is_skipped, false);
            assert.equal(seen.consistency.valid, false);
            assert.deepEqual([seen.final_reports.current, seen.final_reports.outdated], [[], [report]]);
            stale(await run(file, kind), "before_review");
          }
          assert.deepEqual([await starts(), context.gh.posted.length], count);
        }
      });
    });
  }

  test(`a ${kind} approval cannot omit a finding whose earlier resolution loses proof during POST`, async () => {
    await lab(async (context) => {
      const { home } = context;
      const { read, request, run, starts, through, type, first, second, review_basis, receipt } = await partial(context, kind);
      await context.answers("approved", { finding_statuses: "F2=resolved" }, type);
      const file = await request(kind);
      const lost = await run(file, kind, {
        through: async (args, options) => {
          const result = await through(args, options);
          if (args.includes("POST")) await rename(receipt, join(home, "lost-receipt"));
          return result;
        },
      });
      assert.deepEqual([lost.result, lost.reason, lost.stage], ["stale", "carried_findings_changed", "after_post"]);
      const seen = await read();
      assert.equal(seen.next, kind === "code" ? "review" : "consistency");
      assert.equal(seen.ready_if_consistency_is_skipped, false);
      assert.deepEqual(seen.request[kind].carried.toSorted((a, b) => a.id.localeCompare(b.id)), [first, second]);
      const count = await starts();
      const retry = await run(file, kind);
      assert.deepEqual([retry.result, retry.stage, await starts(), context.gh.posted.length], ["stale", "before_review", count, count]);

      const { responds_to, outside_decision, [kind]: { previous_review, workflow_id } } = seen.request;
      const carried_findings = `F1=${first.event}/F1,F2=${second.event}/F2`;
      const replacement = await context.request(kind, { workflow_id, previous_review, responds_to, outside_decision, review_basis, carried_findings });
      await context.answers("approved", { workflow_id: kind === "code" ? WF2 : WORKFLOW, finding_statuses: "F1=resolved,F2=resolved" }, type);
      assert.equal((await run(replacement, kind)).result, "posted");
      assert.deepEqual((await read()).request[kind].carried, []);
    });
  });
}
