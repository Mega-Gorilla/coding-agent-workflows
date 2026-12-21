import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { finalReport, HEAD, review, userRequest, userResult, WF, WF2 } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { history } from "./review-history.mjs";
import { lab } from "./review-lab.mjs";

const event = (post) => `issue_comment:${post.id}`;

async function decisions(t, where) {
  const h = await history(t, where !== "pr");
  const side = where === "issue" ? h.issue : h;
  const fields = () => ({ workflow_id: "none", head_sha: side === h ? HEAD : side.read().target.issue_version });
  const ask = side.add(userRequest("waiting", fields()));
  const answer = (kind, text) => side.add(userResult(kind, fields()) + "\n" + text);
  const adopt = (workflow_id = WF) => h.post("code", review("approved", "none", { workflow_id }));
  return { h, side, ask, answer, adopt };
}

for (const where of ["pr", "linked pr", "issue"]) {
  test(`F31 a missing question hash cannot reinstate a superseded permission (${where})`, async (t) => {
    const { h, side, ask, answer, adopt } = await decisions(t, where);
    answer("decision", "A");
    const b = answer("decision", "B");
    const { id } = await adopt();
    const dir = join(h.home, "logs", "records", id);
    const path = join(dir, (await readdir(dir))[0]);
    const receipt = JSON.parse(await readFile(path, "utf8"));
    delete receipt.references_used.find((r) => r.role === "user_request").body_hash;
    await writeFile(path, JSON.stringify(receipt));
    side.comments.splice(side.comments.indexOf(b), 1);
    const state = await h.read();
    assert.equal(state.next, "user");
    const [block] = state.blocked_targets;
    assert.ok(block.reasons.includes("unverified_record"));
    assert.deepEqual(new Set(block.events), new Set([ask.id, b.id]));
    answer("decision", "C");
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
