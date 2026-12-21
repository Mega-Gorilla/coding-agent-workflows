import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { readPullRequest } from "../../skills/dev-cycle/scripts/lib/read.mjs";
import { carriedLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { checkRequest, cleanup, consistency, finalReport, followup, HEAD, review, userResult, WF, WF2 } from "./fixtures.mjs";
import { clean, linked } from "./linked-lab.mjs";
import { history } from "./review-history.mjs";
import { lab } from "./review-lab.mjs";

const event = (comment) => "issue_comment:" + comment.id;
const view = (s) => [s.next, s.consistency.valid, s.final_reports.current, s.final_reports.outdated];
const held = (s, report) => assert.deepEqual(view(s), ["review", false, [], [report]]);
const source = (id) => ({ id, event: "issue_comment:100", workflow_id: WF });

// Exercise the helper's actual request, output validation and local delivery
// receipts. The lab supplies a temporary Git origin, fake GitHub and fake Codex.
async function setup(context, withIssue) {
  const { world, directory, answers } = context;
  world.nextId = 99;
  const through = withIssue ? (await linked(context)).through : context.gh;
  const read = async (away = false) => (await readPullRequest(through, { owner: "example", repo: "project", number: 7 },
    { home: away ? join(directory, "empty") : context.home })).status;
  async function run(decision, fields, kind = "code", extra = {}) {
    const { review_basis, responds_to, outside_decision, [kind]: { workflow_id, previous_review } } = (await read()).request;
    const file = await context.request(kind, { responds_to, outside_decision, workflow_id, previous_review,
      ...(review_basis ? { review_basis } : {}), ...extra });
    await answers(decision, fields, kind === "code" ? "review" : "consistency-review");
    return context.run(file, kind, { through });
  }
  async function post(...args) {
    const result = await run(...args);
    assert.equal(result.result, "posted", JSON.stringify(result));
  }
  async function open(ids) {
    await post("changes_requested", { finding_statuses: ids.map((id) => id + "=open").join(",") });
    return ids.map((id) => world.comment(followup("not_applied", id + "=not_applied",
      { reviewed_head_sha: world.head, result_head_sha: world.head })));
  }
  async function report(ids = []) {
    await post("approved", { finding_statuses: ids.map((id) => id + "=resolved").join(",") || "none" });
    clean(world);
    await post("approved", {}, "consistency");
    const id = event(world.comment(finalReport((await read()).final_reports.basis)));
    const ready = await read();
    assert.deepEqual(view(ready), ["final_confirmation", true, [id], []]);
    assert.deepEqual(ready.review.findings.map((item) => item.status), ids.map(() => "resolved"));
    return id;
  }
  const ask = (fields) => {
    const request = { required: "no", head_sha: world.head, ...fields };
    world.comment(checkRequest("V1=not_checked", request));
    return (checks) => world.comment(userResult("verification", { ...request, checks, verified_sha: world.head }));
  };
  return { world, read, open, report, ask, run, post };
}

for (const withIssue of [false, true]) {
  const scenario = (name, body) => test(name + ", linked=" + withIssue, () =>
    lab(async (context) => body(await setup(context, withIssue))));

  test(`the review must cite the replacement reply, linked=${withIssue}`, async (t) => {
    // This fixture records only the most recent follow-up. Even though
    // both are visible, the receipt cannot prove that F1 was reconsidered.
    const { add, post, read, comments } = await history(t, withIssue);
    await post("code", review("changes_requested", "F1=open,F2=open"));
    const reply = (id) => add(followup("not_applied", id + "=not_applied", { reviewed_head_sha: HEAD }));
    const edited = reply("F1");
    edited.edited = true;
    const replacement = reply("F1");
    reply("F2");
    await post("code", review("approved", "F1=resolved,F2=resolved"));
    // Removing the edited post, then the uncited reply itself, cannot
    // turn the F2-only receipt into proof for F1.
    for (const removed of [null, edited, replacement]) {
      if (removed) comments.splice(comments.indexOf(removed), 1);
      const s = await read();
      assert.equal(s.next, "review");
      assert.ok(s.request.code.carried.some((item) => item.id === "F1" && item.event === source("F1").event));
    }
  });

  test(`a duplicate review cannot bypass proof for each finding, linked=${withIssue}`, async (t) => {
    for (const split of [false, true]) {
      const { home, add, post, read } = await history(t, withIssue);
      const first = await post("code", review("changes_requested", "F1=open,F2=open"));
      add(first.event.body);
      // The fixture records just the last reply. Only a combined answer
      // can cover both findings on this receipt.
      const reply = (items) => add(followup("not_applied", items, { reviewed_head_sha: HEAD }));
      if (split) reply("F1=not_applied");
      reply(split ? "F2=not_applied" : "F1=not_applied,F2=not_applied");
      const approval = await post("code", review("approved", "F1=resolved,F2=resolved"));
      const before = await read();
      assert.ok(before.diagnostics.some((d) => d.problem === "repeated_request"));
      assert.equal(before.next, split ? "review" : "cleanup");
      if (split) assert.deepEqual(before.request.code.carried, [source("F1"), source("F2")]);
      // Keep the verified review and all its visible replies intact.
      await rename(join(home, "logs", "records", approval.id), join(home, "lost"));
      const after = await read();
      assert.equal(after.next, "review");
      assert.deepEqual(after.request.code.carried, [source("F1"), source("F2")]);
    }
  });

  for (const kind of ["code", "consistency"]) {
    const code = kind === "code";
    const decision = (value, finding_statuses, workflow_id = WF) => code
      ? review(value, finding_statuses, { workflow_id }) : consistency(value, { finding_statuses });
    async function partial(t, withTarget = false) {
      const { add, post, read, comments } = await history(t, withIssue);
      if (!code) {
        await post("code", review("approved"));
        add(cleanup("clean"));
      }
      const target = withTarget && add("Please check this too.");
      if (target) assert.equal((await read()).request.responds_to, target.id);
      const { event: original } = await post(kind, decision("changes_requested", "F1=open,F2=open"));
      const answer = (items) => add(followup("not_applied", items, { reviewed_head_sha: HEAD }));
      answer("F2=not_applied");
      const approve = (ids, workflow = WF) => {
        const carried = ids.map((id) => ({ id, event: original.id, from: id }));
        const body = decision("approved", "F1=resolved,F2=resolved", workflow);
        return post(kind, ids.length ? body + "\n" + carriedLine({ carried }).trimEnd() : body);
      };
      const check = async (resolved) => {
        const s = await read();
        if (resolved) {
          assert.equal(s.next, code ? "cleanup" : "final_confirmation");
          assert.deepEqual(s.request[kind].carried, []);
        } else {
          assert.equal(s.next, code ? "review" : "consistency");
          assert.ok(s.request[kind].carried.some((item) => item.id === "F1" && item.event === original.id));
        }
      };
      return { post, target, comments, answer, approve, check };
    }

    test(`F6 a prior reply cannot resolve a reopened ${kind} finding, linked=${withIssue}`, async (t) => {
      const { post, add, read } = await history(t, withIssue);
      if (!code) {
        await post("code", review("approved"));
        add(cleanup("clean"));
      }
      const reopen = () => post(kind, decision("changes_requested", "F1=open,F2=open"));
      await reopen();
      add(followup("not_applied", "F1=not_applied,F2=not_applied", { reviewed_head_sha: HEAD }));
      const second = await reopen();
      add(followup("not_applied", "F2=not_applied", { reviewed_head_sha: HEAD }));
      await post(kind, decision("approved", "F1=resolved,F2=resolved"));
      for (const edited of [false, true]) {
        second.event.edited = edited;
        const s = await read();
        assert.equal(s.next, code ? "review" : "consistency");
        assert.equal((code ? s.review : s.consistency).findings.find((f) => f.id === "F1").status, "open");
      }
    });

    test(`F6 losing the original ${kind} request target cannot answer F1, linked=${withIssue}`, async (t) => {
      const { target, comments, answer, approve, check } = await partial(t, true);
      await approve([]);
      await check(false);
      await approve(["F1", "F2"], WF2);
      await check(false);
      target.edited = true;
      await check(false);
      comments.splice(comments.indexOf(target), 1);
      await check(false);
      answer("F1=not_applied");
      await check(false);
      await approve(["F1", "F2"], "33333333-3333-4333-8333-333333333333");
      await check(true);
    });

    test(`F19 a fresh ${kind} review can resolve F1 after an intermediate request, linked=${withIssue}`, async (t) => {
      const f1 = "F1=not_applied";
      const f2 = "F2=not_applied";
      for (const [replies, complete] of [[[f2], false], [[f1 + "," + f2], true], [[f1, f2], true]]) {
        const { post, answer, approve, check } = await partial(t);
        await post(kind, decision("changes_requested", "F1=resolved,F2=open"));
        for (const reply of replies) answer(reply);
        await check(false);
        await approve(["F1"]);
        await check(complete);
      }
    });

    scenario(`a repeated ${kind} approval still needs the missing reply to a carried finding`, async ({ world, post, read }) => {
      if (!code) {
        await post("approved");
        clean(world);
      }
      await post("changes_requested", { finding_statuses: "F1=open,F2=open" }, kind);
      const original = event(world.comments.at(-1));
      const answer = (id) => world.comment(followup("not_applied", id + "=not_applied",
        { reviewed_head_sha: world.head, result_head_sha: world.head }));
      answer("F2");
      await post("approved", { finding_statuses: "F1=resolved,F2=resolved" }, kind);

      const pending = async () => {
        const s = await read();
        assert.equal(s.next, code ? "review" : "consistency");
        assert.equal(s.consistency.valid, false);
        const { carried } = s.request[kind];
        assert.deepEqual(carried, ["F1", "F2"].map((id) => ({ id, event: original, workflow_id: WF })));
        return carried;
      };
      const retry = async (workflow_id, ids) => {
        const carried = await pending();
        const carried_findings = carried.map(({ event, id }, i) => `${ids[i]}=${event}/${id}`).join(",");
        const finding_statuses = ids.map((id) => id + "=resolved").join(",");
        await post("approved", { workflow_id, finding_statuses }, kind, { carried_findings });
      };
      await retry(code ? WF2 : WF, ["F1", "F2"]);
      await pending();
      answer("F1");
      // Only a new review can use this reply. A new code workflow may
      // renumber the findings but must still cite both original sources.
      if (code) await retry("33333333-3333-4333-8333-333333333333", ["F7", "F8"]);
      else await retry(WF, ["F1", "F2"]);
      const s = await read();
      assert.equal(s.next, code ? "cleanup" : "final_confirmation");
      assert.deepEqual(s.request[kind].carried, []);
    });

    for (const late of [false, true]) {
      scenario(`an overtaken ${kind} approval with F1 ${late ? "answered on retry" : "still unanswered"}`, async ({ world, run, post, read }) => {
        if (!code) {
          await post("approved");
          clean(world);
        }
        await post("changes_requested", { finding_statuses: "F1=open,F2=open" }, kind);
        const answer = (id) => world.comment(followup("not_applied", id + "=not_applied",
          { reviewed_head_sha: world.head, result_head_sha: world.head }));
        answer("F2");
        const fields = { finding_statuses: "F1=resolved,F2=resolved" };
        world.beforePost = () => world.comment("Please check again.");
        const raced = await run("approved", fields, kind);
        world.beforePost = null;
        assert.deepEqual([raced.result, raced.stage], ["stale", "after_post"]);
        assert.ok((await read()).diagnostics.some((d) => d.event === raced.comment.id && d.problem === "outdated_request"));
        if (late) answer("F1");
        await post("approved", fields, kind);
        const s = await read();
        if (late) {
          assert.equal(s.next, code ? "cleanup" : "final_confirmation");
        } else {
          assert.equal(s.next, code ? "review" : "consistency");
          assert.ok(s.request[kind].carried.some((f) => f.id === "F1"));
        }
      });
    }

    for (const copy of [false, true]) test(`F6 loss of the original ${kind} review, copy=${copy}, linked=${withIssue}`, async (t) => {
      const { add, post, read, permissions, comments } = await history(t, withIssue);
      if (!code) {
        await post("code", review("approved"));
        add(cleanup("clean"));
      }
      const { event: original } = await post(kind, decision("changes_requested", "F1=open,F2=open"), { author: "reviewer" });
      if (copy) add(original.body);
      const reply = add(followup("not_applied", "F2=not_applied", { reviewed_head_sha: HEAD }));
      const check = async (report) => {
        const s = await read();
        assert.equal(s.next, code ? "review" : "consistency");
        assert.equal(s.consistency.valid, false);
        assert.notEqual(s.ready_if_consistency_is_skipped, true);
        assert.ok(s.final_reports.outdated.includes(report));
        return s;
      };
      for (const retry of [false, true]) {
        const carried = ["F1", "F2"].map((from, i) => ({ event: original.id, from, id: retry && code ? "F" + (i + 7) : from }));
        const body = decision("approved", carried.map(({ id }) => id + "=resolved").join(","), retry ? WF2 : WF);
        const { event } = await post(kind, retry ? body + "\n" + carriedLine({ carried }).trimEnd() : body);
        const report = add(finalReport(code ? { review_event: event.id, consistency_event: "none" } : { consistency_event: event.id })).id;
        await check(report);
        permissions.reviewer = false;
        await check(report);
        permissions.reviewer = true;
        original.edited = true;
        const held = await check(report);
        assert.equal((code ? held.review : held.consistency).findings[0].status, "open");
        const missing = (d) => d.problem === "unverified_finding_source" && d.event === event.id &&
          d.source === original.id && d.finding === "F1" && d.replies.includes(reply.id);
        assert.ok(held.diagnostics.some(missing));
        original.edited = false;
        const index = comments.indexOf(original);
        comments.splice(index, 1);
        assert.ok((await check(report)).diagnostics.some(missing));
        if (!retry) comments.splice(index, 0, original);
      }
      // An independent review can establish a new decision. If another
      // post still names the open findings, answer and carry those too.
      const { workflow_id, carried: remaining } = (await read()).request[kind];
      assert.equal(remaining.length, copy ? 2 : 0);
      if (copy) add(followup("not_applied", "F1=not_applied,F2=not_applied", { reviewed_head_sha: HEAD }));
      const carried = remaining.map(({ event, id: from }, i) => ({ event, from, id: code ? "F" + (i + 9) : from }));
      const named = copy ? carried.map(({ id }) => id + "=resolved").join(",") : code ? "none" : "F1=resolved,F2=resolved";
      const fresh = decision("approved", named, workflow_id === "new" ? "33333333-3333-4333-8333-333333333333" : workflow_id);
      await post(kind, copy ? fresh + "\n" + carriedLine({ carried }).trimEnd() : fresh);
      assert.equal((await read()).next, code ? "cleanup" : "final_confirmation");
    });
  }

  test(`the first reply to a consistency check keeps the code approval, linked=${withIssue}`, async (t) => {
    const { add, post, read } = await history(t, withIssue);
    await post("code", review("approved"));
    add(cleanup("clean"));
    await post("consistency", consistency("changes_requested", { finding_statuses: "F1=open,F2=open" }));
    assert.equal((await read()).next, "followup");
    add(followup("not_applied", "F1=not_applied,F2=not_applied", { reviewed_head_sha: HEAD }));
    const s = await read();
    assert.equal(s.next, "consistency");
    assert.deepEqual(s.review.unverified_answers, []);
    await post("consistency", consistency("approved", { finding_statuses: "F1=resolved,F2=resolved" }));
    assert.equal((await read()).next, "final_confirmation");
  });

  scenario("F50 split replies", async ({ world, open, report, read }) => {
    const ids = ["F1", "F2"];
    const replies = await open(ids);
    world.comment("Thanks.");
    const id = await report(ids);
    for (const reply of replies) {
      const pos = world.comments.indexOf(reply);
      world.comments.splice(pos, 1);
      const s = await read();
      held(s, id);
      assert.deepEqual(s.request.code.carried, ids.map(source));
      world.comments.splice(pos, 0, reply);
    }
  });

  scenario("F50 edited workflow ID", async ({ world, open, report, read }) => {
    const [reply] = await open(["F1"]);
    world.comment("Thanks.");
    const id = await report(["F1"]);
    world.edited.add(reply.node_id);
    reply.body = reply.body.replace(WF, WF + " ");
    for (const away of [false, true]) {
      const s = await read(away);
      held(s, id);
      assert.deepEqual(s.request.code.carried, [source("F1")]);
    }
  });

  scenario("a fresh review can use new replies to the same findings after an edit", async ({ world, open, report, read }) => {
    const ids = ["F1", "F2"];
    const replies = await open(ids);
    for (const reply of replies) world.edited.add(reply.node_id);
    const replacement = world.comment(replies[0].body);
    world.comment(replies[1].body);
    world.comment("Ready for review.");
    const id = await report(ids);
    // A later edit to the replacement must still invalidate the resolution.
    world.edited.add(replacement.node_id);
    const s = await read();
    held(s, id);
    assert.ok(s.request.code.carried.some((item) => item.id === "F1" && item.event === source("F1").event));
  });

  scenario("a replacement for F1 cannot clear the missing reply to F2", async ({ world, open, run, read }) => {
    const replies = await open(["F1", "F2"]);
    for (const reply of replies) world.edited.add(reply.node_id);
    world.comment(replies[0].body);
    const result = await run("approved", { finding_statuses: "F1=resolved,F2=resolved" });
    assert.equal(result.result, "posted", JSON.stringify(result));
    const s = await read();
    assert.equal(s.next, "review");
    assert.ok(s.request.code.carried.some((item) => item.id === "F2" && item.event === source("F2").event));
  });

  scenario("F30 optional failure after F1 was resolved", async ({ open, ask, report, read, run }) => {
    await open(["F1"]);
    const answer = ask({ items: "F1" });
    const id = await report(["F1"]);
    answer("V1=failed");
    const s = await read();
    held(s, id);
    assert.deepEqual([s.review.findings[0].status, s.request.code.carried], ["open", [source("F1")]]);
    const missing = await run("approved", { workflow_id: WF2 }, "code", { carried_findings: "F1=issue_comment:100/F1" });
    assert.deepEqual([missing.result, missing.reason], ["invalid_output", "open_finding_not_named"]);
  });

  scenario("F54 lost successful retest", async ({ world, ask, report, read }) => {
    const answer = ask({ workflow_id: WF2 });
    const failure = answer("V1=failed");
    const success = answer("V1=passed");
    world.comment("Thanks.");
    const id = await report();
    // A rejected reply posted after review cannot have supported that review.
    const later = answer("V1=failed");
    world.edited.add(later.node_id);
    assert.deepEqual(view(await read()), ["final_confirmation", true, [id], []]);
    const body = success.body;
    world.edited.add(success.node_id);
    for (const field of ["answered", "verification", WF2]) {
      success.body = body.replace(field, field + " ");
      for (const away of [false, true]) {
        const s = await read(away);
        const [check] = s.user_requests[0].verified;
        assert.deepEqual([check.result, check.verified_sha, check.result_event], ["failed", world.head, event(failure)]);
        held(s, id);
      }
    }
  });
}
