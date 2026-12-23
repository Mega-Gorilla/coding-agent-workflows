import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { confirmed, latestPath } from "../../skills/dev-cycle/scripts/lib/delivery.mjs";
import { cleanup, consistency, finalReport, HEAD, OLD, review, userRequest, userResult, WF, WF2 } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { history } from "./review-history.mjs";
import { lab } from "./review-lab.mjs";

const event = (post) => `issue_comment:${post.id}`;

async function decisions(t, where) {
  const h = await history(t, where !== "pr");
  const side = where === "issue" ? h.issue : h;
  const fields = () => ({ workflow_id: "none", head_sha: side === h ? HEAD : side.read().target.issue_version });
  const ask = side.add(userRequest("waiting", fields()));
  const answer = (kind, text, extra) => side.add(userResult(kind, { ...fields(), ...extra }) + "\n" + text);
  const adopt = (workflow_id = WF) => h.post("code", review("approved", "none", { workflow_id }));
  return { h, side, ask, answer, adopt };
}

async function lostCorrection(t, where) {
  const { h, side, ask, answer, adopt } = await decisions(t, where);
  answer("decision", "A");
  const b = answer("decision", "B");
  const { id, event } = await adopt();
  const dir = join(h.home, "logs", "records", id);
  const path = join(dir, (await readdir(dir))[0]);
  const receipt = JSON.parse(await readFile(path, "utf8"));
  side.comments.splice(side.comments.indexOf(b), 1);
  return { h, ask, answer, b, id, event, dir, path, receipt };
}

for (const where of ["pr", "linked pr", "issue"]) {
  test(`F1 a later measurement keeps the corrected terms in the request basis (${where})`, async (t) => {
    const { h, side, answer } = await decisions(t, where);
    answer("decision", "A");
    const b = answer("criteria_change", "B only");
    answer("verification", "Tested", { verified_sha: HEAD });
    const before = (await h.read()).request.review_basis;
    const version = (await side.read()).target.issue_version;
    b.edited = true;
    assert.notEqual((await h.read()).request.review_basis, before);
    if (where === "issue") assert.notEqual(side.read().target.issue_version, version);
  });

  for (const loss of ["edited", "deleted", "permission"]) {
    test(`F1 an operation cannot hide a lost decision correction (${where}, ${loss})`, async (t) => {
      const { h, side, answer, adopt } = await decisions(t, where);
      const a = answer("decision", "A");
      const b = answer("decision", "B only");
      b.author = "reviewer";
      const done = answer("operation", "Done");
      const { event: code } = await adopt();
      h.add(cleanup("clean"));
      await h.post("consistency", consistency("approved"));
      const report = h.add(finalReport((await h.read()).final_reports.basis));
      a.edited = true; // The replaced decision is no longer a dependency.
      const current = await h.read();
      assert.deepEqual(current.final_reports.current, [report.id]);
      a.edited = false;
      const [request] = (await side.read()).user_requests;
      assert.equal(request.result_event, done.id);

      if (loss === "edited") b.edited = true;
      if (loss === "deleted") side.comments.splice(side.comments.indexOf(b), 1);
      if (loss === "permission") h.permissions.reviewer = false;
      const held = await h.read();
      assert.deepEqual([held.next, held.consistency.valid, held.final_reports.current], ["user", false, []]);
      assert.deepEqual(request.policy_result, { answer_kind: "decision", result_event: b.id });
      assert.ok(held.blocked_targets.some((target) => target.reasons.includes("unverified_record") && target.events.includes(b.id)));
      assert.notEqual(held.request.review_basis, current.request.review_basis);
      if (loss === "permission") {
        h.permissions.reviewer = true;
        assert.deepEqual((await h.read()).final_reports.current, [report.id]);
      } else {
        answer("decision", "C");
        const renewed = await h.read();
        assert.equal(renewed.next, "review");
        assert.equal(renewed.request.code.previous_review, code.id);
        assert.deepEqual(renewed.final_reports.outdated, [report.id]);
      }
    });
  }

  for (const prior of ["none", "present", "restored"]) {
    for (const kind of ["operation", "verification"]) {
      test(`F51 ${kind} cannot lift a decision refusal (${where}, prior: ${prior})`, async (t) => {
        const { h, side, answer, adopt } = await decisions(t, where);
        if (prior !== "none") {
          answer("decision", "A");
          answer("decision", "B").author = "reviewer";
          await adopt();
          if (prior === "restored") h.permissions.reviewer = false;
        }
        const refusal = answer("decision", "No", { state: "declined" });
        const done = answer(kind, "Done", kind === "verification" ? { verified_sha: HEAD } : {});
        if (prior === "restored") {
          assert.equal((await h.read()).next, "user");
          h.permissions.reviewer = true;
        }
        const held = await h.read();
        assert.equal(held.next, "user", kind);
        assert.deepEqual(held.blocked_targets[0].events, [refusal.id]);
        const [request] = (await side.read()).user_requests;
        assert.deepEqual([request.state, request.blocking, request.result_event], ["declined", true, done.id]);
        assert.deepEqual(request.outstanding_declines, [{ answer_kind: "decision", result_event: refusal.id }]);
        if (kind === "verification") assert.equal(request.verified[0].result_event, done.id);
        answer("decision", "C", { state: kind === "operation" ? "answered" : "withdrawn" });
        assert.equal((await h.read()).next, "review");
      });
    }
  }

  for (const kind of ["operation", "verification"]) {
    test(`F51 correcting a colliding ID cannot turn ${kind} into consent (${where})`, async (t) => {
      const { h, side, answer } = await decisions(t, where);
      const first = answer("decision", "Yes");
      const fields = { workflow_id: "none", items: "F2", head_sha: side === h ? HEAD : side.read().target.issue_version };
      const fixed = { ...fields, request_id: WF2 };
      const ask = (target) => side.add(userRequest("waiting", target) + "\nMay I deploy?");
      ask(fields);
      const refusal = answer("decision", "No", { ...fields, state: "declined" });
      const correction = ask(fixed);
      assert.equal((await h.read()).next, "user");
      const done = answer(kind, "Done", { ...fixed, verified_sha: kind === "verification" ? HEAD : "none" });
      const held = await h.read();
      assert.equal(held.next, "user");
      assert.deepEqual(held.blocked_targets[0].events, [refusal.id]);
      const [prior, current] = (await side.read()).user_requests;
      assert.deepEqual([prior.state, prior.result_event], ["answered", first.id]);
      assert.deepEqual([current.state, current.request_event, current.result_event], ["declined", correction.id, done.id]);
      assert.deepEqual(current.outstanding_declines, [{ answer_kind: "decision", result_event: refusal.id }]);
      if (kind === "verification") assert.equal(current.verified[0].result_event, done.id);
      ask(fixed);
      assert.equal((await h.read()).next, "user");
      answer("decision", "Reconsidered", { ...fixed, state: kind === "operation" ? "answered" : "withdrawn" });
      assert.equal((await h.read()).next, "review");

      // A refusal on the original ID can arrive after a reply on the correction.
      const late = answer("decision", "No longer allowed", { ...fields, state: "declined" });
      const other = answer("operation", "Unavailable", { ...fixed, state: "declined" });
      assert.deepEqual((await h.read()).blocked_targets[0].events, [late.id, other.id]);
      answer("operation", "Done", fixed);
      assert.deepEqual((await h.read()).blocked_targets[0].events, [late.id]);
      answer("decision", "Allowed", fixed);
      assert.equal((await h.read()).next, "review");
    });
  }

  test(`F250 a corrected request still needs a decision after a legacy reply (${where})`, async (t) => {
    const { h, side, answer } = await decisions(t, where);
    answer("decision", "Yes");
    const fields = { workflow_id: "none", items: "F2", head_sha: side === h ? HEAD : side.read().target.issue_version };
    const fixed = { ...fields, request_id: WF2 };
    side.add(userRequest("waiting", fields));
    const old = side.add(userRequest("declined", fields));
    side.add(userRequest("waiting", fixed));
    answer("operation", "Done", fixed);
    assert.equal((await h.read()).next, "user");
    assert.ok((await side.read()).diagnostics.some((d) => d.event === old.id && d.problem === "legacy_user_result"));
    answer("decision", "Confirmed", fixed);
    assert.equal((await h.read()).next, "review");
  });

  test(`F51 a withdrawal releases only its own refusal (${where})`, async (t) => {
    const { h, side, answer } = await decisions(t, where);
    answer("decision", "No", { state: "declined" });
    const operation = answer("operation", "Cannot sign in", { state: "declined" });
    answer("decision", "Not needed", { state: "withdrawn" });
    assert.equal((await h.read()).next, "user");
    assert.deepEqual((await side.read()).user_requests[0].outstanding_declines,
      [{ answer_kind: "operation", result_event: operation.id }]);
    answer("operation", "Signed in");
    assert.equal((await h.read()).next, "review");
  });

  test(`F51 a refusal followed by a different answer cannot confirm a lost decision (${where})`, async (t) => {
    for (const kind of ["verification", "operation"]) {
      const { h, b, answer } = await lostCorrection(t, where);
      // A second refusal must also supersede the valid re-answer C.
      for (const decision of ["C", "D"]) {
        answer("decision", "Declined before " + decision, { state: "declined" });
        assert.equal((await h.read()).next, "user");
        answer(kind, "Done before " + decision, kind === "verification" ? { verified_sha: HEAD } : {});
        const held = await h.read();
        assert.equal(held.next, "user", kind);
        assert.ok(held.blocked_targets.some((target) => target.events.includes(b.id)));
        answer("decision", decision);
        assert.equal((await h.read()).next, "review");
      }
    }
  });

  test(`F38 only the exact attempt named by latest or result must match this PR (${where})`, async (t) => {
    const { h, id, event, dir, path, receipt } = await lostCorrection(t, where);
    const { repository, attempt_id } = receipt;
    const other = "e".repeat(24);
    await writeFile(join(dir, other + ".json"), JSON.stringify({ ...receipt, attempt_id: other, pr_number: 8 }));
    const check = async () => {
      await writeFile(path, JSON.stringify(receipt));
      const intact = await h.read();
      assert.equal(intact.next, "user");
      assert.equal(intact.record_errors, undefined);
      for (const change of [{ pr_number: 8 }, { repository: "example/other" }]) {
        await writeFile(path, JSON.stringify({ ...receipt, ...change }));
        const state = await h.read();
        assert.equal(state.next, "user");
        assert.ok(state.state_reasons.includes("record_damaged"));
        assert.deepEqual(state.record_errors, [{
          file: `records/${id}/${attempt_id}.json`, kind: "code", request_id: id, attempt_id, field: "target",
        }]);
      }
    };
    const latest = latestPath(h.home, { repository, number: 7 }, "code");
    await writeFile(latest, id + "/" + attempt_id);
    await check();
    // With only the comment hash in latest, the result alone names the attempt.
    await writeFile(latest, confirmed(event));
    const log = join(h.home, "logs", `20260101T000000Z-code-7-${id.slice(0, 8)}-aaaa`);
    await mkdir(log);
    await writeFile(join(log, "result.json"), JSON.stringify({
      schema: "coding-agent-bridge/review:v1", kind: "code", request_id: id, target: { repository, number: 7, head_sha: HEAD },
      diff: { from: receipt.merge_base_sha, merge_base: receipt.merge_base_sha, head: HEAD },
      result: "posted", comment: { id: event.id }, delivery_record: { attempt_id, saved: true },
    }));
    await check();
  });

  test(`F31 F36 a damaged source cannot reinstate a superseded permission (${where})`, async (t) => {
    const { h, ask, answer, b, id, path, receipt } = await lostCorrection(t, where);
    for (const damage of [
      (row) => { delete row.references_used.find((r) => r.id === ask.id).body_hash; },
      (row) => { delete row.references_used.find((r) => r.id === b.id).role; },
      (row) => { row.references_used.find((r) => r.id === b.id).required_kind = null; },
      (row) => { delete row.checked_hash; },
    ]) {
      const copy = structuredClone(receipt);
      damage(copy);
      const broken = JSON.stringify(copy);
      await writeFile(path, broken);
      const state = await h.read();
      assert.equal(state.next, "user");
      assert.ok(state.state_reasons.includes("record_damaged"));
      assert.equal(state.record_errors[0].request_id, id);
      assert.equal(state.ready_if_consistency_is_skipped, false);
      assert.deepEqual(state.final_reports.current, []);
      assert.equal(await readFile(path, "utf8"), broken);
    }
    answer("decision", "C");
    assert.equal((await h.read()).next, "user");
    await writeFile(path, JSON.stringify(receipt));
    assert.equal((await h.read()).next, "review");
  });

  for (const reverse of [false, true]) {
    test(`F32 each adopted answer can be confirmed independently (${where}, reversed: ${reverse})`, async (t) => {
      const { h, side, answer, adopt } = await decisions(t, where);
      const a = answer("decision", "A");
      await adopt();
      const b = answer("criteria_change", "B");
      await adopt(WF2);
      a.edited = b.edited = true;
      const [first, last] = reverse ? [b, a] : [a, b];
      side.add(first.body);
      const partial = await h.read();
      assert.equal(partial.next, "user");
      const missing = partial.blocked_targets[0].events;
      assert.ok(missing.includes(last.id) && !missing.includes(first.id));
      const reply = side.add(last.body);
      assert.equal((await side.read()).user_requests[0].result_event, reply.id);
      assert.equal((await h.read()).next, "review");
    });
  }

  test(`F35 an earlier duplicate cannot hide a later reissue and answer (${where})`, async (t) => {
    const { h, side, ask, answer, adopt } = await decisions(t, where);
    side.add(ask.body);
    const a = answer("decision", "A");
    await adopt();
    // Keep the duplicate from before A. A reply alone must not recover it.
    side.comments.splice(side.comments.indexOf(a), 1);
    side.comments.shift();
    side.add(a.body);
    assert.equal((await h.read()).next, "user");
    side.add(ask.body);
    answer("operation", "other");
    assert.equal((await h.read()).next, "user");
    side.add(a.body);
    assert.equal((await h.read()).next, "review");
  });

  test(`F37 an edited question needs a matching reissue and an unambiguous new reply (${where})`, async (t) => {
    const { h, side, ask, answer, adopt } = await decisions(t, where);
    ask.body += "\nAllow the trial?";
    const original = ask.body;
    const a = answer("decision", "A");
    await adopt();
    const b = answer("decision", "B");
    await adopt(WF2);
    side.comments.splice(side.comments.indexOf(b), 1);
    ask.edited = true;
    ask.body += " On another machine?";
    const unadopted = answer("decision", "C");
    assert.equal((await h.read()).next, "user");
    side.comments.pop();
    const other = side === h ? OLD : "sha256:" + "0".repeat(64);
    for (const body of [ask.body, original.replace(/head_sha: .+/, "head_sha: " + other)]) {
      side.add(body);
      answer("decision", "C");
      assert.equal((await h.read()).next, "user");
      side.comments.splice(-2);
    }

    const copy = side.add(original);
    answer("operation", "other");
    assert.equal((await h.read()).next, "user");
    side.comments.pop();
    const conflict = side.add(ask.body);
    const c = answer("decision", "C");
    assert.equal((await h.read()).next, "user");
    conflict.edited = true;
    assert.equal((await h.read()).next, "user");
    side.comments.splice(side.comments.indexOf(conflict), 1);
    for (const body of [ask.body, "Marker removed", original.replace(/request_id: .+/, "request_id: " + WF2), original]) {
      ask.body = body;
      side.comments.splice(side.comments.indexOf(copy), 0, unadopted);
      assert.deepEqual((await h.read()).blocked_targets[0].events, [unadopted.id]);
      side.comments.splice(side.comments.indexOf(unadopted), 1);
      assert.equal((await h.read(join(h.home, "empty"))).next, "user");
      ask.author = "reviewer";
      assert.equal((await h.read()).next, "user");
      ask.author = "maintainer";
      const resumed = await h.read();
      assert.equal(resumed.next, "review");
      if (side === h) assert.deepEqual([resumed.user_requests[0].request_event, resumed.user_requests[0].result_event], [copy.id, c.id]);
    }
    const fields = { workflow_id: "none", request_id: WF2, head_sha: side === h ? HEAD : side.read().target.issue_version };
    for (const body of [
      userResult("decision", { ...fields, state: "declined" }),
      userResult("verification", { ...fields, checks: "V1=failed", verified_sha: HEAD }),
    ]) {
      const unrelated = side.add(body);
      assert.deepEqual((await h.read()).blocked_targets[0].events, [unrelated.id]);
      side.comments.pop();
    }
    a.author = "reviewer"; // Still trusted, but no longer the recorded author.
    assert.deepEqual((await h.read()).blocked_targets[0].events, [a.id]);
    side.comments.splice(side.comments.indexOf(a), 1);
    assert.equal((await h.read()).next, "review");
    await adopt(WF2);
    assert.equal((await h.read()).next, "cleanup");
  });

  for (const kind of ["verification", "operation"]) {
    test(`F2 a reissued question and fresh ${kind} cannot reuse the lost decision's approval (${where})`, async (t) => {
      const { h, side, ask, answer, adopt } = await decisions(t, where);
      ask.body += "\nAllow the trial?";
      const original = ask.body;
      const done = (text) => answer(kind, text, kind === "verification" ? { verified_sha: HEAD } : {});
      answer("decision", "A");
      await adopt();
      const b = answer("decision", "B");
      const prior = done("Done");
      await adopt(WF2);
      h.add(cleanup("clean"));
      await h.post("consistency", consistency("approved", { workflow_id: WF2 }));
      const report = h.add(finalReport((await h.read()).final_reports.basis));
      const ready = await h.read();
      assert.deepEqual([ready.next, ready.final_reports.current], ["final_confirmation", [report.id]]);

      ask.edited = true;
      ask.body = "Marker removed";
      side.comments.splice(side.comments.indexOf(b), 1);
      const copy = side.add(original);
      const c = answer("decision", "C");
      const fresh = done("Done again");
      const seen = await h.read();
      const [{ request_event, policy_result, result_event }] = (await side.read()).user_requests;
      assert.deepEqual([request_event, policy_result.result_event, result_event], [copy.id, c.id, fresh.id]);
      const { basis, current, outdated } = seen.final_reports;
      assert.deepEqual([seen.consistency.valid, basis.review_event, current, outdated], [false, null, [], [report.id]]);
      // The older measurement may still block recovery even after a fresh check on the same SHA.
      if (kind === "verification" && seen.next === "user") {
        const [target] = seen.blocked_targets;
        assert.deepEqual([target.reasons, target.events], [["user_request_ambiguous"], [prior.id]]);
      } else {
        assert.equal(seen.next, "review");
      }
    });
  }
}

async function question(context, where) {
  const project = await linked(context);
  const issue = where === "issue";
  const comments = issue ? project.comments : context.world.comments;
  const add = issue ? project.comment : context.world.comment;
  const read = () => project.read(issue ? 45 : 7);
  const fields = async () => ({
    workflow_id: "none",
    head_sha: issue ? (await read()).target.issue_version : context.world.head,
  });
  add(userRequest("waiting", await fields()) + "\nWhich scope may we ship?");
  const answer = async (scope, kind = "decision") => {
    add(userResult(kind, await fields()) + "\nOnly " + scope);
    return comments.at(-1);
  };
  await answer("A");
  return { project, answer, comments, read };
}

async function approve(context, project) {
  await context.answers();
  assert.equal((await project.run(await project.request())).result, "posted");
  clean(context.world);
  await context.answers("approved", {}, "consistency-review");
  assert.equal((await project.run(await project.request("consistency"), "consistency")).result, "posted");
  const report = event(context.world.comment(finalReport((await project.read()).final_reports.basis)));
  assert.deepEqual((await project.read()).final_reports.current, [report]);
  return report;
}

async function recheck(context, project, report) {
  const state = await project.read();
  assert.deepEqual([state.next, state.consistency.valid, state.final_reports.current, state.final_reports.outdated],
    ["review", false, [], [report]]);
  await context.answers("approved", { workflow_id: WF2 });
  assert.equal((await project.run(await project.request())).result, "posted");
  assert.equal((await project.read()).next, "consistency");
}

for (const where of ["pr", "issue"]) {
  test(`F36 a damaged ${where} decision holds the final report and blocks a new run`, () => lab(async (context) => {
    const { project, answer, comments } = await question(context, where);
    const b = await answer("B");
    const report = await approve(context, project);
    comments.splice(comments.indexOf(b), 1);
    const root = join(context.home, "logs", "records");
    for (const id of await readdir(root)) {
      const dir = join(root, id);
      const file = join(dir, (await readdir(dir))[0]);
      const row = JSON.parse(await readFile(file, "utf8"));
      const result = row.references_used.find((ref) => ref.role === "user_result" && ref.id === event(b));
      if (row.kind === "code") delete result.role;
      else result.required_kind = null;
      await writeFile(file, JSON.stringify(row));
    }
    const state = await project.read();
    assert.deepEqual([state.next, state.consistency.valid, state.final_reports.current, state.final_reports.outdated],
      ["user", false, [], [report]]);
    assert.equal(state.record_errors.length, 2);
    const held = await project.run(await context.request());
    assert.deepEqual([held.reason, await project.starts(), context.gh.posted.length], ["record_damaged", 2, 2]);
  }));

  test(`F25 losing the adopted correction on the ${where} cannot authorize another review with A`, () => lab(async (context) => {
    const { project, answer, read, comments } = await question(context, where);
    const { world, gh } = context;
    const basisA = (await project.read()).request.review_basis;
    const b = await answer("B");
    b.user.login = "reviewer";
    assert.equal((await read()).user_requests[0].result_event, event(b));
    const report = await approve(context, project);
    const index = comments.indexOf(b);
    await context.answers("approved", { workflow_id: WF2 });
    for (const loss of ["deleted", "edited", "permission"]) {
      if (loss === "deleted") comments.splice(index, 1);
      if (loss === "edited") world.edited.add(b.node_id);
      if (loss === "permission") project.reviewer.push = false;
      const state = await project.read();
      // Try a fresh review of A with the latest reply target.
      const { responds_to } = state.request;
      stale(await project.run(await context.request("code", { review_basis: basisA, responds_to })), "before_review");
      assert.deepEqual([await project.starts(), gh.posted.length], [2, 2]);
      assert.deepEqual([state.next, state.consistency.valid, state.final_reports.current, state.final_reports.outdated],
        ["user", false, [], [report]], loss);
      assert.ok(state.blocked_targets.some((target) => target.kind === where && target.events.includes(event(b))));

      if (loss === "deleted") comments.splice(index, 0, b);
      world.edited.delete(b.node_id);
      project.reviewer.push = true;
      assert.deepEqual((await project.read()).final_reports.current, [report]);
    }
    project.reviewer.push = false;
    await answer("another operation", "operation");
    assert.equal((await project.read()).next, "user");
    const c = await answer("C");
    assert.equal((await read()).user_requests[0].result_event, event(c));
    await recheck(context, project, report);
  }));

  for (const kind of ["decision", "criteria_change"]) {
    test(`F29 a new ${kind} on the ${where} supersedes an intact decision without another user round`, () => lab(async (context) => {
      const { project, answer, read } = await question(context, where);
      const report = await approve(context, project);
      const updated = await answer("B", kind);
      const [item] = (await read()).user_requests;
      assert.deepEqual([item.answer_kind, item.result_event], [kind, event(updated)]);
      await recheck(context, project, report);
    }));
  }
}
