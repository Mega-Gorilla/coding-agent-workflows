import assert from "node:assert/strict";
import { test } from "node:test";
import { computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { checkRequest, cleanup, consistency, finalReport, OLD, review, snapshot, userRequest, userResult, WF2 } from "./fixtures.mjs";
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
    const fields = { workflow_id: WORKFLOW, head_sha: context.world.head };
    const stopped = await read();
    assert.equal(stopped.next, "user");
    context.world.comment(userRequest("waiting", { ...fields, consistency_event: stopped.consistency.record.event }));
    assert.equal((await read()).next, "user");
    context.world.comment(userResult("decision", fields));
    const answered = await read();
    assert.equal(answered.user_requests.at(-1).state, "answered");
    assert.equal(answered.next, "review");
    assert.equal(answered.request.consistency, null);
    const other = { ...fields, items: "F2" };
    context.world.comment(userRequest("waiting", other));
    context.world.comment(userResult("decision", other));
    assert.equal((await read()).next, "user");
    const corrected = { ...other, request_id: WF2 };
    context.world.comment(userRequest("waiting", corrected));
    assert.equal((await read()).next, "user");
    context.world.comment(userResult("decision", corrected));
    assert.equal((await read()).next, "review");
    await context.answers("approved", { workflow_id: WF2 });
    assert.equal((await run(await request())).result, "posted");
    assert.equal((await read()).next, "consistency");
    await context.answers("approved", { workflow_id: WF2 }, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    assert.equal((await read()).next, "final_confirmation");
  });
});

test("an unrelated operation cannot settle a consistency decision on the same workflow and head", async () => {
  await lab(async (context) => {
    const { read } = await checked(context, "needs_user_decision");
    const fields = { workflow_id: WORKFLOW, head_sha: context.world.head };
    context.world.comment(userRequest("waiting", fields));
    context.world.comment(userResult("operation", fields));
    const later = await read();
    assert.equal(later.next, "user");
    assert.ok(later.state_reasons.includes("consistency_needs_user_decision"));
  });
});

for (const [state, decision, next] of [["answered", "changes_requested", "followup"], ["withdrawn", "commented", "answer"]]) {
  test(`after a consistency decision is ${state}, a fresh ${decision} goes to ${next}`, async () => {
    await lab(async (context) => {
      const { read, request, run } = await checked(context, "needs_user_decision");
      const fields = { workflow_id: WORKFLOW, head_sha: context.world.head };
      context.world.comment(userRequest("waiting", { ...fields, consistency_event: (await read()).consistency.record.event }));
      context.world.comment(userResult("decision", { ...fields, state }));
      assert.equal((await read()).next, "review");
      await context.answers(decision, { workflow_id: WF2 });
      assert.equal((await run(await request())).result, "posted");
      assert.equal((await read()).next, next);
    });
  });
}

test("only a decision or its withdrawal for this particular check clears its stop", () => {
  const asked = [review("approved"), cleanup("clean"), consistency("needs_user_decision")];
  const read = (...records) => computeStatus(snapshot([...asked, ...records]));
  const link = { consistency_event: "issue_comment:102" };
  const waiting = userRequest("waiting", link);
  const answered = userResult("decision");
  for (const [request, result] of [
    [userRequest("waiting"), answered], // No link in older records.
    [userRequest("waiting", { consistency_event: "issue_comment:100" }), answered],
    [userRequest("waiting", { ...link, workflow_id: WF2 }), userResult("decision", { workflow_id: WF2 })],
    [userRequest("waiting", { ...link, head_sha: OLD }), answered],
    [waiting, userRequest("answered")], // No kind in a v1 result.
    [waiting, userResult("operation")],
    [waiting, userResult("verification", { verified_sha: "unknown" })],
    [waiting, userResult("criteria_change")],
    [waiting, userResult("decision", { state: "declined" })],
  ]) {
    const state = read(request, result);
    assert.equal(state.next, "user");
    assert.ok(state.state_reasons.includes("consistency_needs_user_decision"));
  }
  const withdrawn = read(waiting, userResult("criteria_change", { state: "withdrawn" }));
  const original = "Keep the API?\n" + waiting;
  assert.equal(read(original, original, answered).next, "consistency");
  assert.equal(read(original, "Change the API?\n" + waiting, answered).next, "user");
  assert.equal(read(original, "Change the API?\n" + waiting, original, answered).next, "user");
  assert.deepEqual([withdrawn.next, withdrawn.state_reasons], ["consistency", ["consistency_decision_answered"]]);
  assert.equal(read(waiting, userRequest("waiting"), answered).next, "user");
  assert.equal(read(waiting, answered, userResult("operation")).next, "user");
  assert.equal(read(waiting, answered, consistency("needs_user_decision")).next, "user");
  assert.deepEqual(read(waiting, answered, userRequest("waiting", { request_id: WF2 })).state_reasons, ["user_request_waiting"]);
});

for (const where of ["pr", "issue"]) {
  test(`optional checks on the ${where} preserve approvals while pending but cannot hide a failed check`, async () => {
    await lab(async (context) => {
      const { read, comment, comments, run, request } = await checked(context, "approved");
      const { world } = context;
      const before = await read();
      const report = world.comment(finalReport(before.final_reports.basis));
      const issue = where === "issue";
      const post = issue ? comment : world.comment;
      const requests = async () => (await read(issue ? 45 : 7)).user_requests;
      const fields = { required: "no", workflow_id: issue ? "none" : WORKFLOW, head_sha: issue ? (await read(45)).target.issue_version : world.head };
      const ask = (action, extra) => checkRequest("V1=not_checked,V2=not_checked", { ...fields, ...extra }) + "\nV1: " + action + "\nV2: refresh";
      let basis = before.request.review_basis;
      for (const state of ["waiting", "declined"]) {
        post(ask("login", { state }));
        const seen = await read();
        const [item] = await requests();
        assert.deepEqual([item.state, item.blocking], [state, false]);
        assert.deepEqual([seen.next, seen.consistency.valid], ["final_confirmation", true]);
        assert.deepEqual(seen.final_reports.current, [`issue_comment:${report.id}`]);
        assert.notEqual(seen.request.review_basis, basis);
        assert.equal(seen.request.discussion_changed, true);
        basis = seen.request.review_basis;
      }

      // Replay with a partial result. Neither reissue has an answer yet.
      const posts = issue ? comments : world.comments;
      posts.pop();
      post(userResult("verification", { ...fields, checks: "V1=failed,V2=not_checked", verified_sha: world.head }));
      const end = posts.length;
      const failed = (await requests())[0].verified[0];
      const partialResult = await read();
      assert.deepEqual([partialResult.next, partialResult.final_reports.current], ["review", []]);
      post(ask("logout"));
      post(ask("login", { request_id: WORKFLOW }));
      post(ask("logout", { request_id: WF2 }));
      const after = await read();
      assert.deepEqual([after.consistency.valid, after.final_reports.current], [false, []]);
      const [partial] = await requests();
      assert.deepEqual([partial.state, partial.verified[0].result], ["partial", "failed"]);
      assert.deepEqual(partial.verified[0], failed);
      post(userResult("verification", { ...fields, request_id: WORKFLOW, checks: "V1=not_checked,V2=passed", verified_sha: world.head }));
      const corrected = (await requests()).find((item) => item.request_id === WORKFLOW);
      assert.equal(corrected.state, "answered");
      assert.deepEqual(corrected.verified[0], failed);
      assert.deepEqual((await read()).final_reports.current, []);

      // Editing only the question leaves the failure for a fresh review.
      posts.length = end;
      world.edited.add(posts.at(-2).node_id);
      const edited = await read();
      assert.deepEqual([edited.next, edited.final_reports.current], ["review", []]);
      await context.answers("approved", { workflow_id: WF2 });
      assert.equal((await run(await request())).result, "posted");
      clean(world);
      assert.equal((await read()).next, "consistency");
    });
  });

  test(`two unanswered checks sharing an ID on the ${where} need separate corrections`, async () => {
    await lab(async (context) => {
      const { world } = context;
      const { comment, comments, read } = await linked(context);
      const issue = where === "issue";
      const posts = issue ? comments : world.comments;
      const post = issue ? comment : world.comment;
      const start = world.nextId;
      const fields = { workflow_id: "none", head_sha: issue ? (await read(45)).target.issue_version : world.head };
      const ask = (action, extra) => checkRequest("V1=not_checked", { ...fields, ...extra }) + "\nV1: " + action;
      const pass = (extra) => userResult("verification", { ...fields, checks: "V1=passed", verified_sha: world.head, ...extra });
      const expect = async (next, ...records) => {
        posts.length = 0;
        world.nextId = start;
        for (const body of records) post(body);
        const seen = await read();
        assert.deepEqual([seen.next, Boolean(seen.request.review_basis)], [next, next === "review"]);
      };
      const both = [ask("login"), ask("logout")];
      const login = { request_id: WORKFLOW };
      const logout = { request_id: WF2 };
      const second = [ask("logout", logout), pass(logout)];
      const first = [ask("login", login), pass(login)];
      await expect("user", ...both, pass());
      await expect("user", ...both, ...first);
      await expect("user", ...both, ...second);
      await expect("user", ...both, pass(), ...second);
      await expect("user", ...both, ...second, ask("signup", login), pass(login));
      await expect("user", ...both, ...second, ask("login", { ...login, items: "F2" }), pass({ ...login, items: "F2" }));
      const refused = checkRequest("V1=not_checked", { ...fields, state: "declined" });
      await expect("user", both[0], refused, both[1], ...second, ...first);
      await expect("user", ...both, ...second, ask("login", login));
      await expect("review", ...both, pass(), ...first, ...second);
      await expect("review", ...both, ...second, ...first);
      const reissued = [...both, ask("login", login), ask("logout", logout)];
      await expect("review", ...reissued, pass(logout), pass(), pass(login));
      await expect("review", ...reissued, pass(login), pass(), pass(logout));
      await expect("review", ...reissued, pass(login), pass(logout), pass());
      const head_sha = issue ? "sha256:" + "a".repeat(64) : world.base;
      await expect("review", ...reissued, pass(), pass(login), pass({ ...logout, head_sha }));
      await expect("user", ...reissued, pass(), pass(login), pass({ ...logout, head_sha, verified_sha: world.base }));
      const passed = { checks: "V1=passed,V2=passed" };
      const pair = reissued.map((body) => body.replace("V1=not_checked", "V1=not_checked,V2=not_checked"));
      pair.push(pass({ ...logout, ...passed }));
      await expect("review", ...pair, pass({ ...login, ...passed }), pass({ checks: "V2=passed,V1=passed" }));
      const v1 = { ...login, checks: "V1=passed,V2=not_checked" };
      const v2 = pass({ ...login, checks: "V1=not_checked,V2=passed" });
      await expect("user", ...pair, pass({ ...v1, verified_sha: world.base }), v2, pass(passed));
      await expect("user", ...pair, pass({ ...login, checks: "V1=failed,V2=not_checked" }), v2, pass(passed));
      await expect("review", ...pair, pass(v1), v2, pass(passed));
      await expect("review", ...pair, v2, pass(v1), pass(passed));
      await expect("user", ...reissued, pass(login), pass({ checks: "V1=failed" }), pass(logout));
      await expect("user", ...reissued, pass(login), pass(logout), pass({ verified_sha: world.base }));
      const withdrawn = userResult("criteria_change", { ...fields, ...login, checks: "V1=not_checked", state: "withdrawn" });
      await expect("review", ...both, ...second, ask("login", login), withdrawn);
    });
  });
}
