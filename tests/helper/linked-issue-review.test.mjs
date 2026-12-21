import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { parseRequest, requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { displacedAnswers, usedRecords } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { BASE, consistency, finalReport, HEAD, MERGE_BASE, review, snapshot, userRequest, WF2 } from "./fixtures.mjs";
import { lab, REPOSITORY, WORKFLOW } from "./review-lab.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";

for (const state of ["waiting", "declined"]) {
  test(`a required request on a linked Issue is ${state} at POST and the next implementer cannot use the approval`, async () => {
    await lab(async (context) => {
      const { comments, read, record, request, run, starts } = await linked(context);
      await context.answers("approved");
      const file = await request();
      context.world.beforePost = () => {
        context.world.beforePost = null;
        record("waiting");
        if (state === "declined") record(state);
      };
      const raced = await run(file);
      stale(raced, "after_post");
      assert.equal(raced.comment.id, `issue_comment:${context.gh.posted[0].id}`);
      assert.deepEqual((await read(45)).state_reasons, [`user_request_${state}`]);
      const seen = await read();
      assert.deepEqual([seen.next, seen.request.review_basis, seen.request.consistency], ["user", null, null]);
      assert.ok(seen.review.unverified_answers.includes(raced.comment.id));
      assert.ok(seen.state_reasons.includes("linked_issue_blocked"));
      stale(await run(file), "before_review");

      // Even deleting the request, restoring the original Issue exactly,
      // cannot confirm that post. Only a fresh review can approve it.
      if (state === "waiting") comments.length = 0;
      else record("withdrawn");
      const cleared = await read();
      assert.deepEqual([cleared.next, cleared.request.code.previous_review], ["review", raced.comment.id]);
      stale(await run(file), "before_review");
      assert.deepEqual([await starts(), context.gh.posted.length], [1, 1]);
      await context.answers("approved", { workflow_id: WF2 });
      const fresh = await run(await request());
      assert.equal(fresh.result, "posted");
      assert.notEqual(fresh.request_id, raced.request_id);
      assert.equal((await read()).review.latest.event, fresh.comment.id);
    });
  });
}

test("the request must match the linked Issue before review and again before POST", async () => {
  await lab(async (context) => {
    const { issue, link, request, run, starts } = await linked(context);
    await context.answers();
    stale(await run(await context.request()), "before_review");
    const file = await request();
    link("full");
    stale(await run(file), "before_review");
    assert.equal(await starts(), 0);

    const raced = await run(await request(), "code", {
      run: async (command, args, options) => {
        const result = await runProcess(command, args, options);
        if (args.includes("exec")) issue.body = "新しい要件";
        return result;
      },
    });
    stale(raced, "after_review");
    assert.deepEqual([await starts(), context.gh.posted.length], [1, 0]);
  });
});

test("an unconfirmed resolution does not close the finding of an earlier review", async () => {
  await lab(async (context) => {
    const { comments, read, record, request, run } = await linked(context);
    await context.answers("changes_requested");
    const first = await run(await request());
    assert.equal(first.result, "posted");
    await context.answers("approved", { finding_statuses: "F1=resolved" });
    context.world.beforePost = () => record("waiting");
    stale(await run(await request()), "after_post");

    // The Issue is back to its original version. The proposed resolution
    // never passed the check after POST, so F1 is still open.
    comments.length = 0;
    const seen = await read();
    assert.deepEqual(seen.request.code.carried, [{ id: "F1", event: first.comment.id, workflow_id: first.workflow_id }]);
    assert.equal(seen.request.consistency, null);
  });
});

test("a confirmed approval is used once, and a check also depends on the Issue", async () => {
  await lab(async (context) => {
    const { issue, read, request, run, starts } = await linked(context);
    await context.answers();
    const file = await request();
    const first = await run(file);
    assert.equal(first.result, "posted");
    const current = await read();
    assert.deepEqual([current.next, current.review.latest.event], ["cleanup", first.comment.id]);
    const again = await run(file);
    assert.deepEqual([again.result, again.comment.id, await starts(), context.gh.posted.length], ["duplicate", first.comment.id, 1, 1]);
    // With no record of the read after POST, the next implementer can
    // still request another review, but cannot rely on that approval.
    assert.equal((await read(7, join(context.directory, "other-home"))).next, "review");

    clean(context.world);
    assert.equal((await read()).next, "consistency");
    await context.answers("approved", {}, "consistency-review");
    const check = await request("consistency");
    assert.equal((await run(check, "consistency")).result, "posted");
    const ready = await read();
    assert.deepEqual([ready.next, ready.consistency.valid], ["final_confirmation", true]);
    assert.equal((await run(check, "consistency")).result, "duplicate");
    assert.deepEqual([await starts(), context.gh.posted.length], [2, 2]);

    context.world.beforePost = () => { issue.body = "別の要件"; };
    stale(await run(await request("consistency"), "consistency"), "after_post");
    const later = await read();
    assert.deepEqual([later.next, later.consistency.valid, later.request.consistency], ["review", false, null]);
  });
});

test("a check cannot move to an earlier approval if the one it checked disappears during POST", async () => {
  await lab(async (context) => {
    const { read, request, run } = await linked(context);
    await context.answers();
    const first = await run(await request());
    await context.answers("approved", { workflow_id: WF2 });
    const second = await run(await request());
    assert.deepEqual([first.result, second.result], ["posted", "posted"]);
    clean(context.world);
    assert.equal((await read()).request.consistency.workflow_id, WF2);
    await context.answers("approved", { workflow_id: WF2 }, "consistency-review");
    context.world.beforePost = () => {
      context.world.comments = context.world.comments.filter((item) => `issue_comment:${item.id}` !== second.comment.id);
    };
    stale(await run(await request("consistency"), "consistency"), "after_post");
    const seen = await read();
    assert.deepEqual([seen.review.latest.event, seen.consistency.valid, seen.next], [first.comment.id, false, "review"]);
    assert.ok(seen.review.unverified_answers.includes(first.comment.id));
    assert.equal(seen.request.consistency, null);
  });
});

test("a new Issue comment overtakes a review in progress, and is flagged after a confirmed review", async () => {
  await lab(async (context) => {
    const { comment, read, request, run } = await linked(context);
    await context.answers();
    context.world.beforePost = () => comment("別の例も確認してください。");
    stale(await run(await request()), "after_post");
    assert.equal((await read()).next, "review");

    context.world.beforePost = null;
    await context.answers("approved", { workflow_id: WF2 });
    assert.equal((await run(await request())).result, "posted");
    assert.equal((await read()).next, "cleanup");
    comment("ありがとうございます。");
    const later = await read();
    assert.deepEqual([later.next, later.request.discussion_changed], ["cleanup", true]);
  });
});

test("an edited or deleted Issue answer no longer supports a confirmed approval", async () => {
  await lab(async (context) => {
    const { comments, read, record, request, run } = await linked(context);
    record("waiting");
    record("answered");
    await context.answers();
    assert.equal((await run(await request())).result, "posted");
    assert.equal((await read()).next, "cleanup");

    context.world.edited.add(comments[1].node_id);
    assert.equal((await read()).next, "user");
    const ids = comments.map((c) => "issue_comment:" + c.id);
    const deleted = comments.splice(0);
    const missing = await read();
    assert.equal(missing.next, "user");
    const target = missing.blocked_targets.find((t) => t.kind === "issue" && t.number === 45);
    assert.ok(ids.every((id) => target.events.includes(id)));
    // The fixture numbers comments by array length. Never reuse deleted IDs.
    comments.push(...deleted);
    record("waiting");
    record("answered");
    comments.splice(0, deleted.length);
    assert.equal((await read()).next, "review");
  });
});

test("a reviewer who lost push permission cannot approve, even with a matching run log", async () => {
  await lab(async (context) => {
    const { read, request, reviewer, run, starts } = await linked(context);
    context.world.poster = "reviewer";
    await context.answers();
    const file = await request();
    const first = await run(file);
    assert.equal(first.result, "posted");
    assert.equal((await read()).next, "cleanup");
    reviewer.push = false;
    assert.equal((await read()).next, "review");
    assert.equal((await run(file)).result, "stale");
    assert.deepEqual([await starts(), context.gh.posted.length], [1, 1]);

    // A new request at the same HEAD must still be possible.
    context.world.poster = "maintainer";
    await context.answers("approved", { workflow_id: WF2 });
    const fresh = await run(await request());
    assert.equal(fresh.result, "posted");
    assert.notEqual(fresh.request_id, first.request_id);
    assert.equal((await read()).next, "cleanup");
  });
});

async function reviewInAnotherHome(t, kind, race) {
  await lab(async (context) => {
    const { world } = context;
    const { comments, read, request, reviewer, run, starts } = await linked(context);
    await context.answers();
    const approved = await run(await request());
    assert.equal(approved.result, "posted");
    clean(world);
    await context.answers("approved", {}, "consistency-review");
    const check = await run(await request("consistency"), "consistency");
    assert.equal(check.result, "posted");
    const report = `issue_comment:${world.comment(finalReport((await read()).final_reports.basis)).id}`;
    assert.deepEqual((await read()).final_reports.current, [report]);

    const code = kind === "code";
    const home = join(context.directory, "other-home");
    if (!code) await cp(join(context.home, "logs"), join(home, "logs"), { recursive: true });
    const other = () => read(7, home);
    if (race) {
      world.comment("Please also check error handling.");
      // A comment arrives between the last read and POST.
      world.beforePost = () => {
        world.comment("Please check the error message too.");
        if (race === "issue") comments.push(world.comments.pop());
      };
    }
    world.poster = "reviewer";
    const { review_basis, responds_to, outside_decision, [kind]: { workflow_id, previous_review } } = (await other()).request;
    const file = await context.request(kind, { review_basis, responds_to, outside_decision, workflow_id, previous_review });
    await context.answers("changes_requested", { workflow_id: code ? WF2 : WORKFLOW, finding_statuses: "F1=open" },
      code ? "review" : "consistency-review");
    const later = await run(file, kind, { home });
    if (race) stale(later, "after_post");
    else assert.equal(later.result, "posted", later.reason);
    // Both readers can identify this exact delivery even after a later
    // edit removes its request ID. Neither may infer it from the marker.
    const records = join("logs", "records", later.request_id);
    await cp(join(home, records), join(context.home, records), { recursive: true });

    const answer = world.comments.at(-1);
    const { body } = answer;
    const held = async (needsCode = code) => {
      for (const seen of [await read(), await other()]) {
        assert.deepEqual([seen.next, seen.consistency.valid], [needsCode ? "review" : "consistency", false]);
        assert.deepEqual([seen.final_reports.current, seen.final_reports.outdated], [[], [report]]);
        const side = needsCode ? seen.review : seen.consistency;
        assert.ok(side.unverified_answers.includes((needsCode ? approved : check).comment.id));
        assert.equal(seen.events.find((item) => item.id === later.comment.id).used, false);
      }
    };
    if (race === "pr") {
      assert.deepEqual((await read()).state_reasons, ["later_answer_unverified"]);
      reviewer.push = false;
      return held();
    }
    assert.equal((await read()).next, "followup");
    world.edited.add(answer.node_id);
    const edits = [];
    if (race) {
      const fields = parseRequest(await readFile(file, "utf8"));
      const otherId = requestId({ repository: REPOSITORY, number: 8, ...fields });
      // A different ID alone cannot identify a copy once the basis is damaged.
      const missing = body.replace(/^<!-- coding-agent-review-basis:.*\n/m, "");
      for (const edit of [missing, body.replace(review_basis, "f".repeat(64))]) {
        edits.push(edit, edit.replace(requestIdLine(later.request_id), requestIdLine(otherId)));
      }
      edits.push(missing.replace("changes_requested", "approved").replace("F1=open", "F1=resolved"));
    } else {
      // With no record left, even a former consistency check needs a code review.
      edits.push(body.slice(body.indexOf("<!-- coding-agent-review-basis:")));
      if (code) {
        const noRange = body.replace(/^- PR 全体の差分: .*\n/m, "");
        edits.push(noRange, noRange.replace(/^- 読んだ差分: .*\n/m, ""));
      }
    }
    for (const edit of edits) {
      assert.notEqual(edit, body);
      answer.body = edit;
      // Neither a damaged basis nor an edited verdict alone proves
      // which review this was. Require code and consistency again.
      await held(true);
    }
    if (!race) {
      const quoted = `~~~\n${requestIdLine((code ? approved : check).request_id)}\n~~~\n${body}`;
      answer.body = quoted;
      await t.test("a quoted approval ID cannot hide the later answer", () => held());
      reviewer.push = false;
      answer.body = body.replace(requestIdLine(later.request_id), "");
      await t.test("revoked reviewer and missing ID", () => held(true));
      answer.body = answer.body.slice(answer.body.indexOf("<!-- coding-agent-review-basis:"));
      await t.test("revoked reviewer and only the basis left", () => held(true));
      await t.test("a quoted approval ID cannot allow a retry after access is lost", async () => {
        answer.body = quoted;
        world.poster = "maintainer";
        if (code) await context.answers("approved", { workflow_id: "33333333-3333-4333-8333-333333333333" });
        const before = [await starts(), context.gh.posted.length];
        const retried = await run(file, kind, { home });
        assert.deepEqual([await starts(), context.gh.posted.length], before);
        stale(retried, "before_review");
        await held();
      });
    }
  });
}

for (const kind of ["code", "consistency"]) {
  test(`an Issue comment during POST and a damaged ${kind} basis cannot revive a report`, (t) => reviewInAnotherHome(t, kind, "issue"));
  test(`a PR comment during POST and loss of ${kind} reviewer access cannot revive a report`, (t) => reviewInAnotherHome(t, kind, "pr"));
  test(`a ${kind} answer missing its record or ID after a handoff cannot revive a report`, (t) => reviewInAnotherHome(t, kind));
}

test("after upgrading from 0.18.1 a fresh review replaces the earlier approval without converting it", async (t) => {
  const revision = "2021a77a2d6484885e3b3678a86c15fdce812a01";
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  let files;
  try {
    files = git("ls-tree", "--name-only", `${revision}:skills/dev-cycle/scripts/lib`).trim().split("\n");
  } catch {
    return t.skip("the history of this repository cannot be read here");
  }
  await lab(async (context) => {
    for (const file of files) {
      await writeFile(join(context.directory, file), git("show", `${revision}:skills/dev-cycle/scripts/lib/${file}`));
    }
    const oldModule = (name) => import(pathToFileURL(join(context.directory, name)).href);
    const { readPullRequest } = await oldModule("read.mjs");
    const { review } = await oldModule("review.mjs");
    const { read, request, run, through } = await linked(context);
    await context.answers();
    const previous = await review(through, { target: { number: 7 }, kind: "code", requestFile: await context.request() },
      { home: context.home, tmpRoot: context.tmpRoot, source: context.source, fetchFrom: context.origin.path });
    assert.equal(previous.result, "posted");
    const before = await readPullRequest(through, { owner: "example", repo: "project", number: 7 });
    assert.equal(before.status.next, "cleanup");
    const path = (result) => join(context.home, "logs", "records", result.request_id, result.delivery_record.attempt_id + ".json");
    const original = await readFile(path(previous), "utf8");
    assert.equal(JSON.parse(original).version, 1);

    assert.equal((await read()).next, "review");
    await context.answers("approved", { workflow_id: WF2 });
    const fresh = await run(await request());
    assert.equal(fresh.result, "posted");
    assert.equal(JSON.parse(await readFile(path(fresh), "utf8")).version, 2);
    assert.equal((await read()).next, "cleanup");
    assert.equal(await readFile(path(previous), "utf8"), original);
  });
});

test("a required v1 question survives upgrade and another push", async () => {
  await lab(async (context) => {
    const { world, origin } = context;
    const { read } = await linked(context);
    const fields = { workflow_id: WORKFLOW, head_sha: world.head };
    world.comment(consistency("needs_user_decision", { ...fields, base_sha: world.base }));
    const question = world.comment(userRequest("waiting", fields));
    world.head = await origin.commit("feature", "app.js", "// new head\n");
    const seen = await read();
    assert.equal(seen.next, "user");
    assert.equal(seen.user_requests[0].request_event, `issue_comment:${question.id}`);
    assert.ok(seen.state_reasons.includes("user_request_waiting"));
  });
});

for (const [change, approval] of [
  ["edited answer", true],
  ["missing PR range", true],
  ["malformed answer", true],
  ["second marker", true],
  ["revoked author", false],
  ["edited question and revoked author", false],
  ["revoked author of both question and answer", true],
  ["deleted target and revoked author", true],
  ["PR comment during POST and revoked author", true],
]) {
  test(`losing a subsequent review cannot resurrect an earlier decision (${change})`, async () => {
    await lab(async (context) => {
      const { issue, read, request, run, reviewer } = await linked(context);
      const { world } = context;
      await context.answers(approval ? "approved" : "changes_requested");
      const fresh = await run(await request());
      assert.equal(fresh.result, "posted", fresh.reason);
      if (approval) {
        clean(world);
        const report = world.comment(finalReport((await read()).final_reports.basis));
        assert.deepEqual((await read()).final_reports.current, [`issue_comment:${report.id}`]);
      }
      const both = change === "revoked author of both question and answer";
      const deleted = change === "deleted target and revoked author";
      const raced = change === "PR comment during POST and revoked author";
      const question = both || deleted || raced || change === "edited question and revoked author"
        ? world.comment("Please check this again.", { user: { login: both ? "reviewer" : "maintainer", type: "User" } })
        : null;
      const fields = (await read()).request;
      if (question) assert.equal(fields.responds_to, `issue_comment:${question.id}`);
      const { workflow_id, previous_review } = fields.code;
      world.poster = "reviewer";
      await context.answers("changes_requested", { workflow_id: workflow_id === "new" ? WF2 : workflow_id, finding_statuses: "F1=open,F2=open" });
      const carried_findings = fields.code.carried.map(({ id, event }) => `${id}=${event}/${id}`).join(",") || "none";
      if (raced) world.beforePost = () => world.comment("One more detail.");
      const last = await run(await context.request("code", { workflow_id, previous_review, carried_findings, responds_to: fields.responds_to, review_basis: fields.review_basis }));
      assert.equal(last.result, raced ? "stale" : "posted", last.reason);
      if (!raced) assert.equal((await read()).review.latest.event, last.comment.id);
      if (raced || deleted) {
        if (deleted) world.comments = world.comments.filter((item) => item !== question);
        reviewer.push = false;
      } else if (approval && !both) {
        const answer = world.comments.at(-1);
        if (change === "missing PR range") answer.body = answer.body.replace(/^- PR 全体の差分: .*\n/m, "");
        if (change === "malformed answer") answer.body = answer.body.replace("F1=open,F2=open", "F1=open, F2=open");
        if (change === "second marker") {
          const footer = requestIdLine(last.request_id);
          answer.body = answer.body.replace(footer, `${consistency("approved")}\n${footer}`);
        }
        world.edited.add(answer.node_id);
      } else {
        if (question && !both) {
          world.edited.add(question.node_id);
          const changed = await read();
          assert.ok(changed.diagnostics.some((item) => item.event === last.comment.id && item.problem === "outdated_request"));
        }
        reviewer.push = false;
      }
      const seen = await read();
      if (change === "malformed answer") {
        assert.ok(seen.diagnostics.some((item) => item.event === last.comment.id && item.problem === "malformed_record"));
      }
      if (change === "second marker") {
        assert.ok(seen.diagnostics.some((item) => item.event === last.comment.id && item.problem === "multiple_records"));
      }
      if (both) {
        const target = seen.events.find((item) => item.id === fields.responds_to);
        assert.deepEqual(target.reasons, ["no_push_permission"]);
      }
      assert.equal(seen.events.find((item) => item.id === last.comment.id).used, false);
      assert.ok(seen.review.unverified_answers.includes(fresh.comment.id));
      assert.equal(seen.review.rework_basis, null);
      assert.deepEqual(seen.final_reports.current, []);
      if (deleted) {
        const answer = world.comments.at(-1);
        world.edited.add(answer.node_id);
        for (const body of [answer.body.replace(requestIdLine(last.request_id), ""), "edited"]) {
          answer.body = body;
          const changed = await read();
          assert.ok(changed.review.unverified_answers.includes(fresh.comment.id));
          assert.deepEqual([changed.next, changed.final_reports.current], ["review", []]);
        }
      }
      if (approval) {
        assert.equal(seen.next, "review");
      } else {
        // Even an edit to the Issue body alone must not revive the older agreement.
        issue.body = "見直し後の目的";
        assert.equal((await read()).review.rework_basis, null);
      }
    });
  });
}

test("a missing range can only invalidate a decision for a matching PR, version and history", () => {
  const fields = {
    repository: REPOSITORY, number: 7, kind: "code", head_sha: HEAD, merge_base_sha: MERGE_BASE,
    workflow_id: "new", responds_to: "none", previous_review: "none", outside_decision: "none", review_basis: "1".repeat(64),
  };
  const answer = (changes, mergeBase = null) => {
    const approval = review("approved", "F1=resolved", {}, { mergeBase });
    const id = requestId({ ...fields, ...changes });
    return `${approval}\n<!-- coding-agent-review-basis:v1 ${fields.review_basis} -->\n${requestIdLine(id)}`;
  };
  assert.equal(usedRecords(snapshot([answer({}, MERGE_BASE)])).length, 1);
  for (const body of [answer({}), answer({}, BASE)]) {
    assert.deepEqual(usedRecords(snapshot([body])), []);
    assert.equal(displacedAnswers(snapshot([{ body, edited: true }])).get("issue_comment:100"), "code");
    assert.equal(displacedAnswers(snapshot([{ body, edited: true }], { merge_base_sha: null })).size, 0);
  }
  for (const change of [{ number: 8 }, { head_sha: BASE }, { merge_base_sha: BASE }, { previous_review: "issue_comment:99" }]) {
    assert.equal(displacedAnswers(snapshot([{ body: answer(change), edited: true }])).size, 0);
  }
});

test("an edited target stops being a candidate at the next trusted request and outsiders cannot displace it", () => {
  const id = requestId({
    repository: REPOSITORY, number: 7, kind: "code", head_sha: HEAD, merge_base_sha: MERGE_BASE,
    workflow_id: "new", responds_to: "issue_comment:100", previous_review: "none", outside_decision: "none",
  });
  const answer = { body: `${review("approved")}\n${requestIdLine(id)}`, edited: true };
  const target = { body: "Please check.", edited: true };
  assert.equal(displacedAnswers(snapshot([target, answer])).get("issue_comment:101"), "code");
  assert.equal(displacedAnswers(snapshot([target, "A newer question.", answer])).size, 0);
  assert.equal(displacedAnswers(snapshot([target, { ...answer, author: "outsider" }])).size, 0);
});

test("multiple markers displace only the kind and PR identified by the original request", () => {
  for (const number of [7, 8]) {
    const id = requestId({
      repository: REPOSITORY, number, kind: "consistency", head_sha: HEAD, base_sha: BASE,
      workflow_id: WORKFLOW, responds_to: "none", previous_review: "none", outside_decision: "none",
    });
    const check = consistency("changes_requested", { finding_statuses: "F1=open" });
    const answer = `${check}\n${requestIdLine(id)}`;
    for (const body of [`${review("approved")}\n${answer}`, `${answer}\n${review("approved")}`]) {
      const found = displacedAnswers(snapshot([{ body, edited: true }]));
      assert.equal(found.get("issue_comment:100"), number === 7 ? "consistency" : undefined);
    }
  }
});

for (const number of [7, 8]) {
  test(`an edited answer for ${number === 7 ? "this PR prevents" : "another PR permits"} skipping the first check`, async () => {
    await lab(async (context) => {
      const { read, request, run } = await linked(context);
      const fields = parseRequest(await readFile(await request(), "utf8"));
      const id = requestId({ repository: REPOSITORY, number, ...fields });
      const body = review("approved", "none", { workflow_id: WORKFLOW, head_sha: context.world.head }, { mergeBase: fields.merge_base_sha });
      const answer = context.world.comment(`${body}\n<!-- coding-agent-review-basis:v1 ${fields.review_basis} -->\n${requestIdLine(id)}`);
      context.world.edited.add(answer.node_id);
      assert.equal((await read()).review.latest, null);
      await context.answers("approved", { workflow_id: WF2 });
      assert.equal((await run(await request())).result, "posted");
      clean(context.world);
      assert.equal((await read()).ready_if_consistency_is_skipped, number !== 7);
    });
  });
}
