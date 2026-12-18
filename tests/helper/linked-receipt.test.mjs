import assert from "node:assert/strict";
import { test } from "node:test";
import { finalReport, WF2 } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

// The report must start out current, with or without a consistency check.
async function reported(context, check) {
  const pr = await linked(context);
  await context.answers();
  assert.equal((await pr.run(await pr.request())).result, "posted");
  clean(context.world);
  if (check) {
    await context.answers("approved", {}, "consistency-review");
    assert.equal((await pr.run(await pr.request("consistency"), "consistency")).result, "posted");
  } else {
    assert.equal((await pr.read()).ready_if_consistency_is_skipped, true);
  }
  const { basis } = (await pr.read()).final_reports;
  const report = `issue_comment:${context.world.comment(finalReport(basis)).id}`;
  assert.deepEqual((await pr.read()).final_reports.current, [report]);
  return { ...pr, report };
}

test("losing the checker's push permission does not bring back a report that skipped the check", async () => {
  await lab(async (context) => {
    const { read, report, request, reviewer, run } = await reported(context, false);
    context.world.poster = "reviewer";
    await context.answers("changes_requested", { finding_statuses: "F1=open" }, "consistency-review");
    const file = await request("consistency");
    const check = await run(file, "consistency");
    assert.equal(check.result, "posted");
    const before = await read();
    assert.deepEqual([before.state_reasons, before.consistency.record.event, before.final_reports.current], [["consistency_findings"], check.comment.id, []]);

    reviewer.push = false;
    const after = await read();
    assert.deepEqual([after.next, after.ready_if_consistency_is_skipped, after.final_reports.current, after.final_reports.outdated], ["consistency", false, [], [report]]);
    stale(await run(file, "consistency"), "before_review");
    context.world.poster = "maintainer";
    await context.answers("approved", {}, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    const confirmed = await read();
    assert.deepEqual([confirmed.next, confirmed.final_reports.current], ["final_confirmation", []]);
  });
});

for (const kind of ["code", "consistency"]) {
  test(`a later ${kind} answer overtaken by a PR comment invalidates the report and carries its finding`, async () => {
    await lab(async (context) => {
      const { read, report, request, run } = await reported(context, true);
      const workflow_id = kind === "code" ? WF2 : WORKFLOW;
      await context.answers("changes_requested", { workflow_id, finding_statuses: "F1=open" }, kind === "code" ? "review" : "consistency-review");
      context.world.beforePost = () => context.world.comment("追加の条件も確認してください。");
      const raced = await run(await request(kind), kind);
      stale(raced, "after_post");
      const seen = await read();
      assert.ok(seen.diagnostics.some((item) => item.event === raced.comment.id && item.problem === "outdated_request"));
      assert.deepEqual([seen.next, seen.state_reasons], [kind === "code" ? "review" : "consistency", ["later_answer_unverified"]]);
      assert.deepEqual(seen.request[kind].carried, [{ event: raced.comment.id, id: "F1", workflow_id }]);
      assert.deepEqual([seen.final_reports.current, seen.final_reports.outdated], [[], [report]]);
    });
  });
}

for (const waiting of [true, false]) {
  test(`a competing answer lacks local proof${waiting ? " and the linked Issue is blocked" : ""} at POST and on retry`, async () => {
    await lab(async (context) => {
      const { read, record, request, run, starts, through } = await linked(context);
      await context.answers();
      const file = await request();
      // Another machine answers this very request just before our POST.
      const raced = await run(file, "code", {
        through: (args, options) => {
          if (args.includes("POST")) {
            context.world.comment(JSON.parse(options.input).body);
            if (waiting) record("waiting");
          }
          return through(args, options);
        },
      });
      stale(raced, "after_post");
      assert.equal(raced.comment.id, `issue_comment:${context.gh.posted[0].id}`);
      assert.equal((await read()).next, waiting ? "user" : "review");
      stale(await run(file), "before_review");
      assert.deepEqual([await starts(), context.gh.posted.length], [1, 1]);
    });
  });
}
