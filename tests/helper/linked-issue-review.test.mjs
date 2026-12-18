import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { status } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { marker, userRequest, WF2 } from "./fixtures.mjs";
import { lab, REPOSITORY } from "./review-lab.mjs";

// Pull request #7 implements Issue #45. The next implementer reads GitHub
// without the first one's chat registration or other local notes.
async function linked(context) {
  const comments = [];
  const reviewer = { push: true };
  const issue = { html_url: `https://github.com/${REPOSITORY}/issues/45`, title: "Issue", body: "目的", state: "open" };
  const source = { number: 7, state: "open", html_url: `https://github.com/${REPOSITORY}/pull/7`, pull_request: {}, repository: { full_name: REPOSITORY } };
  const link = (scope) => {
    source.body = `対象: #45\n\n${marker("issue-link", { issue: 45, scope })}`;
  };
  link("partial");
  const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  const through = async (args, options) => {
    switch (args.at(-1).split("?")[0]) {
      case `repos/${REPOSITORY}/pulls/7`:
        return ok({ ...JSON.parse((await context.gh(args, options)).stdout), node_id: "PR_7", body: source.body });
      case `repos/${REPOSITORY}/issues/45`:
        return ok(issue);
      case `repos/${REPOSITORY}/issues/45/comments`:
        return ok(comments);
      case `repos/${REPOSITORY}/issues/45/timeline`:
        return ok([{ event: "cross-referenced", source: { type: "issue", issue: source } }]);
      case `repos/${REPOSITORY}/collaborators/reviewer/permission`:
        return ok({ user: { permissions: reviewer } });
      default:
        return context.gh(args, options);
    }
  };
  const read = (number = 7, home = context.home) => status(through, { target: { number } }, { home, projectChat: () => ({ registered: false }), searchChoice: () => ({}) });
  const version = (await read(45)).target.issue_version;
  const comment = (body) => {
    const id = 400 + comments.length;
    const at = `2026-01-01T00:0${comments.length}:00Z`;
    comments.push({ id, node_id: `IC_${id}`, created_at: at, updated_at: at, user: { login: "maintainer", type: "User" }, body });
  };
  const record = (state) => comment(userRequest(state, { workflow_id: "none", head_sha: version }));
  const request = async (kind = "code") => {
    const { review_basis, responds_to, outside_decision, [kind]: { workflow_id, previous_review } } = (await read()).request;
    assert.match(review_basis, /^[a-f0-9]{64}$/);
    return context.request(kind, { review_basis, workflow_id, previous_review, responds_to, outside_decision });
  };
  const run = (file, kind = "code", options = {}) => context.run(file, kind, { through, ...options });
  const starts = async () => (await context.calls()).filter((call) => call.args[0] === "exec").length;
  return { comment, comments, issue, link, read, record, request, reviewer, run, starts, through };
}

function stale(result, stage) {
  assert.deepEqual([result.result, result.reason, result.stage], ["stale", "review_basis_changed", stage]);
}

function clean(world) {
  world.comment(marker("cleanup", { status: "clean", before_head_sha: world.head, after_head_sha: world.head, cleanup_items: "none" }));
}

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
    assert.deepEqual([seen.review.latest.event, seen.consistency.valid, seen.next], [first.comment.id, false, "consistency"]);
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
    comments.length = 0;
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

test("0.18.0 cannot accept a new approval, and the new reader cannot reuse the older approval", async (t) => {
  const revision = "09de9a434712c58aa361c3df22d01a2884f6310e";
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
    const older = async () => (await readPullRequest(through, { owner: "example", repo: "project", number: 7 })).status;

    // Both helpers see the same linked Issue and the same run logs.
    await context.answers();
    const previous = await review(through, { target: { number: 7 }, kind: "code", requestFile: await context.request() },
      { home: context.home, tmpRoot: context.tmpRoot, source: context.source, fetchFrom: context.origin.path });
    assert.equal(previous.result, "posted");
    assert.equal((await older()).next, "cleanup");
    assert.equal((await read()).next, "review");
    await context.answers("approved", { workflow_id: WF2 });
    const fresh = await run(await request());
    assert.equal(fresh.result, "posted");
    assert.equal((await read()).next, "cleanup");
    const mixed = await older();
    assert.equal(mixed.next, "review");
    assert.deepEqual(mixed.review.unverified_answers, [fresh.comment.id]);
  });
});
