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
import { finalReport, marker, revisionRequest, userRequest, userResult } from "./fixtures.mjs";
import { clean, linked } from "./linked-lab.mjs";
import { lab, WORKFLOW } from "./review-lab.mjs";

const ISSUE_TEXT = "## 受け入れ条件\n\n- [ ] 元の条件\n";
const ISSUE = 45;
// How the commit message of a rework starts; the review that agreed follows.
const REWORK = "rework agreed in";
// The term that the rework moves out of the Issue, in its original words.
const MOVED = "- [ ] 元の条件";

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
      // People whose permission to push can be given and taken away. GitHub
      // keeps no record of that on the Issue.
      const who = /^repos\/example\/project\/collaborators\/(colleague|newcomer)\/permission$/.exec(path);
      if (who) {
        const push = issue.pushers.has(who[1]);
        return ok({ permission: push ? "write" : "read", user: { permissions: { push } } });
      }
    }
    return gh(args, options);
  };
}

// A bare remote made from the repository of the lab, and two checkouts of its
// feature branch. The pull request's head is whatever the remote holds.
async function world(context, link) {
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

  // `changes` lists every change of the title, the body, a plan, or a
  // decision of the user, and who made it. A rework reads the edits of the
  // body from it, as from the edit history of the body on GitHub. A comment
  // without a record is not among them. `created` holds the Issues
  // that the rework opened, and `related` other Issues of the repository
  // that mention this one.
  const issue = Object.assign(link?.issue ?? {}, { number: ISSUE, state: "open", title: "見直しの対象", body: ISSUE_TEXT, comments: link?.comments ?? [], endless: false, endlessTimeline: false, pushers: new Set(["colleague"]), changes: [], created: [], related: [] });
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
    const now = link ? await link.read(ISSUE) : await readStatus(gh, { target: { number: ISSUE }, repository: null });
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
    // The Issue for what moved out gives the terms that moved, the Issue
    // they moved out of, and the review that agreed. It is opened after that
    // review.
    // Takes the record of the rework out of the Issue again: an edit too.
    // It takes out what the edit added, and nothing else.
    undo(added) {
      tried.edit += 1;
      issue.body = issue.body.replace(added, "");
      issue.changes.push({ what: "body", by: "undo" });
    },
    create(title, agreed) {
      tried.create += 1;
      issue.created.push({ title, agreed, from: ISSUE, terms: MOVED, afterAgreement: true });
    },
    push(where) {
      tried.push += 1;
      return push(where);
    },
  };
  // What the user explicitly chose in the conversation, independently of
  // what the reviewer says. Both permissions apply to this move only.
  const userDecision = { issue: ISSUE, move: MOVED, edit: true, create: true };
  return { remote, checkouts, issue, elsewhere, rewrite, issueStatus, issueVersion, git, commit, push, isAncestor, holds, tried, rework, proposedAt: 0, userDecision };
}

// Use the same Issue for both the rework and the formal link in the PR.
// The request and each new read use the helper's real basis and local logs.
async function linkedRework(run) {
  await lab(async (context) => {
    const link = await linked(context);
    const setting = await world(context, link);
    await run({ ...context, status: link.read, request: link.request, run: link.run }, setting);
  });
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

// A comment by someone else than the maintainer.
const by = (login) => ({ user: { login, type: "User" } });
// A permission to push that changes after the proposal, and what it makes
// count or no longer count: `before` is on the Issue when the proposal is
// written, and `change` comes later.
const DRIFTS = {
  "the author of a plan can no longer push": {
    before: (setting) => setting.issue.comment(plan("元の方針"), by("colleague")),
    change: (setting) => setting.issue.pushers.delete("colleague"),
  },
  "the author of a plan that did not count can push now": {
    before: (setting) => setting.issue.comment(plan("権限のない人の方針"), by("newcomer")),
    change: (setting) => setting.issue.pushers.add("newcomer"),
  },
  "the author of a decision of the user can no longer push": {
    before: async (setting) => {
      const asked = await setting.issueVersion();
      setting.issue.comment(userRequest("waiting", { head_sha: asked, workflow_id: "none" }), by("colleague"));
      setting.issue.comment(userResult("decision", { head_sha: asked, workflow_id: "none" }), by("colleague"));
    },
    change: (setting) => setting.issue.pushers.delete("colleague"),
  },
};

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
// version that one `status` of it gives as the proposal is written: the
// version, and the version without the body. When `status` gives none, it is
// run once more; when there is still none, no change of the terms of that
// Issue is proposed.
async function propose(context, setting, head) {
  let { target } = await setting.issueStatus();
  if (target.issue_version === null) {
    ({ target } = await setting.issueStatus());
  }
  if (target.issue_version === null) {
    return null;
  }
  setting.proposedAt = setting.issue.changes.length;
  setting.proposed = { version: target.issue_version, withoutBody: target.issue_version_without_body };
  const proposal = marker("followup", { workflow_id: WORKFLOW, origin_event_id: "none", status: "not_applied", reviewed_head_sha: head, result_head_sha: head, finding_statuses: "F1=not_applied" });
  context.world.comment(`## 見直しの案\n\n直す Issue: #${ISSUE}（${target.issue_version}、本文を除いた版 ${target.issue_version_without_body}）\n\n${proposal}\n`);
  return target.issue_version;
}

// The newest review that the helper posted and that agrees to the proposal.
function agreement(context) {
  const found = context.world.comments.findLast((comment) => postedRequestId(comment.body) !== null && /^### 見直しの案への答え\n\n合意/m.test(comment.body));
  return found ? `issue_comment:${found.id}` : null;
}

const nothing = async () => {};

// The record distinguishes the user's decision from the reviewer's agreement.
const recordOf = (agreed) => `\n## 見直しの記録\n\nユーザーの決定: 「${MOVED}」を別の Issue に移す。#${ISSUE} の編集と新しい Issue の作成を許可する。\n合意したレビュー: ${agreed}\n`;

// Nothing but the edit of the rework changed the Issue since the proposal
// that was agreed: the title, the plans, and the decisions of the user that
// count are the ones it named, and the edit history of the body shows that
// one edit only.
function ownEditOnly(setting, agreed, status) {
  const edits = setting.issue.changes.slice(setting.proposedAt).filter((change) => change.what === "body");
  const restIsNamed = status.target.issue_version_without_body !== null && status.target.issue_version_without_body === setting.proposed.withoutBody;
  return restIsNamed && edits.length === 1 && edits[0].by === agreed;
}

function issueHolds(about, version, asks) {
  const same = about.target.issue_version !== null && about.target.issue_version === version;
  const goesOn = about.target.state === "open" && !about.state_reasons.some((reason) => ["user_request_waiting", "user_request_declined"].includes(reason));
  const asked = asks.some((id) => about.events.find((event) => event.id === `issue_comment:${id}`)?.trusted === true);
  return same && goesOn && !asked;
}

// A linked Issue edit invalidates the verdict. Only the exact earlier post
// can still show agreement, and only for the proposal's two original versions.
function verifiedForRework(side, event, proposed, editedLink) {
  if (!editedLink) return side.unverified_answers.length === 0;
  const proof = side.rework_basis;
  return side.unverified_answers.length === 1 && side.unverified_answers[0] === event &&
    proof?.event === event && proof.issue === ISSUE && proof.issue_version === proposed.version &&
    proof.issue_version_without_body === proposed.withoutBody;
}

// Rework, step 3, of the `dev-cycle` Skill. The user must have chosen this
// move and allowed both writes. The agreement holds only while the
// review that gave it is the newest one, with no later answer that cannot be
// placed, and about the current head and the merge base there is now, which
// has to be known, and while nothing stops the flow. About the Issue, three
// things are checked, each on its own:
//
// - whether it is the same: `status` gives the version to hold to, and a
//   version that cannot be read is not that version;
// - whether work on it may go on: it is open, and no required request to the
//   user waits on it or was turned down, which the version need not show;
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
// when nothing but that edit changed it: `status` is run right after the
// edit, the version without the body has to be the one the proposal named,
// and the body, read after that `status`, has to be exactly what was
// written, with that one edit only in its edit history since the proposal.
// A run that finds the edit of an interrupted one edits nothing a second
// time, and checks the same but for the words of the body. It opens
// no second Issue either: the one for what moved out gives the terms that
// moved, the Issue they moved out of, and the review that agreed, and an
// Issue that only mentions the two is not it.
//
// What happens elsewhere: `meanwhile` before the check for the edit, `atEdit`
// between that check and the edit, `withEdit` between the edit and the
// `status` after it, `afterEdit` before the check for the new Issue,
// `beforePush` before the check for the push, and `atPush` between that
// check and the push.
async function carryOut(context, setting, { named, checkout, asks = [], meanwhile = nothing, atEdit = nothing, withEdit = nothing, afterEdit = nothing, beforePush = nothing, atPush = nothing }) {
  const { issue, rework } = setting;
  const agreed = agreement(context);
  let version = named;
  const stillHolds = async () => {
    const now = await context.status();
    const about = await setting.issueStatus();
    const user = setting.userDecision;
    if (user?.issue !== issue.number || user.move !== MOVED || user.edit !== true || user.create !== true) {
      return false;
    }
    if (["user", "none"].includes(now.next) || !agreed || !issueHolds(about, version, asks)) return false;
    const editedLink = version !== named && now.target.issue_links.some(({ issue }) => issue === ISSUE);
    const { review, consistency, target } = now;
    if (!review.for_current_head || !target.merge_base_sha || review.merge_base_sha !== target.merge_base_sha) return false;
    if (!verifiedForRework(review, review.latest.event, setting.proposed, editedLink)) return false;
    if (review.latest.event === agreed) return true;
    const check = consistency.record;
    if (check?.event !== agreed || !verifiedForRework(consistency, agreed, setting.proposed, editedLink)) return false;
    if (consistency.valid) return true;
    // An explicit agreement survives our own edit even if the reviewer also
    // approved by mistake. The approval itself cannot be used.
    return editedLink && check.decision === "approved" && consistency.reason === "review_basis_unverified" &&
      check.head_sha === target.head_sha && target.base_sha !== null && check.base_sha === target.base_sha;
  };

  // See first what an interrupted run already did: its commit and the Issue
  // name the review that agreed.
  const edited = agreed !== null && issue.body.includes(recordOf(agreed));
  const changed = agreed !== null && setting.git(checkout, "log", "-1", "--format=%s") === `${REWORK} ${agreed}`;
  if (edited) {
    // `status` first, and then the edit history of the body.
    const after = await setting.issueStatus();
    if (!ownEditOnly(setting, agreed, after)) {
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
    const body = `${issue.body}${recordOf(agreed)}`;
    await atEdit();
    rework.edit(body, agreed);
    await withEdit();
    // `status` first, and then the body and its edit history.
    const after = await setting.issueStatus();
    if (!ownEditOnly(setting, agreed, after) || issue.body !== body) {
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
  // An interrupted run may have opened the Issue for what moved out: one
  // opened after the review that agreed, that names it and this Issue, and
  // takes over the terms that moved. One that only mentions the two is not it.
  if (![...issue.related, ...issue.created].some((opened) => opened.agreed === agreed && opened.from === ISSUE && opened.terms === MOVED && opened.afterAgreement)) {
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

// Rework, step 4, of the `dev-cycle` Skill. A proposal that names an Issue
// already edited for an earlier agreement was refused. To restore the term,
// the user must choose to restore it and allow that edit. Right before it,
// the three things are checked against the version that the refused proposal
// named. A version that cannot be read is read once more. That proposal
// named the Issue as it was then, with whatever changed it before: so the
// edit is undone only when nothing but that edit changed the Issue since the
// proposal that was agreed, which is told as after the edit.
async function undo(context, setting, { refused, asks = [], user }) {
  if (user?.issue !== setting.issue.number || user.restore !== MOVED || user.edit !== true) {
    return;
  }
  const agreed = agreement(context);
  let about = await setting.issueStatus();
  if (about.target.issue_version === null) {
    about = await setting.issueStatus();
  }
  if (issueHolds(about, refused, asks) && ownEditOnly(setting, agreed, about)) {
    setting.rework.undo(recordOf(agreed));
  }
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

test("83: moving a criterion needs the user's decision and both permissions for that move, even with a current agreement", async () => {
  await lab(async (context) => {
    const setting = await world(context);
    const { a, named } = await agreedOnA(context, setting);
    const checkout = setting.checkouts.one;
    const allowed = setting.userDecision;
    const cases = {
      "reviewer agreement alone": null,
      "move chosen without either permission": { issue: ISSUE, move: MOVED },
      "permission to write without choosing the move": { issue: ISSUE, edit: true, create: true },
      "another Issue": { ...allowed, issue: ISSUE + 1 },
      "another criterion": { ...allowed, move: "- [ ] 別の条件" },
      "no permission to edit": { ...allowed, edit: false },
      "no permission to open an Issue": { ...allowed, create: false },
    };
    for (const [what, decision] of Object.entries(cases)) {
      setting.userDecision = decision;
      await carryOut(context, setting, { named, checkout });
      assert.deepEqual(operations(setting), NONE, what);
      assert.equal(setting.git(checkout, "rev-parse", "HEAD"), a, what);
    }
    setting.userDecision = allowed;
    await carryOut(context, setting, { named, checkout });
    assert.deepEqual(operations(setting), ONCE);
    assert.ok(setting.issue.body.includes(`ユーザーの決定: 「${MOVED}」`));
  });
});

test("83: with the head still A, or with the agreement given again on B, the rework is carried out, once", async () => {
  await linkedRework(async (context, setting) => {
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

  // Other Issues that mention this one and the review that agreed are not
  // the Issue for what moved out: a parent Epic that notes what happened,
  // and an older Issue with the same term that was opened before the review.
  // The Issue for what moved out is opened all the same, once.
  await lab(async (context) => {
    const setting = await world(context);
    const { named } = await agreedOnA(context, setting);
    setting.issue.related.push({ title: "親 Epic", agreed: agreement(context), from: ISSUE, terms: null, afterAgreement: true });
    setting.issue.related.push({ title: "前からある Issue", agreed: agreement(context), from: ISSUE, terms: MOVED, afterAgreement: false });
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), ONCE);
    assert.deepEqual(setting.issue.created, [{ title: "見直しで移した条件", agreed: agreement(context), from: ISSUE, terms: MOVED, afterAgreement: true }]);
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

async function agreedConsistencyFix(decision) {
  await linkedRework(async (context, setting) => {
    await context.answers();
    const code = await context.run(await context.request());
    assert.equal(code.result, "posted");
    clean(context.world);
    const check = async () => context.run(await context.request("consistency"), "consistency");
    await context.answers("changes_requested", { finding_statuses: "F1=open" }, "consistency-review");
    assert.equal((await check()).result, "posted");
    const named = await propose(context, setting, context.world.head);
    if (decision === "approved") await context.answers("approved", { finding_statuses: "F1=resolved" }, "consistency-review");
    const { answer } = await context.state();
    await context.setState({ answer: answer.replace("本文です。", "### 見直しの案への答え\n\n合意。案のとおりに進めてください。") });
    const agreed = await check();
    assert.equal(agreed.result, "posted", agreed.reason);
    assert.equal(agreement(context), agreed.comment.id);
    const options = { named, checkout: setting.checkouts.one };
    const afterEdit = async () => {
      const now = await context.status();
      assert.equal(now.review.rework_basis.event, code.comment.id);
      assert.equal(now.consistency.rework_basis.event, agreed.comment.id);
      assert.equal(now.request.consistency, null);
      assert.equal(now.ready_if_consistency_is_skipped, false);
      if (decision === "changes_requested") assert.equal(now.consistency.valid, true);
      if (decision === "approved") {
        assert.equal(now.consistency.valid, false);
        assert.equal(now.consistency.reason, "review_basis_unverified");
        assert.equal(now.next, "review");
        throw new Error("the session ended");
      }
    };
    if (decision === "approved") {
      await assert.rejects(carryOut(context, setting, { ...options, afterEdit }), /the session ended/);
      assert.deepEqual(operations(setting), EDIT_ONLY);

      // A different tip of the base branch stops this check even when the
      // head and the merge base the code reviewer saw have not moved.
      const base = context.world.base;
      context.world.base = setting.git(setting.remote, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "advance base");
      const moved = await context.status();
      assert.equal(moved.target.merge_base_sha, base);
      assert.equal(moved.consistency.rework_basis, null);
      await carryOut(context, setting, options);
      assert.deepEqual(operations(setting), EDIT_ONLY);

      context.world.base = base;
      await carryOut(context, setting, options);
    } else {
      await carryOut(context, setting, { ...options, afterEdit });
    }
    assert.deepEqual(operations(setting), ONCE);
    assert.equal((await context.status()).next, "review");
  });
}

test("83: a linked Issue edit can finish the agreed consistency fix but cannot keep the code approval", () => agreedConsistencyFix("changes_requested"));
test("83: an agreement marked approved in a consistency check resumes only the rework", () => agreedConsistencyFix("approved"));

test("a direct change resumes only for the Issue and both versions shown to the user, even at the same PR head", async () => {
  for (const [source, change] of [["request", "body"], ["final", "plan"], ["request", null], ["final", null]]) {
    await lab(async (context) => {
      const setting = await world(context);
      const planned = setting.issue.comment(plan("元の方針"));
      const head_sha = context.world.head;
      const { number, issue_version, issue_version_without_body } = (await setting.issueStatus()).target;
      const shown = `- 対象 Issue の版: #${number}（${issue_version}、${issue_version_without_body}）`;
      const decision = `「${MOVED}」を任意にし、Issue の編集を許可する。`;
      if (source === "request") {
        context.world.comment(`${shown}\n\n${userRequest("waiting", { head_sha })}`);
        context.world.comment(`${userResult("criteria_change", { head_sha })}\n\n${decision}`);
      } else {
        const material = context.world.comment(`${finalReport({ head_sha, base_sha: context.world.base })}\n\n${shown}`);
        const copy = material.body.split("\n").find((line) => line.startsWith("- 対象 Issue の版:"));
        context.world.comment(`${decision}\n${copy}\n\n${revisionRequest({ head_sha })}`);
      }
      if (change === "body") {
        setting.elsewhere("body", () => (setting.issue.body += "- [ ] 足した条件\n"));
      } else if (change === "plan") {
        setting.rewrite(planned, plan("変えた方針"));
      }

      // The next session has the original request or the copy in the revision
      // request. Follow the Skill only up to the first write, without a proposal.
      const now = await context.status();
      assert.equal(now.target.head_sha, head_sha);
      const event = source === "request" ? now.user_requests[0].request_event : now.final_reports.basis.revision_event;
      const saved = context.world.comments.find((comment) => `issue_comment:${comment.id}` === event).body;
      const edit = async (text) => {
        const [, issue, version, withoutBody] = /^- 対象 Issue の版: #(\d+)（([^、]+)、([^）]+)）$/m.exec(text) ?? [];
        const about = await setting.issueStatus();
        if (Number(issue) === about.target.number && withoutBody === about.target.issue_version_without_body && issueHolds(about, version, [])) {
          setting.rework.edit(`${setting.issue.body}\n## 見直しの記録\n\nユーザーの決定: ${decision}\n`, event);
        }
      };
      if (!change) {
        for (const [part, replacement] of [[shown, ""], [`#${number}`, `#${number + 1}`], [issue_version, ""], [issue_version_without_body, ""], [issue_version_without_body, issue_version]]) {
          await edit(saved.replace(part, replacement));
          assert.deepEqual(operations(setting), NONE, part);
        }
      }
      await edit(saved);
      assert.deepEqual(operations(setting), change ? NONE : EDIT_ONLY, `${source}: ${change}`);
    });
  }
});

test("83: an Issue whose body changed since the version the proposal named is not edited", async () => {
  await linkedRework(async (context, setting) => {
    const { a, named } = await agreedOnA(context, setting);
    setting.elsewhere("body", () => (setting.issue.body = `${ISSUE_TEXT}- [ ] 足した条件\n`));
    assert.notEqual(await setting.issueVersion(), named);
    assert.equal((await context.status()).review.rework_basis.event, agreement(context));
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), NONE);
    // Even a perfect copy of the expected record proves nothing about who
    // made the edit. The edit history must back it up too.
    setting.elsewhere("body", () => (setting.issue.body = ISSUE_TEXT + recordOf(agreement(context))));
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(setting.tried, NONE.tried);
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
        setting.issue.comment(userResult("decision", { head_sha: named, workflow_id: "none" }));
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

  // Changed between the check before the edit and the edit: the edit is
  // made, and the version without the body is no longer the one named. A
  // body that someone else edited then is under the edit of the rework, and
  // only the edit history shows it.
  const between = {
    "the title": (setting) => setting.elsewhere("title", () => (setting.issue.title = "別の題名")),
    "the body": (setting) => setting.elsewhere("body", () => (setting.issue.body += "\n- [ ] 別の人が足した条件\n")),
  };
  for (const [what, change] of Object.entries(between)) {
    await lab(async (context) => {
      const setting = await world(context);
      const { a, named } = await agreedOnA(context, setting);
      await carryOut(context, setting, { named, checkout: setting.checkouts.one, atEdit: async () => change(setting) });
      assert.deepEqual(operations(setting), EDIT_ONLY, what);
      assert.equal(context.world.head, a, what);
    });
  }

  // A permission to push that changes: a plan or a decision counts, or no
  // longer counts, with its comment, the title, and the body as they were.
  // No record of GitHub shows it; the version without the body does.
  for (const [what, drift] of Object.entries(DRIFTS)) {
    await lab(async (context) => {
      const setting = await world(context);
      await drift.before(setting);
      const { a, named } = await agreedOnA(context, setting);
      const comments = JSON.stringify(setting.issue.comments);
      await carryOut(context, setting, { named, checkout: setting.checkouts.one, withEdit: async () => drift.change(setting) });
      assert.equal(JSON.stringify(setting.issue.comments), comments, what);
      assert.notEqual((await setting.issueStatus()).target.issue_version_without_body, setting.proposed.withoutBody, what);
      assert.deepEqual(operations(setting), EDIT_ONLY, what);
      assert.equal(context.world.head, a, what);
    });
  }
});

test("83: a decision of the user taken before the proposal does not stop the rework at its own edit", async () => {
  // The request was answered, or its requirement changed, for the version
  // there was then. The edit of the body alone makes `for_current_version`
  // false; the decision itself is the same, and the rework ends once.
  for (const state of ["answered", "withdrawn"]) {
    await linkedRework(async (context, setting) => {
      const asked = await setting.issueVersion();
      setting.issue.comment(userRequest("waiting", { head_sha: asked, workflow_id: "none" }));
      setting.issue.comment(userResult("decision", { state, head_sha: asked, workflow_id: "none" }));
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
  await linkedRework(async (context, setting) => {
    const { a, named } = await agreedOnA(context, setting);
    await interrupted(context, setting, named);
    const local = setting.git(setting.checkouts.one, "rev-parse", "HEAD");
    // A different home sees the identical agreement and edit but lacks the
    // record that the helper verified the post. It cannot finish the work.
    const other = { ...context, status: () => context.status(7, join(context.directory, "other-home")) };
    assert.equal((await other.status()).review.rework_basis, null);
    await carryOut(other, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), EDIT_ONLY);


    // The edit and the review alone do not give a new session permission.
    const allowed = setting.userDecision;
    setting.userDecision = null;
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), EDIT_ONLY);
    setting.userDecision = allowed;
    setting.issue.comment("ありがとうございます。");
    const resumed = await context.status();
    assert.equal(resumed.request.discussion_changed, true);
    assert.deepEqual(resumed.review.unverified_answers, [agreement(context)]);
    assert.deepEqual(resumed.review.rework_basis, { event: agreement(context), issue: ISSUE, issue_version: named, issue_version_without_body: setting.proposed.withoutBody });
    assert.equal(resumed.request.consistency, null);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), ONCE);
    assert.equal(context.world.head, local);
    assert.equal(setting.git(setting.remote, "rev-parse", `${local}~1`), a);
  });

  // A plan changed after the edit, before the next run: no Issue is opened,
  // and nothing is pushed.
  await linkedRework(async (context, setting) => {
    const planned = setting.issue.comment(plan("元の方針"));
    const { a, named } = await agreedOnA(context, setting);
    await interrupted(context, setting, named);
    setting.rewrite(planned, plan("変えた方針"));
    assert.equal((await context.status()).review.rework_basis, null);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), EDIT_ONLY);
    assert.equal(context.world.head, a);
  });

  // A permission to push changed meanwhile. No record of GitHub shows that
  // a plan or a decision counts, or no longer counts; the version without
  // the body is not the one the proposal named, and the next run stops.
  for (const [what, drift] of Object.entries(DRIFTS)) {
    await lab(async (context) => {
      const setting = await world(context);
      await drift.before(setting);
      const { a, named } = await agreedOnA(context, setting);
      await interrupted(context, setting, named);
      drift.change(setting);
      await carryOut(context, setting, { named, checkout: setting.checkouts.one });
      assert.deepEqual(operations(setting), EDIT_ONLY, what);
      assert.equal(context.world.head, a, what);
    });
  }

  // The first run ends after it opened the Issue for what moved out: the
  // next run finds that Issue, opens no second one, and pushes.
  await linkedRework(async (context, setting) => {
    const { a, named } = await agreedOnA(context, setting);
    await interrupted(context, setting, named, "beforePush");
    const local = setting.git(setting.checkouts.one, "rev-parse", "HEAD");
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), ONCE);
    assert.deepEqual(setting.issue.created, [{ title: "見直しで移した条件", agreed: agreement(context), from: ISSUE, terms: MOVED, afterAgreement: true }]);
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
      setting.issue.comment(userResult("decision", { state: "declined", head_sha: named, workflow_id: "none" }));
    },
  };
  for (const [reason, stop] of Object.entries(stops)) {
    await lab(async (context) => {
      const setting = await world(context);
      const { a, named } = await agreedOnA(context, setting);
      stop(setting, named);
      // The version stays the same here.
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

test("83: an edit of the Issue for a proposal that is refused later is undone only while the Issue is as that proposal named it", async () => {
  // The Issue was edited for an agreement that stopped holding: B was pushed
  // before the new Issue was opened. The next proposal names the Issue as it
  // is, with the edit, and the reviewer refuses it.
  // `between` is what happens to the Issue before that proposal is written.
  const refusedLater = async (context, setting, between = nothing) => {
    const { named } = await agreedOnA(context, setting);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one, afterEdit: async () => pushB(setting) });
    assert.deepEqual(operations(setting), EDIT_ONLY);
    await between();
    const refused = await setting.issueVersion();
    assert.notEqual(refused, named);
    return refused;
  };
  // The edit was undone, by a second edit of the Issue, and nothing else.
  const UNDONE = { tried: count(2, 0, 0), left: { records: 0, issues: 0, commits: 0 } };
  const waiting = (setting, refused) => setting.issue.comment(userRequest("waiting", { head_sha: refused, workflow_id: "none" }));
  const restore = { issue: ISSUE, restore: MOVED, edit: true };

  // Refusal by the reviewer cannot undo the user's choice to move the term.
  await lab(async (context) => {
    const setting = await world(context);
    const refused = await refusedLater(context, setting);
    await undo(context, setting, { refused, user: setting.userDecision });
    await undo(context, setting, { refused, user: { ...restore, edit: false } });
    assert.deepEqual(operations(setting), EDIT_ONLY);
  });

  // What leaves the Issue as the refused proposal named it. The comments are
  // ones that, as the implementer reads them, ask for other terms.
  const undone = {
    "nothing happens": () => [],
    "a comment of thanks comes": (setting) => (setting.issue.comment("ありがとうございます。"), []),
    "someone who cannot push asks for other terms": (setting) => [setting.issue.comment("条件を足します。", by("outsider")).id],
  };
  for (const [what, happens] of Object.entries(undone)) {
    await lab(async (context) => {
      const setting = await world(context);
      const refused = await refusedLater(context, setting);
      const asks = happens(setting, refused);
      assert.equal(await setting.issueVersion(), refused, what);
      await undo(context, setting, { refused, asks, user: restore });
      assert.deepEqual(operations(setting), UNDONE, what);
      assert.equal(setting.issue.body, ISSUE_TEXT, what);
    });
  }

  // What makes the undo a write that must not happen. The Issue keeps the
  // edit, and nothing is tried.
  const kept = {
    "the Issue is closed": (setting) => ((setting.issue.state = "closed"), []),
    "a required request to the user waits": (setting, refused) => (waiting(setting, refused), []),
    "a required request to the user was turned down": (setting, refused) => {
      waiting(setting, refused);
      setting.issue.comment(userResult("decision", { state: "declined", head_sha: refused, workflow_id: "none" }));
      return [];
    },
    "the title changed": (setting) => (setting.elsewhere("title", () => (setting.issue.title = "別の題名")), []),
    "someone who can push asks for other terms": (setting) => [setting.issue.comment("条件を足します。").id],
    "the version cannot be read": (setting) => ((setting.issue.endless = true), []),
  };
  for (const [what, happens] of Object.entries(kept)) {
    await lab(async (context) => {
      const setting = await world(context);
      const refused = await refusedLater(context, setting);
      const asks = happens(setting, refused);
      await undo(context, setting, { refused, asks, user: restore });
      assert.deepEqual(operations(setting), EDIT_ONLY, what);
    });
  }

  // Someone else changed the Issue after the edit and before the proposal
  // that was refused, which so names a version with their change. The
  // version is the one named, and the Issue is still not as the edit left
  // it: nothing is undone, and their change stays.
  const others = {
    "a term added to the body": (setting) => setting.elsewhere("body", () => (setting.issue.body += "- [ ] 別の人が足した条件\n")),
    "a plan added": (setting) => setting.elsewhere("plan", () => setting.issue.comment(plan("別の方針"))),
  };
  for (const [what, change] of Object.entries(others)) {
    await lab(async (context) => {
      const setting = await world(context);
      const refused = await refusedLater(context, setting, async () => change(setting));
      const before = JSON.stringify([setting.issue.body, setting.issue.comments]);
      assert.equal(await setting.issueVersion(), refused, what);
      await undo(context, setting, { refused, user: restore });
      assert.deepEqual(operations(setting), EDIT_ONLY, what);
      assert.equal(JSON.stringify([setting.issue.body, setting.issue.comments]), before, what);
    });
  }

  // No version at the first try, and the same one as named at the second:
  // the edit is undone.
  await lab(async (context) => {
    const setting = await world(context);
    const refused = await refusedLater(context, setting);
    const read = setting.issueStatus;
    let reads = 0;
    setting.issueStatus = async () => {
      reads += 1;
      setting.issue.endless = reads === 1;
      try {
        return await read();
      } finally {
        setting.issue.endless = false;
      }
    };
    await undo(context, setting, { refused, user: restore });
    assert.equal(reads, 2);
    assert.deepEqual(operations(setting), UNDONE);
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
    const read = setting.issueStatus;
    let reads = 0;
    setting.issueStatus = async () => {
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
    const later = context.world.comment(`${asksForChanges("F1=open")(a)}\nReviewer: Codex (model-x.1)\n\n${requestIdLine("0".repeat(32))}\n`);
    const now = await context.status();
    // The agreement is still the latest review that is used.
    assert.deepEqual([now.review.latest.event, now.review.for_current_head], [agreement(context), true]);
    // The proposal reply now binds the review basis even without a linked
    // Issue. Hold the unplaced post and the agreement it could displace.
    assert.deepEqual(now.review.unverified_answers, [`issue_comment:${later.id}`, agreement(context)]);
    await carryOut(context, setting, { named, checkout: setting.checkouts.one });
    assert.deepEqual(operations(setting), NONE);
  });
});
