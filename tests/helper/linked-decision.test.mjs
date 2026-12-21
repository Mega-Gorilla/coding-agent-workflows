import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { readPullRequest } from "../../skills/dev-cycle/scripts/lib/read.mjs";
import { computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { checkRequest, cleanup, consistency, finalReport, followup, review, snapshot, userRequest, userResult, WF2 } from "./fixtures.mjs";
import { clean, linked } from "./linked-lab.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

async function checked(context, decision, withIssue = true, fields = {}) {
  const pr = withIssue ? await linked(context) : {
    read: async (number = 7, home = context.home) =>
      (await readPullRequest(context.gh, { owner: "example", repo: "project", number }, { home })).status,
    run: context.run,
    request: async (kind = "code") => {
      const { responds_to, resume_from } = (await pr.read()).request;
      return context.request(kind, { responds_to, ...(resume_from ? { resume_from } : {}) });
    },
  };
  await context.answers();
  assert.equal((await pr.run(await pr.request())).result, "posted");
  clean(context.world);
  await context.answers(decision, fields, "consistency-review");
  assert.equal((await pr.run(await pr.request("consistency"), "consistency")).result, "posted");
  return pr;
}

for (const withIssue of [true, false]) {
  for (const duringPost of [true, false]) {
    test(`a copied stop cannot replace the original lost ${duringPost ? "during" : "after"} approval (linked: ${withIssue})`, async () => {
      await lab(async (context) => {
        const { world, gh } = context;
        const { read, run, request } = await checked(context, "blocked", withIssue);
        const stop = world.comments.at(-1);
        const copy = world.comment(stop.body);
        const held = await read();
        assert.deepEqual([held.consistency.record.event, held.request.consistency.previous_review],
          [`issue_comment:${stop.id}`, `issue_comment:${copy.id}`]);
        assert.ok(held.request.resume_from);

        const remove = () => { world.comments = world.comments.filter((comment) => comment !== stop); };
        await context.answers("approved", {}, "consistency-review");
        const file = await request("consistency");
        if (duringPost) {
          const original = world.comments;
          const calls = (await context.calls()).length;
          remove();
          const refused = await run(file, "consistency");
          assert.deepEqual([refused.result, refused.stage], ["stale", "before_review"]);
          assert.equal((await context.calls()).length, calls);
          world.comments = original;
          world.beforePost = remove;
        }
        const approval = await run(file, "consistency");
        world.beforePost = null;
        if (duringPost) assert.deepEqual([approval.result, approval.stage], ["stale", "after_post"]);
        else assert.equal(approval.result, "posted");

        const basis = { ...held.final_reports.basis, consistency_event: approval.comment.id };
        const report = `issue_comment:${world.comment(finalReport(basis)).id}`;
        if (!duringPost) {
          const current = await read();
          assert.deepEqual([current.next, current.consistency.valid, current.final_reports.current], ["final_confirmation", true, [report]]);
          assert.equal((await run(file, "consistency")).result, "duplicate");
          remove();
        }
        for (const seen of [await read(), await read(7, join(context.directory, "other-home"))]) {
          assert.notEqual(seen.next, "final_confirmation");
          assert.ok(!seen.consistency.valid || seen.consistency.record.event !== approval.comment.id);
          assert.deepEqual([seen.final_reports.current, seen.final_reports.outdated], [[], [report]]);
        }
        assert.ok(["duplicate", "stale"].includes((await run(file, "consistency")).result));
        assert.equal(gh.posted.length, 3);
      });
    });
  }
}

test("a copied stop still blocks but cannot resolve a finding after the original disappears", async () => {
  await lab(async (context) => {
    const { world, answers } = context;
    const { read, request, run } = await checked(context, "changes_requested", false, { finding_statuses: "F1=open" });
    const source = (await read()).consistency.record.event;
    world.comment(followup("not_applied", "F1=not_applied", { reviewed_head_sha: world.head, result_head_sha: world.head }));
    await answers("blocked", { finding_statuses: "F1=resolved" }, "consistency-review");
    const stop = await run(await request("consistency"), "consistency");
    assert.equal(stop.result, "posted");
    const first = world.comments.at(-1);
    const copy = world.comment(first.body);
    const held = await read();
    assert.deepEqual([held.next, held.consistency.record.event, held.request.consistency.carried], ["user", stop.comment.id, []]);

    world.comments.splice(world.comments.indexOf(first), 1);
    const lost = await read();
    const { responds_to, resume_from, consistency: check } = lost.request;
    assert.deepEqual([lost.next, lost.consistency.record.event], ["user", `issue_comment:${copy.id}`]);
    assert.ok(resume_from && resume_from !== held.request.resume_from);
    assert.deepEqual(check.carried, [{ workflow_id: WORKFLOW, event: source, id: "F1" }]);
    const file = await context.request("consistency", { responds_to, resume_from, carried_findings: `F1=${source}/F1` });
    await answers("approved", {}, "consistency-review");
    assert.equal((await run(file, "consistency")).reason, "open_finding_not_named");
    await answers("approved", { finding_statuses: "F1=resolved" }, "consistency-review");
    assert.equal((await run(file, "consistency")).result, "posted");
    assert.equal((await read()).next, "final_confirmation");
  });
});

test("losing the first answer cannot promote a second answer to the same unlinked check", async (t) => {
  await lab(async (context) => {
    const { world, gh, run } = context;
    let push = true;
    const through = (args, options) => args.at(-1).endsWith("/collaborators/reviewer/permission")
      ? { code: 0, stdout: JSON.stringify({ user: { permissions: { push } } }) } : gh(args, options);
    // Only the check is posted by the reviewer whose permission changes.
    world.onPost = () => { world.poster = "reviewer"; };
    let original;
    const send = (file, kind) => {
      if (kind === "consistency") original = file;
      return run(file, kind, { through });
    };
    const { read } = await checked({ ...context, gh: through, run: send }, "blocked", false);
    const stop = world.comments.at(-1);
    const copy = world.comment(stop.body.replace("decision: blocked", "decision: approved"));
    const held = await read();
    assert.deepEqual([held.next, held.consistency.record.event], ["user", `issue_comment:${stop.id}`]);
    assert.ok(held.diagnostics.some((item) => item.event === `issue_comment:${copy.id}` && item.problem === "repeated_request"));

    push = false;
    const away = join(context.directory, "other-home");
    const heldForReview = (seen, home = context.home) => {
      const local = home === context.home;
      assert.deepEqual([seen.next, seen.consistency.valid, seen.events.at(-1).used, seen.ready_if_consistency_is_skipped],
        [local ? "consistency" : "review", false, !local, false]);
      if (!local) assert.ok(seen.consistency.unverified_answers.includes(`issue_comment:${copy.id}`));
    };
    const initial = stop.body;
    for (const edit of [false, true]) {
      if (edit) {
        stop.body += "\n訂正";
        world.edited.add(stop.node_id);
      }
      for (const home of [context.home, away]) await t.test(`permission lost (edited: ${edit}, local: ${home === context.home})`, async () => {
        const lost = await read(7, home);
        assert.ok(lost.events.at(-2).reasons.includes("no_push_permission"));
        heldForReview(lost, home);
      });
    }
    push = true;
    stop.body = "訂正";
    for (const change of ["erased", "deleted"]) await t.test(`original ${change} with a receipt`, async () => {
      if (change === "deleted") world.comments.splice(world.comments.indexOf(stop), 1);
      const lost = await read();
      const retry = await run(original, "consistency", { through });
      assert.equal(gh.posted.length, 2);
      heldForReview(lost);
      assert.equal(retry.result, "stale");
    });
    push = false;
    world.comments.splice(-1, 0, stop);
    world.edited.delete(stop.node_id);
    // A bare ID or a quotation is no evidence of an earlier answer.
    const id = initial.trimEnd().split("\n").at(-1);
    for (const body of [id, "> " + id]) {
      stop.body = body;
      const seen = await read(7, away);
      // The copy is visible but this home lacks the code review receipt.
      assert.deepEqual([seen.next, seen.consistency.record.event, seen.events.at(-1).used],
        ["review", `issue_comment:${copy.id}`, true]);
    }
  });
});

test("a required v1 request stays readable without an extension and a v2 result cannot identify the check", async () => {
  await lab(async (context) => {
    const { read } = await checked(context, "needs_user_decision");
    const fields = { workflow_id: WORKFLOW, head_sha: context.world.head };
    const stopped = await read();
    const event = stopped.consistency.record.event;
    context.world.comment(userRequest("waiting", fields));
    const waiting = await read();
    assert.equal(waiting.user_requests[0].state, "waiting");
    assert.deepEqual(waiting.consistency.pending_decisions, [event]);
    context.world.comment(userResult("decision", fields));
    const answered = await read();
    assert.equal(answered.user_requests[0].state, "answered");
    assert.deepEqual(answered.consistency.pending_decisions, [event]);
    assert.equal(answered.next, "user");
    assert.deepEqual(answered.final_reports.current, []);
  });
});

test("a new check, a different operation or an unversioned reference cannot erase a pending decision", () => {
  const asked = [review("approved"), cleanup("clean"), consistency("needs_user_decision")];
  const read = (...records) => computeStatus(snapshot([...asked, ...records]));
  const waiting = userRequest("waiting");
  const invalid = userRequest("waiting", { consistency_event: "issue_comment:102" });
  assert.equal(read(invalid).user_requests.length, 0);
  for (const [request, result] of [
    [invalid, userResult("decision")],
    [waiting, userRequest("answered")],
    [waiting, userResult("decision")],
    [waiting, userResult("operation")],
    [waiting, userResult("verification", { verified_sha: "unknown" })],
    [waiting, userResult("criteria_change", { state: "withdrawn" })],
    [waiting, userResult("decision", { state: "declined" })],
  ]) {
    const state = read(request, result, consistency("approved"));
    assert.equal(state.next, "user");
    assert.deepEqual(state.consistency.pending_decisions, ["issue_comment:102"]);
  }
  // Losing the earlier reply target invalidates the review as a decision,
  // but does not establish that the user's answer was ever received.
  const lost = consistency("needs_user_decision") + "\n<!-- coding-agent-request-id:v1 " + "a".repeat(32) + " -->";
  const held = computeStatus(snapshot([...asked.slice(0, 2), lost]));
  assert.deepEqual(held.consistency.unverified_answers, ["issue_comment:102"]);
  assert.deepEqual(held.consistency.pending_decisions, ["issue_comment:102"]);
  assert.equal(held.next, "user");
  const two = read(consistency("needs_user_decision"));
  assert.deepEqual(two.consistency.pending_decisions, ["issue_comment:102", "issue_comment:103"]);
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
      const answers = await requests();
      const corrected = answers.find((item) => item.request_id === WORKFLOW);
      assert.deepEqual([corrected.state, corrected.verified[0].result], ["partial", "not_checked"]);
      assert.deepEqual(answers[0].verified[0], failed);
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
      await expect("user", ...both, pass(), ...first, ...second);
      await expect("review", ...both, ...second, ...first);
      const reissued = [...both, ask("login", login), ask("logout", logout)];
      // Individually addressed replies settle the waits. They cannot
      // establish which operation a separate reply to the old ID meant.
      await expect("user", ...reissued, pass(logout), pass(), pass(login));
      await expect("user", ...reissued, pass(login), pass(), pass(logout));
      await expect("user", ...reissued, pass(login), pass(logout), pass());
      const head_sha = issue ? "sha256:" + "a".repeat(64) : world.base;
      await expect("review", ...reissued, pass(login), pass({ ...logout, head_sha }));
      await expect("user", ...reissued, pass(), pass(login), pass({ ...logout, head_sha }));
      await expect("user", ...reissued, pass(), pass(login), pass({ ...logout, head_sha, verified_sha: world.base }));
      const passed = { checks: "V1=passed,V2=passed" };
      const pair = reissued.map((body) => body.replace("V1=not_checked", "V1=not_checked,V2=not_checked"));
      pair.push(pass({ ...logout, ...passed }));
      await expect("user", ...pair, pass({ ...login, ...passed }), pass({ checks: "V2=passed,V1=passed" }));
      const v1 = { ...login, checks: "V1=passed,V2=not_checked" };
      const v2 = pass({ ...login, checks: "V1=not_checked,V2=passed" });
      await expect("user", ...pair, pass({ ...v1, verified_sha: world.base }), v2, pass(passed));
      await expect("user", ...pair, pass({ ...login, checks: "V1=failed,V2=not_checked" }), v2, pass(passed));
      for (const replies of [[pass(v1), v2], [v2, pass(v1)]]) {
        await expect("review", ...pair, ...replies);
        await expect("user", ...pair, ...replies, pass(passed));
      }
      await expect("user", ...reissued, pass(login), pass({ checks: "V1=failed" }), pass(logout));
      await expect("user", ...reissued, pass(login), pass(logout), pass({ verified_sha: world.base }));
      const withdrawn = userResult("criteria_change", { ...fields, ...login, checks: "V1=not_checked", state: "withdrawn" });
      await expect("review", ...both, ...second, ask("login", login), withdrawn);
    });
  });
}
