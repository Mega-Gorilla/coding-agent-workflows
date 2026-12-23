import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { checkRequest, cleanup, consistency, finalReport, followup, HEAD, review, userRequest, userResult, WF, WF2 } from "./fixtures.mjs";
import { clean, linked as linkIssue } from "./linked-lab.mjs";
import { history } from "./review-history.mjs";
import { lab } from "./review-lab.mjs";

const reply = (id) => followup("not_applied", id + "=not_applied", { reviewed_head_sha: HEAD });
const source = (id, event) => ({ id, event: event.id, workflow_id: WF });
const view = (s) => [s.next, s.consistency.valid, s.final_reports.current, s.final_reports.outdated];
const held = (s, report, next = "review") => assert.deepEqual(view(s), [next, false, [], [report]]);

for (const linked of [false, true]) {
  for (const withdrawal of [false, true]) {
    test(`F26 a lost ${withdrawal ? "withdrawal" : "decision"} needs confirmation (linked: ${linked})`, async (t) => {
      const h = await history(t, linked);
      if (withdrawal) {
        h.add(checkRequest("V1=not_checked,V2=not_checked"), "reviewer");
        h.add(userResult("verification", { checks: "V1=passed,V2=not_checked", verified_sha: HEAD }), "reviewer");
      } else h.add(userRequest("waiting"), "reviewer");
      const result = h.add(withdrawal
        ? userResult("verification", { checks: "V1=not_checked,V2=not_checked", state: "withdrawn" })
        : userResult("decision"), "reviewer");
      const id = await report(h);
      h.permissions.reviewer = false;
      const state = await h.read();
      held(state, id, "user");
      assert.ok(state.blocked_targets.some((block) => block.events.includes(result.id)));
      h.add(h.comments[0].body);
      h.add(result.body);
      held(await h.read(), id);
      await report(h, "none", [id]);
    });
  }

  test(`F28 losing a current optional answer does not require a decision (linked: ${linked})`, async (t) => {
    const h = await history(t, linked);
    h.add(userRequest("waiting", { required: "no" }));
    h.add(userResult("decision", { required: "no" }));
    const id = await report(h);
    h.comments.splice(1, 1);
    held(await h.read(), id);
  });
}

for (const [kind, request, answer] of [
  ["decision", userRequest("waiting"), userResult("decision")],
  ["withdrawn", checkRequest("V1=not_checked"), userResult("verification", { checks: "V1=not_checked", state: "withdrawn" })],
]) test(`F22 a lost ${kind} required answer still needs the user`, async (t) => {
  const h = await history(t);
  h.add(request);
  h.add(answer);
  const id = await report(h);
  h.comments.splice(0, 2);
  held(await h.read(), id, "user");
});

test("F1/F124 only a fresh decision can settle a required v1 result", async (t) => {
  for (const where of ["pr", "linked pr", "issue"]) for (const state of ["answered", "withdrawn"]) {
    const h = await history(t, where !== "pr");
    const side = where === "issue" ? h.issue : h;
    const fields = () => ({ workflow_id: "none", head_sha: side === h ? HEAD : side.read().target.issue_version });
    side.add(userRequest("waiting", fields()));
    side.add(userResult("decision", fields()) + "\nA");
    const result = side.add(userRequest(state, fields()) + "\nB");
    side.add(userResult("operation", fields()));
    const held = await h.read();
    const local = side === h ? held : side.read();
    assert.ok(local.diagnostics.some((d) => d.event === result.id && d.problem === "legacy_user_result"));
    assert.deepEqual([held.next, local.user_requests[0].state], ["user", "waiting"], where);
    side.add(userResult("decision", fields()) + "\nB");
    assert.equal((await h.read()).next, "review", where);
  }
});

test("losing the sources of a receipt cannot hide a failed measurement", async (t) => {
  const h = await history(t);
  const answer = ask(h, "none");
  answer("V1=failed");
  const passed = answer("V1=passed");
  h.add("Please review.");
  const id = await report(h);
  const root = join(h.home, "logs", "records");
  for (const request of await readdir(root)) {
    const dir = join(root, request);
    const path = join(dir, (await readdir(dir))[0]);
    const row = JSON.parse(await readFile(path, "utf8"));
    delete row.references_used;
    await writeFile(path, JSON.stringify(row));
  }
  h.comments.splice(h.comments.indexOf(passed), 1);
  const stopped = await h.read();
  held(stopped, id, "user");
  assert.ok(stopped.state_reasons.includes("record_damaged"));
});

test("an external verdict is a signal, not independent evidence of resolution", async (t) => {
  for (const findings of ["F1=resolved", "none"]) {
    const { add, read } = await history(t);
    const found = add(review("changes_requested", "F1=open"));
    add(reply("F1"));
    add(review("approved", findings));
    add(cleanup("clean"));
    add(consistency("approved"));
    const s = await read();
    assert.equal(s.next, "review");
    assert.deepEqual(s.request.code.carried, [source("F1", found)]);
    assert.equal(s.consistency.valid, false);
  }
});

for (const required of ["yes", "no"]) {
  test(`a failure before launch displaces a success behind the same comment (required: ${required})`, () => lab(async (context) => {
    const { world, gh } = context;
    const fields = { head_sha: world.head, required };
    const answer = (checks) => world.comment(userResult("verification", { ...fields, checks, verified_sha: world.head }));
    world.comment(checkRequest("V1=not_checked", fields));
    answer("V1=failed");
    const passed = answer("V1=passed");
    const replay = answer("V1=passed");
    world.comment("Please review.");
    const { request: { review_basis, responds_to }, user_requests: [check] } = await context.status();
    assert.equal(check.result_event, "issue_comment:" + replay.id);
    assert.equal(check.verified[0].result_event, "issue_comment:" + passed.id);
    const file = await context.request("code", { responds_to, review_basis });
    world.comments.splice(world.comments.indexOf(replay), 1);
    assert.equal((await context.status()).request.review_basis, review_basis);
    world.comments.splice(world.comments.indexOf(passed), 1);
    await context.answers();
    const result = await context.run(file);
    assert.deepEqual([result.reason, result.stage, (await context.calls()).length, gh.posted.length],
      ["review_basis_changed", "before_review", 0, 0]);
  }));
}

async function report({ add, post, read }, findings = "none", outdated = []) {
  await post("code", review("approved", findings));
  add(cleanup("clean"));
  await post("consistency", consistency("approved"));
  const id = add(finalReport((await read()).final_reports.basis)).id;
  assert.deepEqual(view(await read()), ["final_confirmation", true, [id], outdated]);
  return id;
}

for (const linked of [false, true]) {
  for (const kind of ["code", "consistency"]) {
    test(`F52 only our unverified bot delivery holds the earlier ${kind} approval (linked: ${linked})`, () => lab(async (context) => {
      const { home, world, gh, answers, calls } = context;
      const { run, read = context.status } = linked ? await linkIssue(context) : context;
      const request = async (type) => {
        const { responds_to, review_basis, [type]: { workflow_id } } = (await read()).request;
        return context.request(type, { workflow_id, responds_to, ...(review_basis ? { review_basis } : {}) });
      };
      const approve = async (type, workflow_id = WF) => {
        await answers("approved", { workflow_id }, type === "code" ? "review" : "consistency-review");
        const result = await run(await request(type), type);
        assert.equal(result.result, "posted", JSON.stringify(result));
      };
      await approve("code");
      clean(world);
      await approve("consistency");
      const report = "issue_comment:" + world.comment(finalReport((await read()).final_reports.basis)).id;
      const bot = { login: "helper[bot]", type: "Bot" };
      const code = kind === "code";
      world.comment(gh.posted[code ? 0 : 1].body, { user: bot });
      assert.deepEqual(view(await read()), ["final_confirmation", true, [report], []]);
      world.comment("Please check again.");
      const file = await request(kind);
      await answers("changes_requested", { finding_statuses: "F1=open", workflow_id: code ? WF2 : WF },
        code ? "review" : "consistency-review");
      world.onPost = () => { gh.posted.at(-1).user = bot; };
      const result = await run(file, kind);
      world.onPost = null;
      assert.ok(result.reason === "post_not_verified" ||
        (result.reason === "review_basis_changed" && result.stage === "after_post"), JSON.stringify(result));
      const path = join(home, "logs", "records", result.request_id, result.delivery_record.attempt_id + ".json");
      assert.equal(JSON.parse(await readFile(path, "utf8")).pending, true);
      const state = await read();
      held(state, report, code ? "review" : "consistency");
      assert.equal(state.ready_if_consistency_is_skipped, false);
      await run(file, kind);
      assert.deepEqual([(await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length], [3, 3]);
      world.comment("Repeat the unverified review.");
      const fresh = code ? "33333333-3333-4333-8333-333333333333" : WF;
      if (code) {
        await approve("code", fresh);
        clean(world);
      }
      await approve("consistency", fresh);
      assert.deepEqual(view(await read()), ["final_confirmation", true, [], [report]]);
    }));
  }
}

function ask({ add }, items) {
  const fields = { required: "no", items, workflow_id: items === "none" ? "none" : WF };
  add(checkRequest("V1=not_checked", fields));
  return (checks) => add(userResult("verification", { ...fields, checks, verified_sha: HEAD }));
}

function decision(add, head_sha = HEAD) {
  const fields = { head_sha, workflow_id: "none" };
  add(userRequest("waiting", fields));
  const a = add(userResult("decision", fields) + "\nA");
  const b = add(userResult("decision", fields) + "\nB");
  add("Thanks.");
  return { a, b };
}

for (const [stage, starts, posts] of [["before_review", 0, 0], ["after_review", 1, 0], ["after_post", 1, 1]]) {
  test(`a required decision changes during a consistency check: ${stage}`, () => lab(async (context) => {
    const { world, gh, status, answers } = context;
    const request = async (kind) => {
      const { responds_to, review_basis } = (await status()).request;
      return context.request(kind, { responds_to, ...(review_basis ? { review_basis } : {}) });
    };
    const { a, b } = decision((body) => world.comment(body), world.head);
    await answers();
    const code = await context.run(await request("code"));
    assert.equal(code.result, "posted", JSON.stringify(code));
    clean(world);
    await answers("approved", {}, "consistency-review");
    const file = await request("consistency");
    const edit = () => world.edited.add(b.node_id);
    if (stage === "after_post") world.beforePost = edit;
    const result = await context.run(file, "consistency", {
      run: async (command, args, options) => {
        const outcome = await runProcess(command, args, options);
        if ((stage === "before_review" && args.includes("fetch")) || (stage === "after_review" && args.includes("exec"))) edit();
        return outcome;
      },
    });
    const s = await status();
    const calls = (await context.calls()).filter((call) => call.args[0] === "exec");
    assert.equal(s.user_requests[0].result_event, "issue_comment:" + a.id);
    assert.deepEqual([result.result, result.stage, calls.length - 1, gh.posted.length - 1, s.next, s.consistency.valid],
      ["stale", stage, starts, posts, "user", false]);
    assert.ok(s.blocked_targets[0].events.includes("issue_comment:" + b.id));
  }));
}

for (const linked of [false, true]) {
  test(`editing the optional retest request restores its finding (linked: ${linked})`, async (t) => {
    const world = await history(t, linked);
    const { event } = await world.post("code", review("changes_requested", "F1=open"));
    world.add(reply("F1"));
    const answer = ask(world, "F1");
    const request = world.comments.at(-1);
    answer("V1=failed");
    answer("V1=passed");
    world.add("Please review.");
    const id = await report(world, "F1=resolved");
    request.edited = true;
    const s = await world.read();
    held(s, id);
    assert.deepEqual(s.request.code.carried, [source("F1", event)]);
    assert.equal(s.review.findings[0].status, "open");
  });

  test(`losing a retest requires fresh approvals in the new home (linked: ${linked})`, async (t) => {
    const world = await history(t, linked);
    const { home, comments, read, add, post } = world;
    const answer = ask(world, "none");
    const failure = answer("V1=failed");
    const pass = answer("V1=passed");
    add("Thanks.");
    const id = await report(world);
    comments.splice(comments.indexOf(pass), 1);
    const dir = join(home, "empty");
    for (const path of [home, dir]) {
      const s = await read(path);
      const [v] = s.user_requests[0].verified;
      assert.deepEqual([v.result, v.result_event], ["failed", failure.id]);
      held(s, id);
    }
    await post("code", review("approved", "none", { workflow_id: WF2 }), { dir });
    add(cleanup("clean"));
    await post("consistency", consistency("approved", { workflow_id: WF2 }), { dir });
    assert.deepEqual(view(await read(dir)), ["final_confirmation", true, [], [id]]);
  });

  test(`a missing reply restores its finding in either home (linked: ${linked})`, async (t) => {
    const world = await history(t, linked);
    const { home, comments, read, add, post } = world;
    const { event } = await post("code", review("changes_requested", "F1=open"));
    const lost = add(reply("F1"));
    add("Thanks.");
    const id = await report(world, "F1=resolved");
    comments.splice(comments.indexOf(lost), 1);
    for (const dir of [home, join(home, "empty")]) {
      const s = await read(dir);
      held(s, id);
      assert.deepEqual(s.request.code.carried, [source("F1", event)]);
    }
  });

  test(`an empty home cannot revive a report after a later check and target vanish (linked: ${linked})`, async (t) => {
    const world = await history(t, linked);
    const id = await report(world);
    world.add("Please check again.");
    await world.post("consistency", consistency("changes_requested", { finding_statuses: "F1=open" }));
    assert.equal((await world.read()).next, "followup");
    world.comments.splice(-2);
    held(await world.read(), id, "consistency");
    held(await world.read(join(world.home, "empty")), id);
  });

  for (const change of ["edited", "deleted"]) {
    test(`a corrected decision is ${change} behind a later comment (linked: ${linked})`, async (t) => {
      const world = await history(t, linked);
      const { a, b } = decision(world.add);
      assert.equal((await world.read()).user_requests[0].result_event, b.id);
      const id = await report(world);
      if (change === "edited") b.edited = true;
      else world.comments.splice(world.comments.indexOf(b), 1);
      const s = await world.read();
      assert.equal(s.user_requests[0].result_event, a.id);
      held(s, id, "user");
      assert.ok(s.blocked_targets[0].events.includes(b.id));
      world.add(userResult("decision", { workflow_id: "none" }) + "\nConfirmed again.");
      held(await world.read(), id);
    });
  }

  test(`a late failure restores a finding resolved before the final review (linked: ${linked})`, async (t) => {
    const world = await history(t, linked);
    const { home, add, post, read } = world;
    const first = await post("code", review("changes_requested", "F1=open"));
    add(reply("F1"));
    const answer = ask(world, "F1");
    const request = world.comments.at(-1);
    add("Thanks."); // Keep the review's responds_to intact when the request is edited.
    const second = await post("code", review("changes_requested", "F1=resolved,F2=open"));
    add(reply("F2"));
    const id = await report(world, "F2=resolved");
    const failure = answer("V1=failed");
    for (const edited of [false, true]) {
      request.edited = edited;
      for (const dir of [home, join(home, "empty")]) {
        const s = await read(dir);
        held(s, id);
        if (edited) assert.ok(s.diagnostics.some((d) => d.event === failure.id && d.failed?.[0].check === "V1"));
        assert.deepEqual(s.request.code.carried, [source("F1", first.event), source("F2", second.event)]);
      }
    }
  });
}
