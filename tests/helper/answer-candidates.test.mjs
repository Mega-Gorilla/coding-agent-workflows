import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLinkedIssues } from "../../skills/dev-cycle/scripts/lib/basis.mjs";
import { computeIssueStatus, computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { checkRequest, cleanup, consistency, finalReport, HEAD, marker, OLD, review, snapshot, userRequest, userResult, WF, WF2 } from "./fixtures.mjs";
import { clean, linked } from "./linked-lab.mjs";
import { history } from "./review-history.mjs";
import { lab } from "./review-lab.mjs";

async function statusOf(comments, withIssue, issueComments = []) {
  const data = snapshot(comments);
  if (withIssue) data.pr.body = marker("issue-link", { issue: 45, scope: "partial" });
  const status = computeStatus(data);
  await checkLinkedIssues({ snapshot: data, status }, () => {
    const issue = { ...snapshot(issueComments), number: 45, issue: { title: "T", body: "B", state: "open" }, mentions: [] };
    return { snapshot: issue, status: computeIssueStatus(issue) };
  });
  return status;
}

for (const withIssue of [false, true]) {
  test(`an optional F2 reply identifies one operation even if its request was repeated (linked: ${withIssue})`, async () => {
    const ask = (items, action) => checkRequest("V1=not_checked", { required: "no", items }) + "\nV1: " + action;
    const pass = userResult("verification", { required: "no", items: "F2", checks: "V1=passed", verified_sha: HEAD });
    const requests = [ask("F1", "login"), ask("F2", "logout")];
    for (const extra of [[], [ask("F2", "logout")]]) {
      const s = await statusOf([...requests, ...extra, pass], withIssue);
      assert.equal(s.next, "review");
      assert.deepEqual(s.user_requests.map((q) => [q.items, q.state, q.request_event, q.verified[0].result_event]), [
        ["F1", "waiting", "issue_comment:100", null],
        ["F2", "answered", "issue_comment:101", `issue_comment:${102 + extra.length}`],
      ]);
    }
    const held = await statusOf([...requests, ask("F2", "refresh"), pass], withIssue);
    assert.equal(held.next, "user");
    assert.deepEqual(held.diagnostics.find((d) => d.candidates).candidates, ["issue_comment:101", "issue_comment:102"]);
  });

  for (const kind of ["decision", "criteria_change"]) {
    test(`a required ${kind} whose request disappeared cannot use an earlier workflow's ID (linked: ${withIssue})`, async (t) => {
      const world = await history(t, withIssue);
      const { add, read, comments } = world;
      add(userRequest("waiting", { workflow_id: "none" }));
      const first = add(userResult("decision", { workflow_id: "none" }));
      const report = await approve(world);
      const ask = add(userRequest("waiting", { workflow_id: WF2 }));
      const answer = add(userResult(kind, { workflow_id: WF2 }));
      assert.equal((await read()).next, "user");
      comments.splice(comments.indexOf(ask), 1);
      const held = await read();
      assert.deepEqual([held.next, held.consistency.valid, held.final_reports.current, held.final_reports.outdated], ["user", false, [], [report]]);
      assert.deepEqual(held.blocked_targets[0].events, [answer.id]);
      assert.deepEqual(held.user_requests.map((q) => q.result_event), [first.id]);
    });
  }

  test(`a missing request in another workflow leaves its refusal separate from the answer (linked: ${withIssue})`, async () => {
    const ask = userRequest("waiting");
    const answer = userResult("decision");
    const refusal = userResult("decision", { workflow_id: WF2, state: "declined" });
    for (const history of [[ask, answer, refusal], [ask, refusal, answer]]) {
      const held = await statusOf(history, withIssue);
      assert.equal(held.next, "user");
      assert.deepEqual(held.user_requests.map(({ state, result_event }) => [state, result_event]),
        [["answered", `issue_comment:${100 + history.indexOf(answer)}`]]);
      assert.deepEqual(held.blocked_targets[0].events, [`issue_comment:${100 + history.indexOf(refusal)}`]);
    }
    const optional = userResult("decision", { workflow_id: WF2, state: "declined", required: "no" });
    assert.equal((await statusOf([ask, answer, optional], withIssue)).next, "review");
  });

  test(`an Issue version cannot release a refusal on a PR, but a different commit can (linked: ${withIssue})`, async () => {
    const wrong = { head_sha: "sha256:" + "0".repeat(64) };
    const posts = [userRequest("waiting"), userResult("decision", { state: "declined" })];
    for (const state of ["answered", "withdrawn"]) {
      const history = [...posts, userResult("decision", { ...wrong, state })];
      const held = await statusOf(history, withIssue);
      assert.deepEqual([held.next, held.user_requests[0].state, held.user_requests[0].result_event],
        ["user", "declined", "issue_comment:101"]);
      assert.equal(held.events[2].used, false);
      const resumed = await statusOf([...history, userResult("decision", { head_sha: OLD })], withIssue);
      assert.deepEqual([resumed.next, resumed.user_requests[0].result_head_sha], ["review", OLD]);
    }
    const misplaced = await statusOf([userRequest("waiting", wrong), userResult("decision")], withIssue);
    assert.deepEqual([misplaced.next, misplaced.user_requests], ["user", []]);
  });

  test(`revoking the optional F2 requester leaves F1 declined until it is answered (linked: ${withIssue})`, async () => {
    const required = { items: "F1" };
    const other = { workflow_id: WF2, required: "no", items: "F2" };
    const answer = userResult("decision", required);
    const history = [userRequest("waiting", required), answer,
      { body: userRequest("waiting", other), author: "outsider" },
      userResult("decision", { ...required, state: "declined" }), userResult("decision", other)];
    const held = await statusOf(history, withIssue);
    assert.equal(held.next, "user");
    assert.deepEqual(held.user_requests.map(({ state, result_event }) => [state, result_event]), [["declined", "issue_comment:103"]]);
    const resumed = await statusOf([...history, answer], withIssue);
    assert.deepEqual([resumed.next, resumed.user_requests[0].result_event], ["review", "issue_comment:105"]);
  });

  test(`distinct finding IDs identify a reply even when two operations reuse the same check number (linked: ${withIssue})`, async () => {
    const ask = (items, extra) => checkRequest("V1=not_checked", { items, ...extra }) + "\nV1: " + items;
    const pass = (items, extra) => userResult("verification", { items, checks: "V1=passed", verified_sha: HEAD, ...extra });
    const corrected = { request_id: WF2 };
    const posts = [ask("F1"), ask("F2"), checkRequest("V1=not_checked", { items: "F1", state: "declined" }),
      ask("F2", corrected), pass("F2", corrected)];
    const pending = await statusOf(posts, withIssue);
    assert.equal(pending.next, "user");
    assert.deepEqual(pending.user_requests.map((r) => [r.items, r.state]), [["F1", "declined"], ["F2", "answered"]]);
    const answered = await statusOf([...posts, pass("F1")], withIssue);
    assert.equal(answered.next, "review");
    assert.deepEqual(answered.user_requests.map((r) => r.verified[0].result_event), ["issue_comment:105", "issue_comment:104"]);
  });

  test(`matching measurements cannot identify which of three operations a reply was for (linked: ${withIssue})`, async () => {
    const actions = ["login", "logout", "refresh"];
    const ids = [WF, WF2, "44444444-4444-4444-8444-444444444444"];
    const ask = (action, fields) => checkRequest("V1=not_checked", fields) + "\nV1: " + action;
    const answer = (verified_sha, fields) => userResult("verification", { checks: "V1=passed", verified_sha, ...fields });
    const run = (order, sha = HEAD, middle) => {
      const posts = actions.map((action) => ask(action));
      for (const index of order) {
        const fields = { request_id: ids[index] };
        posts.push(ask(actions[index], fields), answer(sha, index === 1 ? { ...fields, ...middle } : fields));
      }
      return statusOf([...posts, answer(sha, { head_sha: OLD })], withIssue);
    };
    for (const order of [[0, 1, 2], [2, 0, 1]]) {
      const same = await run(order);
      assert.equal(same.next, "user");
      assert.deepEqual(same.diagnostics.find((d) => d.candidates)?.candidates, ["issue_comment:100", "issue_comment:101", "issue_comment:102"]);
      assert.deepEqual(same.user_requests.map((r) => r.result_event), ["issue_comment:104", "issue_comment:106", "issue_comment:108"]);
      assert.equal((await run(order, "unknown")).next, "user");
      assert.equal((await run(order, HEAD, { verified_sha: OLD })).next, "user");
      const failed = await run(order, HEAD, { checks: "V1=failed" });
      assert.equal(failed.next, "user");
      assert.deepEqual(failed.diagnostics.find((item) => item.candidates)?.candidates, ["issue_comment:100", "issue_comment:101", "issue_comment:102"]);
      assert.equal(failed.user_requests.find((item) => item.request_id === WF2).verified[0].result, "failed");
    }
  });
}

test("an Issue version includes both optional measurements that shared an ID", () => {
  const read = (posts) => computeIssueStatus({ ...snapshot(posts), issue: { title: "T", body: "B", state: "open" }, mentions: [] });
  const fields = { workflow_id: "none", required: "no", head_sha: read([]).target.issue_version };
  const ask = (items) => checkRequest("V1=not_checked", { ...fields, items });
  const pass = (items, verified_sha) => userResult("verification", { ...fields, items, checks: "V1=passed", verified_sha });
  const version = (a, b) => read([ask("F1"), ask("F2"), pass("F1", a), pass("F2", b)]).target.issue_version;
  const both = version(HEAD, HEAD);
  assert.notEqual(both, version(OLD, HEAD));
  assert.notEqual(both, version(HEAD, OLD));
});

test("replaying a conflicting request before or after its correction still leaves one correction", async () => {
  for (const where of ["unlinked", "linked", "issue"]) {
    const read = (history) => where === "issue" ? statusOf([], true, history) : statusOf(history, where === "linked");
    const fields = where === "issue" ? { head_sha: "sha256:" + "0".repeat(64), workflow_id: "none" } : {};
    const first = { ...fields, items: "F1" };
    const second = { ...fields, items: "F2" };
    const repeat = userRequest("waiting", second);
    const fix = (request_id) => [userRequest("waiting", { ...second, request_id }), userResult("decision", { ...second, request_id })];
    const history = [userRequest("waiting", first), userResult("decision", first), repeat,
      userResult("decision", { ...second, state: "declined" }), ...fix(WF2)];
    assert.equal((await read(history.slice(0, -1))).next, "user");
    for (const at of [3, 4, 5, 6]) {
      const replay = history.toSpliced(at, 0, repeat);
      assert.equal((await read(replay)).next, "review", `${where} at ${at}`);
    }
    assert.equal((await read([...history, repeat, ...fix(WF)])).next, "user");
    assert.equal((await read([...history, repeat + "\nOther instructions"])).next, "user");
  }
});

test("a malformed question can be corrected in place of the same operation only", async () => {
  const ask = (action) => checkRequest("V1=not_checked") + "\nV1: " + action;
  const bad = ask("login").replace("state: waiting", "state: waiting ");
  const pass = userResult("verification", { checks: "V1=passed", verified_sha: HEAD });
  for (const linked of [false, true]) {
    assert.equal((await statusOf([bad, ask("login"), pass], linked)).next, "review");
    assert.equal((await statusOf([bad, ask("logout"), pass], linked)).next, "user");
  }
});

test("an ambiguous reply cannot overwrite partial measurements made before the collision", async () => {
  for (const where of ["unlinked", "linked", "issue"]) {
    const fields = where === "issue" ? { head_sha: "sha256:" + "0".repeat(64), workflow_id: "none" } : {};
    const ask = (action, extra) => checkRequest("V1=not_checked,V2=not_checked", { ...fields, ...extra }) + "\nV1: " + action;
    const answer = (checks, extra) => userResult("verification", { checks, verified_sha: HEAD, ...fields, ...extra });
    const all = "V1=passed,V2=passed";
    for (const order of [[0, 1, 2], [2, 1, 0]]) {
      const actions = ["login", "logout", "refresh"];
      const ids = [WF, WF2, "44444444-4444-4444-8444-444444444444"];
      const [early, later] = order[0] === 0 ? ["V1=passed,V2=not_checked", "V1=not_checked,V2=passed"]
        : ["V1=not_checked,V2=passed", "V1=passed,V2=not_checked"];
      const posts = [ask("login"), answer(early), ask("logout"), ask("refresh")];
      for (const i of order) {
        const id = { request_id: ids[i] };
        posts.push(ask(actions[i], id), answer(i === 0 ? later : all, id));
      }
      const read = (history) => where === "issue" ? statusOf([], true, history) : statusOf(history, where === "linked");
      assert.equal((await read(posts)).next, "user");
      posts.push(answer(early, { request_id: WF }));
      assert.equal((await read(posts)).next, "review");
      for (const verified_sha of [HEAD, OLD, "unknown"]) {
        posts[1] = answer(early, { verified_sha });
        const held = await read([...posts, answer(all)]);
        assert.equal(held.next, "user");
        if (where !== "issue") {
          const login = held.user_requests.find((r) => r.request_event === "issue_comment:100");
          const first = login.verified.find((v) => v.result_event === "issue_comment:101");
          assert.equal(first.verified_sha, verified_sha === "unknown" ? null : verified_sha);
        }
      }
    }
  }
});

async function approve({ add, post, read }, workflow_id = WF) {
  await post("code", review("approved", "none", { workflow_id }));
  add(cleanup("clean"));
  await post("consistency", consistency("approved", { workflow_id }));
  const report = add(finalReport((await read()).final_reports.basis));
  assert.deepEqual((await read()).final_reports.current, [report.id]);
  return report.id;
}

for (const linked of [false, true]) {
  for (const loss of ["permission", "deleted"]) {
    test(`F22 a review cannot replace a required user decision (${loss}, linked: ${linked})`, async (t) => {
      const world = await history(t, linked);
      const { add, comments, permissions, read } = world;
      const ask = add(userRequest("waiting") + "\nAllow the trial?", "reviewer");
      const answer = add(userResult("decision"), "reviewer");
      const report = await approve(world);
      if (loss === "permission") permissions.reviewer = false;
      else comments.splice(0, 2);

      const held = await read();
      assert.equal(held.next, "user");
      assert.deepEqual(held.final_reports.outdated, [report]);
      assert.deepEqual(held.blocked_targets[0].events, [ask.id, answer.id]);
      assert.equal(held.consistency.valid, false);
      if (loss === "permission") {
        permissions.reviewer = true;
        assert.deepEqual((await read()).final_reports.current, [report]);
      } else {
        add(userRequest("waiting", { request_id: WF2 }));
        add(userResult("decision", { request_id: WF2 }));
        assert.equal((await read()).next, "user");
        add(ask.body);
        assert.equal((await read()).next, "user");
        add(userResult("decision"));
        assert.equal((await read()).next, "review");
        await approve(world, WF2);
      }
    });
  }
}

test("F22 a different question or an older answer cannot restore permission", async (t) => {
  const world = await history(t);
  const { add, comments, read } = world;
  const ask = add(userRequest("waiting") + "\nAllow the trial?");
  add(userResult("decision"));
  const latest = add(userResult("decision") + "\nUpdated scope");
  await approve(world);
  comments.splice(comments.indexOf(latest), 1);
  assert.equal((await read()).next, "user");
  comments.splice(0, 2);
  add(ask.body + " On another machine?");
  add(userResult("decision"));
  assert.equal((await read()).next, "user");
  comments.splice(-2);
  add(ask.body);
  add(userResult("operation"));
  assert.equal((await read()).next, "user");
  add(userResult("decision"));
  assert.equal((await read()).next, "review");
});

test("F22 an optional answer does not create a required decision", async (t) => {
  const world = await history(t);
  const optional = { required: "no" };
  world.add(userRequest("waiting", optional));
  world.add(userResult("decision", optional));
  await approve(world);
  world.comments.splice(0, 2);
  assert.equal((await world.read()).blocked_targets, undefined);
});

test("a later failure supersedes an unlinked approval, including when the optional request ID was reused", async (t) => {
  const fields = { required: "no" };
  const ask = (action) => checkRequest("V1=not_checked", fields) + "\nV1: " + action;
  const failed = userResult("verification", { ...fields, checks: "V1=failed", verified_sha: OLD });
  for (const requests of [[ask("login")], [ask("login"), ask("logout")]]) {
    const world = await history(t);
    const report = await approve(world);
    for (const body of requests) world.add(body);
    assert.deepEqual((await world.read()).final_reports.current, [report]);
    world.add(failed);
    const expired = await world.read();
    assert.deepEqual([expired.next, expired.final_reports.current], ["review", []]);
    await approve(world, WF2);
    assert.equal((await world.read()).next, "final_confirmation");
  }
});

test("two unanswered optional checks leave the approval and report intact until an actual failure arrives", async () => {
  await lab(async (context) => {
    const { read, request, run } = await linked(context);
    const { world } = context;
    await context.answers();
    assert.equal((await run(await request())).result, "posted");
    clean(world);
    await context.answers("approved", {}, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    const report = world.comment(finalReport((await read()).final_reports.basis));
    const fields = { required: "no", head_sha: world.head };
    for (const action of ["login", "logout"]) world.comment(checkRequest("V1=not_checked", fields) + "\nV1: " + action);
    const pending = await read();
    assert.deepEqual([pending.next, pending.final_reports.current], ["final_confirmation", [`issue_comment:${report.id}`]]);
    assert.ok(pending.diagnostics.some(({ problem }) => problem === "repeated_user_request"));
    const failure = world.comment(userResult("verification", { ...fields, checks: "V1=failed", verified_sha: world.base }));
    const failed = await read();
    assert.deepEqual([failed.next, failed.final_reports.current], ["review", []]);
    assert.deepEqual(failed.diagnostics.find(({ event }) => event === `issue_comment:${failure.id}`).failed, [{ check: "V1", verified_sha: world.base }]);
  });
});
