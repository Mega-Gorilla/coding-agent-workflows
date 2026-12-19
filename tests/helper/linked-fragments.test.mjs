import assert from "node:assert/strict";
import { cp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { parseRequest, requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { finalReport, followup, review, WF2 } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { lab, REPOSITORY, WORKFLOW } from "./review-lab.mjs";

test("an edited example neither invalidates a report nor counts as a sent request", async () => {
  await lab(async (context) => {
    const { world } = context;
    const { read, request, run } = await linked(context);
    await context.answers();
    assert.equal((await run(await request())).result, "posted");
    clean(world);
    await context.answers("approved", {}, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    const report = world.comment(finalReport((await read()).final_reports.basis));
    const file = await request("consistency");
    const fields = parseRequest(await readFile(file, "utf8"));
    const id = requestIdLine(requestId({ repository: REPOSITORY, number: 7, ...fields }));
    const basis = `<!-- coding-agent-review-basis:v1 ${fields.review_basis} -->`;
    const note = world.comment("Example");
    world.edited.add(note.node_id);
    const examples = [
      `~~~\n${id}`, ["```js", basis, id, "```"].join("\n"), `> ${basis}\n> ${id}`,
      `    ${basis}\n    ${id}`, `~~~\n${basis}\n${id}\n~~~`,
    ];
    for (const quote of examples) {
      note.body = `Example\n\n${quote}`;
      const seen = await read();
      assert.equal(seen.next, "final_confirmation");
      assert.deepEqual(seen.final_reports.current, [`issue_comment:${report.id}`]);
      assert.equal(seen.request.review_basis, fields.review_basis);
    }
    const quoted = note.body;
    note.body += `\n${basis}`;
    assert.equal((await read()).next, "review");
    world.edited.delete(note.node_id);
    note.user.login = "outsider";
    note.body += `\n${id}`;
    assert.equal((await read()).next, "review");
    note.body = quoted;
    assert.equal((await run(file, "consistency")).result, "posted");
  });
});

for (const kind of ["code", "consistency"]) {
  test(`a revoked ${kind} answer with a deleted target displaces the approval and its resolution in both homes`, async () => {
    await lab(async (context) => {
      const { world } = context;
      const { read, request, reviewer, run, starts } = await linked(context);
      const code = kind === "code";
      const type = code ? "review" : "consistency-review";
      const approveOther = async () => {
        await context.answers("approved", {}, code ? "consistency-review" : "review");
        const other = code ? "consistency" : "code";
        assert.equal((await run(await request(other), other)).result, "posted");
      };
      if (!code) {
        await approveOther();
        clean(world);
      }
      await context.answers("changes_requested", { finding_statuses: "F1=open" }, type);
      const first = await run(await request(kind), kind);
      assert.equal(first.result, "posted");
      const reply = world.comment(followup("not_applied", "F1=not_applied", {
        workflow_id: WORKFLOW, reviewed_head_sha: world.head, result_head_sha: world.head,
      }));
      await context.answers("approved", { finding_statuses: "F1=resolved" }, type);
      const approval = await run(await request(kind), kind);
      assert.equal(approval.result, "posted");
      if (code) {
        clean(world);
        await approveOther();
      }
      const report = `issue_comment:${world.comment(finalReport((await read()).final_reports.basis)).id}`;
      assert.deepEqual((await read()).final_reports.current, [report]);
      const home = join(context.directory, "other-home");
      await cp(join(context.home, "logs"), join(home, "logs"), { recursive: true });
      const target = world.comment("Please review again");
      world.poster = "reviewer";
      await context.answers("changes_requested", { workflow_id: code ? WF2 : WORKFLOW, finding_statuses: "F2=open" }, type);
      const file = await request(kind);
      assert.equal((await run(file, kind, { home })).result, "posted");
      reviewer.push = false;
      world.poster = "maintainer";
      world.comments = world.comments.filter((comment) => comment !== target);
      const before = [await starts(), context.gh.posted.length];
      for (const seen of [await read(), await read(7, home)]) {
        const side = code ? seen.review : seen.consistency;
        assert.equal(seen.next, code ? "review" : "consistency");
        assert.ok(side.unverified_answers.includes(approval.comment.id));
        assert.deepEqual([seen.final_reports.current, seen.final_reports.outdated], [[], [report]]);
        assert.deepEqual([side.findings[0].status, side.findings[0].followup], ["open", "not_applied"]);
        assert.ok(seen.events.find((event) => event.id === `issue_comment:${reply.id}`).used);
        assert.deepEqual(seen.request[kind].carried, [{ id: "F1", event: first.comment.id, workflow_id: WORKFLOW }]);
      }
      stale(await run(file, kind), "before_review");
      assert.deepEqual([await starts(), context.gh.posted.length], before);
      const { review_basis, responds_to, outside_decision, [kind]: { workflow_id, previous_review } } = (await read()).request;
      const fresh = await context.request(kind, { review_basis, responds_to, outside_decision, workflow_id, previous_review,
        carried_findings: `F1=${first.comment.id}/F1` });
      await context.answers("approved", { workflow_id: code ? "33333333-3333-4333-8333-333333333333" : WORKFLOW, finding_statuses: "F1=resolved" }, type);
      assert.equal((await run(fresh, kind)).result, "posted");
      const seen = await read();
      assert.deepEqual(seen.request[kind].carried, []);
      assert.equal(seen.next, code ? "consistency" : "final_confirmation");
      assert.deepEqual(seen.final_reports.current, []);
    });
  });
}

for (const damage of ["footer only", "wrong kind", "valid code record"]) {
  test(`a damaged check from another home cannot be skipped after a new code approval (${damage})`, async () => {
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
      const footer = event.body.slice(event.body.indexOf("<!-- coding-agent-review-basis:"));
      if (damage === "footer only") event.body = footer;
      if (damage === "wrong kind") event.body = event.body.replace("coding-agent-consistency-review:", "coding-agent-review:");
      if (damage === "valid code record") {
        event.body = review("changes_requested", "F1=open", { head_sha: world.head, workflow_id: WORKFLOW },
          { mergeBase: world.mergeBaseOf(world.base, world.head) }) + "\n" + footer;
      }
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
}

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
        // A trailing note preserves the verifiable ID and its original
        // basis. Removing that basis leaves only an editable kind.
        const unknown = loss !== "trailing correction";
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
