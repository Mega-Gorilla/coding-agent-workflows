import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLinkedIssues } from "../../skills/dev-cycle/scripts/lib/basis.mjs";
import { computeStatus, readRecords } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { checkRequest, cleanup, consistency, finalReport, followup, HEAD, OLD, REQ, review, snapshot, userRequest, userResult, WF, WF2 } from "./fixtures.mjs";
import { history } from "./review-history.mjs";

const OTHER = "44444444-4444-4444-8444-444444444444";
const at = (id) => "issue_comment:" + id;
const request = (seen, id) => seen.user_requests.find((r) => r.request_id === id);
const sources = (seen, id) => request(seen, id).verified.map((v) => v.result_event);
const view = (s) => [s.next, s.consistency.valid, s.final_reports.current, s.final_reports.outdated];

async function report({ add, post, read }, findings = "none", outdated = []) {
  await post("code", review("approved", findings));
  add(cleanup("clean"));
  await post("consistency", consistency("approved"));
  const id = add(finalReport((await read()).final_reports.basis)).id;
  const before = await read();
  assert.deepEqual(view(before), ["final_confirmation", true, [id], outdated]);
  return { before, id };
}

for (const linked of [false, true]) {
  test(`a new Implementer signature preserves the measurement and resolution for the same operation (linked: ${linked})`, async (t) => {
    const world = await history(t, linked);
    const { add, post, read } = world;
    await post("code", review("changes_requested", "F1=open"));
    add(followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD }));
    const check = (request_id, action, model) => {
      const fields = { request_id, required: "no", items: "F1" };
      add(checkRequest("V1=not_checked", fields) + `\n\nV1: ${action}\n\nImplementer: Codex (${model})\n`);
      return add(userResult("verification", { ...fields, checks: "V1=passed", verified_sha: HEAD }));
    };
    const original = check(REQ, "login", "model unknown");
    const { before, id } = await report(world, "F1=resolved");
    const replay = check(WF2, "login", "gpt-5, reasoning effort: high");
    const same = await read();
    assert.equal(request(same, WF2).result_event, replay.id);
    assert.deepEqual(sources(same, WF2), [original.id]);
    assert.equal(same.review.findings[0].status, "resolved");
    assert.deepEqual(view(same), view(before));

    const other = check(OTHER, "logout", "gpt-5, reasoning effort: high");
    const changed = await read();
    assert.deepEqual(sources(changed, OTHER), [other.id]);
    assert.deepEqual(view(changed), ["review", false, [], [id]]);
  });
}

for (const linked of [false, true]) for (const collision of [false, true]) {
  test(`an optional check keeps its original source across IDs until its SHA changes (linked: ${linked}, collisions: ${collision})`, async (t) => {
    const world = await history(t, linked);
    const { add, read } = world;
    const fields = { workflow_id: "none", required: "no" };
    const ask = (request_id, action) => add(checkRequest("V1=not_checked", { ...fields, request_id }) + "\nV1: " + action);
    const pass = (request_id, verified_sha = HEAD) => userResult("verification", { ...fields, request_id, verified_sha, checks: "V1=passed" });
    ask(REQ, "login");
    add(pass(REQ));
    if (collision) {
      ask(REQ, "logout");
      ask(WF, "login");
      add(pass(WF));
      ask(WF, "logout");
      ask(WF2, "login");
      ask(OTHER, "logout");
      add(pass(OTHER));
    }
    const { before, id } = await report(world);
    if (collision) {
      assert.deepEqual([sources(before, REQ), sources(before, WF), sources(before, OTHER)], [[at(101)], [at(101)], [at(108)]]);
      assert.equal(id, at(112));
    } else ask(WF2, "login");
    const latest = add(pass(WF2));
    const same = await read();
    assert.equal(request(same, WF2).result_event, collision ? at(113) : latest.id);
    assert.deepEqual(sources(same, WF2), [at(101)]);
    assert.deepEqual(view(same), view(before));
    if (collision && linked) assert.equal(same.request.review_basis, before.request.review_basis);

    latest.body = pass(WF2, OLD);
    const seen = await read();
    assert.deepEqual(sources(seen, WF2), [latest.id]);
    assert.equal(request(seen, WF2).verified[0].verified_sha, OLD);
    assert.deepEqual(view(seen), ["review", false, [], [id]]);
  });
}

const both = "V1=passed,V2=passed";
const v1 = "V1=passed,V2=not_checked";
const v2 = "V1=not_checked,V2=passed";
const ask = (request_id, action = "login") => checkRequest("V1=not_checked,V2=not_checked", { request_id }) + "\nV1: " + action;
const answer = (request_id, checks, verified_sha = HEAD) => userResult("verification", { request_id, checks, verified_sha });

async function checksOn(t, where, required) {
  const world = await history(t, where !== "pr");
  const issue = where === "issue";
  const { add, comments } = issue ? world.issue : world;
  const version = () => issue ? world.issue.read().target.issue_version : HEAD;
  // Ask about the same target, but post each result at its own version.
  const fields = { required, workflow_id: "none", head_sha: version() };
  const unchecked = "V1=not_checked,V2=not_checked";
  const ask = (request_id, action = "login") =>
    add(checkRequest(unchecked, { ...fields, request_id }) + "\nV1: " + action + "\nV2: refresh");
  const end = (state) => add(userResult("verification", { ...fields, head_sha: version(), checks: unchecked, state }));
  const reply = (request_id, checks, verified_sha = HEAD, author) =>
    add(userResult("verification", { ...fields, request_id, checks, verified_sha, head_sha: version() }), author);
  return { world, add, fields, comments, ask, reply, end, status: (pr) => issue ? world.issue.read() : pr };
}

for (const where of ["pr", "linked pr", "issue"]) for (const bFirst of [false, true]) {
  test(`a replay can complete B without changing the review of A and B (${where}, B first: ${bFirst})`, async (t) => {
    const { world, comments, ask, reply, status } = await checksOn(t, where, "no");
    const measure = (request_id) => {
      ask(request_id);
      return reply(request_id, request_id === REQ ? v1 : v2);
    };
    const [a, b] = bFirst ? [measure(WF), measure(REQ)].reverse() : [measure(REQ), measure(WF)];
    const { before, id } = await report(world);
    const initial = status(before);
    assert.equal(request(initial, WF).state, "partial");
    assert.deepEqual(sources(initial, WF), [null, b.id]);
    for (const checks of [v1, v2, both]) {
      const latest = reply(WF, checks);
      const after = await world.read();
      const answered = status(after);
      assert.equal(request(answered, WF).result_event, latest.id);
      assert.equal(request(answered, WF).state, checks === v2 ? "partial" : "answered");
      assert.deepEqual(sources(answered, WF), [checks === v2 ? null : a.id, b.id]);
      if (where === "issue") {
        assert.deepEqual(answered.target, initial.target);
        assert.equal(request(answered, WF).for_current_version, true);
      }
      assert.deepEqual(view(after), view(before));
      assert.equal(after.request.review_basis, before.request.review_basis);
      comments.pop();
    }
    for (const [checks, sha] of [[v1, OLD], [v1, "unknown"], ["V1=failed,V2=not_checked", HEAD]]) {
      const latest = reply(WF, checks, sha);
      const after = await world.read();
      const changed = status(after);
      assert.deepEqual(sources(changed, WF), [latest.id, b.id]);
      if (where === "issue") assert.notEqual(changed.target.issue_version, initial.target.issue_version);
      assert.deepEqual(view(after), ["review", false, [], [id]]);
      comments.pop();
    }
    const latest = reply(WF, v1);
    comments.splice(comments.indexOf(a), 1);
    const after = await world.read();
    assert.deepEqual(sources(status(after), WF), [latest.id, b.id]);
    assert.deepEqual(view(after), ["review", false, [], [id]]);
  });
}

test("an Implementer line in instructions or an example remains part of the check", () => {
  for (const line of ["Implementer: login", "Implementer: Codex (login)\nMore steps", "> Implementer: Codex (login)", "~~~\nImplementer: Codex (login)"]) {
    const data = snapshot([ask(REQ) + "\n" + line, answer(REQ, both),
      ask(WF2) + "\n" + line.replace("login", "logout"), answer(WF2, both)]);
    assert.deepEqual(sources(computeStatus(data), WF2), [at(103), at(103)], line);
  }
});

for (const linked of [false, true]) for (const reissueLogin of [false, true]) {
  test(`a completed login cannot fill in a later check (linked: ${linked}, login reissued: ${reissueLogin})`, async (t) => {
    const world = await history(t, linked);
    const { add, post, read } = world;
    await post("code", review("changes_requested", "F1=open"));
    add(ask(REQ));
    const original = add(answer(REQ, both));
    add(ask(REQ, "logout"));
    if (reissueLogin) {
      add(ask(WF));
      add(answer(WF, both));
    }
    add(ask(WF2, "logout"));
    add(answer(WF2, both));
    add(followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD }));
    const { before, id } = await report(world, "F1=resolved");
    add(ask(OTHER));
    add(answer(OTHER, v1));
    const held = await read();
    assert.equal(request(held, OTHER).state, "partial");
    assert.equal(request(held, OTHER).blocking, true);
    assert.deepEqual(sources(held, OTHER), [original.id, null]);
    assert.deepEqual(view(held), ["user", false, [], [id]]);
    add(answer(OTHER, v2));
    const complete = await read();
    assert.deepEqual(sources(complete, OTHER), [original.id, original.id]);
    assert.deepEqual(view(complete), view(before));
  });
}

for (const where of ["pr", "linked pr", "issue"]) for (const loss of ["edit", "delete", "revoke"]) {
  for (const early of [false, true]) test(`lost V1 cannot fill a reissued V2 (${where}, ${loss}, early approval: ${early})`, async (t) => {
    const { world, comments, ask, reply, status } = await checksOn(t, where, "yes");
    ask(REQ);
    const first = reply(REQ, v1, HEAD, "reviewer");
    const second = reply(REQ, v2);
    const approved = early && await report(world);
    ask(REQ, "logout");
    ask(WF2, "logout");
    reply(WF2, both);
    const { id } = approved || await report(world);
    ask(OTHER);
    const latest = reply(OTHER, v1);
    const pending = async (source) => {
      const seen = await world.read();
      const { state, blocking, verified } = request(status(seen), OTHER);
      assert.deepEqual([state, blocking, verified[1].result], ["partial", true, "not_checked"]);
      assert.deepEqual(sources(status(seen), OTHER), [source.id, null]);
      assert.deepEqual(view(seen), ["user", false, [], [id]]);
    };
    await pending(first);
    if (loss === "edit") first.edited = true;
    if (loss === "delete") comments.splice(comments.indexOf(first), 1);
    if (loss === "revoke") world.permissions.reviewer = false;
    await pending(latest);
    reply(OTHER, v2);
    const complete = await world.read();
    assert.deepEqual(sources(status(complete), OTHER), [latest.id, second.id]);
    assert.deepEqual(view(complete), ["review", false, [], [id]]);
  });
}

for (const where of ["pr", "linked pr", "issue"]) {
  test(`F123 a declined check needs a new answer for each item (${where})`, async (t) => {
    const { world, ask, reply, end, status } = await checksOn(t, where, "yes");
    ask(REQ);
    reply(REQ, both);
    const refusal = end("declined");
    reply(REQ, v1);
    const held = await world.read();
    const item = request(status(held), REQ);
    assert.deepEqual([held.next, item.state, item.blocking], ["user", "declined", true]);
    assert.deepEqual(item.outstanding_declines, [{ answer_kind: "verification", result_event: refusal.id }]);
    reply(REQ, v2);
    assert.equal((await world.read()).next, "review");
  });

  test(`F251 explicit answers can settle a refusal using another request's measurements (${where})`, async (t) => {
    const { world, ask, reply, end, status } = await checksOn(t, where, "yes");
    ask(REQ);
    end("declined");
    ask(WF2);
    const source = reply(WF2, both);
    assert.equal((await world.read()).next, "user");
    reply(REQ, v1);
    assert.equal((await world.read()).next, "user");
    reply(REQ, v2);
    const done = await world.read();
    assert.equal(done.next, "review");
    assert.deepEqual(sources(status(done), REQ), [source.id, source.id]);
    reply(REQ, both);
    assert.equal((await world.read()).request.review_basis, done.request.review_basis);
  });

  test(`F124 an operation cannot replace a lost verification withdrawal on a v1 request (${where})`, async (t) => {
    const world = await history(t, where !== "pr");
    const side = where === "issue" ? world.issue : world;
    const fields = () => ({ workflow_id: "none", head_sha: side === world ? HEAD : side.read().target.issue_version });
    side.add(userRequest("waiting", fields()));
    const withdrawal = side.add(userResult("verification", { ...fields(), state: "withdrawn" }));
    side.add(userResult("operation", fields()));
    const { id } = await report(world);
    side.comments.splice(side.comments.indexOf(withdrawal), 1);
    const held = await world.read();
    assert.deepEqual(view(held), ["user", false, [], [id]]);
    assert.ok(held.blocked_targets.some((target) => target.events.includes(withdrawal.id)));
  });

  test(`F187 a late refusal on the original ID invalidates the corrected ID's approval (${where})`, async (t) => {
    const { world, add, fields, ask, reply, end, status } = await checksOn(t, where, "yes");
    add(userRequest("waiting", fields));
    add(userResult("decision", fields));
    ask(REQ);
    ask(WF2);
    reply(WF2, both);
    const { id } = await report(world);
    end("declined");
    assert.equal((await world.read()).next, "user");
    const first = reply(WF2, v1);
    assert.equal((await world.read()).next, "user");
    const second = reply(WF2, v2);
    const seen = await world.read();
    assert.deepEqual(view(seen), ["review", false, [], [id]]);
    assert.deepEqual(sources(status(seen), WF2), [first.id, second.id]);
  });

  for (const reconfirm of [false, true]) {
    const reason = reconfirm ? "F188 permission loss" : "F125 a refusal";
    test(`${reason} followed by withdrawal keeps V2 closed on a V1 replay (${where})`, async (t) => {
      const { world, ask, reply, end, status } = await checksOn(t, where, "yes");
      ask(REQ);
      const first = reply(REQ, v1);
      const outdated = [];
      if (reconfirm) {
        end("withdrawn").author = "reviewer";
        outdated.push((await report(world)).id);
        world.permissions.reviewer = false;
        assert.equal((await world.read()).next, "user");
      } else end("declined");
      const withdrawal = end("withdrawn");
      const { before } = await report(world, "none", outdated);
      reply(REQ, v1);
      const same = await world.read();
      assert.deepEqual(view(same), view(before));
      const item = request(status(same), REQ);
      assert.equal(item.state, "withdrawn");
      assert.equal(item.withdrawn_results[0].result_event, withdrawal.id);
      assert.deepEqual(sources(status(same), REQ), [first.id, null]);
    });
  }

  test(`F189 a replay after withdrawal cannot reset the review count (${where})`, async (t) => {
    const { world, ask, reply, end, status } = await checksOn(t, where, "yes");
    ask(WF2);
    const original = reply(WF2, both);
    ask(REQ);
    reply(REQ, v2);
    end("withdrawn");
    const open = review("changes_requested", "F1=open");
    const pushback = followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD });
    for (const body of [open, pushback, open, pushback, open]) world.add(body);
    assert.equal((await world.read()).review.changes_requested_in_a_row, 3);
    reply(REQ, v1);
    const same = await world.read();
    assert.deepEqual([same.review.changes_requested_in_a_row, same.review.findings[0].unchanged_dispute_rounds], [3, 2]);
    assert.equal(request(status(same), REQ).state, "withdrawn");
    assert.deepEqual(sources(status(same), REQ), [original.id, original.id]);
  });

  for (const split of [true, false]) {
    test(`F39 repeating both checks after a lost result cannot restore approval (${where}, split: ${split})`, async (t) => {
      const { world, comments, ask, reply, status } = await checksOn(t, where, "yes");
      const original = ask(REQ);
      const first = split && reply(REQ, v1);
      const last = reply(REQ, split ? v2 : both);
      const { before, id } = await report(world);
      assert.deepEqual(sources(status(before), REQ), [split ? first.id : last.id, last.id]);

      original.edited = true;
      original.body = "Marker removed";
      comments.splice(comments.indexOf(last), 1);
      const copy = ask(REQ);
      const fresh = reply(REQ, both);
      const seen = await world.read();
      const answered = status(seen);
      assert.equal(request(answered, REQ).request_event, copy.id);
      assert.deepEqual(sources(answered, REQ), [fresh.id, fresh.id]);
      assert.equal(seen.final_reports.basis.review_event, null);
      // A surviving V1 may still hold the review even after both checks pass again.
      if (split && seen.next === "user") {
        const [target] = seen.blocked_targets;
        assert.deepEqual([target.reasons, target.events], [["unverified_record"], [first.id]]);
        assert.deepEqual(view(seen), ["user", false, [], [id]]);
      } else {
        assert.deepEqual(view(seen), ["review", false, [], [id]]);
      }
    });
  }

  test(`an old V2 alone cannot answer a reissue or restore approval during the wait (${where})`, async (t) => {
    const { world, ask, reply, status } = await checksOn(t, where, "yes");
    ask(REQ);
    const second = reply(REQ, v2);
    ask(REQ, "logout");
    ask(WF2, "logout");
    reply(WF2, both);
    ask(OTHER);
    const first = reply(OTHER, v1);
    const held = await world.read();
    assert.deepEqual([held.next, request(status(held), OTHER).state], ["user", "partial"]);
    assert.deepEqual(sources(status(held), OTHER), [first.id, null]);
    const during = world.add(review("approved"));
    reply(OTHER, v2);
    const complete = await world.read();
    assert.deepEqual(sources(status(complete), OTHER), [first.id, second.id]);
    assert.equal(complete.next, "review");
    assert.ok(complete.review.unverified_answers.includes(during.id));
  });
}

for (const linked of [false, true]) {
  test(`a split replay of required checks preserves the approval from before the wait (linked: ${linked})`, async (t) => {
    const world = await history(t, linked);
    const { add, read } = world;
    add(ask(REQ));
    const original = add(answer(REQ, both));
    const { before, id } = await report(world);
    add(ask(WF2));
    add(answer(WF2, v1));
    assert.deepEqual(view(await read()), ["user", false, [], [id]]);
    add(answer(WF2, v2));
    const same = await read();
    assert.deepEqual(sources(same, WF2), [original.id, original.id]);
    assert.deepEqual(view(same), view(before));
    add(answer(WF2, v2, OLD));
    assert.deepEqual(view(await read()), ["review", false, [], [id]]);
  });
}

async function read(posts) {
  const data = snapshot(posts);
  const status = computeStatus(data);
  await checkLinkedIssues({ snapshot: data, status });
  return { status, waits: readRecords(data).questions.waits };
}

test("a required reissue finishes on the last acknowledged item, even when both are replays", async () => {
  const posts = [
    ask(REQ), answer(REQ, both), ask(WF), answer(WF, v1),
    review("approved"), cleanup("clean"), consistency("approved"),
    finalReport({ review_event: at(104), consistency_event: at(106) }),
  ];
  const pending = (await read(posts)).status;
  assert.deepEqual([pending.next, request(pending, WF).state], ["user", "partial"]);
  posts.push(answer(WF, v2));
  const { status, waits } = await read(posts);
  assert.equal(waits.get(at(102)), at(108));
  assert.deepEqual(sources(status, WF), [at(101), at(101)]);
  assert.deepEqual(view(status), ["review", false, [], [at(107)]]);
  posts.push(answer(WF, both));
  assert.equal((await read(posts)).waits.get(at(102)), at(108));
});

test("another reissue cannot reopen the original wait after a partial answer was completed", async () => {
  const posts = [
    ask(REQ), answer(REQ, v1), ask(REQ, "logout"), ask(WF), answer(WF, v2), answer(WF, v1),
    ask(WF2, "logout"), answer(WF2, both),
  ];
  const completed = (await read(posts)).status;
  assert.equal(completed.next, "review");
  assert.deepEqual(sources(completed, WF), [at(101), at(104)]);
  // A later collision on the replacement ID cannot undo the completion.
  const laterCollision = await read(posts.toSpliced(6, 0, ask(WF, "logout")));
  assert.equal(laterCollision.status.next, "review");
  assert.equal(laterCollision.waits.get(at(100)), at(103));
  posts.push(ask(OTHER), answer(OTHER, both));
  const { status, waits } = await read(posts);
  assert.equal(status.next, "review");
  assert.equal(waits.get(at(100)), at(103));
  assert.deepEqual(sources(status, OTHER), [at(101), at(104)]);
});

test("each replacement needs an explicit answer even if a later request is answered first", () => {
  for (const first of [v1, both]) {
    const posts = [ask(REQ), answer(REQ, first), ask(REQ, "logout"), ask(WF), ask(WF2, "logout"), answer(WF2, both),
      ask(OTHER), answer(OTHER, v1), answer(WF, v2)];
    const status = computeStatus(snapshot(posts));
    assert.deepEqual(sources(status, WF), [null, first === v1 ? at(108) : at(101)]);
    assert.deepEqual(sources(status, OTHER), [at(101), null]);
    for (const id of [WF, OTHER]) assert.equal(request(status, id).state, "partial");
    assert.equal(status.diagnostics.find((item) => item.reissued_as).reissued_as, WF);
  }
});

test("acknowledging known measurements on a new ID does not restart the review counts", async () => {
  const open = review("changes_requested", "F1=open");
  const reply = followup("not_applied", "F1=not_applied", { reviewed_head_sha: HEAD });
  const posts = [ask(REQ), answer(REQ, both), open, reply, open, reply, open];
  for (const id of [WF, WF2, OTHER]) {
    posts.push(ask(id), answer(id, v1), answer(id, v2));
    const { status } = await read(posts);
    assert.deepEqual(sources(status, id), [at(101), at(101)]);
    assert.deepEqual([status.review.changes_requested_in_a_row, status.review.findings[0].unchanged_dispute_rounds], [3, 2]);
  }
});

const counts = (status) => [status.review.changes_requested_in_a_row, status.consistency.changes_requested_in_a_row];

for (const where of ["pr", "linked pr", "issue"]) for (const v2First of [false, true]) {
  for (const change of ["replay", "different SHA", "failure"]) {
    test(`required checks restart the count only on a new complete answer (${where}, V2 first: ${v2First}, ${change})`, async (t) => {
      const { world, ask, reply, status } = await checksOn(t, where, "yes");
      ask(REQ);
      const original = reply(REQ, both);
      const open = review("changes_requested", "F1=open");
      for (let i = 0; i < 3; i++) world.add(open);
      ask(WF2);
      const checks = change === "failure" ? "V1=not_checked,V2=failed" : v2;
      const sendV2 = () => reply(WF2, checks, change === "different SHA" ? OLD : HEAD);
      const first = v2First ? sendV2() : reply(WF2, v1);
      // Distinguish the time of completion from that of the first measurement.
      world.add(consistency("changes_requested", { finding_statuses: "F2=open" }));
      const partial = await world.read();
      assert.equal(request(status(partial), WF2).state, "partial");
      assert.deepEqual(counts(partial), [3, 1]);
      const last = v2First ? reply(WF2, v1) : sendV2();
      const done = await world.read();
      const source = change === "replay" ? original : v2First ? first : last;
      assert.deepEqual(sources(status(done), WF2), [original.id, source.id]);
      assert.equal(request(status(done), WF2).state, "answered");
      assert.deepEqual(counts(done), change === "replay" ? [3, 1] : [0, 0]);
      world.add(open);
      reply(WF2, v1);
      assert.deepEqual(counts(await world.read()), change === "replay" ? [4, 1] : [1, 0]);
    });
  }
}

test("a complete answer on the linked Issue resets both counts even during a later wait", async (t) => {
  const { world, ask, reply } = await checksOn(t, "issue", "yes");
  const open = review("changes_requested", "F1=open");
  world.add(open);
  world.add(consistency("changes_requested", { finding_statuses: "F2=open" }));
  ask(REQ);
  reply(REQ, both);
  assert.deepEqual(counts(await world.read()), [0, 0]);
  world.add(open);
  ask(WF2);
  reply(WF2, v1, OLD);
  assert.deepEqual(counts(await world.read()), [1, 0]);
  reply(WF2, v2);
  assert.deepEqual(counts(await world.read()), [0, 0]);
});

test("a mixed reply keeps the source of the replay and adds just the newly measured item", () => {
  for (const id of [REQ, WF]) {
    const posts = [ask(REQ), answer(REQ, v1)];
    if (id !== REQ) posts.push(ask(REQ, "logout"), ask(id));
    posts.push(answer(id, both));
    const status = computeStatus(snapshot(posts));
    assert.deepEqual(sources(status, id), [at(101), at(99 + posts.length)]);
  }
});

test("a failure stays on the original request and cannot answer V2 on a new ID", () => {
  for (const partial of [false, true]) {
    const check = (id, action) => partial ? ask(id, action).replace("V2=not_checked", "V2=not_checked,V3=not_checked") : ask(id, action);
    const first = answer(REQ, "V1=passed,V2=failed" + (partial ? ",V3=not_checked" : ""));
    const second = answer(WF, v1 + (partial ? ",V3=passed" : ""), OLD);
    const data = snapshot([check(REQ), first, check(REQ, "logout"), check(WF), second]);
    const status = computeStatus(data);
    const summary = (v) => [v.result, v.verified_sha, v.result_event];
    const failure = ["failed", HEAD, at(101)];
    assert.deepEqual(summary(request(status, REQ).verified[1]), failure);
    assert.deepEqual(summary(request(status, WF).verified[0]), ["passed", OLD, at(104)]);
    assert.deepEqual(summary(request(status, WF).verified[1]), ["not_checked", null, null]);
    assert.equal(request(status, WF).state, "partial");
    assert.equal(request(status, WF).blocking, true);
    assert.deepEqual([...readRecords(data).questions.changedChecks], [at(104)]);
  }
});

test("an unknown SHA cannot prove a replay", async (t) => {
  const world = await history(t);
  world.add(ask(REQ));
  world.add(answer(REQ, both, "unknown"));
  const { id } = await report(world);
  const later = world.add(answer(REQ, both, "unknown"));
  const seen = await world.read();
  assert.deepEqual(sources(seen, REQ), [later.id, later.id]);
  assert.deepEqual(view(seen), ["review", false, [], [id]]);
});

test("conflicting V1 sources remain visible and invalidate approvals when only V2 is answered", async (t) => {
  const world = await history(t);
  for (const body of [
    ask(REQ), answer(REQ, v1), ask(WF), answer(WF, "V1=failed,V2=not_checked"),
    ask(REQ, "logout"), ask(WF, "logout"), ask(WF2), ask(OTHER, "logout"), answer(OTHER, both),
  ]) world.add(body.replace("required: yes", "required: no"));
  const { id } = await report(world);
  const last = world.add(answer(WF2, v2).replace("required: yes", "required: no"));
  const seen = await world.read();
  assert.deepEqual(sources(seen, WF2), [null, last.id]);
  assert.deepEqual([sources(seen, REQ), sources(seen, WF)], [[at(101), null], [at(103), null]]);
  assert.deepEqual(view(seen), ["review", false, [], [id]]);
});
