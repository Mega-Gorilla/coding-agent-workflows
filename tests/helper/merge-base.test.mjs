// The whole diff of a pull request starts at the merge base of its head and
// the tip of its base branch. When the base branch changes, the same head can
// have another diff, so a code review counts only for the merge base its
// answer names (#57). These tests change the merge base in a throwaway Git
// repository, with the history A -> B -> H of the Issue: B changes app.js, H
// changes values.js. GitHub and Codex are stand-ins.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { marker } from "./fixtures.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

const starts = async (context) => (await context.calls()).filter((call) => call.args[0] === "exec");
// The line of the note that names the diff to read.
const rangeLine = (input) => input.split("\n").find((line) => line.startsWith("- 判定の前に読む差分の範囲: "));
// What Codex was given to read in a run, as its log keeps it.
const given = async (result) => readFile(join(result.log, "events.jsonl"), "utf8");
// Runs Codex, and makes something happen on GitHub before it returns.
const during = (happen) => {
  let happened = false;
  return {
    run: async (command, args, options) => {
      const outcome = await runProcess(command, args, options);
      if (!happened && args.includes("exec")) {
        happened = true;
        happen();
      }
      return outcome;
    },
  };
};

// A pull request of H against a base branch whose tip is B. Its whole diff,
// B..H, holds values.js only.
async function startOnB(context) {
  const { base: A, previous: B, head: H } = context.origin;
  context.world.base = B;
  context.world.head = H;
  return { A, B, H };
}

// A code review through the helper, with the header taken from `status`. A
// new workflow takes an id that no record has used, and gives the findings
// it carries the IDs F1, F2, and so on.
async function review(context, decision = "approved", fields = {}) {
  const now = await context.status();
  const { workflow_id: workflow, carried } = now.request.code;
  assert.ok(carried.length === 0 || workflow === "new");
  const fresh = workflow === "new" && context.world.comments.some((comment) => comment.body.includes(WORKFLOW));
  await context.answers(decision, { workflow_id: workflow === "new" ? (fresh ? randomUUID() : WORKFLOW) : workflow, ...fields });
  const carriedFindings = carried.length > 0 ? carried.map((item, index) => `F${index + 1}=${item.event}/${item.id}`).join(",") : "none";
  const file = await context.request("code", { workflow_id: workflow, responds_to: now.request.responds_to, previous_review: now.request.code.previous_review, carried_findings: carriedFindings });
  const result = await context.run(file);
  return { ...result, file };
}

// The records that follow an approval: a cleanup with nothing to clean, and
// an approved consistency check of this head and base.
function settle(context) {
  context.world.comment(`${marker("cleanup", { status: "clean", before_head_sha: context.world.head, after_head_sha: context.world.head, cleanup_items: "none" })}\n`);
}

test("a base branch changed to an older commit sends the same head back to a review of the whole diff", async () => {
  await lab(async (context) => {
    const { A, B, H } = await startOnB(context);
    const first = await review(context);
    assert.deepEqual([first.result, first.diff.from, first.diff.merge_base], ["posted", B, B]);
    assert.ok(!(await given(first)).includes("a/app.js"));
    assert.ok(context.gh.posted[0].body.includes(`- PR 全体の差分: ${B}..${H}`));
    settle(context);
    const approved = await context.status();
    assert.deepEqual([approved.state, approved.ready_if_consistency_is_skipped, approved.review.merge_base_sha, approved.target.merge_base_sha], ["waiting_consistency", true, B, B]);

    // The base branch becomes A. The head is the same, but A..B is now part
    // of the pull request too, and the approval did not see it.
    context.world.base = A;
    const moved = await context.status();
    assert.deepEqual([moved.state, moved.state_reasons, moved.next], ["waiting_review", ["merge_base_changed"], "review"]);
    assert.deepEqual([moved.target.merge_base_sha, moved.review.merge_base_sha, moved.review.for_current_head], [A, B, true]);
    // Not even a small change may skip to the end, and no consistency check
    // can be asked for on that approval.
    assert.equal(moved.ready_if_consistency_is_skipped, undefined);
    assert.equal(moved.request.consistency, null);
    const check = await context.run(await context.request("consistency", { workflow_id: WORKFLOW }), "consistency");
    assert.deepEqual([check.result, check.reason], ["stale", "head_not_approved"]);

    // The next review reads A..H, says why, and is a new request: it is not
    // taken for the one answered before.
    const again = await review(context);
    assert.equal(again.result, "posted");
    assert.notEqual(again.request_id, first.request_id);
    assert.deepEqual(again.diff, { required: "full", from: A, head: H, merge_base: A, files: again.diff.files, full_reason: "merge_base_changed" });
    assert.ok((await given(again)).includes("a/app.js"));
    assert.ok(rangeLine((await starts(context)).at(-1).input).endsWith(`前回のレビューの後に、PR 全体の差分の起点（共通祖先）が ${B} から ${A} に変わり、前回の判定が見ていない差分があるかもしれないので、全体の差分を読みます。`));
    const after = await context.status();
    assert.deepEqual([after.state, after.review.merge_base_sha], ["waiting_consistency", A]);
  });
});

test("a push after the merge base changed is not reviewed as the step since the last review", async () => {
  await lab(async (context) => {
    const { A, H } = await startOnB(context);
    assert.equal((await review(context, "changes_requested")).result, "posted");
    context.world.base = A;
    const H2 = await context.origin.commit("feature", "fix.js", "export const fix = 1;\n");
    context.world.head = H2;
    context.world.comment("修正しました。\n");
    // The chat that saw H is resumed, and H is in the history of H2. Without
    // the merge base, the step H..H2 would be all it reads, and A..B would
    // never be read.
    const second = await review(context, "approved", { finding_statuses: "F1=resolved" });
    assert.deepEqual([second.result, second.chat], ["posted", "resumed"]);
    assert.deepEqual([second.diff.required, second.diff.from, second.diff.merge_base, second.diff.full_reason], ["full", A, A, "merge_base_changed"]);
    const read = await given(second);
    assert.ok(read.includes("a/app.js") && read.includes("b/fix.js"));
    assert.ok(!rangeLine((await starts(context)).at(-1).input).includes(`${H}..${H2}`));
  });
});

test("a base branch that moves on without changing the merge base keeps the approval", async () => {
  await lab(async (context) => {
    const { B } = await startOnB(context);
    assert.equal((await review(context)).result, "posted");
    settle(context);
    const now = await context.status();
    context.world.comment(`${marker("consistency-review", { workflow_id: now.request.consistency.workflow_id, decision: "approved", head_sha: context.world.head, base_sha: B, finding_statuses: "none" })}\n`);
    assert.equal((await context.status()).state, "ready");

    // The base branch gets a commit of its own, apart from H. The merge base
    // is still B, so the diff of the pull request is the same.
    context.origin.git("branch", "-q", "side", B);
    context.world.base = await context.origin.commit("side", "side.js", "export const side = 1;\n");
    const moved = await context.status();
    assert.deepEqual([moved.state, moved.state_reasons, moved.target.merge_base_sha, moved.review.merge_base_sha], ["waiting_consistency", ["base_advanced"], B, B]);
    // No code review is asked for: the consistency check continues the
    // approved workflow.
    assert.equal(moved.request.consistency.workflow_id, now.request.consistency.workflow_id);
  });
});

test("a merge base that changes during a review, or before a run is repeated, does not stand for the new one", async () => {
  await lab(async (context) => {
    const { A, B } = await startOnB(context);
    await context.answers("approved");
    const file = await context.request();
    // The base branch changes while Codex is running: nothing is posted.
    const during_ = await context.run(file, "code", during(() => (context.world.base = A)));
    assert.deepEqual([during_.result, during_.reason, during_.stage, during_.current.merge_base_sha], ["stale", "merge_base_changed", "after_review", A]);
    assert.deepEqual(context.gh.posted, []);
    // The same request run again starts no Codex.
    const count = (await starts(context)).length;
    const again = await context.run(file);
    assert.deepEqual([again.result, again.reason, again.stage], ["stale", "merge_base_changed", "before_review"]);
    assert.equal((await starts(context)).length, count);

    // Back on B, it changes after the last check and before the comment is
    // stored. The comment stays, and is not an approval of A..H.
    context.world.base = B;
    context.world.onPost = () => (context.world.base = A);
    const late = await context.run(file);
    assert.deepEqual([late.result, late.reason, late.stage, late.current.merge_base_sha], ["stale", "merge_base_changed", "after_post", A]);
    assert.equal(context.gh.posted.length, 1);
    const after = await context.status();
    assert.deepEqual([after.state, after.state_reasons], ["waiting_review", ["merge_base_changed"]]);

    // Back on B once more, the same request is the one already answered: no
    // second decision is made.
    context.world.onPost = null;
    context.world.base = B;
    const repeated = await context.run(file);
    assert.deepEqual([repeated.result, repeated.comment.id], ["duplicate", late.comment.id]);
    assert.equal(context.gh.posted.length, 1);
    assert.equal((await context.status()).state, "approved_waiting_cleanup");
  });
});

test("an approval that names no merge base is reviewed again on the whole diff, and the records alone decide it", async () => {
  await lab(async (context) => {
    const { A, B, H } = await startOnB(context);
    // An approval posted without the helper, or by one from before the line
    // was asked for, does not say which diff it was about.
    context.world.comment(`${marker("review", { workflow_id: WORKFLOW, origin_event_id: "none", decision: "approved", head_sha: H, finding_statuses: "none" })}\n`);
    const before = await context.status();
    assert.deepEqual([before.state, before.state_reasons, before.review.merge_base_sha, before.request.consistency], ["waiting_review", ["review_scope_unknown"], null, null]);

    const next = await review(context);
    assert.deepEqual([next.result, next.diff.from, next.diff.merge_base, next.diff.full_reason], ["posted", B, B, "earlier_scope_unknown"]);
    assert.ok(rangeLine((await starts(context)).at(-1).input).endsWith("前回のレビューの答えに、判定がどの PR 差分に対するものか（共通祖先）が書かれていないので、全体の差分を読みます。"));
    const after = await context.status();
    assert.deepEqual([after.state, after.review.merge_base_sha], ["approved_waiting_cleanup", B]);

    // The run left its log and the note of its chat. Without them, the
    // records on GitHub say the same, also once the merge base changes.
    const kept = await readdir(context.home);
    assert.ok(kept.includes("logs") && kept.includes("pr-chats.json"), kept.join(", "));
    await rm(join(context.home, "logs"), { recursive: true, force: true });
    await rm(join(context.home, "pr-chats.json"), { force: true });
    await rm(join(context.home, "stopped-chats.json"), { force: true });
    assert.deepEqual(await context.status(), after);
    context.world.base = A;
    const moved = await context.status();
    assert.deepEqual([moved.state, moved.state_reasons, moved.review.merge_base_sha], ["waiting_review", ["merge_base_changed"], B]);
  });
});

test("a cleanup pushed while the merge base changed is not reviewed as the cleanup alone", async () => {
  await lab(async (context) => {
    const { A, B, H } = await startOnB(context);
    assert.equal((await review(context)).result, "posted");
    // The cleanup after the approval pushes H2, and says so.
    const H2 = await context.origin.commit("feature", "tidy.js", "export const tidy = 1;\n");
    context.world.head = H2;
    context.world.comment(`${marker("cleanup", { status: "cleaned", before_head_sha: H, after_head_sha: H2, cleanup_items: "none" })}\n`);
    // With the same merge base, the review after the cleanup may be narrowed
    // to it: the approval covered the rest.
    const same = await context.status();
    assert.deepEqual([same.state_reasons, same.cleanup.record.before_head_sha, same.cleanup.record.after_head_sha, same.review.merge_base_sha, same.target.merge_base_sha], [["head_changed_after_approval"], H, H2, B, B]);

    // The base branch becomes A meanwhile. The cleanup is still the only
    // push since the approval, but A..B is new to the pull request: the
    // reason says so, and the approval does not name the merge base there is
    // now, so the request is not narrowed to the cleanup.
    context.world.base = A;
    const moved = await context.status();
    assert.deepEqual([moved.state, moved.state_reasons, moved.cleanup.record.after_head_sha, moved.review.merge_base_sha, moved.target.merge_base_sha], ["waiting_review", ["merge_base_changed"], H2, B, A]);
    const next = await review(context);
    assert.deepEqual([next.result, next.diff.required, next.diff.from, next.diff.head, next.diff.full_reason], ["posted", "full", A, H2, "merge_base_changed"]);
    const read = await given(next);
    assert.ok(read.includes("a/app.js") && read.includes("b/tidy.js"));
  });
});

test("a base branch that goes back to an earlier merge base is reviewed again, and a retry is still answered once", async () => {
  await lab(async (context) => {
    const { A, B } = await startOnB(context);
    const first = await review(context);
    context.world.base = A;
    const second = await review(context);
    assert.deepEqual([first.result, second.result, second.diff.full_reason], ["posted", "posted", "merge_base_changed"]);
    assert.notEqual(second.request_id, first.request_id);

    // Back on B. The last approval is about A, so B is reviewed again: the
    // request names the review about A, and is not the one answered first.
    context.world.base = B;
    const back = await context.status();
    assert.deepEqual([back.state, back.state_reasons, back.request.code.previous_review], ["waiting_review", ["merge_base_changed"], second.comment.id]);
    const third = await review(context);
    assert.equal(third.result, "posted", third.reason);
    assert.ok(![first.request_id, second.request_id].includes(third.request_id));
    const after = await context.status();
    assert.deepEqual([after.state, after.review.merge_base_sha, after.review.latest.event, after.diagnostics.filter((entry) => entry.event)], ["approved_waiting_cleanup", B, third.comment.id, []]);

    // The same request run again finds its answer, and makes no other.
    const posted = context.gh.posted.length;
    const again = await context.run(third.file);
    assert.deepEqual([again.result, again.comment.id], ["duplicate", third.comment.id]);
    assert.equal(context.gh.posted.length, posted);
  });
});

test("a version that cannot be read after the post is not called a change", async () => {
  await lab(async (context) => {
    await startOnB(context);
    await context.answers("approved");
    const file = await context.request();
    context.world.onPost = () => (context.world.base = null);
    const result = await context.run(file);
    assert.deepEqual([result.result, result.reason, result.stage, result.current.merge_base_sha], ["stale", "merge_base_unknown", "after_post", null]);
    const now = await context.status();
    assert.deepEqual([now.state, now.state_reasons, now.request.consistency], ["waiting_review", ["merge_base_unknown"], null]);
  });
  // The same for the tip of the base branch after a consistency check.
  await lab(async (context) => {
    await startOnB(context);
    assert.equal((await review(context)).result, "posted");
    settle(context);
    const now = await context.status();
    await context.answers("approved", {}, "consistency-review");
    const file = await context.request("consistency", { workflow_id: now.request.consistency.workflow_id, responds_to: now.request.responds_to });
    context.world.onPost = () => (context.world.base = null);
    const check = await context.run(file, "consistency");
    assert.deepEqual([check.result, check.reason, check.stage, check.current.base_sha], ["stale", "base_unknown", "after_post", null]);
  });
});

test("an edit or a deletion of an earlier answer does not bring back an older approval", async () => {
  for (const [change, cleaned] of [["edited", true], ["deleted", true], ["deleted", false]]) {
    await lab(async (context) => {
      const { A, B } = await startOnB(context);
      // Approved on B, cleaned up, approved on A, and then on B again the
      // review asks for changes. That request named the review on A.
      const first = await review(context);
      if (cleaned) {
        settle(context);
      }
      context.world.base = A;
      const second = await review(context);
      context.world.base = B;
      const third = await review(context, "changes_requested", { finding_statuses: "F1=open" });
      assert.deepEqual([first.result, second.result, third.result], ["posted", "posted", "posted"], change);
      const asked = await context.status();
      assert.deepEqual([asked.state, asked.review.latest.event], ["waiting_fix", third.comment.id]);

      // The answer on A is edited, or deleted.
      const id = Number(second.comment.id.split(":")[1]);
      if (change === "edited") {
        context.world.edited.add(`IC_${id}`);
      } else {
        context.world.comments.splice(context.world.comments.findIndex((comment) => comment.id === id), 1);
      }
      const now = await context.status();
      assert.ok(!now.events.find((event) => event.id === second.comment.id)?.used);
      if (change === "edited") {
        // An edit does not change which review came before the third one:
        // its request is still known, and its findings stay open.
        assert.deepEqual([now.state, now.state_reasons, now.review.latest.event, now.review.findings.map(({ id, status }) => `${id}=${status}`), now.review.unverified_answers], ["waiting_fix", ["findings_open"], third.comment.id, ["F1=open"], []]);
        return;
      }
      // After a deletion, the request of the third answer cannot be told from
      // the records. Its decision is not used, but the approval before it does
      // not count either, and its finding goes with the next request.
      assert.deepEqual([now.state, now.state_reasons, now.review.latest.event, now.review.unverified_answers, now.request.consistency], ["waiting_review", ["later_answer_unverified"], first.comment.id, [third.comment.id], null]);
      assert.deepEqual(now.request.code.carried, [{ event: third.comment.id, id: "F1", workflow_id: third.workflow_id }]);
      assert.equal(now.ready_if_consistency_is_skipped, undefined);
      // That request is not the first one again, also with nothing posted in
      // between: the third review came after it. It reads the whole diff.
      assert.equal(now.request.code.previous_review, third.comment.id);
      const next = await review(context, "changes_requested", { finding_statuses: "F1=open" });
      assert.equal(next.result, "posted", next.reason);
      assert.ok(![first, second, third].map((item) => item.request_id).includes(next.request_id));
      assert.deepEqual([next.diff.required, next.diff.from, next.diff.full_reason], ["full", B, "same_head"]);
      const after = await context.status();
      assert.deepEqual([after.state, after.review.latest.event, after.review.findings.map(({ id, status }) => `${id}=${status}`), after.review.unverified_answers], ["waiting_fix", next.comment.id, ["F1=open"], []]);
    });
  }
});

// A consistency check through the helper, with the header taken from
// `status`. The findings it carries keep their IDs: they are all of the
// approved workflow here.
async function check(context, decision = "approved", fields = {}) {
  const now = await context.status();
  const { workflow_id: workflow, previous_review: previous, carried } = now.request.consistency;
  await context.answers(decision, { workflow_id: workflow, ...fields }, "consistency-review");
  const carriedFindings = carried.length > 0 ? carried.map((item) => `${item.id}=${item.event}/${item.id}`).join(",") : "none";
  const file = await context.request("consistency", { workflow_id: workflow, responds_to: now.request.responds_to, previous_review: previous, carried_findings: carriedFindings });
  const result = await context.run(file, "consistency");
  return { ...result, file };
}

test("a consistency check needed again after the base branch went back is not taken for the first one", async () => {
  // The check on the other tip asks for changes. Its answer is placed, or
  // the comment it was based on is edited or deleted afterwards.
  for (const change of ["none", "edited", "deleted"]) {
    await lab(async (context) => {
      const { B } = await startOnB(context);
      assert.equal((await review(context)).result, "posted");
      settle(context);
      const first = await check(context);
      assert.equal(first.result, "posted", change);
      assert.equal((await context.status()).state, "ready");

      // The base branch moves to C, a child of B apart from H: the merge base
      // is still B. The check there asks for changes.
      context.origin.git("branch", "-q", "side", B);
      context.world.base = await context.origin.commit("side", "side.js", "export const side = 1;\n");
      const asked = change === "none" ? null : context.world.comment("整合性をもう一度確かめてください。\n");
      const onC = await check(context, "changes_requested", { finding_statuses: "F1=open" });
      assert.equal(onC.result, "posted", change);
      if (asked && change === "edited") {
        context.world.edited.add(`IC_${asked.id}`);
      } else if (asked) {
        context.world.comments.splice(context.world.comments.findIndex((comment) => comment.id === asked.id), 1);
      }

      // Back to B, with nothing posted in between.
      context.world.base = B;
      const now = await context.status();
      if (change === "none") {
        assert.deepEqual([now.state, now.state_reasons, now.consistency.record.event, now.consistency.unverified_answers], ["waiting_consistency", ["base_advanced"], onC.comment.id, []], change);
      } else {
        // The check on C cannot be placed any more. The approval on B does
        // not count, and its finding is carried.
        assert.deepEqual([now.state, now.state_reasons, now.consistency.record.event, now.consistency.unverified_answers], ["waiting_consistency", ["later_answer_unverified"], first.comment.id, [onC.comment.id]], change);
        assert.deepEqual(now.request.consistency.carried, [{ event: onC.comment.id, id: "F1", workflow_id: WORKFLOW }], change);
      }
      assert.equal(now.ready_if_consistency_is_skipped, false, change);
      // The request names the check on C, so it is not the first request
      // again: a new check is run and posted.
      assert.equal(now.request.consistency.previous_review, onC.comment.id, change);
      const again = await check(context, "changes_requested", { finding_statuses: "F1=open" });
      assert.equal(again.result, "posted", `${change}: ${again.reason}`);
      assert.ok(![first.request_id, onC.request_id].includes(again.request_id), change);
      const after = await context.status();
      assert.deepEqual([after.state, after.consistency.record.event, after.consistency.findings.map(({ id, status }) => `${id}=${status}`), after.consistency.unverified_answers], ["waiting_fix", again.comment.id, ["F1=open"], []], change);
      // Only that request, run once more, is the same one.
      const repeated = await context.run(again.file, "consistency");
      assert.deepEqual([repeated.result, repeated.comment.id], ["duplicate", again.comment.id], change);
    });
  }
});

test("a request that carries one finding several answers left open is run, and names each finding once", async () => {
  await lab(async (context) => {
    await startOnB(context);
    const first = await review(context);
    assert.equal(first.result, "posted");
    // Answers the helper posted, for requests the records do not give. Two
    // of one workflow both leave F1 open; one of another workflow does too.
    const [W2, W3] = [randomUUID(), randomUUID()];
    const unplaced = (workflow, findings) =>
      context.world.comment(`${marker("review", { workflow_id: workflow, origin_event_id: "none", decision: "changes_requested", head_sha: context.world.head, finding_statuses: findings })}\n${requestIdLine("0".repeat(32))}\n`);
    unplaced(W2, "F1=open");
    const newer = unplaced(W2, "F1=open,F2=open");
    const other = unplaced(W3, "F1=open");
    const now = await context.status();
    assert.deepEqual([now.state, now.state_reasons], ["waiting_review", ["later_answer_unverified"]]);
    assert.deepEqual(now.request.code.carried, [
      { event: `issue_comment:${newer.id}`, id: "F1", workflow_id: W2 },
      { event: `issue_comment:${newer.id}`, id: "F2", workflow_id: W2 },
      { event: `issue_comment:${other.id}`, id: "F1", workflow_id: W3 },
    ]);
    // A new workflow gives them F1 to F3. The request is read, passes the
    // checks before and after the post, and the answer is used.
    const next = await review(context, "changes_requested", { finding_statuses: "F1=open,F2=open,F3=open" });
    assert.equal(next.result, "posted", next.reason);
    const after = await context.status();
    assert.deepEqual([after.state, after.review.latest.event, after.review.unverified_answers, after.request.code.carried], ["waiting_fix", next.comment.id, [], []]);
  });
});
