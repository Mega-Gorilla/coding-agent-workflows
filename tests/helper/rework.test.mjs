// Acceptance test 83, the part where another push comes after the reviewer
// agreed to a rework (Issue #49). A throwaway remote and two checkouts of it
// are real Git: the pushes, and the protection against overwriting a branch
// that moved, are Git's own. The reviews are real runs of the helper, with
// the stand-in Codex. GitHub is the stand-in of the review tests, with an
// Issue kept in memory and served to the helper, so that the version of the
// Issue, and whether work on it may go on, are what `status` gives for it
// (Issue #64); nothing here talks to GitHub or starts the real Codex.
//
// What the implementer does is written out below as `carryOut`: the steps of
// Rework in the `dev-cycle` Skill, with the checks it names. The Skill test
// keeps those words in the Skill.
//
// Every test counts the operations: how many times the rework tried to edit
// the Issue, to open an Issue, and to push, and what is left of each.
//
// Run it alone with: node --test tests/helper/rework.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { status as readStatus } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { postedRequestId, requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { marker, userRequest } from "./fixtures.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

const ISSUE_TEXT = "## 受け入れ条件\n\n- [ ] 元の条件\n";
const ISSUE = 9;
// How the commit message of a rework starts; the review that agreed follows.
const REWORK = "rework agreed in";

// One full page of comments without a record, and one of timeline entries
// that are no mention.
const ENDLESS = Array.from({ length: 100 }, (_, index) => ({ id: 7000 + index, user: { login: "maintainer", type: "User" }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", body: "メモ" }));
const ENDLESS_TIMELINE = Array.from({ length: 100 }, () => ({ event: "labeled" }));

// The stand-in GitHub of the lab, with the Issue added to it: whether it is
// open, its title and body, its comments, and a timeline that no pull request
// is on. Every other call goes to the lab.
function withIssue(gh, issue) {
  const at = `repos/example/project/issues/${ISSUE}`;
  const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  return async (args, options) => {
    if (args[0] === "api" && args[1] !== "graphql" && !args.includes("--method")) {
      const [path, query = ""] = args.at(-1).split("?");
      const page = Number(/(?:^|&)page=(\d+)/.exec(query)?.[1] ?? 1);
      if (path === at) {
        return ok({ html_url: `https://github.com/example/project/issues/${ISSUE}`, state: issue.state, state_reason: issue.state === "open" ? null : "completed", title: issue.title, body: issue.body });
      }
      // A list that has no end fills every page, and the helper stops reading
      // at its limit of pages.
      if (path === `${at}/comments`) {
        return ok(issue.endless ? ENDLESS : issue.comments.slice((page - 1) * 100, page * 100));
      }
      if (path === `${at}/timeline`) {
        return ok(issue.endlessTimeline ? ENDLESS_TIMELINE : []);
      }
      // Someone whose permission to push can be taken away. GitHub keeps no
      // record of that on the Issue.
      if (path === "repos/example/project/collaborators/colleague/permission") {
        const push = issue.pushers.has("colleague");
        return ok({ permission: push ? "write" : "read", user: { permissions: { push } } });
      }
    }
    return gh(args, options);
  };
}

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

  // `changes` is what the records of GitHub show of every change of the
  // title, the body, a plan, or a decision of the user, and who made it: the
  // edit history of the body, the timeline, and the comments with a record.
  // A comment without a record is not among them.
  const issue = { number: ISSUE, state: "open", title: "見直しの対象", body: ISSUE_TEXT, comments: [], endless: false, endlessTimeline: false, pushers: new Set(["colleague"]), changes: [], created: [] };
  // A comment on the Issue, as GitHub would store it.
  let nextComment = 900;
  issue.comment = (body, extra = {}) => {
    nextComment += 1;
    const time = `2026-01-01T01:${String(nextComment % 60).padStart(2, "0")}:00Z`;
    const added = { id: nextComment, node_id: `IC_issue_${nextComment}`, user: { login: "maintainer", type: "User" }, created_at: time, updated_at: time, body, ...extra };
    issue.comments.push(added);
    return added;
  };
  // A change of the Issue that someone else makes.
  const elsewhere = (what, change) => {
    issue.changes.push({ what, by: "someone else" });
    return change();
  };
  // A plan edited in its comment: the same comment, with another text.
  const rewrite = (comment, body) =>
    elsewhere("plan", () => {
      comment.body = body;
      comment.updated_at = "2026-01-02T00:00:00Z";
      context.world.edited.add(comment.node_id);
    });

  // What `status` says about the Issue, read from GitHub anew at every call.
  const gh = withIssue(context.gh, issue);
  const issueStatus = async () => {
    const now = await readStatus(gh, { target: { number: ISSUE }, repository: null });
    assert.equal(now.target.kind, "issue");
    return now;
  };
  // The version of the Issue: `target.issue_version` of that `status`. Null
  // when `status` gives none.
  const issueVersion = async () => (await issueStatus()).target.issue_version;

  const commit = async (where, file, text, message = `change ${file}`) => {
    await writeFile(join(where, file), text);
    git(where, "add", ".");
    git(where, "commit", "-q", "-m", message);
    return git(where, "rev-parse", "HEAD");
  };
  // A push as the Skill allows it: a normal one, never forced. It returns
  // whether Git took it.
  const push = (where) => spawnSync("git", ["-C", where, "push", "-q", "origin", "HEAD:feature"], { encoding: "utf8", env }).status === 0;
  const isAncestor = (older, newer) => spawnSync("git", ["-C", remote, "merge-base", "--is-ancestor", older, newer], { env }).status === 0;
  const holds = (sha, file) => spawnSync("git", ["-C", remote, "cat-file", "-e", `${sha}:${file}`], { env }).status === 0;

  // The three operations of a rework, each counted when it is tried.
  const tried = { edit: 0, create: 0, push: 0 };
  const rework = {
    edit(body, agreed) {
      tried.edit += 1;
      issue.body = body;
      issue.changes.push({ what: "body", by: agreed });
    },
    // The Issue for what moved out names the review that agreed and the
    // Issue it moved out of.
    create(title, agreed) {
      tried.create += 1;
      issue.created.push({ title, agreed, from: ISSUE });
    },
    push(where) {
      tried.push += 1;
      return push(where);
    },
  };
  return { remote, checkouts, issue, elsewhere, rewrite, issueStatus, issueVersion, git, commit, push, isAncestor, holds, tried, rework, proposedAt: 0 };
}

// How many times the rework tried each operation, and what is left of each:
// the records of a rework in the Issue, the Issues opened for what moved out,
// and the commits of a rework on the branch of the pull request.
const operations = (setting) => ({
  tried: { ...setting.tried },
  left: {
    records: setting.issue.body.split("## 見直しの記録").length - 1,
    issues: setting.issue.created.length,
    commits: setting.git(setting.remote, "log", "--format=%s", "refs/heads/feature").split("\n").filter((subject) => subject.startsWith(REWORK)).length,
  },
});
const count = (edit, create, push) => ({ edit, create, push });
// Nothing was tried, and one whole rework was done.
const NONE = { tried: count(0, 0, 0), left: { records: 0, issues: 0, commits: 0 } };
const ONCE = { tried: count(1, 1, 1), left: { records: 1, issues: 1, commits: 1 } };
// The Issue was edited, and nothing after it was tried.
const EDIT_ONLY = { tried: count(1, 0, 0), left: { records: 1, issues: 0, commits: 0 } };
// The Issue was edited and the new one opened, and no push was tried.
const NO_PUSH = { tried: count(1, 1, 0), left: { records: 1, issues: 1, commits: 0 } };

// The version that the Skill used to name: when the body was last edited,
// which the number of its edits stands for here, and the newest comment.
// Kept only to show where it and the version of `status` differ; nothing is
// decided from it.
const earlierVersion = (issue) => `${issue.changes.filter((change) => change.what === "body").length} ${issue.comments.at(-1)?.id ?? "none"}`;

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
// version that a `status` of it gives as the proposal is written. When
// `status` gives none, it is run once more; when there is still none, no
// change of the terms of that Issue is proposed.
async function propose(context, setting, head) {
  const named = (await setting.issueVersion()) ?? (await setting.issueVersion());
  if (named === null) {
    return null;
  }
  setting.proposedAt = setting.issue.changes.length;
  const proposal = marker("followup", { workflow_id: WORKFLOW, origin_event_id: "none", status: "not_applied", reviewed_head_sha: head, result_head_sha: head, finding_statuses: "F1=not_applied" });
  context.world.comment(`## 見直しの案\n\n直す Issue: #${ISSUE}（${named}）\n\n${proposal}\n`);
  return named;
}

// The newest review that the helper posted and that agrees to the proposal.
function agreement(context) {
  const found = context.world.comments.findLast((comment) => postedRequestId(comment.body) !== null && /^### 見直しの案への答え\n\n合意/m.test(comment.body));
  return found ? `issue_comment:${found.id}` : null;
}

const nothing = async () => {};

// Rework, step 3, of the `dev-cycle` Skill. The agreement holds only while the
// review that gave it is the newest one, with no later answer that cannot be
// placed, and about the current head and the merge base there is now, which
// has to be known, and while nothing stops the flow. About the Issue, three
// things are checked, each on its own:
//
// - whether it is the same: `status` gives the version to hold to, and a
//   version that cannot be read is not that version;
// - whether work on it may go on: it is open, and no required request to the
//   user waits on it or was turned down, none of which changes the version;
// - what the comments since the proposal mean. That is for the implementer
//   to read, and no program judges it: `asks` gives the comments that, as
//   the implementer reads them, ask to change the terms. Such a comment
//   counts only from someone `status` trusts.
//
// All of it is checked before anything is done, once more right before each
// write to an Issue, the edit of the named one and the one opened for what
// moved out, and right before the push. The code is changed first and pushed
// last.
//
// The edit of the Issue changes its version. The new version is held to only
// when nothing but that edit changed it. Noted before the edit: the title,
// what `status` says of every comment with a record, when each of those
// comments was last updated, and the requests to the user, without
// `for_current_version`, which the edit alone changes. `status` is run right
// after the edit, and then the Issue is read again. A run that finds the
// edit of an interrupted one edits nothing a second time, and tells the same
// from the records of GitHub since the proposal; it cannot tell when a plan
// is by an author who cannot push now. It opens no second Issue either: the
// one for what moved out names the review that agreed and the Issue it moved
// out of.
//
// What happens elsewhere: `meanwhile` before the check for the edit,
// `withEdit` between the edit and the `status` after it, `afterEdit` before
// the check for the new Issue, `beforePush` before the check for the push,
// and `atPush` between that check and the push.
async function carryOut(context, setting, { named, checkout, asks = [], meanwhile = nothing, withEdit = nothing, afterEdit = nothing, beforePush = nothing, atPush = nothing }) {
  const { issue, rework } = setting;
  const agreed = agreement(context);
  let version = named;
  let about = null;
  const stillHolds = async () => {
    const now = await context.status();
    about = await setting.issueStatus();
    const agreement = !["user", "none"].includes(now.next) && agreed !== null && now.review.latest?.event === agreed && now.review.for_current_head && now.target.merge_base_sha !== null && now.review.merge_base_sha === now.target.merge_base_sha && now.review.unverified_answers.length === 0;
    const same = about.target.issue_version !== null && about.target.issue_version === version;
    const goesOn = about.target.state === "open" && !about.state_reasons.some((reason) => ["user_request_waiting", "user_request_declined"].includes(reason));
    const asked = asks.some((id) => about.events.find((event) => event.id === `issue_comment:${id}`)?.trusted === true);
    return agreement && same && goesOn && !asked;
  };
  const seen = (status) => {
    const recorded = status.events.filter((event) => event.records.length > 0);
    const updated = recorded.map((event) => issue.comments.find((comment) => `issue_comment:${comment.id}` === event.id)?.updated_at ?? null);
    return JSON.stringify({ title: issue.title, recorded, updated, requests: status.user_requests.map(({ for_current_version: ignored, ...request }) => request) });
  };
  const cannotPush = (event) => event.reasons.some((reason) => ["no_push_permission", "permission_unverified"].includes(reason));

  // See first what an interrupted run already did: its commit and the Issue
  // name the review that agreed.
  const written = `合意したレビュー: ${agreed}`;
  const edited = agreed !== null && issue.body.includes(written);
  const changed = agreed !== null && setting.git(checkout, "log", "-1", "--format=%s") === `${REWORK} ${agreed}`;
  if (edited) {
    // `status` first, and then the records: since the proposal, the only
    // change is the one edit that added the record of this rework.
    const after = await setting.issueStatus();
    const since = issue.changes.slice(setting.proposedAt);
    if (!(since.length === 1 && since[0].what === "body" && since[0].by === agreed)) {
      return;
    }
    // Whether a plan by someone who cannot push now counted at the proposal
    // is not known.
    if (after.events.some((event) => event.records.includes("issue-plan") && cannotPush(event))) {
      return;
    }
    version = after.target.issue_version;
  }
  if (!(await stillHolds())) {
    return;
  }
  // Change the code and the plan, and validate. Push nothing yet.
  if (!changed) {
    await setting.commit(checkout, "plan.md", `見直しの反映（${agreed}）\n`, `${REWORK} ${agreed}`);
  }
  await meanwhile();
  if (!edited) {
    if (!(await stillHolds())) {
      return;
    }
    const before = seen(about);
    const body = `${issue.body}\n## 見直しの記録\n\n${written}\n`;
    rework.edit(body, agreed);
    await withEdit();
    const after = await setting.issueStatus();
    if (issue.body !== body || seen(after) !== before) {
      // Something else changed with the edit. The edit stays; the response
      // says what was edited.
      return;
    }
    version = after.target.issue_version;
  }
  await afterEdit();
  if (!(await stillHolds())) {
    // The edit stays; the response says what was edited.
    return;
  }
  // An interrupted run may have opened the Issue for what moved out.
  if (!issue.created.some((opened) => opened.agreed === agreed && opened.from === ISSUE)) {
    rework.create("見直しで移した条件", agreed);
  }
  await beforePush();
  if (!(await stillHolds())) {
    // The edit and the new Issue stay; the response names both.
    return;
  }
  await atPush();
  rework.push(checkout);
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
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), NONE);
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
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, meanwhile: async () => (b = await pushB(setting)) });
    assert.deepEqual(operations(setting), NONE);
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
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, afterEdit: async () => (b = await pushB(setting)) });
    // The edit was made before B came. Nothing after it was tried.
    assert.deepEqual(operations(setting), EDIT_ONLY);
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

test("83: B pushed after the new Issue is opened is not replaced: no push is tried, or Git refuses the one that is", async () => {
  // B comes before the check that is made right before the push: no push is
  // tried. The edit and the new Issue are left.
  await lab(async (context) => {
    const setting = await world(context);
    const { named } = await agreedOnA(context, setting);
    let b;
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, beforePush: async () => (b = await pushB(setting)) });
    assert.deepEqual(operations(setting), NO_PUSH);
    assert.equal(context.world.head, b);
    assert.ok(setting.holds(b, "other.js"));
    await reviewsBNext(context, setting, b);
  });

  // B comes between that check and the push: every operation was tried once,
  // Git refuses the push, and no commit of the rework is on the branch.
  await lab(async (context) => {
    const setting = await world(context);
    const { named } = await agreedOnA(context, setting);
    let b;
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, atPush: async () => (b = await pushB(setting)) });
    assert.deepEqual(operations(setting), { tried: count(1, 1, 1), left: { records: 1, issues: 1, commits: 0 } });
    assert.equal(context.world.head, b);
    assert.ok(setting.holds(b, "other.js"));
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
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), NONE);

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
    assert.deepEqual(operations(setting), NONE);
  });
});

test("83: with the head still A, or with the agreement given again on B, the rework is carried out, once", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), ONCE);
    // The original words stay, and the record names the review that agreed,
    // as the commit does.
    assert.ok(setting.issue.body.startsWith(ISSUE_TEXT));
    assert.ok(setting.issue.body.includes(`合意したレビュー: ${agreement(context)}`));
    const r = context.world.head;
    assert.equal(setting.git(setting.remote, "rev-parse", `${r}~1`), a);
    assert.equal(setting.git(setting.remote, "log", "-1", "--format=%s", r), `${REWORK} ${agreement(context)}`);
    // The edit of this run changed the version of the Issue, and the Issue
    // for what moved out was opened all the same: nothing but that edit had
    // changed it.
    assert.notEqual(await setting.issueVersion(), named);
    // The next review confirms it.
    assert.equal((await context.status()).next, "review");
    // A run that comes after it, as in a new session, does nothing again.
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), ONCE);
    assert.equal(context.world.head, r);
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
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), ONCE);
    assert.ok(setting.isAncestor(b, context.world.head));
  });
});

test("83: an Issue whose body changed since the version the proposal named is not edited", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    setting.elsewhere("body", () => (setting.issue.body = `${ISSUE_TEXT}- [ ] 足した条件\n`));
    assert.notEqual(await setting.issueVersion(), named);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), NONE);
    assert.equal(context.world.head, a);
  });
});

// The three cases in which the version of `status` and the one the Skill
// named before, the time of the last edit of the body and the newest comment,
// give different answers (Issue #64).

test("83: a comment without a record changes no version, and the implementer goes by what it says and who says it", async () => {
  // Thanks, and a report that something works: the rework goes on, also
  // when such a comment comes between the checks.
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    const before = earlierVersion(setting.issue);
    setting.issue.comment("動作を確かめました。ありがとうございます。");
    // The newest comment is another one, and the version is the same.
    assert.notEqual(earlierVersion(setting.issue), before);
    assert.equal(await setting.issueVersion(), named);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, meanwhile: async () => setting.issue.comment("ありがとうございます。"), afterEdit: async () => setting.issue.comment("確認しました。") });
    assert.deepEqual(operations(setting), ONCE);
    assert.equal(setting.git(setting.remote, "rev-parse", `${context.world.head}~1`), a);
  });

  // A comment that adds a term, by someone who can push. The version does
  // not stop the rework. The implementer reads the comment, and does.
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    const added = setting.issue.comment("条件を足します。");
    const about = await setting.issueStatus();
    assert.equal(about.target.issue_version, named);
    assert.equal(about.events.find((event) => event.id === `issue_comment:${added.id}`).trusted, true);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, asks: [added.id] });
    assert.deepEqual(operations(setting), NONE);
    assert.equal(context.world.head, a);
  });

  // The same words from someone who cannot push are no decision: `status`
  // marks the comment as untrusted, and the rework goes on.
  await lab(async (context) => {
    const setting = await world(context);
    const { named } = await agreedOnA(context, setting);
    const added = setting.issue.comment("条件を足します。", { user: { login: "outsider", type: "User" } });
    const about = await setting.issueStatus();
    assert.equal(about.target.issue_version, named);
    assert.equal(about.events.find((event) => event.id === `issue_comment:${added.id}`).trusted, false);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, asks: [added.id] });
    assert.deepEqual(operations(setting), ONCE);
  });
});

test("83: a plan of the Issue edited in its comment ends the agreement, with no comment added", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const planned = setting.issue.comment(plan("元の方針"));
    const { a, named } = await agreedOnA(context, setting);
    const before = earlierVersion(setting.issue);
    setting.rewrite(planned, plan("変えた方針"));
    assert.equal(earlierVersion(setting.issue), before);
    assert.notEqual(await setting.issueVersion(), named);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), NONE);
    assert.equal(context.world.head, a);
  });
});

test("83: a title of the Issue that changed ends the agreement, with the body and the comments as they were", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    const before = earlierVersion(setting.issue);
    setting.elsewhere("title", () => (setting.issue.title = "見直しの対象（範囲を広げる）"));
    assert.equal(earlierVersion(setting.issue), before);
    assert.notEqual(await setting.issueVersion(), named);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), NONE);
    assert.equal(context.world.head, a);
  });

  // Changed after the first check, right before the Issue is edited.
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, meanwhile: async () => setting.elsewhere("title", () => (setting.issue.title = "別の題名")) });
    assert.deepEqual(operations(setting), NONE);
    assert.equal(context.world.head, a);
  });
});

test("83: the version after the edit of this run is held to only when nothing but that edit changed it", async () => {
  // What someone else changes between the edit and the `status` after it is
  // in the version that this `status` gives. Taken as the version to hold
  // to, it would let the rework go on.
  const cases = {
    plan: (setting, planned) => setting.rewrite(planned, plan("変えた方針")),
    title: (setting) => setting.elsewhere("title", () => (setting.issue.title = "別の題名")),
    decision: (setting, planned, named) =>
      setting.elsewhere("decision", () => {
        setting.issue.comment(userRequest("waiting", { head_sha: named, workflow_id: "none" }));
        setting.issue.comment(userRequest("answered", { head_sha: named, workflow_id: "none" }));
      }),
    body: (setting) => setting.elsewhere("body", () => (setting.issue.body += "\n- [ ] ほかの人が足した条件\n")),
  };
  for (const [what, change] of Object.entries(cases)) {
    await lab(async (context) => {
      const setting = await world(context);
      const planned = setting.issue.comment(plan("元の方針"));
      const { a, named } = await agreedOnA(context, setting);
      await carryOut(context, setting, { named, checkout: setting.checkouts.one, withEdit: async () => change(setting, planned, named) });
      // The edit stays. No Issue is opened, and nothing is pushed.
      assert.deepEqual(operations(setting), EDIT_ONLY, what);
      assert.equal(context.world.head, a, what);
    });
  }

  // Changed after that `status`: the version is no longer the one held to.
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, afterEdit: async () => setting.elsewhere("title", () => (setting.issue.title = "別の題名")) });
    assert.deepEqual(operations(setting), EDIT_ONLY);
    assert.equal(context.world.head, a);
  });

  // The author of a plan can no longer push: the plan is no longer in the
  // version, with its comment, the title, and the requests as they were.
  // Only what `status` says of the comment shows it.
  await lab(async (context) => {
    const setting = await world(context);
    const planned = setting.issue.comment(plan("元の方針"), { user: { login: "colleague", type: "User" } });
    const { a, named } = await agreedOnA(context, setting);
    const entry = async () => (await setting.issueStatus()).events.find((event) => event.id === `issue_comment:${planned.id}`);
    assert.deepEqual([(await entry()).trusted, (await entry()).used], [true, true]);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, withEdit: async () => setting.issue.pushers.delete("colleague") });
    assert.deepEqual([(await entry()).trusted, (await entry()).reasons], [false, ["no_push_permission"]]);
    assert.deepEqual(operations(setting), EDIT_ONLY);
    assert.equal(context.world.head, a);
  });
});

test("83: a decision of the user taken before the proposal does not stop the rework at its own edit", async () => {
  // The request was answered, or its requirement changed, for the version
  // there was then. The edit of the body alone makes `for_current_version`
  // false; the decision itself is the same, and the rework ends once.
  for (const state of ["answered", "withdrawn"]) {
    await lab(async (context) => {
      const setting = await world(context);
      const asked = await setting.issueVersion();
      setting.issue.comment(userRequest("waiting", { head_sha: asked, workflow_id: "none" }));
      setting.issue.comment(userRequest(state, { head_sha: asked, workflow_id: "none" }));
      const { a, named } = await agreedOnA(context, setting);
      assert.notEqual(named, asked, state);
      const before = (await setting.issueStatus()).user_requests;
      assert.deepEqual([before.length, before[0].state, before[0].for_current_version], [1, state, true], state);
      await carryOut(context, setting, { named, checkout: setting.checkouts.one });
      assert.deepEqual(operations(setting), ONCE, state);
      assert.equal(setting.git(setting.remote, "rev-parse", `${context.world.head}~1`), a, state);
      const after = (await setting.issueStatus()).user_requests;
      assert.deepEqual([after.length, after[0].state, after[0].result_event, after[0].for_current_version], [1, state, before[0].result_event, false], state);
    });
  }
});

test("83: a run that takes up an interrupted one after its edit goes on only when nothing else changed", async () => {
  // The first run ends right after it edited the Issue, or right after it
  // opened the Issue for what moved out.
  const interrupted = async (context, setting, named, where = "afterEdit") => {
    await assert.rejects(
      carryOut(context, setting, {
        named,
        checkout: setting.checkouts.one,
        [where]: async () => {
          throw new Error("the session ended");
        },
      }),
      /the session ended/,
    );
    assert.deepEqual(operations(setting), where === "afterEdit" ? EDIT_ONLY : NO_PUSH);
  };

  // Nothing else changed: the next run edits nothing a second time, opens
  // the Issue, and pushes the commit that the first run made.
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    await interrupted(context, setting, named);
    const local = setting.git(setting.checkouts.one, "rev-parse", "HEAD");
    setting.issue.comment("ありがとうございます。");
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), ONCE);
    assert.equal(context.world.head, local);
    assert.equal(setting.git(setting.remote, "rev-parse", `${local}~1`), a);
  });

  // A plan changed after the edit, before the next run: no Issue is opened,
  // and nothing is pushed.
  await lab(async (context) => {
    const setting = await world(context);
    const planned = setting.issue.comment(plan("元の方針"));
    const { a, named } = await agreedOnA(context, setting);
    await interrupted(context, setting, named);
    setting.rewrite(planned, plan("変えた方針"));
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), EDIT_ONLY);
    assert.equal(context.world.head, a);
  });

  // The author of a plan lost the permission to push meanwhile. No record
  // of GitHub shows that the plan is no longer in the version, so the next
  // run cannot tell, and does not go on.
  await lab(async (context) => {
    const setting = await world(context);
    setting.issue.comment(plan("元の方針"), { user: { login: "colleague", type: "User" } });
    const { a, named } = await agreedOnA(context, setting);
    await interrupted(context, setting, named);
    setting.issue.pushers.delete("colleague");
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), EDIT_ONLY);
    assert.equal(context.world.head, a);
  });

  // The first run ends after it opened the Issue for what moved out: the
  // next run finds that Issue, opens no second one, and pushes.
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    await interrupted(context, setting, named, "beforePush");
    const local = setting.git(setting.checkouts.one, "rev-parse", "HEAD");
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), ONCE);
    assert.deepEqual(setting.issue.created, [{ title: "見直しで移した条件", agreed: agreement(context), from: ISSUE }]);
    assert.equal(context.world.head, local);
    assert.equal(setting.git(setting.remote, "rev-parse", `${local}~1`), a);
  });
});

test("83: with the version the proposal named, a closed Issue or an open request to the user still stops the rework", async () => {
  const waiting = (setting, named) => setting.issue.comment(userRequest("waiting", { head_sha: named, workflow_id: "none" }));
  const stops = {
    closed: (setting) => (setting.issue.state = "closed"),
    user_request_waiting: waiting,
    user_request_declined: (setting, named) => {
      waiting(setting, named);
      setting.issue.comment(userRequest("declined", { head_sha: named, workflow_id: "none" }));
    },
  };
  for (const [reason, stop] of Object.entries(stops)) {
    await lab(async (context) => {
      const setting = await world(context);
      const { a, named } = await agreedOnA(context, setting);
      stop(setting, named);
      // None of them changes the version.
      const about = await setting.issueStatus();
      assert.equal(about.target.issue_version, named, reason);
      assert.deepEqual(reason === "closed" ? [about.target.state, about.state] : about.state_reasons, reason === "closed" ? ["closed", "closed"] : [reason], reason);
      await carryOut(context, setting, { named, checkout: setting.checkouts.one });
      assert.deepEqual(operations(setting), NONE, reason);
      assert.equal(context.world.head, a, reason);
    });
  }

  // Closed after this run edited the Issue: nothing after the edit is tried.
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, afterEdit: async () => (setting.issue.state = "closed") });
    assert.deepEqual(operations(setting), EDIT_ONLY);
    assert.equal(context.world.head, a);
  });

  // The same after the Issue for what moved out was opened: neither changes
  // the version or the head, so Git would take the push. None is tried.
  for (const [reason, stop] of Object.entries({ closed: stops.closed, user_request_waiting: stops.user_request_waiting })) {
    await lab(async (context) => {
      const setting = await world(context);
      const { a, named } = await agreedOnA(context, setting);
      let held;
      await carryOut(context, setting, {
        named,
        checkout: setting.checkouts.one,
        beforePush: async () => {
          held = await setting.issueVersion();
          stop(setting, held);
        },
      });
      assert.equal(await setting.issueVersion(), held, reason);
      assert.deepEqual(operations(setting), NO_PUSH, reason);
      assert.equal(context.world.head, a, reason);
    });
  }

  // A stop that is for a start from an Issue does not stop a rework: the
  // timeline cannot be read to the end, and the version is known.
  await lab(async (context) => {
    const setting = await world(context);
    const { named } = await agreedOnA(context, setting);
    setting.issue.endlessTimeline = true;
    const about = await setting.issueStatus();
    assert.deepEqual([about.state, about.state_reasons, about.target.issue_version], ["stopped", ["pull_requests_incomplete"], named]);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), ONCE);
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
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), NONE);
    assert.equal(context.world.head, a);
    // Read to the end again, it is the version the proposal named.
    setting.issue.endless = false;
    assert.equal(await setting.issueVersion(), named);
  });

  // No version as the proposal is written, also when `status` is run once
  // more: no change of the terms of the Issue is proposed, so there is no
  // agreement to carry out, and nothing is written.
  await lab(async (context) => {
    const setting = await world(context);
    setting.issue.endless = true;
    const a = context.world.head;
    const first = await reviewNow(context, setting, asksForChanges("F1=open"));
    assert.equal(first.result, "posted", first.reason);
    assert.equal(await propose(context, setting, a), null);
    assert.ok(!context.world.comments.some((comment) => comment.body.includes("## 見直しの案")));
    assert.equal(agreement(context), null);
    assert.deepEqual(operations(setting), NONE);
    assert.equal(context.world.head, a);
  });

  // No version at the first try, and one at the second: the proposal names
  // it, and the rework is carried out.
  await lab(async (context) => {
    const setting = await world(context);
    const read = setting.issueVersion;
    let reads = 0;
    setting.issueVersion = async () => {
      reads += 1;
      setting.issue.endless = reads === 1;
      try {
        return await read();
      } finally {
        setting.issue.endless = false;
      }
    };
    const { named } = await agreedOnA(context, setting);
    assert.equal(reads, 2);
    assert.match(named, /^sha256:[0-9a-f]{64}$/);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), ONCE);
  });

  // It cannot be read right before the edit, or right before the Issue for
  // what moved out is opened.
  await lab(async (context) => {
    const setting = await world(context);
    const { named } = await agreedOnA(context, setting);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, meanwhile: async () => (setting.issue.endless = true) });
    assert.deepEqual(operations(setting), NONE);
  });
  await lab(async (context) => {
    const setting = await world(context);
    const { named } = await agreedOnA(context, setting);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, afterEdit: async () => (setting.issue.endless = true) });
    assert.deepEqual(operations(setting), EDIT_ONLY);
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
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), NONE);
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
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), NONE);
  });
});
