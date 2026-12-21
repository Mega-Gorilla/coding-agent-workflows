import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { postedRequestId, requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { checkRequest, cleanup, consistency, finalReport, HEAD, review, userResult, WF2 } from "./fixtures.mjs";
import { linked } from "./linked-lab.mjs";
import { history } from "./review-history.mjs";
import { lab } from "./review-lab.mjs";

const authors = [{ author: "outsider", author_type: "User" }, { author: "helper[bot]", author_type: "Bot" }];

function codeFooter({ target, request }, number = target.number) {
  const id = requestId({ ...target, ...request, ...request.code, kind: "code", number, base_sha: null });
  const basis = request.review_basis ? "\n<!-- coding-agent-review-basis:v1 " + request.review_basis + " -->" : "";
  return basis + "\n" + requestIdLine(id);
}

test("an outsider before launch and a bot during POST cannot claim the helper's request", async () => {
  await lab(async (context) => {
    const { world, gh } = context;
    const { read, request, run, starts, through } = await linked(context);
    const file = await request();
    const answer = review("approved", "none", { head_sha: world.head }, { mergeBase: world.base });
    const first = world.comment(answer + codeFooter(await read()), { user: { login: "outsider", type: "User" } });
    await context.answers();
    const race = (args, options) => {
      // The reviewer account can push, but is a bot.
      if (args.includes("POST")) world.comment(JSON.parse(options.input).body, { user: { login: "reviewer", type: "Bot" } });
      return through(args, options);
    };
    const result = await run(file, "code", { through: race });
    assert.equal(result.result, "posted", result.detail);
    assert.equal(postedRequestId(first.body), result.request_id);
    const posted = gh.posted[0];
    const id = `issue_comment:${posted.id}`;
    assert.equal(result.comment.id, id);
    world.comment(posted.body, { user: { login: "outsider", type: "User" } });
    const seen = await read();
    assert.deepEqual([seen.next, seen.review.latest.event], ["cleanup", id]);
    const retry = await run(file);
    assert.deepEqual([retry.result, retry.comment.id, await starts(), gh.posted.length], ["duplicate", id, 1, 1]);
  });
});

for (const withIssue of [false, true]) {
  test(`a copied or imitated review is not evidence of a previously accepted decision (linked: ${withIssue})`, async (t) => {
    const { home, add, read, post, comments } = await history(t, withIssue);
    const early = add("", "outsider");
    comments.pop(); // Reserve an earlier timestamp and ID without renumbering the genuine posts.
    const code = await post("code", review("approved"));
    add(cleanup("clean"));
    const check = await post("consistency", consistency("approved"));
    const report = add(finalReport((await read()).final_reports.basis));
    const ready = await read();
    assert.deepEqual([ready.next, ready.consistency.valid, ready.final_reports.current], ["final_confirmation", true, [report.id]]);
    const other = join(home, "without-receipts");
    const held = await read(other);
    assert.deepEqual([held.next, held.review.unverified_answers, held.final_reports.current], ["review", [code.event.id], []]);

    const progress = ({ next, state_reasons, review, consistency, final_reports, request }) =>
      ({ next, state_reasons, review, consistency, final_reports, request });
    const unchanged = async () => {
      assert.deepEqual(progress(await read()), progress(ready));
      assert.deepEqual(progress(await read(other)), progress(held));
    };
    const reject = review("changes_requested", "F1=open", { workflow_id: WF2 });
    for (const author of authors) {
      comments.unshift({ ...early, ...author, body: code.event.body });
      await unchanged();
      comments.shift();
      for (const body of [check.event.body, reject + codeFooter(ready), reject + codeFooter(ready, 8)]) {
        Object.assign(add(body), author);
        await unchanged();
        comments.pop();
      }
    }
  });
}

test("imitated questions cannot compete for a reply or change a required check", async (t) => {
  const ask = (action) => checkRequest("V1=not_checked") + "\nV1: " + action;
  const result = (value) => userResult("verification", { checks: "V1=" + value, verified_sha: HEAD });
  for (const author of authors) {
    const { add, read } = await history(t);
    const imitate = (body) => Object.assign(add(body), author);
    imitate(ask("logout"));
    const question = add(ask("login"));
    imitate(result("passed"));
    const waiting = await read();
    assert.deepEqual([waiting.next, waiting.blocked_targets[0].events], ["user", [question.id]]);
    const reply = add(result("passed"));
    imitate(checkRequest("V1=not_checked", { state: "declined" }));
    imitate(result("failed"));
    const seen = await read();
    assert.equal(seen.next, "review");
    assert.deepEqual(seen.user_requests.map((q) => [q.request_event, q.result_event, q.verified[0].result]),
      [[question.id, reply.id, "passed"]]);
    assert.ok(!seen.diagnostics.some((item) => item.candidates));
  }
});

test("an unknown permission holds a required question until the lookup succeeds", async (t) => {
  const { add, read, permissions } = await history(t);
  const question = add(checkRequest("V1=not_checked"), "stranger");
  const blocked = await read();
  assert.deepEqual([blocked.next, blocked.state_reasons, blocked.blocked_targets[0].events],
    ["user", ["permission_unverified"], [question.id]]);
  permissions.stranger = false;
  assert.equal((await read()).next, "review");
  permissions.stranger = true;
  assert.deepEqual((await read()).state_reasons, ["user_request_waiting"]);
});
