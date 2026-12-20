import assert from "node:assert/strict";
import { test } from "node:test";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { prepareInput } from "../../skills/dev-cycle/scripts/lib/input.mjs";
import { whyNotToAsk } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { history } from "./review-history.mjs";
import { checkRequest, cleanup, consistency, finalReport, followup, review, revisionRequest, userRequest, userResult, WF2 } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { lab, PROJECT_CHAT, WORKFLOW } from "./review-lab.mjs";

test("a consistency decision stops both kinds of review even before the question is posted", async () => {
  await lab(async (context) => {
    const { read, request, run, starts } = await linked(context);
    await context.answers();
    assert.equal((await run(await request())).result, "posted");
    clean(context.world);
    await context.answers("needs_user_decision", {}, "consistency-review");
    const file = await request("consistency");
    const posted = await run(file, "consistency");
    assert.equal(posted.result, "posted", JSON.stringify(posted));
    assert.equal((await run(file, "consistency")).result, "duplicate");
    assert.deepEqual((await read()).consistency.pending_decisions, [posted.comment.id]);
    for (const kind of ["code", "consistency"]) {
      stale(await run(await request(kind), kind), "before_review");
    }
    assert.deepEqual([await starts(), context.gh.posted.length], [2, 2]);
  });
});

test("an unlinked check cannot be sent twice after the reviewer loses permission", async () => {
  await lab(async ({ answers, calls, gh, request, run, world }) => {
    await answers();
    assert.equal((await run(await request())).result, "posted");
    clean(world);
    const file = await request("consistency", { responds_to: `issue_comment:${world.comments.at(-1).id}` });
    await answers("approved", {}, "consistency-review");
    world.poster = "reviewer";
    let push = true;
    const through = (args, options) => args.at(-1).endsWith("/collaborators/reviewer/permission")
      ? { code: 0, stdout: JSON.stringify({ user: { permissions: { push } } }) } : gh(args, options);
    const send = () => run(file, "consistency", { through });
    assert.equal((await send()).result, "posted");
    assert.equal((await send()).result, "duplicate");
    push = false;
    world.poster = "maintainer";
    stale(await send(), "before_review");
    const last = world.comments.at(-1);
    last.body += "\n訂正";
    world.edited.add(last.node_id);
    stale(await send(), "before_review");
    last.body += "\n" + last.body.split("\n").find(line => line.startsWith("<!-- coding-agent-request-id:"));
    stale(await send(), "before_review");
    assert.deepEqual([(await calls()).filter(c => c.args[0] === "exec").length, gh.posted.length], [2, 2]);
  });
});

test("a lost request leaves its mandatory refusal in force even without an Issue", async () => {
  await lab(async ({ world, status, request, run, gh, calls }) => {
    const first = { items: "F1", head_sha: world.head };
    const second = { ...first, items: "F2" };
    const lost = world.comment(userRequest("waiting", second));
    world.comment(userResult("decision", { ...second, state: "declined" }));
    assert.equal((await status()).next, "user");
    world.comments.splice(world.comments.indexOf(lost), 1);
    const held = await status();
    assert.equal(held.next, "user");
    assert.ok(held.state_reasons.includes("user_request_ambiguous"));
    stale(await run(await request("code", { responds_to: held.request.responds_to })), "before_review");
    // An answer on another item with the lost ID cannot release the refusal.
    const refusal = world.comments.pop();
    world.comment(userRequest("waiting", first));
    world.comment(userResult("decision", first));
    world.comment(refusal.body);
    const other = await status();
    assert.equal(other.next, "user");
    stale(await run(await request("code", { responds_to: other.request.responds_to })), "before_review");
    assert.deepEqual([await calls(), gh.posted], [[], []]);
  });
});

test("on an unlinked PR a required refusal stops even a current request until answered", async () => {
  await lab(async ({ world, status, request, answers, run, gh, calls }) => {
    const fields = { head_sha: world.head };
    world.comment(userRequest("waiting", fields));
    world.comment(userResult("decision", { ...fields, state: "declined" }));
    const file = async () => {
      const { responds_to, review_basis } = (await status()).request;
      return request("code", { responds_to, ...(review_basis ? { review_basis } : {}) });
    };
    await answers("approved", { workflow_id: WF2 });
    const held = await run(await file());
    stale(held, "before_review");
    assert.deepEqual(held.current.state_reasons, ["user_request_declined"]);
    assert.deepEqual([await calls(), gh.posted], [[], []]);
    world.comment(userResult("decision", fields));
    const resumed = await run(await file());
    assert.equal(resumed.result, "posted", JSON.stringify(resumed));
  });
});

test("a wait on an unlinked PR prevents submission or leaves the raced comment visible exactly once", async () => {
  await lab(async (context) => {
    const { world, gh, run } = context;
    const wait = () => world.comment(userRequest("waiting", { head_sha: world.head }));
    const file = await context.request();
    await context.answers();
    stale(await run(file, "code", {
      run: async (command, args, options) => {
        const result = await runProcess(command, args, options);
        if (args.includes("exec")) wait();
        return result;
      },
    }), "after_review");
    assert.equal(gh.posted.length, 0);
    world.onPost = wait;
    for (const competing of [false, true]) {
      world.comments.length = 0;
      // Each race starts a different request. Reusing an erased delivery
      // would stop before submission, which is covered in delivery-record.
      const note = world.comment("今回の確認");
      const fresh = await context.request("code", { responds_to: `issue_comment:${note.id}` });
      const through = (args, options) => {
        if (competing && args.includes("POST")) world.comment(JSON.parse(options.input).body);
        return gh(args, options);
      };
      const raced = await run(fresh, "code", { through });
      stale(raced, "after_post");
      assert.deepEqual(raced.current.state_reasons, ["user_request_waiting"]);
      assert.equal(raced.comment.id, `issue_comment:${gh.posted.at(-1).id}`);
      const retry = await run(fresh);
      assert.deepEqual([retry.result, retry.comment.id], ["duplicate", `issue_comment:${world.comments[1].id}`]);
      // Delivery was verified, eligibility was not. Removing the wait
      // after POST must never turn that stale answer into an approval.
      world.comments.pop();
      assert.equal((await context.status()).next, "review");
    }
    assert.equal(gh.posted.length, 2);
  });
});

test("launch rechecks after input preparation and inside the project chat locks", async () => {
  await lab(async (context) => {
    const { comments, record, request, run, starts } = await linked(context);
    await context.answers();
    const code = await request();
    stale(await run(code, "code", {
      prepare: async (options) => {
        const input = await prepareInput(options);
        record("waiting");
        return input;
      },
    }), "before_review");
    assert.deepEqual([await starts(), context.gh.posted.length], [0, 0]);
    comments.length = 0;
    assert.equal((await run(code)).result, "posted");
    clean(context.world);
    await context.answers("approved", {}, "consistency-review");
    const check = await request("consistency");
    stale(await run(check, "consistency", {
      run: async (command, args, options) => {
        // The final tool check runs only once both chat locks are held.
        if (args.includes("features")) record("waiting");
        return runProcess(command, args, options);
      },
    }), "before_review");
    assert.deepEqual([await starts(), context.gh.posted.length], [1, 1]);
    assert.equal(await whyNotToAsk(PROJECT_CHAT, { home: context.home }), null);
    comments.length = 0;
    assert.equal((await run(check, "consistency")).result, "posted");
  });
});

for (const withIssue of [false, true]) {
  for (const first of [true, false]) {
    test(`a revision preserves a code stop (linked: ${withIssue}, revision first: ${first})`, async (t) => {
      const { add, post, read } = await history(t, withIssue);
      await post("code", review("approved"));
      add(cleanup("clean"));
      await post("consistency", consistency("approved"));
      const report = add(finalReport((await read()).final_reports.basis));
      assert.deepEqual((await read()).final_reports.current, [report.id]);
      if (first) add(revisionRequest());
      await post("code", review("blocked", "none", { workflow_id: WF2 }));
      if (!first) add(revisionRequest());
      const { request, state_reasons } = await read();
      assert.ok(state_reasons.includes("review_blocked"));
      assert.equal(request.code.resumable_workflow_id, WF2);
      assert.match(request.resume_from, /^[a-f0-9]{64}$/);
      await post("code", review("approved", "none", { workflow_id: WF2 }), { resume: true });
      const result = await read();
      assert.equal(result.next, "cleanup");
      assert.deepEqual(result.final_reports.current, []);
    });
  }

  test(`a code review resumes only its original stop (linked: ${withIssue})`, () => lab(async (context) => {
    const { world, request, answers, gh } = context;
    const { read, run } = withIssue ? await linked(context) : { read: context.status, run: context.run };
    const ask = async (workflow_id, resume = true) => {
      const { review_basis, resume_from, responds_to } = (await read()).request;
      return request("code", { workflow_id, responds_to, ...(review_basis ? { review_basis } : {}),
        ...(resume && resume_from ? { resume_from } : {}) });
    };
    await answers("blocked");
    assert.equal((await run(await ask("new"))).result, "posted");
    const original = world.comments[0];
    world.comment(original.body);
    const file = await ask(WORKFLOW);
    stale(await run(await ask("new")), "before_review");
    stale(await run(await ask(WORKFLOW, false)), "before_review");
    const posts = world.comments;
    const remove = () => { world.comments = posts.filter((post) => post !== original); };
    remove();
    stale(await run(file), "before_review");
    world.comments = posts;
    await answers();
    world.beforePost = remove;
    const result = await run(file);
    assert.deepEqual([result.result, result.stage, gh.posted.length], ["stale", "after_post", 2]);
    assert.notEqual((await read()).next, "cleanup");
  }));
}

test("a blocked code review can resume with the original stop intact", async () => {
  await lab(async ({ answers, request, run, status, world }) => {
    await answers("blocked");
    assert.equal((await run(await request())).result, "posted");
    world.comment(world.comments[0].body);
    const { resume_from } = (await status()).request;
    await answers();
    assert.equal((await run(await request("code", { workflow_id: WORKFLOW, resume_from }))).result, "posted");
    assert.equal((await status()).next, "cleanup");
    world.comments.shift();
    assert.notEqual((await status()).next, "cleanup");
  });
});

test("losing one of two replies changes the request even when the last one stays", () => lab(async (context) => {
  const { answers, request, run, world, status } = context;
  await answers("changes_requested", { finding_statuses: "F1=open,F2=open" });
  assert.equal((await run(await request())).result, "posted");
  const reply = (id) => world.comment(followup("not_applied", id + "=not_applied",
    { reviewed_head_sha: world.head, result_head_sha: world.head }));
  const first = reply("F1");
  reply("F2");
  const { responds_to, review_basis } = (await status()).request;
  const file = await request("code", { workflow_id: WORKFLOW, responds_to, review_basis });
  world.comments.splice(world.comments.indexOf(first), 1);
  const next = await status();
  assert.equal(next.request.responds_to, responds_to);
  assert.notEqual(next.request.review_basis, review_basis);
  stale(await run(file), "before_review");
  assert.equal(context.gh.posted.length, 1);
}));

test("a blocked check preserves the workflow even when its code reviewer loses permission", async () => {
  await lab(async ({ answers, request, run, status, world }) => {
    await answers();
    assert.equal((await run(await request())).result, "posted");
    clean(world);
    const ask = async (kind) => {
      const { responds_to, resume_from } = (await status()).request;
      return request(kind, { workflow_id: WORKFLOW, responds_to, ...(resume_from ? { resume_from } : {}) });
    };
    await answers("blocked", {}, "consistency-review");
    assert.equal((await run(await ask("consistency"), "consistency")).result, "posted");
    world.comments[0].user.login = "outsider";
    const stopped = await status();
    assert.deepEqual([stopped.next, stopped.review.latest, stopped.request.consistency], ["user", null, null]);
    assert.equal(stopped.request.code.resumable_workflow_id, WORKFLOW);
    await answers();
    assert.equal((await run(await ask("code"))).result, "posted");
  });
});

test("an older approval cannot redirect a blocked check when its code reviewer loses permission", async () => {
  await lab(async (context) => {
    const { answers, gh, world } = context;
    const { read, request, run, reviewer, starts } = await linked(context);
    await answers("approved", { workflow_id: WF2 });
    assert.equal((await run(await request())).result, "posted");
    world.poster = "reviewer";
    await answers();
    assert.equal((await run(await request())).result, "posted");
    world.poster = "maintainer";
    clean(world);
    await answers("blocked", {}, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");

    reviewer.push = false;
    const stopped = await read();
    assert.deepEqual(stopped.state_reasons, ["consistency_blocked"]);
    assert.deepEqual([stopped.review.workflow_id, stopped.consistency.record.workflow_id], [WF2, WORKFLOW]);
    const { code, consistency, responds_to, outside_decision, review_basis, resume_from } = stopped.request;
    assert.equal(consistency, null);
    const retry = (workflow_id) => context.request("code", { workflow_id, previous_review: code.previous_review, responds_to, outside_decision, review_basis, resume_from });
    await answers();
    for (const other of [WF2, "new"]) stale(await run(await retry(other)), "before_review");
    assert.deepEqual([await starts(), gh.posted.length], [3, 3]);
    const resumed = await run(await retry(WORKFLOW));
    assert.deepEqual([code.resumable_workflow_id, resumed.result, await starts(), gh.posted.length], [WORKFLOW, "posted", 4, 4]);
    assert.equal((await read()).request.consistency.workflow_id, WORKFLOW);
  });
});

test("a repeated blocked check changes the next request but not which stop the user resumed", async () => {
  await lab(async (context) => {
    const { answers, world, gh } = context;
    const { read, request, run, starts } = await linked(context);
    await answers();
    assert.equal((await run(await request())).result, "posted");
    clean(world);
    await answers("blocked", {}, "consistency-review");
    const stop = await run(await request("consistency"), "consistency");
    assert.equal(stop.result, "posted");
    const first = world.comments.at(-1);
    const old = await request("consistency");
    const copy = world.comment(first.body);
    const held = await read();
    assert.deepEqual([held.next, held.consistency.record.event, held.request.consistency.previous_review],
      ["user", stop.comment.id, `issue_comment:${copy.id}`]);
    assert.equal((await run(old, "consistency")).result, "stale");
    stale(await run(await request()), "before_review");
    assert.deepEqual([await starts(), gh.posted.length], [2, 2]);

    const fresh = await request("consistency");
    await answers("approved", {}, "consistency-review");
    const raced = await run(fresh, "consistency", {
      run: async (command, args, options) => {
        const result = await runProcess(command, args, options);
        // The same latest post now supplies a different stop.
        if (args.includes("exec")) world.comments.splice(world.comments.indexOf(first), 1);
        return result;
      },
    });
    stale(raced, "after_review");
    assert.equal((await read()).consistency.record.event, `issue_comment:${copy.id}`);
    assert.deepEqual([await starts(), gh.posted.length], [3, 2]);
    world.comments.splice(world.comments.indexOf(copy), 0, first);
    assert.equal((await run(fresh, "consistency")).result, "posted");
    assert.equal((await run(fresh, "consistency")).result, "duplicate");
    assert.deepEqual([(await read()).next, await starts(), gh.posted.length], ["final_confirmation", 4, 3]);
  });
});

test("a blocked check resumes only in its workflow, including when the code proof was lost", async () => {
  await lab(async ({ answers, request, run, status, world, gh }) => {
    await answers();
    assert.equal((await run(await request())).result, "posted");
    clean(world);
    const ask = async (kind, workflow_id = WORKFLOW) => {
      const { responds_to, review_basis, resume_from } = (await status()).request;
      return request(kind, { responds_to, workflow_id, ...(review_basis ? { review_basis } : {}), ...(resume_from ? { resume_from } : {}) });
    };
    await answers("blocked", {}, "consistency-review");
    const file = await ask("consistency");
    assert.equal((await run(file, "consistency")).result, "posted");
    world.comment(world.comments.at(-1).body);
    assert.equal((await run(file, "consistency")).result, "duplicate");
    stale(await run(await ask("consistency", WF2), "consistency"), "before_review");
    assert.equal((await run(await ask("consistency"), "consistency")).result, "posted");

    const fields = { head_sha: world.head };
    world.comment(checkRequest("V1=not_checked", fields));
    stale(await run(await ask("code")), "before_review");
    world.comment(userResult("verification", { ...fields, checks: "V1=passed", verified_sha: world.head }));
    const stopped = await status();
    assert.equal(stopped.next, "user");
    assert.equal(stopped.request.consistency, null);
    assert.equal(stopped.request.code.resumable_workflow_id, WORKFLOW);
    stale(await run(await ask("code", "new")), "before_review");
    await answers();
    const again = await run(await ask("code"));
    assert.equal(again.result, "posted", JSON.stringify(again));
    await answers("approved", {}, "consistency-review");
    assert.equal((await run(await ask("consistency"), "consistency")).result, "posted");
    assert.equal((await status()).next, "final_confirmation");
    assert.equal(gh.posted.length, 5);
  });
});
