import assert from "node:assert/strict";
import { test } from "node:test";
import { status } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { readIssue, readPullRequest } from "../../skills/dev-cycle/scripts/lib/read.mjs";
import { checkRequest, finalReport, userRequest, userResult, WF2 } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { lab } from "./review-lab.mjs";

async function prepareCheck(context, project) {
  await context.answers();
  assert.equal((await project.run(await project.request())).result, "posted");
  clean(context.world);
  await context.answers("approved", {}, "consistency-review");
  return project.request("consistency");
}

test("reusing an answered Issue request ID for a different finding suspends the approval until corrected", async () => {
  await lab(async (context) => {
    const project = await linked(context);
    const { comment, read, run, starts } = project;
    const first = { workflow_id: "none", head_sha: (await read(45)).target.issue_version, items: "F1" };
    comment(userRequest("waiting", first));
    comment(userResult("decision", first));
    const check = await prepareCheck(context, project);
    assert.equal((await run(check, "consistency")).result, "posted");
    const ready = await read();
    const report = `issue_comment:${context.world.comment(finalReport(ready.final_reports.basis)).id}`;
    comment(userRequest("waiting", first));
    const repeated = await read();
    assert.deepEqual([repeated.next, repeated.request.review_basis, repeated.final_reports.current], ["final_confirmation", ready.request.review_basis, [report]]);

    const second = { ...first, head_sha: (await read(45)).target.issue_version, items: "F2" };
    comment(userRequest("waiting", second));
    const issue = await read(45);
    assert.deepEqual(issue.user_requests.map(({ items, state }) => [items, state]), [["F1", "answered"]]);
    assert.equal(issue.diagnostics.filter(({ problem }) => problem === "repeated_user_request").length, 2);
    const held = await read();
    assert.deepEqual([held.next, held.request.review_basis, held.final_reports.current, held.final_reports.outdated], ["user", null, [], [report]]);
    assert.ok(held.state_reasons.includes("linked_issue_blocked"));
    stale(await run(check, "consistency"), "before_review");
    assert.deepEqual([await starts(), context.gh.posted.length], [2, 2]);

    comment(userResult("decision", second));
    assert.equal((await read()).next, "user");
    const corrected = { ...second, request_id: WF2 };
    comment(userRequest("waiting", corrected));
    assert.equal((await read()).next, "user");
    comment(userResult("decision", corrected));
    const resumed = await read();
    assert.equal(resumed.next, "review");
    assert.match(resumed.request.review_basis, /^[a-f0-9]{64}$/);
    assert.notEqual(resumed.request.review_basis, ready.request.review_basis);
    assert.deepEqual(resumed.final_reports.current, []);
    await context.answers("approved", { workflow_id: WF2 });
    assert.equal((await run(await project.request())).result, "posted");
  });
});

test("a repeated request must refer to the same target, requirement and checks", async () => {
  await lab(async (context) => {
    const { read } = await linked(context);
    const { world } = context;
    const first = { head_sha: world.head, items: "F1,F2" };
    world.comment(userRequest("waiting", first));
    world.comment(userResult("decision", first));
    const original = (await read()).request.review_basis;
    assert.ok(original);
    world.comment(userRequest("waiting", { ...first, items: "F2,F1" }));
    assert.equal((await read()).request.review_basis, original);
    for (const record of [
      userRequest("waiting", { ...first, items: "F1" }),
      userRequest("waiting", { ...first, required: "no" }),
      userRequest("waiting", { ...first, workflow_id: WF2 }),
      userRequest("waiting", { ...first, head_sha: world.base }),
      userRequest("waiting", { ...first, consistency_event: "issue_comment:10" }),
      checkRequest("V1=not_checked", first),
    ]) {
      world.comment(record);
      assert.equal((await read()).request.review_basis, null, record);
      world.comments.pop();
    }
    // An earlier answer for this target cannot correct a later collision.
    world.comment(userRequest("waiting", { ...first, request_id: WF2, required: "no" }));
    assert.ok((await read()).request.review_basis);
    world.comment(userRequest("waiting", { ...first, request_id: WF2 }));
    assert.equal((await read()).request.review_basis, null);
  });
});

test("repeating a check number with new instructions cannot reuse a verified report", async () => {
  await lab(async (context) => {
    const project = await linked(context);
    const { world } = context;
    const { read, run } = project;
    const fields = { head_sha: world.head, workflow_id: "none" };
    const check = (text, extra) => checkRequest("V1=not_checked", { ...fields, ...extra }) + "\nV1: " + text;
    const answer = (extra) => userResult("verification", { ...fields, checks: "V1=passed", verified_sha: world.head, ...extra });
    world.comment(check("login"));
    world.comment(answer());
    const file = await prepareCheck(context, project);
    assert.equal((await run(file, "consistency")).result, "posted");
    const report = world.comment(finalReport((await read()).final_reports.basis));
    world.comment(check("login"));
    assert.deepEqual((await read()).final_reports.current, [`issue_comment:${report.id}`]);
    world.comment(check("logout"));
    const held = await read();
    assert.deepEqual([held.next, held.request.review_basis, held.final_reports.current], ["user", null, []]);
    world.comment(check("logout", { request_id: WF2 }));
    assert.equal((await read()).next, "user");
    world.comment(answer({ request_id: WF2 }));
    assert.equal((await read()).next, "review");
  });
});

for (const where of ["pr", "issue"]) {
  test(`editing or correcting a second check on the ${where} cannot overwrite an earlier refusal`, async () => {
    await lab(async (context) => {
      const { world } = context;
      const { comment, read, comments, reviewer } = await linked(context);
      const issue = where === "issue";
      const post = issue ? comment : (body) => world.comment(body);
      const fields = { workflow_id: "none", head_sha: issue ? (await read(45)).target.issue_version : world.head };
      const ask = (action, extra) => checkRequest("V1=not_checked", { ...fields, ...extra }) + "\nV1: " + action;
      const pass = (extra) => userResult("verification", { ...fields, checks: "V1=passed", verified_sha: world.head, ...extra });
      const corrected = { request_id: WF2 };
      post(ask("login"));
      post(userResult("verification", { ...fields, checks: "V1=not_checked", state: "declined" }));
      post(ask("logout"));
      post(pass());
      const records = issue ? comments : world.comments;
      const states = async () => (await read(issue ? 45 : undefined)).user_requests.map(({ state, result_event }) => [state, result_event]);
      records[2].user.login = "reviewer";
      reviewer.push = false;
      // No evidence links the second question to an accepted operation.
      // Only the trusted answer with the original subject can end the refusal.
      const [unrelated] = records.splice(2, 1);
      const control = await states();
      assert.deepEqual(control, [["answered", `issue_comment:${records[2].id}`]]);
      records.splice(2, 0, unrelated);
      assert.deepEqual(await states(), control);
      assert.equal((await read()).next, "review");
      reviewer.push = true;
      assert.equal((await states())[0][0], "declined");
      for (const question of [records[0], records[2]]) {
        world.edited.add(question.node_id);
        assert.equal((await read()).next, "user");
        if (question === records[2]) {
          const original = question.body;
          question.body = original.replace("state: waiting", "state: waiting ");
          assert.deepEqual((await states())[0], ["declined", `issue_comment:${records[1].id}`]);
          world.edited.delete(question.node_id);
          assert.deepEqual((await states())[0], ["declined", `issue_comment:${records[1].id}`]);
          question.body = original;
        }
        world.edited.delete(question.node_id);
      }
      const first = records.shift();
      assert.equal((await read()).next, "user");
      records.unshift(first);

      post(ask("logout", corrected));
      post(pass(corrected));
      assert.deepEqual(await states(), [["declined", `issue_comment:${records[1].id}`], ["answered", `issue_comment:${records[5].id}`]]);
      assert.equal((await read()).next, "user");
      // Even two confirmed successes cannot identify the old-ID reply.
      records[1].body = pass();
      assert.equal((await states())[0][1], `issue_comment:${records[1].id}`);
      assert.equal((await read()).next, "user");
      const target = await read(issue ? 45 : 7);
      assert.deepEqual(target.diagnostics.find((item) => item.candidates)?.candidates,
        [records[0], records[2]].map(({ id }) => `issue_comment:${id}`));
      records[3].body = pass({ checks: "V1=failed" });
      assert.equal((await read()).next, "user");
      records[3].body = pass();
      post(pass());
      assert.equal((await read()).next, "user");
      // Control history with only the two individually addressed replies.
      records.pop();
      records.splice(3, 1);
      assert.equal((await read()).next, "review");
    });
  });

  test(`a malformed check list on the ${where} needs a later valid result for the same checks and findings`, async () => {
    await lab(async (context) => {
      const { world } = context;
      const { comment, read, comments } = await linked(context);
      const issue = where === "issue";
      const post = issue ? comment : (body) => world.comment(body);
      const fields = { workflow_id: "none", head_sha: issue ? (await read(45)).target.issue_version : world.head, items: "F1,F2" };
      const result = (checks, extra) => userResult("verification", { ...fields, checks, verified_sha: world.head, ...extra });
      post(checkRequest("V1=not_checked,V2=not_checked", fields));
      post(result("V1=passed, V2=passed"));
      assert.equal((await read()).next, "user");
      post(result("V1=passed,V2=passed"));
      const records = issue ? comments : world.comments;
      assert.equal((await read(issue ? 45 : undefined)).user_requests[0].result_event, `issue_comment:${records[2].id}`);
      assert.equal((await read()).next, "review");
      for (const different of [result("V1=passed, V3=passed"), result("V1=passed, V2=passed", { items: "F1,F3" })]) {
        records[1].body = different;
        assert.equal((await read()).next, "user");
      }
    });
  });
}

test("only the corrected request and answer for the same collision can clear an unmatched refusal", async () => {
  await lab(async (context) => {
    const { read, comment, comments } = await linked(context);
    const first = { workflow_id: "none", head_sha: (await read(45)).target.issue_version, items: "F1" };
    const other = { ...first, items: "F2" };
    comment(userRequest("waiting", first));
    comment(userRequest("waiting", other));
    comment(userResult("decision", { ...other, state: "declined" }));
    comment(userResult("decision", first));
    const lost = comments[1].node_id;
    context.world.edited.add(lost);
    assert.equal((await read()).request.review_basis, null);
    context.world.edited.delete(lost);
    assert.equal((await read()).request.review_basis, null);
    const corrected = { ...other, request_id: WF2 };
    comment(userRequest("waiting", corrected));
    assert.equal((await read()).request.review_basis, null);
    comment(userResult("decision", corrected));
    assert.equal((await read()).next, "review");
    context.world.edited.add(lost);
    assert.equal((await read()).request.review_basis, null);
  });
});

test("losing the request for a required refusal cannot restore a verified approval or its report", async () => {
  await lab(async (context) => {
    const project = await linked(context);
    const { comments, read, record, reviewer, run } = project;
    const check = await prepareCheck(context, project);
    assert.equal((await run(check, "consistency")).result, "posted");
    const ready = await read();
    const report = context.world.comment(finalReport(ready.final_reports.basis));
    assert.equal(ready.next, "final_confirmation");
    assert.deepEqual((await read()).final_reports.current, [`issue_comment:${report.id}`]);

    record("waiting");
    record("declined");
    const request = comments[0];
    request.user.login = "reviewer";
    for (const change of ["deleted", "edited", "lost permission"]) {
      if (change === "deleted") comments.shift();
      if (change === "edited") context.world.edited.add(request.node_id);
      if (change === "lost permission") reviewer.push = false;
      const issue = await read(45);
      assert.ok(issue.diagnostics.some((item) => item.problem === "user_request_result_without_request"), change);
      const resumed = await read();
      assert.deepEqual([resumed.next, resumed.request.review_basis, resumed.final_reports.current], ["user", null, []], change);
      assert.ok(resumed.state_reasons.includes("linked_issue_blocked"), change);
      if (change === "deleted") comments.unshift(request);
      context.world.edited.delete(request.node_id);
      reviewer.push = true;
    }
    record("withdrawn");
    assert.equal((await read()).next, "review");
  });
});

test("an unmatched required refusal at POST stops the check and its retry", async () => {
  await lab(async (context) => {
    const project = await linked(context);
    const check = await prepareCheck(context, project);
    context.world.onPost = () => project.record("declined");
    stale(await project.run(check, "consistency"), "after_post");
    stale(await project.run(check, "consistency"), "before_review");
    assert.deepEqual([await project.starts(), context.gh.posted.length], [2, 2]);
  });
});

test("unmatched required results stay on hold, and an optional result does not stop the pull request", async () => {
  await lab(async (context) => {
    const { comment, comments, read, record } = await linked(context);
    const version = (await read(45)).target.issue_version;
    for (const state of ["answered", "withdrawn", "declined"]) {
      record(state);
      assert.equal((await read()).next, "user", state);
      comments.length = 0;
      comment(userResult("decision", { state, head_sha: version, workflow_id: "none", required: "no" }));
      assert.equal((await read()).next, "review", state);
      comments.length = 0;
    }
  });
});

test("a malformed result is cleared only by a later accepted result for the same request", async () => {
  await lab(async (context) => {
    const { comment, read, record } = await linked(context);
    const target = { workflow_id: "none", head_sha: (await read(45)).target.issue_version };
    const correct = userResult("decision", target);
    record("waiting");
    comment(`\n${correct}`);
    assert.equal((await read()).request.review_basis, null);
    comment(correct);
    assert.equal((await read(45)).user_requests[0].state, "answered");
    assert.equal((await read()).next, "review");
    // Neither a prior answer nor a later one with another id can clear it.
    comment(`\n${correct}`);
    comment(userRequest("waiting", { ...target, request_id: WF2 }));
    comment(userResult("decision", { ...target, request_id: WF2 }));
    assert.equal((await read()).request.review_basis, null);
    comment(correct);
    assert.equal((await read()).next, "review");
  });
});

test("a malformed report posted after the check is ordinary feedback and changes the basis", async () => {
  await lab(async (context) => {
    const project = await linked(context);
    const check = await prepareCheck(context, project);
    const original = (await project.read()).request.review_basis;
    context.world.comment(finalReport());
    assert.equal((await project.read()).request.review_basis, original);
    context.world.onPost = () => context.world.comment(`追加で確認してください。\n${finalReport()}`);
    stale(await project.run(check, "consistency"), "after_post");
    const after = await project.read();
    assert.deepEqual(after.later_feedback, [`issue_comment:${context.world.comments.at(-1).id}`]);
    assert.notEqual(after.request.review_basis, original);
    stale(await project.run(check, "consistency"), "before_review");
    assert.deepEqual([await project.starts(), context.gh.posted.length], [2, 2]);
  });
});

test("linked stops and conditions-only explain the same missing, pending and declined requests", async () => {
  await lab(async (context) => {
    const { read, record, through, comments, comment, reviewer } = await linked(context);
    const check = async (reason, event) => {
      const result = await status(through, { target: { number: 45 }, conditionsOnly: true });
      assert.deepEqual(result.state_reasons, [reason]);
      assert.deepEqual((await read()).blocked_targets, [
        { kind: "issue", number: 45, reasons: [reason], events: [`issue_comment:${event}`] },
      ]);
    };
    record("answered");
    await check("unverified_record", 400);
    comments.length = 0;
    record("waiting");
    await check("user_request_waiting", 400);
    record("declined");
    await check("user_request_declined", 401);
    comments.length = 0;
    comment("Additional information");
    comments[0].user.login = "reviewer";
    reviewer.push = null;
    await check("permission_unverified", 400);
  });
});

test("an explicit pull request needs the Issue comments in full but not the timeline for choosing a pull request", async () => {
  await lab(async (context) => {
    const { through, read } = await linked(context);
    const fixed = { owner: "example", repo: "project", number: 7 };
    const capped = (list) => async (args, options) => {
      const [path, query] = args.at(-1).split("?");
      if (!path.endsWith(`/issues/45/${list}`)) return through(args, options);
      const page = Number(new URLSearchParams(query).get("page"));
      const rows = Array.from({ length: 100 }, (_, index) => list === "timeline" ? { event: "labeled" } : { id: page * 100 + index, updated_at: null });
      return { code: 0, stdout: JSON.stringify(rows), stderr: "" };
    };
    const timeline = capped("timeline");
    const issue = await readIssue(timeline, { ...fixed, number: 45 });
    assert.deepEqual(issue.status.state_reasons, ["pull_requests_incomplete"]);
    const pr = await readPullRequest(timeline, fixed, { home: context.home });
    assert.equal(pr.status.request.review_basis, (await read()).request.review_basis);
    const missing = await readPullRequest(capped("comments"), fixed, { home: context.home });
    assert.deepEqual([missing.status.next, missing.status.request.review_basis], ["user", null]);
    const conditions = await status(capped("comments"), { target: { ...fixed, number: 45 }, conditionsOnly: true });
    assert.deepEqual(conditions.state_reasons, ["events_incomplete"]);
    assert.deepEqual([conditions.target.issue_version, conditions.target.issue_version_without_body], [null, null]);
  });
});

for (const unavailable of ["issues/45/timeline", "pulls/8"]) {
  test(`an outage at ${unavailable} stops Issue selection but not verification of the explicit PR after POST`, async () => {
    await lab(async (context) => {
      const project = await linked(context);
      const selection = [];
      let outage = true;
      const through = async (args, options) => {
        const path = args.at(-1).split("?")[0];
        if (path.endsWith("/issues/45/timeline") || path.endsWith("/pulls/8")) selection.push(path);
        if (outage && path.endsWith(`/${unavailable}`)) return { code: 1, stderr: "gh: unavailable (HTTP 503)" };
        if (path.endsWith("/issues/45/timeline")) {
          const reply = await project.through(args, options);
          const entries = JSON.parse(reply.stdout);
          entries[0].source.issue.number = 8;
          return { ...reply, stdout: JSON.stringify(entries) };
        }
        if (path.endsWith("/pulls/8")) return { code: 0, stdout: JSON.stringify({ state: "open" }) };
        return project.through(args, options);
      };
      const issue = { owner: "example", repo: "project", number: 45 };
      await assert.rejects(status(through, { target: issue }), { code: "github", status: 503 });

      selection.length = 0;
      const conditions = () => status(through, { target: issue, conditionsOnly: true });
      const before = await conditions();
      assert.deepEqual(before.state_reasons, []);
      assert.deepEqual(before.target, (await project.read(45)).target);
      outage = false;
      context.world.onPost = () => { outage = true; };
      await context.answers();
      const file = await project.request();
      assert.equal((await project.run(file, "code", { through })).result, "posted");
      assert.equal((await project.run(file, "code", { through })).result, "duplicate");
      // A handoff reads the fixed PR and its Issue independently. A
      // required refusal stops both even when the Issue version is unchanged.
      project.record("waiting");
      project.record("declined");
      const resumed = await conditions();
      assert.deepEqual(resumed.target, before.target);
      assert.deepEqual(resumed.state_reasons, ["user_request_declined"]);
      assert.equal(resumed.user_requests[0].state, "declined");
      assert.equal(resumed.events.length, 2);
      const pr = await readPullRequest(through, { ...issue, number: 7 }, { home: context.home });
      assert.equal(pr.status.next, "user");
      assert.deepEqual(selection, []);
      assert.deepEqual([await project.starts(), context.gh.posted.length], [1, 1]);
    });
  });
}
