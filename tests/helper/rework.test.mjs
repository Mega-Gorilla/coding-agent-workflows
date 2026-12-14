// Acceptance test 83, the part where another push comes after the reviewer
// agreed to a rework (Issue #49). A throwaway remote and two checkouts of it
// are real Git: the pushes, and the protection against overwriting a branch
// that moved, are Git's own. The reviews are real runs of the helper, with
// the stand-in Codex. GitHub is the stand-in of the review tests, with an
// Issue kept in memory and served to the helper, so that the version of the
// Issue is the one `status` gives for it (Issue #64); nothing here talks to
// GitHub or starts the real Codex.
//
// What the implementer does is written out below as `carryOut`: the steps of
// Rework in the `dev-cycle` Skill, with the checks it names. The Skill test
// keeps those words in the Skill.
//
// Run it alone with: node --test tests/helper/rework.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { status as readStatus } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { postedRequestId, requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { marker } from "./fixtures.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

const ISSUE_TEXT = "## 受け入れ条件\n\n- [ ] 元の条件\n";
const ISSUE = 9;

// The stand-in GitHub of the lab, with the Issue added to it: its title and
// body, its comments, and a timeline that no pull request is on. Every other
// call goes to the lab.
function withIssue(gh, issue) {
  const at = `repos/example/project/issues/${ISSUE}`;
  const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  return async (args, options) => {
    if (args[0] === "api" && args[1] !== "graphql" && !args.includes("--method")) {
      const [path, query = ""] = args.at(-1).split("?");
      const page = Number(/(?:^|&)page=(\d+)/.exec(query)?.[1] ?? 1);
      if (path === at) {
        return ok({ html_url: `https://github.com/example/project/issues/${ISSUE}`, state: "open", state_reason: null, title: issue.title, body: issue.body });
      }
      if (path === `${at}/comments`) {
        // A list that has no end fills every page, and the helper stops
        // reading at its limit of pages.
        return ok(issue.endless ? ENDLESS : issue.comments.slice((page - 1) * 100, page * 100));
      }
      if (path === `${at}/timeline`) {
        return ok([]);
      }
    }
    return gh(args, options);
  };
}

// One full page of comments without a record.
const ENDLESS = Array.from({ length: 100 }, (_, index) => ({ id: 7000 + index, user: { login: "maintainer", type: "User" }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", body: "メモ" }));

// A bare remote made from the repository of the lab, and two checkouts of its
// feature branch. The pull request's head is whatever the remote holds.
async function world(context) {
  const config = join(context.directory, "gitconfig-for-checkouts");
  await writeFile(config, "");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const identity = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"];
  const remote = join(context.directory, "remote.git");
  const git = (where, ...args) => execFileSync("git", ["-C", where, ...identity, ...args], { encoding: "utf8", env }).trim();
  execFileSync("git", ["clone", "-q", "--bare", context.origin.path, remote], { env });
  git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
  const checkouts = {};
  for (const name of ["one", "two"]) {
    checkouts[name] = join(context.directory, name);
    execFileSync("git", ["clone", "-q", "-b", "feature", remote, checkouts[name]], { env });
  }
  Object.defineProperty(context.world, "head", { get: () => git(remote, "rev-parse", "refs/heads/feature"), set: () => {}, configurable: true });
  context.world.mergeBaseOf = (base, head) => git(remote, "merge-base", base, head);

  const issue = { number: ISSUE, title: "見直しの対象", body: ISSUE_TEXT, comments: [], endless: false, edits: [], created: [] };
  // A comment on the Issue, as GitHub would store it.
  let nextComment = 900;
  issue.comment = (body) => {
    nextComment += 1;
    const time = `2026-01-01T01:${String(nextComment % 60).padStart(2, "0")}:00Z`;
    const added = { id: nextComment, node_id: `IC_issue_${nextComment}`, user: { login: "maintainer", type: "User" }, created_at: time, updated_at: time, body };
    issue.comments.push(added);
    return added;
  };
  // The version of the Issue: `target.issue_version` of a `status` of it,
  // read from GitHub anew at every call. Null when `status` gives none.
  const gh = withIssue(context.gh, issue);
  const issueVersion = async () => {
    const now = await readStatus(gh, { target: { number: ISSUE }, repository: null });
    assert.equal(now.target.kind, "issue");
    return now.target.issue_version;
  };
  const commit = async (where, file, text) => {
    await writeFile(join(where, file), text);
    git(where, "add", ".");
    git(where, "commit", "-q", "-m", `change ${file}`);
    return git(where, "rev-parse", "HEAD");
  };
  // A push as the Skill allows it: a normal one, never forced. It returns
  // whether Git took it.
  const push = (where) => spawnSync("git", ["-C", where, "push", "-q", "origin", "HEAD:feature"], { encoding: "utf8", env }).status === 0;
  const isAncestor = (older, newer) => spawnSync("git", ["-C", remote, "merge-base", "--is-ancestor", older, newer], { env }).status === 0;
  const holds = (sha, file) => spawnSync("git", ["-C", remote, "cat-file", "-e", `${sha}:${file}`], { env }).status === 0;
  return { remote, checkouts, issue, issueVersion, git, commit, push, isAncestor, holds };
}

// The version that the Skill used to name: when the body was last edited,
// which the number of edits stands for here, and the newest comment. Kept
// only to show where it and the version of `status` differ; nothing is
// decided from it.
const earlierVersion = (issue) => `${issue.edits.length} ${issue.comments.at(-1)?.id ?? "none"}`;

// A plan of the Issue: a comment that holds one plan record.
const plan = (text) => `## 実装方針\n\n${text}\n\n${marker("issue-plan", { route: "plan" })}`;

// A code review run by the helper, with the header taken from `status`, of
// whatever the remote holds now.
async function reviewNow(context, setting, answer) {
  const now = await context.status();
  await context.setState({ answer: answer(now.target.head_sha) });
  const file = await context.request("code", { workflow_id: now.request.code.workflow_id, responds_to: now.request.responds_to, previous_review: now.request.code.previous_review });
  return context.run(file, "code", { fetchFrom: setting.remote });
}

const record = (head, findings) => marker("review", { workflow_id: WORKFLOW, origin_event_id: "none", decision: "changes_requested", head_sha: head, finding_statuses: findings });
// What every answer has besides its findings.
const SECTIONS = "### 確認した範囲\n\n- 読んだ差分: {diff_range}\n- PR 全体の差分: {pr_range}\n\n### 未確認事項\n\nなし\n\n### 検証\n\n差分を読んだ。\n\n";
const asksForChanges = (findings) => (head) => `## レビュー結果\n\n### [F1] 中: 直す\n\n内容です。\n\n${SECTIONS}判定: changes_requested\n\n${record(head, findings)}\n`;
const agrees = (head) =>
  `## レビュー結果\n\n### 見直しの案への答え\n\n合意。案のとおりに進めてください。\n\n### [F1] 中: 案の反映\n\n案が反映されたことを、次のレビューで確かめます。\n\n${SECTIONS}判定: changes_requested\n\n${record(head, "F1=open")}\n`;

// The implementer's answer that proposes a rework, naming the Issue and the
// version that a `status` of it gives as the proposal is written.
async function propose(context, setting, head) {
  const named = await setting.issueVersion();
  const proposal = marker("followup", { workflow_id: WORKFLOW, origin_event_id: "none", status: "not_applied", reviewed_head_sha: head, result_head_sha: head, finding_statuses: "F1=not_applied" });
  context.world.comment(`## 見直しの案\n\n直す Issue: #9（${named}）\n\n${proposal}\n`);
  return named;
}

// The newest review that the helper posted and that agrees to the proposal.
function agreement(context) {
  const found = context.world.comments.findLast((comment) => postedRequestId(comment.body) !== null && /^### 見直しの案への答え\n\n合意/m.test(comment.body));
  return found ? `issue_comment:${found.id}` : null;
}

// Rework, step 3, of the `dev-cycle` Skill: the agreement holds only while the
// review that gave it is the newest one, with no later answer that cannot be
// placed, and about the current head and the merge base there is now, which
// has to be known, while
// nothing stops the flow, and while a `status` of the Issue gives the version
// the proposal named. A version that cannot be read is not that version, also
// when the proposal named none. That is checked before anything is done, and
// once more right before each write to an Issue: the edit of the named one,
// and the one opened for what moved out. The code is changed first and pushed
// last. `meanwhile` is what happens elsewhere before the check for the edit,
// and `afterEdit` what happens before the check for the new Issue.
async function carryOut(context, setting, { named, checkout, meanwhile = async () => {}, afterEdit = async () => {} }) {
  const agreed = agreement(context);
  const stillHolds = async () => {
    const now = await context.status();
    const version = await setting.issueVersion();
    return !["user", "none"].includes(now.next) && agreed !== null && now.review.latest?.event === agreed && now.review.for_current_head && now.target.merge_base_sha !== null && now.review.merge_base_sha === now.target.merge_base_sha && now.review.unverified_answers.length === 0 && version !== null && version === named;
  };
  if (!(await stillHolds())) {
    return { carried: false, stopped: "before_start" };
  }
  // Change the code and the plan, and validate. Push nothing yet.
  await setting.commit(checkout, "plan.md", `見直しの反映（${agreed}）\n`);
  await meanwhile();
  if (!(await stillHolds())) {
    return { carried: false, stopped: "before_issue" };
  }
  setting.issue.edits.push({ body: `${setting.issue.body}\n## 見直しの記録\n\n合意したレビュー: ${agreed}\n` });
  setting.issue.body = setting.issue.edits.at(-1).body;
  // The edit changed the version of the Issue, as a change by this run: the
  // version to hold to is now the one that `status` gives right after it.
  named = await setting.issueVersion();
  await afterEdit();
  if (!(await stillHolds())) {
    // The edit stays; the response says what was edited.
    return { carried: false, stopped: "before_new_issue" };
  }
  setting.issue.created.push({ title: "見直しで移した条件" });
  return { carried: true, pushed: setting.push(checkout) };
}

// A review asking for changes, the implementer's proposal, and the review
// that agrees to it, all about head A.
async function agreedOnA(context, setting) {
  const a = context.world.head;
  const first = await reviewNow(context, setting, asksForChanges("F1=open"));
  assert.equal(first.result, "posted", first.reason);
  const named = await propose(context, setting, a);
  assert.match(named, /^sha256:[0-9a-f]{64}$/);
  const yes = await reviewNow(context, setting, agrees);
  assert.equal(yes.result, "posted", yes.reason);
  const now = await context.status();
  assert.deepEqual([now.next, now.review.latest.event, now.review.for_current_head], ["followup", agreement(context), true]);
  return { a, named };
}

// What nobody may have written for the agreement on A.
function nothingWritten(setting) {
  assert.deepEqual([setting.issue.edits, setting.issue.created, setting.issue.body], [[], [], ISSUE_TEXT]);
}

// Another checkout pushes B on top of A.
async function pushB(setting) {
  const b = await setting.commit(setting.checkouts.two, "other.js", "export const other = true;\n");
  assert.equal(setting.push(setting.checkouts.two), true);
  return b;
}

// B is reviewed before anything else, and the request is for B.
async function reviewsBNext(context, setting, b) {
  const now = await context.status();
  assert.deepEqual([now.next, now.target.head_sha, now.review.for_current_head], ["review", b, false]);
  const next = await reviewNow(context, setting, asksForChanges("F1=open"));
  assert.deepEqual([next.result, next.target.head_sha], ["posted", b]);
  assert.ok(context.gh.posted.at(-1).body.includes(`head_sha: ${b}`));
}

test("83: B pushed after the agreement on A is reviewed first, and nothing is written for A", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    const b = await pushB(setting);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(result, { carried: false, stopped: "before_start" });
    nothingWritten(setting);
    assert.equal(setting.git(setting.checkouts.one, "rev-parse", "HEAD"), a);
    assert.equal(context.world.head, b);
    await reviewsBNext(context, setting, b);
  });
});

test("83: B pushed after the first check and before the Issue is edited leaves nothing written for A", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    let b;
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one, meanwhile: async () => (b = await pushB(setting)) });
    assert.deepEqual(result, { carried: false, stopped: "before_issue" });
    nothingWritten(setting);
    // The rework stays in the checkout, unpushed. A push of it now would not
    // replace B: Git refuses it.
    const local = setting.git(setting.checkouts.one, "rev-parse", "HEAD");
    assert.equal(setting.git(setting.checkouts.one, "rev-parse", "HEAD~1"), a);
    assert.equal(setting.push(setting.checkouts.one), false);
    assert.equal(context.world.head, b);
    assert.ok(!setting.isAncestor(local, b));
    await reviewsBNext(context, setting, b);
  });
});

test("83: B pushed after the Issue is edited and before the new Issue is opened leaves no new Issue and no push for A", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    let b;
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one, afterEdit: async () => (b = await pushB(setting)) });
    assert.deepEqual(result, { carried: false, stopped: "before_new_issue" });
    // The edit was made before B came. Nothing after it was written.
    assert.equal(setting.issue.edits.length, 1);
    assert.deepEqual(setting.issue.created, []);
    assert.equal(context.world.head, b);
    assert.ok(setting.holds(b, "other.js"));
    // The rework was not pushed. It is not in B's history, and a push of it
    // now would not replace B.
    const local = setting.git(setting.checkouts.one, "rev-parse", "HEAD");
    assert.equal(setting.git(setting.checkouts.one, "rev-parse", "HEAD~1"), a);
    assert.ok(!setting.isAncestor(local, b));
    assert.equal(setting.push(setting.checkouts.one), false);
    assert.equal(context.world.head, b);
    await reviewsBNext(context, setting, b);
  });
});

test("83: a review of B that does not agree lets its finding be handled, and B stays in the history", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { named } = await agreedOnA(context, setting);
    const b = await pushB(setting);
    const plain = await reviewNow(context, setting, asksForChanges("F1=open,F2=open"));
    assert.deepEqual([plain.result, plain.target.head_sha], ["posted", b]);
    const now = await context.status();
    assert.deepEqual([now.next, now.review.for_current_head], ["followup", true]);
    // The review is about the current head, but agrees to nothing.
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(result, { carried: false, stopped: "before_start" });
    nothingWritten(setting);

    // The finding is fixed on top of what the branch holds, and pushed.
    const one = setting.checkouts.one;
    setting.git(one, "pull", "-q", "--ff-only", "origin", "feature");
    const c = await setting.commit(one, "fix.js", "export const fixed = true;\n");
    assert.equal(setting.push(one), true);
    assert.equal(context.world.head, c);
    assert.ok(setting.isAncestor(b, c));
    assert.ok(setting.holds(c, "other.js"));
    context.world.comment(`${marker("followup", { workflow_id: WORKFLOW, origin_event_id: "none", status: "applied", reviewed_head_sha: b, result_head_sha: c, finding_statuses: "F1=not_applied,F2=applied" })}\n`);
    assert.equal((await context.status()).next, "review");
    nothingWritten(setting);
  });
});

test("83: with the head still A, or with the agreement given again on B, the rework is carried out", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(result, { carried: true, pushed: true });
    assert.deepEqual([setting.issue.edits.length, setting.issue.created.length], [1, 1]);
    // The original words stay, and the record names the review that agreed.
    assert.ok(setting.issue.body.startsWith(ISSUE_TEXT));
    assert.ok(setting.issue.body.includes(`合意したレビュー: ${agreement(context)}`));
    // The edit of this run changed the version of the Issue, and the Issue
    // for what moved out was opened all the same: the run went by the
    // version it read right after its own edit.
    assert.notEqual(await setting.issueVersion(), named);
    const r = context.world.head;
    assert.equal(setting.git(setting.remote, "rev-parse", `${r}~1`), a);
    // The next review confirms it.
    assert.equal((await context.status()).next, "review");
  });

  await lab(async (context) => {
    const setting = await world(context);
    await agreedOnA(context, setting);
    const b = await pushB(setting);
    await reviewsBNext(context, setting, b);
    // The proposal is made again for B, about the Issue as it is now.
    const named = await propose(context, setting, b);
    const yes = await reviewNow(context, setting, agrees);
    assert.deepEqual([yes.result, yes.target.head_sha], ["posted", b]);
    setting.git(setting.checkouts.one, "pull", "-q", "--ff-only", "origin", "feature");
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(result, { carried: true, pushed: true });
    assert.deepEqual([setting.issue.edits.length, setting.issue.created.length], [1, 1]);
    assert.ok(setting.isAncestor(b, context.world.head));
  });
});

test("83: an Issue whose body changed since the version the proposal named is not edited", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    setting.issue.body = `${ISSUE_TEXT}- [ ] 足した条件\n`;
    assert.notEqual(await setting.issueVersion(), named);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(result, { carried: false, stopped: "before_start" });
    assert.deepEqual([setting.issue.edits, setting.issue.created], [[], []]);
    assert.equal(context.world.head, a);
  });
});

// The three cases in which the version of `status` and the one the Skill
// named before, the time of the last edit of the body and the newest comment,
// give different answers (Issue #64).

test("83: a comment without a record on the Issue leaves the agreement as it is", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    const before = earlierVersion(setting.issue);
    setting.issue.comment("進み具合を教えてください。");
    // The newest comment is another one, and the version is the same.
    assert.notEqual(earlierVersion(setting.issue), before);
    assert.equal(await setting.issueVersion(), named);
    // Nothing is proposed again: the rework is carried out, also when such
    // a comment comes between the checks.
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one, meanwhile: async () => setting.issue.comment("ありがとうございます。"), afterEdit: async () => setting.issue.comment("確認しました。") });
    assert.deepEqual(result, { carried: true, pushed: true });
    assert.deepEqual([setting.issue.edits.length, setting.issue.created.length], [1, 1]);
    assert.equal(setting.git(setting.remote, "rev-parse", `${context.world.head}~1`), a);
  });
});

test("83: a plan of the Issue edited in its comment ends the agreement, with no comment added", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const planned = setting.issue.comment(plan("元の方針"));
    const { a, named } = await agreedOnA(context, setting);
    const before = earlierVersion(setting.issue);
    // The same comment, with another text.
    planned.body = plan("変えた方針");
    planned.updated_at = "2026-01-02T00:00:00Z";
    context.world.edited.add(planned.node_id);
    assert.equal(earlierVersion(setting.issue), before);
    assert.notEqual(await setting.issueVersion(), named);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(result, { carried: false, stopped: "before_start" });
    nothingWritten(setting);
    assert.equal(context.world.head, a);
  });
});

test("83: a title of the Issue that changed ends the agreement, with the body and the comments as they were", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    const before = earlierVersion(setting.issue);
    setting.issue.title = "見直しの対象（範囲を広げる）";
    assert.equal(earlierVersion(setting.issue), before);
    assert.notEqual(await setting.issueVersion(), named);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(result, { carried: false, stopped: "before_start" });
    nothingWritten(setting);
    assert.equal(context.world.head, a);
  });

  // Changed after the first check, right before the Issue is edited.
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one, meanwhile: async () => (setting.issue.title = "別の題名") });
    assert.deepEqual(result, { carried: false, stopped: "before_issue" });
    nothingWritten(setting);
    assert.equal(context.world.head, a);
  });

  // Changed by someone else after this run edited the Issue: the version is
  // no longer the one read right after the edit, so no Issue is opened and
  // nothing is pushed. The edit stays.
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one, afterEdit: async () => (setting.issue.title = "別の題名") });
    assert.deepEqual(result, { carried: false, stopped: "before_new_issue" });
    assert.deepEqual([setting.issue.edits.length, setting.issue.created], [1, []]);
    assert.equal(context.world.head, a);
  });
});

test("83: an Issue whose version cannot be read is not edited", async () => {
  // The comments of the Issue cannot be read to the end, so `status` gives no
  // version: the agreement is not taken to hold.
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    setting.issue.endless = true;
    assert.equal(await setting.issueVersion(), null);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(result, { carried: false, stopped: "before_start" });
    nothingWritten(setting);
    assert.equal(context.world.head, a);
    // Read to the end again, it is the version the proposal named.
    setting.issue.endless = false;
    assert.equal(await setting.issueVersion(), named);
  });

  // No version when the proposal was written either: a version that is not
  // known equals no other one that is not known.
  await lab(async (context) => {
    const setting = await world(context);
    setting.issue.endless = true;
    const a = context.world.head;
    const first = await reviewNow(context, setting, asksForChanges("F1=open"));
    assert.equal(first.result, "posted", first.reason);
    const named = await propose(context, setting, a);
    assert.equal(named, null);
    const yes = await reviewNow(context, setting, agrees);
    assert.equal(yes.result, "posted", yes.reason);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(result, { carried: false, stopped: "before_start" });
    nothingWritten(setting);
  });

  // It cannot be read right before the edit, or right before the Issue for
  // what moved out is opened.
  await lab(async (context) => {
    const setting = await world(context);
    const { named } = await agreedOnA(context, setting);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one, meanwhile: async () => (setting.issue.endless = true) });
    assert.deepEqual(result, { carried: false, stopped: "before_issue" });
    nothingWritten(setting);
  });
  await lab(async (context) => {
    const setting = await world(context);
    const { named } = await agreedOnA(context, setting);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one, afterEdit: async () => (setting.issue.endless = true) });
    assert.deepEqual(result, { carried: false, stopped: "before_new_issue" });
    assert.deepEqual([setting.issue.edits.length, setting.issue.created], [1, []]);
  });
});

test("83: an agreement that names no merge base is not carried out while the base branch cannot be read", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const a = context.world.head;
    const first = await reviewNow(context, setting, asksForChanges("F1=open"));
    assert.equal(first.result, "posted", first.reason);
    const named = await propose(context, setting, a);
    // An agreement in the form of the helpers before the merge base was
    // written: no line for the diff of the pull request, and the identifier
    // of a request without it.
    const now = await context.status();
    const id = requestId({ repository: now.target.repository, number: now.target.number, kind: "code", head_sha: a, base_sha: null, workflow_id: now.request.code.workflow_id, responds_to: now.request.responds_to, outside_decision: now.request.outside_decision });
    context.world.comment(`${agrees(a).replace("- PR 全体の差分: {pr_range}\n", "").replace("{diff_range}", `${now.target.merge_base_sha}..${a}`)}\nReviewer: Codex (model-x.1)\n\n${requestIdLine(id)}\n`);
    // The tip of the base branch cannot be read: neither merge base is known,
    // and the two are equal only as nothing.
    context.world.base = null;
    const unknown = await context.status();
    assert.deepEqual([unknown.next, unknown.review.latest.event, agreement(context), unknown.review.for_current_head, unknown.review.merge_base_sha, unknown.target.merge_base_sha], ["followup", agreement(context), `issue_comment:${context.world.comments.at(-1).id}`, true, null, null]);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(result, { carried: false, stopped: "before_start" });
    nothingWritten(setting);
    assert.equal(context.world.head, a);
  });
});

test("83: an agreement followed by an answer that cannot be placed is not carried out", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    // Another answer of the helper came after the agreement, for a request
    // that the records do not give, as after a post before it was deleted.
    // What it said is not used, but it may have taken the agreement back.
    context.world.comment(`${asksForChanges("F1=open")(a)}\nReviewer: Codex (model-x.1)\n\n${requestIdLine("0".repeat(32))}\n`);
    const now = await context.status();
    // The agreement is still the latest review that is used.
    assert.deepEqual([now.review.latest.event, now.review.for_current_head, now.review.unverified_answers.length], [agreement(context), true, 1]);
    const result = await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(result, { carried: false, stopped: "before_start" });
    nothingWritten(setting);
  });
});
