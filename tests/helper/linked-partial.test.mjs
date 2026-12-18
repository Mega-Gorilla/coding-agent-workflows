import assert from "node:assert/strict";
import { readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { followup, WF2 } from "./fixtures.mjs";
import { clean, linked } from "./linked-lab.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

for (const kind of ["code", "consistency"]) {
  test(`a ${kind} approval cannot omit a finding whose earlier resolution loses proof during POST`, async () => {
    await lab(async (context) => {
      const { home, world } = context;
      const { read, request, run, starts, through } = await linked(context);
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
      const second = await raise("F2", "F1=resolved,F2=open");
      const { review_basis, [kind]: fields } = (await read()).request;
      assert.deepEqual(fields.carried, []);
      // Lose only the second review's receipt. Keep the code approval,
      // the earlier finding and the records of all attempts intact.
      const receipts = [];
      for (const name of await readdir(verified)) {
        const path = join(verified, name);
        if (!before.includes(name) && await readFile(path, "utf8") === review_basis) receipts.push(path);
      }
      assert.equal(receipts.length, 1);
      await context.answers("approved", { finding_statuses: "F2=resolved" }, type);
      const file = await request(kind);
      const lost = await run(file, kind, {
        through: async (args, options) => {
          const result = await through(args, options);
          if (args.includes("POST")) await rename(receipts[0], join(home, "lost-receipt"));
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
