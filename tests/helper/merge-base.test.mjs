// The whole diff of a pull request starts at the merge base of its head and
// the tip of its base branch. When the base branch changes, the same head can
// have another diff, so a code review counts only for the merge base its
// answer names (#57). These tests change the merge base in a throwaway Git
// repository, with the history A -> B -> H of the Issue: B changes app.js, H
// changes values.js. GitHub and Codex are stand-ins.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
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
// new workflow takes an id that no record has used.
async function review(context, decision = "approved", fields = {}) {
  const now = await context.status();
  const fresh = now.request.code.workflow_id === "new" && context.world.comments.some((comment) => comment.body.includes(WORKFLOW));
  await context.answers(decision, { workflow_id: now.request.code.workflow_id === "new" ? (fresh ? randomUUID() : WORKFLOW) : now.request.code.workflow_id, ...fields });
  const file = await context.request("code", { workflow_id: now.request.code.workflow_id, responds_to: now.request.responds_to });
  return context.run(file);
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

test("an approval that names no merge base is reviewed again on the whole diff, also after local notes are lost", async () => {
  await lab(async (context) => {
    const { B, H } = await startOnB(context);
    // An approval posted without the helper, or by one from before the line
    // was asked for, does not say which diff it was about.
    context.world.comment(`${marker("review", { workflow_id: WORKFLOW, origin_event_id: "none", decision: "approved", head_sha: H, finding_statuses: "none" })}\n`);
    const before = await context.status();
    assert.deepEqual([before.state, before.state_reasons, before.review.merge_base_sha, before.request.consistency], ["waiting_review", ["review_scope_unknown"], null, null]);
    // Nothing kept on this computer is needed to tell.
    await rm(join(context.home, "logs"), { recursive: true, force: true });
    await rm(join(context.home, "pull-request-chats.json"), { force: true });
    assert.deepEqual(await context.status(), before);

    const next = await review(context);
    assert.deepEqual([next.result, next.diff.from, next.diff.merge_base, next.diff.full_reason], ["posted", B, B, "earlier_scope_unknown"]);
    assert.ok(rangeLine((await starts(context)).at(-1).input).endsWith("前回のレビューの答えに、判定がどの PR 差分に対するものか（共通祖先）が書かれていないので、全体の差分を読みます。"));
    assert.equal((await context.status()).state, "approved_waiting_cleanup");
  });
});
