import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { finalReport, WF2 } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { lab } from "./review-lab.mjs";

test("a damaged check from another home cannot be skipped after a new code approval", async () => {
  await lab(async (context) => {
    const { world } = context;
    const { read, request, run } = await linked(context);
    await context.answers();
    assert.equal((await run(await request())).result, "posted");
    clean(world);
    const ready = await read();
    assert.equal(ready.ready_if_consistency_is_skipped, true);
    const report = world.comment(finalReport(ready.final_reports.basis));
    assert.deepEqual((await read()).final_reports.current, [`issue_comment:${report.id}`]);

    // The original home keeps its record that no check was sent.
    const home = join(context.directory, "other-home");
    await cp(join(context.home, "logs"), join(home, "logs"), { recursive: true });
    await context.answers("changes_requested", { finding_statuses: "F1=open" }, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency", { home })).result, "posted");
    const event = world.comments.at(-1);
    world.edited.add(event.node_id);
    event.body = event.body.slice(event.body.indexOf("<!-- coding-agent-review-basis:"));
    assert.equal((await read()).next, "review");

    await context.answers("approved", { workflow_id: WF2 });
    assert.equal((await run(await request())).result, "posted");
    const resumed = await read();
    assert.equal(resumed.next, "consistency");
    assert.equal(resumed.ready_if_consistency_is_skipped, false);
    await context.answers("approved", { workflow_id: WF2 }, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    assert.equal((await read()).next, "final_confirmation");
  });
});

for (const kind of ["code", "consistency"]) {
  for (const loss of ["record", "basis", "both", "trailing correction"]) {
    test(`a damaged ${kind} answer (${loss}) prevents replay but allows a new review`, async () => {
      await lab(async (context) => {
        const { world } = context;
        const { read, request, reviewer, run, starts } = await linked(context);
        const code = kind === "code";
        if (!code) {
          await context.answers();
          assert.equal((await run(await request())).result, "posted");
          clean(world);
        }
        const type = code ? "review" : "consistency-review";
        world.poster = "reviewer";
        await context.answers("approved", {}, type);
        const original = await request(kind);
        const answer = await run(original, kind);
        assert.equal(answer.result, "posted");
        assert.equal((await run(original, kind)).result, "duplicate");
        const event = world.comments.at(-1);
        world.edited.add(event.node_id);
        if (loss === "record" || loss === "both") event.body = event.body.slice(event.body.indexOf("<!-- coding-agent-review-basis:"));
        if (loss === "trailing correction") {
          event.body += "\n確認中です。";
          reviewer.push = false;
        } else if (loss !== "record") {
          event.body = event.body.replace(/^<!-- coding-agent-review-basis:.*\n/m, "");
          reviewer.push = false;
        }
        world.poster = "maintainer";
        const before = [await starts(), context.gh.posted.length];
        stale(await run(original, kind), "before_review");
        assert.deepEqual([await starts(), context.gh.posted.length], before);
        const unknown = loss === "record" || loss === "both";
        assert.equal((await read()).next, code || unknown ? "review" : "consistency");
        if (!code && unknown) {
          await context.answers("approved", { workflow_id: WF2 });
          assert.equal((await run(await request())).result, "posted");
          const resumed = await read();
          assert.equal(resumed.next, "consistency");
          assert.equal(resumed.ready_if_consistency_is_skipped, false);
        }
        await context.answers("approved", code || unknown ? { workflow_id: WF2 } : {}, type);
        const fresh = await run(await request(kind), kind);
        assert.equal(fresh.result, "posted", fresh.reason);
        assert.notEqual(answer.request_id, fresh.request_id);
        assert.equal(context.gh.posted.length, before[1] + (!code && unknown ? 2 : 1));
        assert.equal((await read()).next, code ? "cleanup" : "final_confirmation");
      });
    });
  }
}
