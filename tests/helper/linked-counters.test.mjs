import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLinkedIssues } from "../../skills/dev-cycle/scripts/lib/basis.mjs";
import { computeStatus, updateReviewCounters } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { carriedLine, requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { BASE, checkRequest, cleanup, consistency, finalReport, followup, HEAD, MERGE_BASE, REQ, review, snapshot, userRequest, userResult, WF2 } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { history } from "./review-history.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

test("editing a later review to reuse the approval's request ID cannot restore its resolution or report", async () => {
  const { repository, number } = snapshot();
  const id = requestIdLine(requestId({ repository, number, kind: "code", head_sha: HEAD, merge_base_sha: MERGE_BASE,
    workflow_id: WORKFLOW, previous_review: "issue_comment:100", outside_decision: "issue_comment:100", responds_to: "issue_comment:101" }));
  const approval = `${review("approved", "F1=resolved")}\n${id}`;
  const later = `${review("changes_requested", "F2=open", { workflow_id: WF2 })}\n${id}`;
  const read = async (last) => {
    const data = snapshot([
      review("changes_requested", "F1=open"), followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD }),
      approval, cleanup("clean"), consistency("approved"),
      finalReport({ review_event: "issue_comment:102", consistency_event: "issue_comment:104" }), last,
    ]);
    const status = computeStatus(data);
    await checkLinkedIssues({ snapshot: data, status });
    return status;
  };
  for (const copy of [{ author: "outsider", body: approval }, { edited: true, body: `~~~\n${later}\n~~~` }]) {
    assert.deepEqual((await read(copy)).final_reports.current, ["issue_comment:105"]);
  }
  const held = await read({ edited: true, body: later });
  assert.deepEqual([held.next, held.consistency.valid, held.final_reports.current], ["review", false, []]);
  assert.deepEqual([held.review.findings[0].status, held.review.findings[0].followup], ["open", "not_applied"]);
  assert.deepEqual(held.request.code.carried, [{ id: "F1", event: "issue_comment:100", workflow_id: WORKFLOW }]);
});

test("only approvals after a required check can resolve a finding and support a report", async (t) => {
  const ask = checkRequest("V1=not_checked");
  const pass = userResult("verification", { checks: "V1=passed", verified_sha: HEAD });
  for (const [before, after] of [[[], [ask, pass]], [[ask], [pass]], [[ask, pass], []], [[ask, pass], [pass]]]) {
    const { add, post, read } = await history(t);
    add(review("changes_requested", "F1=open"));
    add(followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD }));
    for (const body of before) add(body);
    // During the wait only an outside reviewer can post an approval.
    const approve = before.includes(ask) && !before.includes(pass) ? (_, body) => add(body) : post;
    await approve("code", review("approved", "F1=resolved"));
    add(cleanup("clean"));
    await approve("consistency", consistency("approved"));
    const code = 102 + before.length;
    add(finalReport({ review_event: `issue_comment:${code}`, consistency_event: `issue_comment:${code + 2}` }));
    for (const body of after) add(body);
    const status = await read();
    const check = status.user_requests[0].verified[0];
    assert.deepEqual([check.result, check.verified_sha], ["passed", HEAD]);
    assert.deepEqual([status.next, status.review.findings[0].status, status.consistency.valid, status.final_reports.current],
      before.includes(pass) ? ["final_confirmation", "resolved", true, ["issue_comment:107"]] : ["review", "open", false, []]);
  }
});

const passed = (request_id, checks = "V1=passed,V2=passed") => userResult("verification", { request_id, checks, verified_sha: HEAD });

function reissuedChecks(partial, during = []) {
  const ask = (action, request_id = REQ) => checkRequest("V1=not_checked,V2=not_checked", { request_id }) + "\nV1: " + action;
  return [
    ask("login"), ...(partial ? [passed(REQ, "V1=passed,V2=not_checked")] : []), ...during,
    ask("logout"), ask("login", WORKFLOW), ask("logout", WF2),
    passed(WORKFLOW, partial ? "V1=not_checked,V2=passed" : undefined), passed(WF2),
  ];
}

test("reissuing a required check preserves the original wait across two resolutions", async (t) => {
  const reply = (id) => followup("not_applied", `${id}=not_applied`, { reviewed_head_sha: HEAD });
  const read = async (partial, resolved = []) => {
    const world = await history(t);
    const prior = [review("changes_requested", "F1=open"), reply("F1"), ...reissuedChecks(partial, [
      review("changes_requested", "F1=resolved,F2=open"), reply("F2"), review("approved", "F2=resolved"),
    ])];
    for (const body of prior) world.add(body);
    if (resolved.length) {
      const findings = resolved.map((id) => `${id}=resolved`).join(",");
      const { carried } = (await world.read()).request.code;
      const mapped = carried.filter(({ id }) => resolved.includes(id)).map(({ id, event }) => ({ id, event, from: id }));
      await world.post("code", review("approved", findings, { workflow_id: WF2 }) + "\n" + carriedLine({ carried: mapped }).trimEnd());
      world.add(cleanup("clean"));
      const check = consistency("approved", { workflow_id: WF2 });
      if (resolved.length === 2) await world.post("consistency", check);
      else world.add(check);
      const code = 100 + prior.length;
      world.add(finalReport({ review_event: `issue_comment:${code}`, consistency_event: `issue_comment:${code + 2}` }));
    }
    const status = await world.read();
    return [status.next, status.request.code.carried.map(({ id }) => id), status.final_reports.current.length];
  };
  for (const partial of [false, true]) {
    assert.deepEqual(await read(partial), ["review", ["F1", "F2"], 0]);
    assert.deepEqual(await read(partial, ["F2"]), ["review", ["F1"], 0]);
    assert.deepEqual(await read(partial, ["F1", "F2"]), ["final_confirmation", [], 1]);
  }
});

test("a reissue cannot choose between conflicting measurements by collision order", () => {
  const ask = (request_id, action) => checkRequest("V1=not_checked,V2=not_checked", { request_id }) + "\nV1: " + action;
  const other = "44444444-4444-4444-8444-444444444444";
  const conflicts = [ask(REQ, "logout"), ask(WORKFLOW, "logout")];
  for (const order of [conflicts, conflicts.toReversed()]) {
    const data = snapshot([
      ask(REQ, "login"), passed(REQ, "V1=passed,V2=not_checked"),
      ask(WORKFLOW, "login"), passed(WORKFLOW, "V1=failed,V2=not_checked"),
      ...order, ask(WF2, "login"), passed(WF2, "V1=not_checked,V2=passed"), ask(other, "logout"), passed(other),
    ]);
    const seen = computeStatus(data);
    const replaced = seen.user_requests.find((r) => r.request_id === WF2);
    assert.deepEqual([seen.next, replaced.state, replaced.verified[0].result], ["user", "partial", "not_checked"]);
    assert.equal(seen.user_requests.find((r) => r.request_id === WORKFLOW).verified[0].result, "failed");
  }
});

test("replaying a verification preserves both review counts", async () => {
  const pass = passed(REQ, "V1=passed");
  const open = review("changes_requested", "F1=open");
  const reply = followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD });
  const counts = async (before, ...extra) => {
    const data = snapshot([...before, open, reply, open, reply, open, ...extra]);
    const status = computeStatus(data);
    await checkLinkedIssues({ snapshot: data, status });
    assert.deepEqual([status.review.changes_requested_in_a_row, status.review.findings[0].unchanged_dispute_rounds], [3, 2]);
  };
  const single = [checkRequest("V1=not_checked"), pass];
  await counts(single);
  await counts(single, pass);
  const split = reissuedChecks(true);
  await counts(split);
  await counts(split, passed(WORKFLOW, "V1=passed,V2=not_checked"));
  await counts(split, passed(WORKFLOW));
});

test("a required check invalidates a partial resolution but keeps both findings", async () => {
  const data = snapshot([
    review("changes_requested", "F1=open"),
    followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD }),
    review("changes_requested", "F1=resolved,F2=open"),
    checkRequest("V1=not_checked"),
    userResult("verification", { checks: "V1=passed", verified_sha: HEAD }),
  ]);
  const status = computeStatus(data);
  await checkLinkedIssues({ snapshot: data, status });
  assert.deepEqual(status.review.findings.map(({ status }) => status), ["open", "open"]);
  assert.equal(status.review.findings[0].followup, "not_applied");
  assert.deepEqual(status.request.code.carried.map(({ id, event }) => [id, event]), [["F1", "issue_comment:100"]]);
});

test("a reply to a revoked review can select a workflow without a review of its own", async () => {
  const data = snapshot([
    review("changes_requested", "F1=open"),
    followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD }),
    review("approved", "F1=resolved"),
    { author: "outsider", body: review("changes_requested", "F2=open", { workflow_id: WF2 }) },
    followup("not_applied", "F2=not_applied", { reviewed_head_sha: HEAD, workflow_id: WF2 }),
  ]);
  const status = computeStatus(data);
  await checkLinkedIssues({ snapshot: data, status });
  assert.deepEqual([status.next, status.review.latest, status.request.code.workflow_id], ["review", null, WF2]);
  assert.deepEqual(status.request.code.carried, [{ id: "F1", event: "issue_comment:100", workflow_id: WORKFLOW }]);
});

test("an unlinked review must carry a reopened finding from its original post until an explicit handoff", async () => {
  await lab(async ({ world, status, calls, gh, request, answers, run }) => {
    const decide = (decision, findings, workflow_id = WORKFLOW) =>
      world.comment(review(decision, findings, { workflow_id, head_sha: world.head }, { mergeBase: world.base }));
    const first = decide("changes_requested", "F1=open");
    const reply = (id, workflow_id) => world.comment(followup("not_applied", `${id}=not_applied`,
      { workflow_id, reviewed_head_sha: world.head, result_head_sha: world.head }));
    const answer = reply("F1", WORKFLOW);
    await answers("approved", { finding_statuses: "F1=resolved" });
    const initial = await request("code", { workflow_id: WORKFLOW, responds_to: `issue_comment:${answer.id}` });
    assert.equal((await run(initial)).result, "posted");
    const before = (await calls()).length;
    const approved = await status();
    assert.deepEqual([approved.next, approved.request.code.carried], ["cleanup", []]);
    const damaged = decide("changes_requested", "F2=open", "44444444-4444-4444-8444-444444444444");
    world.edited.add(damaged.node_id);
    const source = { id: "F1", event: `issue_comment:${first.id}`, workflow_id: WORKFLOW };
    const seen = await status();
    assert.deepEqual([seen.next, seen.review.findings[0].status, seen.review.findings[0].followup], ["review", "open", "not_applied"]);
    assert.deepEqual(seen.request.code.carried, [source]);
    const fields = { responds_to: seen.request.responds_to, outside_decision: seen.request.outside_decision };
    const missing = await run(await request("code", fields));
    assert.deepEqual([missing.result, missing.reason, missing.stage], ["stale", "carried_findings_changed", "before_review"]);
    assert.deepEqual([(await calls()).length, gh.posted.length], [before, 1]);

    // The same number in another workflow cannot stand in for this source.
    decide("approved", "F1=resolved", "33333333-3333-4333-8333-333333333333");
    const later = await status();
    assert.deepEqual([later.next, later.request.code.carried], ["review", [source]]);
    const file = await request("code", { responds_to: later.request.responds_to, carried_findings: `F7=${source.event}/F1` });
    await answers("approved", { workflow_id: WF2 });
    const omitted = await run(file);
    assert.deepEqual([omitted.result, omitted.reason, gh.posted.length], ["invalid_output", "open_finding_not_named", 1], omitted.detail);
    await answers("changes_requested", { workflow_id: WF2, finding_statuses: "F7=open" });
    assert.equal((await run(file)).result, "posted");
    const fresh = await status();
    assert.deepEqual([fresh.request.code.carried, fresh.review.findings[0].unchanged_dispute_rounds], [[], 1]);
    const last = reply("F7", WF2);
    await answers("approved", { workflow_id: WF2, finding_statuses: "F7=resolved" });
    assert.equal((await run(await request("code", { workflow_id: WF2, responds_to: `issue_comment:${last.id}` }))).result, "posted");
    const resolved = await status();
    assert.deepEqual([resolved.next, resolved.request.code.carried, gh.posted.length], ["cleanup", [], 3]);
  });
});

test("a historical resolution in a request for changes ends the dispute only when verified", () => {
  const open = review("changes_requested", "F1=open");
  const reply = followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD });
  const partial = review("changes_requested", "F1=resolved,F2=open");
  const data = snapshot([open, reply, open, partial, review("changes_requested", "F1=open,F2=open")]);
  const counts = (verified) => {
    const status = computeStatus(data);
    updateReviewCounters(data, status, new Set(verified));
    return [status.review.changes_requested_in_a_row, ...status.review.findings.map((item) => item.unchanged_dispute_rounds)];
  };
  assert.deepEqual(counts([]), [4, 1, 0]);
  assert.deepEqual(counts(["issue_comment:103"]), [4, 0, 0]);
});

test("an old receipt for a decision that no longer matches its request cannot end either count", () => {
  const open = review("changes_requested", "F1=open");
  const reply = followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD });
  const outdated = (body, digit) => `${body}\n${requestIdLine(digit.repeat(32))}\n`;
  const resolution = outdated(review("changes_requested", "F1=resolved,F2=open"), "0");
  const approval = outdated(review("approved", "F1=resolved,F2=resolved"), "1");
  const data = snapshot([open, reply, open, resolution, approval, open]);
  const status = computeStatus(data);
  updateReviewCounters(data, status, new Set(["issue_comment:103", "issue_comment:104"]));
  assert.deepEqual([status.review.changes_requested_in_a_row, status.review.findings[0].unchanged_dispute_rounds], [4, 1]);
});

test("a renamed consistency dispute survives two pushes and new code approvals", async () => {
  await lab(async (context) => {
    const { world, origin } = context;
    const { read, request, run } = await linked(context);
    const approve = async (workflow_id) => {
      await context.answers("approved", { workflow_id });
      assert.equal((await run(await request())).result, "posted");
      clean(world);
    };
    const check = async (finding_statuses, carried_findings = "none") => {
      const { review_basis, responds_to, outside_decision, consistency: { workflow_id, previous_review } } = (await read()).request;
      const file = await context.request("consistency", { review_basis, responds_to, outside_decision, workflow_id, previous_review, carried_findings });
      await context.answers("changes_requested", { workflow_id, finding_statuses }, "consistency-review");
      const result = await run(file, "consistency");
      assert.equal(result.result, "posted");
      return result.comment.id;
    };
    const fixOther = async (workflow_id, disputed, fixed) => {
      const reviewed_head_sha = world.head;
      world.head = await origin.commit("feature", "app.js", `// fixed ${fixed}\n`);
      world.comment(followup("partially_applied", `${disputed}=not_applied,${fixed}=applied`, {
        workflow_id, reviewed_head_sha, result_head_sha: world.head,
      }));
    };
    await approve(WORKFLOW);
    const first = await check("F1=open,F2=open");
    await fixOther(WORKFLOW, "F1", "F2");
    const decision = { head_sha: world.head, items: "F1" };
    world.comment(userRequest("waiting", decision));
    world.comment(userResult("decision", decision));
    const device = { head_sha: world.head, request_id: "44444444-4444-4444-8444-444444444444" };
    world.comment(checkRequest("V1=not_checked", device));
    world.comment(userResult("verification", { ...device, checks: "V1=passed", verified_sha: world.head }));
    await approve(WF2);
    const approval = context.gh.posted.at(-1);
    const second = await check("F7=open,F2=resolved,F8=open", `F7=${first}/F1,F2=${first}/F2`);
    const checked = await read();
    assert.equal(checked.consistency.findings[0].unchanged_dispute_rounds, 1);
    assert.equal(checked.user_requests[1].verified[0].verified_head, "same");
    await fixOther(WF2, "F7", "F8");
    const pushed = await read();
    assert.deepEqual([pushed.next, pushed.consistency.valid], ["review", false]);
    const [answer, { verified: [checkResult] }] = pushed.user_requests;
    assert.equal(answer.head_moved_since_result, true);
    assert.deepEqual([checkResult.verified_sha, checkResult.verified_head, checkResult.head_moved_since_result], [device.head_sha, "different", true]);
    await approve("33333333-3333-4333-8333-333333333333");
    const before = await read();
    assert.equal(before.consistency.findings[0].unchanged_dispute_rounds, 1);
    assert.deepEqual(before.request.consistency.carried.map(({ id }) => id), ["F7", "F8"]);
    await check("F9=open,F8=resolved", `F9=${second}/F7,F8=${second}/F8`);
    assert.equal((await read()).consistency.findings[0].unchanged_dispute_rounds, 2);

    // A new answer is a real change, even when the check still passes.
    world.comment(userResult("verification", { ...device, head_sha: world.head, checks: "V1=passed", verified_sha: world.head }));
    const updated = await read();
    assert.equal(updated.request.consistency, null);
    assert.equal(updated.consistency.findings[0].unchanged_dispute_rounds, 0);
    world.comments.pop();

    // Without the intervening code approval, its handoff cannot close F1.
    world.edited.add(approval.node_id);
    assert.ok((await read()).request.consistency.carried.some(({ event, id }) => event === first && id === "F1"));
  });
});

test("a verified consistency approval cannot follow a new code approval even on the same head", async () => {
  await lab(async (context) => {
    const { read, request, run, reviewer } = await linked(context);
    const { world } = context;
    await context.answers();
    assert.equal((await run(await request())).result, "posted");
    clean(context.world);
    await context.answers("changes_requested", { finding_statuses: "F1=open" }, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    world.comment(followup("not_applied", "F1=not_applied", {
      workflow_id: WORKFLOW, reviewed_head_sha: world.head, result_head_sha: world.head,
    }));
    await context.answers("approved", { finding_statuses: "F1=resolved" }, "consistency-review");
    const file = await request("consistency");
    assert.equal((await run(file, "consistency")).result, "posted");
    assert.equal((await read()).next, "final_confirmation");

    await context.answers("approved", { workflow_id: WF2 });
    assert.equal((await run(await request())).result, "posted");
    clean(context.world);
    const seen = await read();
    assert.deepEqual([seen.next, seen.consistency.valid, seen.ready_if_consistency_is_skipped], ["consistency", false, false]);
    stale(await run(file, "consistency"), "before_review");

    // Losing the newest check cannot reopen a finding already resolved
    // by an earlier verified pair of reviews.
    world.poster = "reviewer";
    await context.answers("approved", { workflow_id: WF2 }, "consistency-review");
    assert.equal((await run(await request("consistency"), "consistency")).result, "posted");
    reviewer.push = false;
    const lost = await read();
    assert.deepEqual([lost.next, lost.request.consistency.carried], ["consistency", []]);
  });
});

for (const kind of ["code", "consistency"]) {
  test(`a confirmed ${kind} handoff keeps the dispute and its pending reply under the assigned ID`, () => {
    const decision = (value, finding_statuses, workflow_id = WORKFLOW) => kind === "code"
      ? review(value, finding_statuses, { workflow_id })
      : consistency(value, { workflow_id, finding_statuses });
    const open = decision("changes_requested", "F1=open");
    const reply = (answer) => followup(answer, `F1=${answer}`, { reviewed_head_sha: HEAD });
    const no = reply("not_applied");
    const counts = ({ id = "F1", event = "issue_comment:104", answer, verified = true } = {}) => {
      // The apparent approval in workflow A never passed verification.
      const history = [open, no, open, no, open, ...(answer ? [reply(answer)] : []), decision("approved", "F1=resolved")];
      const { repository, number, events } = snapshot(history);
      const previous = events.at(-1).id;
      const fields = {
        repository, number, kind, head_sha: HEAD, review_basis: "a".repeat(64),
        ...(kind === "code" ? { workflow_id: "new", merge_base_sha: MERGE_BASE } : { workflow_id: WF2, base_sha: BASE }),
        previous_review: previous, outside_decision: previous, responds_to: answer ? "issue_comment:105" : "issue_comment:103",
        carried: event ? [{ id, event, from: "F1" }] : [],
      };
      const next = decision("changes_requested", id === "F1" ? "F1=open" : `${id}=open,F1=open`, WF2);
      const body = `${next}\n${carriedLine(fields)}<!-- coding-agent-review-basis:v1 ${fields.review_basis} -->\n${requestIdLine(requestId(fields))}`;
      const data = snapshot([...history, body]);
      const status = computeStatus(data);
      const last = data.events.at(-1).id;
      assert.equal(status.events.at(-1).used, true);
      updateReviewCounters(data, status, new Set(verified ? [last] : []));
      const side = kind === "code" ? status.review : status.consistency;
      return Object.fromEntries(side.findings.map((item) => [item.id, item.unchanged_dispute_rounds]));
    };
    assert.deepEqual(counts(), { F1: 2 });
    assert.deepEqual(counts({ id: "F7" }), { F7: 2, F1: 0 });
    assert.deepEqual(counts({ id: "F7", answer: "not_applied" }), { F7: 3, F1: 0 });
    assert.deepEqual(counts({ answer: "applied" }), { F1: 0 });
    assert.deepEqual(counts({ event: null }), { F1: 0 });
    assert.deepEqual(counts({ event: "issue_comment:100" }), { F1: 0 });
    assert.deepEqual(counts({ verified: false }), { F1: 0 });
  });

  async function disputed(context) {
    const pr = await linked(context);
    if (kind === "consistency") {
      await context.answers();
      assert.equal((await pr.run(await pr.request())).result, "posted");
      clean(context.world);
    }
    const type = kind === "code" ? "review" : "consistency-review";
    const counts = async () => {
      const status = await pr.read();
      const side = kind === "code" ? status.review : status.consistency;
      const finding = side.findings.find(({ id }) => id === "F1");
      return [side.changes_requested_in_a_row, finding.unchanged_dispute_rounds, finding.status];
    };
    const { head } = context.world;
    const reply = followup("not_applied", "F1=not_applied", { workflow_id: WORKFLOW, reviewed_head_sha: head, result_head_sha: head });
    const question = context.world.comment("この場合も確認してください。");
    await context.answers("changes_requested", { finding_statuses: "F1=open" }, type);
    const first = await pr.run(await pr.request(kind), kind);
    assert.equal(first.result, "posted");
    for (let i = 0; i < 2; i++) {
      context.world.comment(reply);
      assert.equal((await pr.run(await pr.request(kind), kind)).result, "posted");
    }
    assert.deepEqual(await counts(), [3, 2, "open"]);
    return { ...pr, type, counts, question, first };
  }

  test(`editing the comment the first ${kind} review answered preserves both counts`, async () => {
    await lab(async (context) => {
      const { counts, question, first, read } = await disputed(context);
      question.body = "別の場合も確認してください。";
      context.world.edited.add(question.node_id);
      const seen = await read();
      assert.ok(seen.diagnostics.some((entry) => entry.event === first.comment.id && entry.problem === "outdated_request"));
      assert.deepEqual(await counts(), [3, 2, "open"]);
    });
  });

  test(`an unconfirmed ${kind} approval cannot reset the change or dispute count`, async () => {
    await lab(async (context) => {
      const { comment, read, request, run, type, counts } = await disputed(context);

      await context.answers("approved", { finding_statuses: "F1=resolved" }, type);
      context.world.beforePost = () => comment("追加の条件も確認してください。");
      stale(await run(await request(kind), kind), "after_post");
      context.world.beforePost = null;
      assert.deepEqual(await counts(), [3, 2, "open"]);

      // Only the approval that passes the post check resolves the dispute.
      const { review_basis, responds_to, outside_decision, [kind]: { workflow_id, previous_review, carried } } = (await read()).request;
      const carried_findings = carried.map(({ id, event }) => `${id}=${event}/${id}`).join(",");
      const file = await context.request(kind, { review_basis, responds_to, outside_decision, workflow_id, previous_review, carried_findings });
      await context.answers("approved", { workflow_id: kind === "code" ? WF2 : WORKFLOW, finding_statuses: "F1=resolved" }, type);
      assert.equal((await run(file, kind)).result, "posted");
      assert.deepEqual(await counts(), [0, 0, "resolved"]);
    });
  });
}
