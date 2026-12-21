import assert from "node:assert/strict";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { readPullRequest } from "../../skills/dev-cycle/scripts/lib/read.mjs";
import { parseRequest, requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { checkRequest, consistency, finalReport, followup, REQ, review, userRequest, userResult, WF2 } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { lab, REPOSITORY, WORKFLOW } from "./review-lab.mjs";

// The report must start out current, with or without a consistency check.
async function reported(context, check, withIssue = true, approval = {}) {
  const pr = withIssue ? await linked(context) : {
    read: context.status, run: context.run,
    request: async (kind = "code") => {
      const { responds_to, review_basis, [kind]: { workflow_id } } = (await context.status()).request;
      return context.request(kind, { responds_to, workflow_id, ...(review_basis ? { review_basis } : {}) });
    },
  };
  await context.answers("approved", approval);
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

function unlinked(context) {
  const reviewer = { push: true };
  const through = (args, options) => args.at(-1).endsWith("/collaborators/reviewer/permission")
    ? { code: 0, stdout: JSON.stringify({ user: { permissions: reviewer } }) } : context.gh(args, options);
  const read = async (home = context.home) => (await readPullRequest(through, { owner: "example", repo: "project", number: 7 }, { home })).status;
  const request = async (kind = "code") => {
    const { responds_to, review_basis, [kind]: { workflow_id } } = (await read()).request;
    return context.request(kind, { responds_to, workflow_id, ...(review_basis ? { review_basis } : {}) });
  };
  return { read, request, reviewer, run: (file, kind) => context.run(file, kind, { through }) };
}

for (const withIssue of [true, false]) {
  test(`a later ordinary comment cannot hide the loss of a follow-up used to resolve a finding (linked: ${withIssue})`, async (t) => {
    await lab(async (context) => {
      const { world } = context;
      const { read, request, run, reviewer } = withIssue ? await linked(context) : unlinked(context);
      if (!withIssue) world.comment("Initial request", { user: { login: "reviewer", type: "User" } });
      await context.answers("changes_requested");
      const first = await run(await request());
      assert.equal(first.result, "posted");
      const body = followup("not_applied", "F1=not_applied", { reviewed_head_sha: world.head, result_head_sha: world.head });
      const reply = world.comment(body, { user: { login: "reviewer", type: "User" } });
      const note = world.comment("Thanks for the review.");
      const file = await request();
      if (withIssue) {
        const { review_basis } = (await read()).request;
        reviewer.push = false;
        const changed = (await read()).request;
        assert.equal(changed.responds_to, `issue_comment:${note.id}`);
        assert.notEqual(changed.review_basis, review_basis);
        stale(await run(file), "before_review");
        reviewer.push = true;
      }
      await context.answers("approved", { finding_statuses: "F1=resolved" });
      assert.equal((await run(file)).result, "posted");
      clean(world);
      await context.answers("approved", {}, "consistency-review");
      assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
      const report = `issue_comment:${world.comment(finalReport((await read()).final_reports.basis)).id}`;
      const ready = await read();
      assert.deepEqual([ready.next, ready.review.findings[0].status, ready.final_reports.current], ["final_confirmation", "resolved", [report]]);
      for (const change of ["edit", "edit-head", "delete", "revoke"]) {
        if (change.startsWith("edit")) world.edited.add(reply.node_id);
        reply.body = change === "edit-head" ? body.replace(world.head, world.base) : body;
        if (change === "delete") world.comments.splice(world.comments.indexOf(reply), 1);
        reviewer.push = change !== "revoke";
        const results = [await read()];
        // An edit or a lost permission remains visible without the original delivery log.
        if (!withIssue && change !== "delete") results.push(await read(join(context.directory, "other-home")));
        await t.test(change, () => {
          for (const held of results) {
            assert.deepEqual([held.next, held.review.findings[0].status, held.consistency.valid], ["review", "open", false]);
            assert.deepEqual([held.final_reports.current, held.final_reports.outdated], [[], [report]]);
            assert.deepEqual(held.request.code.carried, [{ id: "F1", event: first.comment.id, workflow_id: WORKFLOW }]);
          }
        });
        world.edited.delete(reply.node_id);
        if (change === "delete") world.comments.splice(world.comments.indexOf(note), 0, reply);
      }
    });
  });
}

for (const required of ["yes", "no"]) {
  test(`losing a successful retest restores the earlier failure on an unlinked PR (required: ${required})`, async () => {
    await lab(async (context) => {
      const { world } = context;
      const { read } = unlinked(context);
      const fields = { required, head_sha: world.head, workflow_id: WF2 };
      const answer = (checks) => userResult("verification", { ...fields, checks, verified_sha: world.head });
      world.comment(checkRequest("V1=not_checked", fields));
      const failure = world.comment(answer("V1=failed"));
      const success = world.comment(answer("V1=passed"));
      world.comment("Thanks for the update.");
      const pr = unlinked(context);
      await context.answers("approved", { workflow_id: "33333333-3333-4333-8333-333333333333" });
      assert.equal((await pr.run(await pr.request())).result, "posted");
      world.comment("Please check again.");
      await context.answers("changes_requested");
      assert.equal((await pr.run(await pr.request())).result, "posted");
      world.comment(followup("not_applied", "F1=not_applied", { reviewed_head_sha: world.head, result_head_sha: world.head }));
      const { report } = await reported(context, true, false, { finding_statuses: "F1=resolved" });

      const replay = world.comment(success.body);
      const ready = await read();
      const [request] = ready.user_requests;
      assert.deepEqual([request.result_event, request.verified[0].result_event], [`issue_comment:${replay.id}`, `issue_comment:${success.id}`]);
      assert.deepEqual([ready.next, ready.consistency.valid, ready.final_reports.current], ["final_confirmation", true, [report]]);
      world.comments.pop();
      assert.deepEqual((await read()).final_reports.current, [report]);
      world.edited.add(success.node_id);
      const away = await read(join(context.home, "empty"));
      assert.deepEqual([away.next, away.final_reports.current], ["review", []]);
      assert.equal(away.review.findings[0].status, "open");
      world.edited.delete(success.node_id);
      world.comments.splice(world.comments.indexOf(success), 1);
      const held = await read();
      const [check] = held.user_requests[0].verified;
      assert.deepEqual([check.result, check.verified_sha, check.result_event], ["failed", world.head, `issue_comment:${failure.id}`]);
      assert.deepEqual([held.next, held.consistency.valid, held.final_reports.current, held.final_reports.outdated], ["review", false, [], [report]]);
    });
  });
}

for (const withIssue of [true, false]) {
  test(`a fresh review can verify the restored failure (linked: ${withIssue})`, async () => {
    await lab(async (context) => {
      const { world } = context;
      const fields = { required: "no", head_sha: world.head, workflow_id: WF2 };
      world.comment(checkRequest("V1=not_checked", fields));
      const result = (checks) => world.comment(userResult("verification", { ...fields, checks, verified_sha: world.head }));
      result("V1=failed");
      world.edited.add(result("V1=passed").node_id);
      world.comment("Reassess with failure visible.");
      const pr = withIssue ? await linked(context) : unlinked(context);
      assert.equal((await pr.read()).user_requests[0].verified[0].result, "failed");
      await context.answers();
      assert.equal((await pr.run(await pr.request())).result, "posted");
      assert.equal((await pr.read()).next, "cleanup");
    });
  });
}

test("replaying an Issue verification preserves the Issue version and PR review terms", async () => {
  await lab(async (context) => {
    const { read, comment } = await linked(context);
    const fields = { workflow_id: "none", head_sha: (await read(45)).target.issue_version };
    const pass = (verified_sha) => userResult("verification", { ...fields, checks: "V1=passed", verified_sha });
    const terms = async () => [(await read(45)).target.issue_version, (await read()).request.review_basis];
    comment(checkRequest("V1=not_checked", fields));
    comment(pass(context.world.head));
    const original = await terms();
    assert.match(original[1], /^[a-f0-9]{64}$/);
    comment(pass(context.world.head));
    assert.deepEqual(await terms(), original);
    comment(pass(context.world.base));
    assert.notDeepEqual(await terms(), original);
  });
});

for (const withIssue of [true, false]) {
  test(`only the same verification and commit preserve a confirmed report (linked: ${withIssue})`, async () => {
    await lab(async (context) => {
      const { world } = context;
      const fields = { head_sha: world.head, workflow_id: WF2 };
      const answer = (checks, verified_sha = world.head) => userResult("verification", { ...fields, checks, verified_sha });
      const pass = answer("V1=passed");
      world.comment(checkRequest("V1=not_checked", fields));
      const original = world.comment(pass);
      const { read, report } = await reported(context, true, withIssue);
      for (const [body, unchanged] of [
        ["Ordinary comment", true], [pass, true],
        [answer("V1=failed"), false], [answer("V1=passed", world.base), false],
      ]) {
        const latest = world.comment(body);
        const seen = await read();
        assert.deepEqual([seen.next, seen.consistency.valid, seen.final_reports.current],
          unchanged ? ["final_confirmation", true, [report]] : ["review", false, []], body);
        if (body === pass) {
          const [request] = seen.user_requests;
          assert.deepEqual([request.result_event, request.verified[0].result_event], [`issue_comment:${latest.id}`, `issue_comment:${original.id}`]);
        }
        world.comments.pop();
      }
    });
  });

  const partial = "V1=passed,V2=not_checked";
  const both = "V1=passed,V2=passed";
  const cases = [["yes", partial, true], ["no", partial, true], ["no", partial, false], ["no", both, false]];
  for (const [required, first, completed] of cases) test(`a reissued check keeps the source of each measurement on replay (${withIssue}, ${required}, ${first}, ${completed})`, async () => {
    await lab(async (context) => {
      const { world } = context;
      const fields = { workflow_id: "none", head_sha: world.head, required };
      const ask = (action, request_id = REQ) =>
        world.comment(checkRequest("V1=not_checked,V2=not_checked", { ...fields, request_id }) + "\nV1: " + action);
      const answer = (request_id, checks, verified_sha = world.head) =>
        world.comment(userResult("verification", { ...fields, request_id, checks, verified_sha }));
      ask("login");
      const v1 = answer(REQ, first);
      ask("logout");
      ask("login", WORKFLOW);
      ask("logout", WF2);
      const v2 = completed ? answer(WORKFLOW, "V1=not_checked,V2=passed") : null;
      answer(WF2, both);
      if (required === "yes") answer(WORKFLOW, first);
      const { read, report } = await reported(context, true, withIssue);
      for (const checks of completed ? [first, both] : [first]) {
        const latest = answer(WORKFLOW, checks);
        const seen = await read();
        assert.deepEqual([seen.next, seen.consistency.valid, seen.final_reports.current], ["final_confirmation", true, [report]]);
        const request = seen.user_requests.find((item) => item.request_id === WORKFLOW);
        assert.equal(request.result_event, `issue_comment:${latest.id}`);
        const source = `issue_comment:${v1.id}`;
        assert.deepEqual(request.verified.map((item) => item.result_event), [source, v2 ? `issue_comment:${v2.id}` : first === both ? source : null]);
        world.comments.pop();
      }
      answer(WORKFLOW, first, world.base);
      assert.deepEqual((await read()).final_reports.outdated, [report]);
    });
  });

  test(`only a referenced outside verdict can displace a verified report after permission loss (linked: ${withIssue})`, async () => {
    await lab(async (context) => {
      const { read, report, reviewer } = await reported(context, true, withIssue);
      const { world } = context;
      const fields = { workflow_id: WORKFLOW, head_sha: world.head };
      for (const code of [false, true]) {
        const body = code ? review("changes_requested", "F1=open", fields, { mergeBase: world.mergeBaseOf(world.base, world.head) })
          : consistency("changes_requested", { ...fields, base_sha: world.base, finding_statuses: "F1=open" });
        if (reviewer) reviewer.push = true;
        const later = world.comment(body);
        if (reviewer) later.user.login = "reviewer";
        assert.equal((await read()).next, "followup");
        if (reviewer) reviewer.push = false;
        else later.user.login = "outsider";
        // No receipt or handoff identifies the outside verdict. The
        // independent approval still has all its own evidence.
        assert.deepEqual((await read()).final_reports.current, [report]);
        const basis = (await read()).final_reports.basis;
        world.comment(finalReport({ ...basis, [code ? "review_event" : "consistency_event"]: `issue_comment:${later.id}` }));
        const held = await read();
        assert.equal(held.next, code ? "review" : "consistency");
        assert.equal(held.consistency.valid, false);
        assert.ok(held.final_reports.outdated.includes(report));
        world.edited.add(later.node_id);
        later.body = "Removed";
        assert.deepEqual((await read()).final_reports.current, []);
        world.edited.delete(later.node_id);
        world.comments.pop();
        world.comments.pop();
      }
    });
  });

  test(`declining a reissued optional check cannot erase a measured failure (linked: ${withIssue})`, async () => {
    await lab(async (context) => {
      const { read } = await reported(context, true, withIssue);
      const { world } = context;
      const fields = { items: "F2", required: "no", head_sha: world.head };
      const ask = (item) => world.comment(checkRequest("V1=not_checked", item) + "\nV1: " + item.items);
      ask({ ...fields, items: "F1" });
      ask(fields);
      world.comment(userResult("verification", { ...fields, checks: "V1=failed", verified_sha: world.head }));
      assert.equal((await read()).next, "review");
      const fresh = { ...fields, request_id: WF2 };
      ask(fresh);
      world.comment(userResult("verification", { ...fresh, state: "declined", checks: "V1=not_checked" }));
      const seen = await read();
      assert.deepEqual([seen.next, seen.final_reports.current], ["review", []]);
    });
  });
}

function needsCheck(seen, report) {
  assert.deepEqual([seen.next, seen.ready_if_consistency_is_skipped], ["consistency", false]);
  assert.notEqual(seen.consistency.valid, true);
  assert.deepEqual([seen.final_reports.current, seen.final_reports.outdated], [[], [report]]);
}

test("neither passing nor withdrawing a later mandatory check restores the stale report", async () => {
  await lab(async (context) => {
    const { read, report } = await reported(context, true, false);
    const { world } = context;
    const head_sha = world.head;
    world.comment(checkRequest("V1=not_checked", { head_sha }));
    assert.equal((await read()).next, "user");
    for (const result of [
      { checks: "V1=passed", verified_sha: head_sha },
      { checks: "V1=not_checked", state: "withdrawn" },
    ]) {
      world.comment(userResult("verification", { head_sha, ...result }));
      const seen = await read();
      assert.equal(seen.user_requests[0].state, result.state ?? "answered");
      assert.deepEqual([seen.next, seen.consistency.valid, seen.final_reports.outdated], ["review", false, [report]]);
      world.comments.pop();
    }
  });
});

test("pending decisions prevent later checks from resolving findings or validating reports", async () => {
  await lab(async ({ world, status }) => {
    const fields = { workflow_id: WORKFLOW, head_sha: world.head, base_sha: world.base };
    world.comment(review("approved", "none", { workflow_id: WORKFLOW, head_sha: world.head },
      { mergeBase: world.mergeBaseOf(world.base, world.head) }));
    clean(world);
    world.comment(consistency("needs_user_decision", { ...fields, finding_statuses: "F1=open" }));
    world.comment(consistency("approved", { ...fields, finding_statuses: "F1=resolved" }));
    const report = world.comment(finalReport({ head_sha: world.head, base_sha: world.base, review_event: `issue_comment:${world.comments[0].id}`,
      consistency_event: `issue_comment:${world.comments.at(-1).id}` }));
    const held = await status();
    assert.equal(held.next, "user");
    assert.equal(held.consistency.valid, false);
    assert.equal(held.consistency.findings[0].status, "open");
    assert.deepEqual(held.final_reports.outdated, [`issue_comment:${report.id}`]);
  });
});

test("a changed requirement cannot validate an unlinked check that raced a mandatory wait", async () => {
  await lab(async (context) => {
    const { world, answers, gh } = context;
    const { run, read, request } = await reported(context, false, false);
    await answers("approved", {}, "consistency-review");
    const check = await request("consistency");
    const fields = { head_sha: world.head };
    world.onPost = () => world.comment(userRequest("waiting", fields));
    stale(await run(check, "consistency"), "after_post");
    world.onPost = null;
    assert.equal((await read()).next, "user");
    const wait = world.comments.pop();
    const erased = await read();
    assert.deepEqual([erased.next, erased.consistency.valid, erased.final_reports.current], ["consistency", false, []]);
    world.comments.push(wait);
    world.comment(userResult("criteria_change", { ...fields, state: "withdrawn" }));
    const seen = await read();
    assert.deepEqual([seen.next, seen.consistency.valid, seen.final_reports.current], ["review", false, []]);
    // The withdrawal now also binds the terms of an unlinked PR.
    assert.match(seen.request.review_basis, /^[a-f0-9]{64}$/);
    stale(await run(check, "consistency"), "before_review");
    assert.equal(gh.posted.length, 2);
    await answers("approved", { workflow_id: WF2 });
    assert.equal((await run(await request())).result, "posted");
    assert.equal((await read()).next, "consistency");
    await answers("approved", { workflow_id: WF2 }, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    assert.equal((await read()).next, "final_confirmation");
  });
});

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
    needsCheck(await read(), report);
    stale(await run(file, "consistency"), "before_review");
    context.world.poster = "maintainer";
    await context.answers("approved", {}, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    const confirmed = await read();
    assert.deepEqual([confirmed.next, confirmed.final_reports.current], ["final_confirmation", []]);
  });
});

for (const checked of [true, false]) {
  test(`a check interrupted after POST keeps the earlier ${checked ? "approval" : "skip"} invalid after its author loses push access`, async () => {
    await lab(async (context) => {
      const { read, report, request, reviewer, run, through } = await reported(context, checked);
      context.world.poster = "reviewer";
      await context.answers("changes_requested", { finding_statuses: "F1=open" }, "consistency-review");
      const file = await request("consistency");
      let posted = false;
      context.world.onPost = () => { posted = true; };
      const lost = await run(file, "consistency", {
        through: (args, options) => posted ? { code: 1, stdout: "", stderr: "gh: Bad Gateway (HTTP 502)" } : through(args, options),
      });
      assert.deepEqual([lost.result, lost.reason, lost.comment.id], ["failed", "post_not_verified", `issue_comment:${context.gh.posted.at(-1).id}`]);

      // Lose this request's delivery log before the first successful read.
      await rename(join(context.home, "logs", "records", lost.request_id), join(context.home, "old-attempts"));
      reviewer.push = false;
      needsCheck(await read(), report);
      stale(await run(file, "consistency"), "before_review");
    });
  });
}

test("a new code approval does not erase a check whose author lost push access", async () => {
  await lab(async (context) => {
    const { read, report, request, reviewer, run } = await reported(context, false);
    context.world.poster = "reviewer";
    await context.answers("changes_requested", { finding_statuses: "F1=open" }, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    reviewer.push = false;
    assert.equal((await read()).ready_if_consistency_is_skipped, false);

    context.world.poster = "maintainer";
    await context.answers("approved", { workflow_id: WF2 });
    assert.equal((await run(await request())).result, "posted");
    clean(context.world);
    needsCheck(await read(), report);
  });
});

test("an outsider cannot invalidate an approval by copying a check or posting a different verdict", async () => {
  await lab(async (context) => {
    const { read, report, request, run } = await reported(context, true);
    const before = await read();
    const check = context.gh.posted.at(-1).body;
    const forged = check.replace("decision: approved", "decision: changes_requested").replace("finding_statuses: none", "finding_statuses: F1=open");
    for (const body of [check, forged]) {
      context.world.comment(body, { user: { login: "outsider", type: "User" } });
      const seen = await read();
      assert.deepEqual([seen.next, seen.consistency.valid, seen.final_reports.current], ["final_confirmation", true, [report]]);
      assert.equal(seen.request.review_basis, before.request.review_basis);
      assert.equal(seen.request.discussion_changed, false);
    }
    const file = await request("consistency");
    const id = requestId({ repository: REPOSITORY, number: 7, ...parseRequest(await readFile(file, "utf8")) });
    context.world.comment(requestIdLine(id), { user: { login: "outsider", type: "User" } });
    context.world.beforePost = () => context.world.comment(check, { user: { login: "outsider", type: "User" } });
    assert.equal((await run(file, "consistency")).result, "posted");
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

test("erasing a later linked review cannot revive an earlier resolution of F1", async () => {
  await lab(async (context) => {
    const { world, answers } = context;
    const { read, request, run } = await linked(context);
    world.nextId = 99;
    await answers("changes_requested");
    const first = await run(await request());
    assert.equal(first.result, "posted");
    world.comment(followup("not_applied", "F1=not_applied", { reviewed_head_sha: world.head, result_head_sha: world.head }));
    await answers("approved", { finding_statuses: "F1=resolved" });
    assert.equal((await run(await request())).result, "posted");
    clean(world);
    await answers("approved", {}, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    const report = `issue_comment:${world.comment(finalReport((await read()).final_reports.basis)).id}`;
    assert.deepEqual((await read()).final_reports.current, [report]);
    world.comment("Please check this finding again.");
    await answers("changes_requested", { workflow_id: WF2 });
    assert.equal((await run(await request())).result, "posted");
    const last = world.comments.at(-1);
    last.body = "訂正";
    world.edited.add(last.node_id);
    world.comment("Please repeat the review.");
    const held = await read();
    assert.deepEqual([held.next, held.final_reports.current, held.final_reports.outdated], ["review", [], [report]]);
    await answers("approved", { workflow_id: "33333333-3333-4333-8333-333333333333" });
    const missing = await run(held.request.code.carried.length ? await carrying(context, read, "code") : await request());
    assert.deepEqual([held.review.findings[0].status, held.request.code.carried, missing.result, missing.reason],
      ["open", [{ id: "F1", event: first.comment.id, workflow_id: WORKFLOW }], "invalid_output", "open_finding_not_named"]);
  });
});

test("losing the latest proof cannot revive an old receipt", async () => {
  await lab(async (context) => {
    const { read, report } = await reported(context, true);
    await rename(join(context.home, "logs", "latest"), join(context.home, "old-proofs"));
    const seen = await read();
    assert.equal(seen.next, "review");
    assert.deepEqual(seen.final_reports.outdated, [report]);
    assert.deepEqual(seen.final_reports.current, []);
  });
});

for (const kind of ["code", "consistency"]) {
  const type = kind === "code" ? "review" : "consistency-review";
  for (const withIssue of [true, false]) {
    test(`editing a later ${kind} answer cannot revive a final report (linked: ${withIssue})`, async () => {
      await lab(async (context) => {
        const { read, report, request, run } = await reported(context, true, withIssue);
        context.world.comment("Additional feedback");
        const workflow_id = kind === "code" ? WF2 : WORKFLOW;
        await context.answers("changes_requested", { workflow_id, finding_statuses: "F1=open" }, type);
        const later = await run(await request(kind), kind);
        assert.equal(later.result, "posted");
        const last = context.world.comments.at(-1);
        context.world.edited.add(last.node_id);
        last.body += "\n訂正";
        const seen = await read();
        assert.equal(seen.next, kind === "code" ? "review" : "consistency");
        assert.deepEqual([seen.final_reports.current, seen.final_reports.outdated], [[], [report]]);
        assert.equal(seen.ready_if_consistency_is_skipped, false);
      });
    });
  }

  test(`losing permission on the latest ${kind} cannot revive a rework agreement`, async () => {
    await lab(async (context) => {
      const { read, request, run, reviewer } = await linked(context);
      if (kind === "consistency") {
        await context.answers();
        assert.equal((await run(await request())).result, "posted");
        clean(context.world);
      }
      await context.answers("changes_requested", { finding_statuses: "F1=open" }, type);
      const first = await run(await request(kind), kind);
      assert.equal(first.result, "posted");
      const { head } = context.world;
      context.world.comment(followup("not_applied", "F1=not_applied", { workflow_id: WORKFLOW, reviewed_head_sha: head, result_head_sha: head }));
      context.world.poster = "reviewer";
      assert.equal((await run(await request(kind), kind)).result, "posted");
      reviewer.push = false;
      const seen = await read();
      const side = kind === "code" ? seen.review : seen.consistency;
      assert.ok(side.unverified_answers.includes(first.comment.id));
      assert.equal(side.rework_basis, null);
      if (kind === "consistency") assert.equal(side.valid, false);
    });
  });
}

for (const kind of ["code", "consistency"]) {
  test(`a new ${kind} request can replace a revoked post when only the latest reference remains`, async () => {
    await lab(async (context) => {
      const { read, request, run, reviewer } = await linked(context);
      if (kind === "consistency") {
        await context.answers();
        assert.equal((await run(await request())).result, "posted");
        clean(context.world);
      }
      context.world.poster = "reviewer";
      const type = kind === "code" ? "review" : "consistency-review";
      await context.answers("approved", {}, type);
      const original = await request(kind);
      const lost = await run(original, kind);
      assert.equal(lost.result, "posted");
      reviewer.push = false;
      context.world.poster = "maintainer";
      await rename(join(context.home, "logs", "records", lost.request_id), join(context.home, "attempted"));
      await rename(lost.log, join(context.home, "previous"));
      const count = context.gh.posted.length;
      stale(await run(original, kind), "before_review");
      assert.equal(context.gh.posted.length, count);
      assert.equal((await read()).next, kind === "code" ? "review" : "consistency");
      await context.answers("approved", kind === "code" ? { workflow_id: WF2 } : {}, type);
      const fresh = await run(await request(kind), kind);
      assert.equal(fresh.result, "posted", fresh.reason);
      assert.notEqual(fresh.request_id, lost.request_id);
      assert.equal(context.gh.posted.length, count + 1);
    });
  });
}

test("a trusted comment lets a new reviewer replace a revoked approval missing its PR range", async () => {
  await lab(async (context) => {
    const { world } = context;
    const { read, request, reviewer, run, starts } = await linked(context);
    world.poster = "reviewer";
    await context.answers();
    const original = await request();
    const first = await run(original);
    assert.equal(first.result, "posted");

    const event = world.comments.at(-1);
    assert.match(event.body, /^- PR 全体の差分: /m);
    event.body = event.body.replace(/^- PR 全体の差分: .*\n/m, "");
    world.edited.add(event.node_id);
    reviewer.push = false;
    world.poster = "maintainer";
    // Keep the exact delivery reference even when the edited text no
    // longer matches latest and the diagnostic log is unavailable.
    await rename(first.log, join(context.home, "previous"));

    // Replaying the original request must not send it twice, even if a
    // newly built request would already have a different ID.
    const replay = await run(original);
    assert.ok(["stale", "duplicate"].includes(replay.result), replay.result);
    assert.deepEqual([await starts(), context.gh.posted.length], [1, 1]);
    const seen = await read();
    assert.deepEqual([seen.next, seen.review.latest], ["review", null]);

    const note = world.comment("前の承認が対象とした差分を確認できないため、再審査をお願いします。");
    assert.equal((await read()).request.responds_to, `issue_comment:${note.id}`);
    await context.answers("approved", { workflow_id: WF2 });
    const fresh = await run(await request());
    assert.equal(fresh.result, "posted", fresh.reason);
    assert.notEqual(fresh.request_id, first.request_id);
    const current = await read();
    assert.deepEqual([current.next, current.review.latest.event], ["cleanup", fresh.comment.id]);
  });
});

test("a copied review from another PR before our first review does not forbid a small skip", async () => {
  await lab(async (context) => {
    const { read, request, run } = await linked(context);
    const file = await request();
    const fields = parseRequest(await readFile(file, "utf8"));
    const other = requestId({ repository: REPOSITORY, number: 8, ...fields });
    const message = context.scope() + review("approved", "none", { workflow_id: WORKFLOW, head_sha: context.world.head });
    context.world.comment(`${message}\n<!-- coding-agent-review-basis:v1 ${fields.review_basis} -->\n${requestIdLine(other)}`, { user: { login: "outsider", type: "User" } });
    await context.answers("approved", { workflow_id: WF2 });
    assert.equal((await run(file)).result, "posted");
    clean(context.world);
    assert.equal((await read()).ready_if_consistency_is_skipped, true);
  });
});

// F1 and F2 have distinct IDs in this history, also in a new workflow.
async function carrying(context, read, kind) {
  const { review_basis, responds_to, outside_decision, [kind]: { workflow_id, previous_review, carried } } = (await read()).request;
  const carried_findings = carried.map(({ id, event }) => `${id}=${event}/${id}`).join(",");
  return context.request(kind, { review_basis, responds_to, outside_decision, workflow_id, previous_review, carried_findings });
}

for (const kind of ["code", "consistency"]) {
  test(`an unverified ${kind} resolution followed by an overtaken answer carries both open findings`, async () => {
    await lab(async (context) => {
      const { comment, read, request, run } = await linked(context);
      if (kind === "consistency") {
        await context.answers();
        assert.equal((await run(await request())).result, "posted");
        clean(context.world);
      }
      const type = kind === "code" ? "review" : "consistency-review";
      await context.answers("changes_requested", { finding_statuses: "F1=open" }, type);
      const raised = await run(await request(kind), kind);
      assert.equal(raised.result, "posted");
      const { head } = context.world;
      context.world.comment(followup("not_applied", "F1=not_applied", { workflow_id: WORKFLOW, reviewed_head_sha: head, result_head_sha: head }));
      await context.answers("approved", { finding_statuses: "F1=resolved" }, type);
      context.world.beforePost = () => comment("Issue の条件も確認してください。");
      stale(await run(await request(kind), kind), "after_post");
      const original = { id: "F1", event: raised.comment.id, workflow_id: WORKFLOW };
      assert.deepEqual((await read()).request[kind].carried, [original]);

      // The next answer also says F1 is resolved, and raises a new F2.
      // The PR comment prevents that answer from confirming either change.
      const workflow_id = kind === "code" ? WF2 : WORKFLOW;
      await context.answers("changes_requested", { workflow_id, finding_statuses: "F1=resolved,F2=open" }, type);
      context.world.beforePost = () => context.world.comment("追加で確認してください。");
      const overtaken = await run(await carrying(context, read, kind), kind);
      stale(overtaken, "after_post");
      context.world.beforePost = null;
      const seen = await read();
      assert.ok(seen.diagnostics.some((item) => item.event === overtaken.comment.id && item.problem === "outdated_request"));
      const carried = [...seen.request[kind].carried].sort((a, b) => a.id.localeCompare(b.id));
      assert.deepEqual(carried, [original, { id: "F2", event: overtaken.comment.id, workflow_id }]);

      const count = context.gh.posted.length;
      const next = kind === "code" ? "33333333-3333-4333-8333-333333333333" : WORKFLOW;
      await context.answers("approved", { workflow_id: next, finding_statuses: "F2=resolved" }, type);
      const missing = await run(await carrying(context, read, kind), kind);
      assert.deepEqual([missing.result, missing.reason, missing.detail], ["invalid_output", "open_finding_not_named", "open findings not named: F1"]);
      assert.equal(context.gh.posted.length, count);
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
