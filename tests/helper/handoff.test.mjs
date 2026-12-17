import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appendFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { askPullRequestChat, askProjectChat, deletePullRequestChat, whyNoProjectChat } from "../../skills/dev-cycle/scripts/lib/chats.mjs";
import { keepIndependent } from "../../skills/dev-cycle/scripts/lib/independence.mjs";
import { readPullRequestChat, removeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { handoffState } from "../../skills/dev-cycle/scripts/lib/review.mjs";
import { readIssue } from "../../skills/dev-cycle/scripts/lib/read.mjs";
import { marker, userRequest } from "./fixtures.mjs";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { lab, PROJECT_CHAT, REPOSITORY, WORKFLOW } from "./review-lab.mjs";

const implementer = "aaaaaaaa-aaaa-4bbb-8ccc-dddddddddddd";
const options = ({ home, source, tmpRoot }) => ({ repository: REPOSITORY, number: 7, home, source, tmpRoot, cwd: tmpRoot, implementer, request: "check", search: "disabled" });

test("Codex handoff keeps an unknown project registration and refuses even a code review", () =>
  lab(async (c) => {
    const opts = options(c);
    for (const id of [PROJECT_CHAT, implementer]) {
      assert.equal((await whyNoProjectChat({ ...opts, implementer: id })).reason, "independence_unverified");
      assert.equal((await askProjectChat({ ...opts, implementer: id, create: true })).reason, "independence_unverified");
    }
    const result = await c.run(await c.request(), "code", { implementer });
    assert.equal(result.reason, "independence_unverified");
    assert.equal(c.world.comments.length, 0);
    assert.equal((await c.calls()).filter((call) => call.args.includes("exec")).length, 0);
  }));

test("guarded review posts only once and refuses a chat that changed between runs", () =>
  lab(async (c) => {
    const opts = options(c);
    await removeProjectChat(REPOSITORY, opts);
    await c.answers();
    const file = await c.request();
    const first = await c.run(file, "code", { implementer });
    assert.equal(first.result, "posted", JSON.stringify(first));
    assert.equal((await c.run(file, "code", { implementer })).result, "duplicate");
    const id = (await readPullRequestChat(REPOSITORY, 7, opts)).entry.chat_id;
    assert.equal((await askPullRequestChat({ ...opts, implementer: id })).reason, "independence_unverified");
    assert.equal((await deletePullRequestChat({ ...opts, implementer: id })).reason, "independence_unverified");
    const resumed = await askPullRequestChat(opts);
    assert.equal(resumed.result, "ok", JSON.stringify(resumed));
    assert.equal(resumed.mode, "resumed");
    const folder = join(c.codexHome, "sessions");
    const record = (await readdir(folder, { recursive: true })).find((file) => file.endsWith(id + ".jsonl"));
    await appendFile(join(folder, record), '{"type":"event_msg","payload":{"message":"implementation"}}\n');
    assert.equal((await askPullRequestChat(opts)).reason, "independence_unverified");
    assert.equal((await deletePullRequestChat(opts)).reason, "independence_unverified");
    assert.ok(!(await c.calls()).some((call) => call.args.includes("delete")));
  }));

test("an unverified temporary chat is replaced with a full independent review, never deleted", () =>
  lab(async (c) => {
    const opts = options(c);
    await removeProjectChat(REPOSITORY, opts);
    await c.answers();
    await askPullRequestChat({ ...opts, implementer: undefined });
    const old = (await readPullRequestChat(REPOSITORY, 7, opts)).entry.chat_id;
    const result = await c.run(await c.request(), "code", { implementer: old });
    assert.equal(result.result, "posted", JSON.stringify(result));
    assert.equal(result.chat, "replaced");
    assert.equal(result.diff.required, "full");
    const entry = (await readPullRequestChat(REPOSITORY, 7, opts)).entry;
    assert.notEqual(entry.chat_id, old);
    assert.equal(entry.earlier_chat_may_remain, true);
    assert.equal((await deletePullRequestChat(opts)).result, "deleted");
  }));

test("guarded project chats are reusable only for this project and outside the implementing chat", () =>
  lab(async (c) => {
    const opts = options(c);
    await removeProjectChat(REPOSITORY, opts);
    await c.answers();
    const first = await askProjectChat({ ...opts, create: true });
    assert.equal(first.registered, true, JSON.stringify(first));
    assert.equal(await whyNoProjectChat(opts), null);
    assert.equal((await askProjectChat(opts)).result, "ok");
  }));

test("reject inherited conversation metadata and extra turns on new and resumed runs", () => lab(async ({ home }) => {
  const guard = { home, implementer, scope: REPOSITORY };
  const id = PROJECT_CHAT;
  for (const turns of [[], [{ id: "prior" }]]) {
    const before = { turns, raw: "prior" };
    const after = { turns: [...turns, { id: "current" }], raw: "prior+current" };
    const candidate = (meta) => ({ ...after, meta: { id, source: "exec", ...meta } });
    // A valid record must be writable in the same environment as the rejection cases.
    assert.equal(await keepIndependent(guard, id, before, candidate({})), true);
    for (const meta of [{ source: undefined }, { source: "cli" }, { forked_from_id: "indirect" }, { attachedToThreadId: "side" }, { attached_to_thread_id: "side" }, { parent_thread_id: "parent" }, { source: { subagent: {} } }]) {
      assert.equal(await keepIndependent(guard, id, before, candidate(meta)), false);
    }
    assert.equal(await keepIndependent(guard, id, before, { ...candidate({}), turns: [...after.turns, { id: "another" }] }), false);
  }
}));

test("linked Issue waits and refusals take precedence over PR followup, and changed terms invalidate the read", async () => {
  const pr = { next: "followup", target: { issue_links: [{ issue: 81, scope: "partial" }] }, user_requests: [], events: [], diagnostics: [] };
  const issue = { events: [], diagnostics: [], target: { issue_version: "v1", state: "open" }, user_requests: [] };
  for (const state of ["waiting", "declined"]) {
    assert.equal(await handoffState(pr, async () => ({ ...issue, next: "user", user_requests: [{ state, blocking: true }] })), null);
  }
  assert.equal(await handoffState(pr, async () => undefined), null);
  const bad = { records: ["user-request"], used: false, trusted: false };
  assert.notEqual(await handoffState(pr, async () => ({ ...issue, events: [bad] })), null);
  assert.equal(await handoffState(pr, async () => ({ ...issue, events: [{ ...bad, trusted: true }] })), null);
  const first = await handoffState(pr, async () => issue);
  assert.notEqual(first, null);
  issue.target.issue_version = "v2";
  assert.notEqual(await handoffState(pr, async () => issue), first);
});

// Exercise the normal GitHub reader with a change on each side of the link.
test("an Issue-only wait blocks launch, and a new decision or push during the final reads prevents publication", () =>
  lab(async (c) => {
    await removeProjectChat(REPOSITORY, options(c));
    await c.answers();
    const file = await c.request();
    const link = marker("issue-link", { issue: 81, scope: "partial" });
    let wait = false;
    let push = false;
    const through = async (args, options) => {
      const path = args.at(-1).split("?")[0];
      const ok = (response) => ({ code: 0, stdout: JSON.stringify(response), stderr: "" });
      if (push && path.endsWith("/issues/81")) c.world.head = c.origin.previous;
      if (path.endsWith("/issues/81")) return ok({ state: "open", title: "Implement", body: "Agreed scope" });
      if (path.endsWith("/issues/81/comments")) return ok(wait ? [pending] : []);
      if (path.endsWith("/issues/81/timeline")) return ok([]);
      const response = await c.gh(args, options);
      if (path.endsWith("/pulls/7")) return ok({ ...JSON.parse(response.stdout), body: link });
      return response;
    };
    const issue = await readIssue(through, { owner: "example", repo: "project", number: 81 });
    const pending = c.world.comment(userRequest("waiting", { workflow_id: "none" }));
    c.world.comments.pop();
    wait = true;
    // A trusted request with a PR SHA instead of an Issue version must
    // not disappear silently. Then repeat with the right version.
    assert.equal((await c.run(file, "code", { implementer, through })).reason, "handoff_blocked");
    pending.body = userRequest("waiting", { workflow_id: "none", head_sha: issue.status.target.issue_version, required: "unknown" });
    assert.equal((await c.run(file, "code", { implementer, through })).reason, "handoff_blocked");
    pending.body = userRequest("waiting", { workflow_id: "none", head_sha: issue.status.target.issue_version });
    assert.equal((await readIssue(through, { owner: "example", repo: "project", number: 81 })).status.next, "user");
    const blocked = await c.run(file, "code", { implementer, through });
    assert.equal(blocked.reason, "handoff_blocked", JSON.stringify(blocked));
    assert.equal((await c.calls()).length, 0);
    wait = false;
    const changed = await c.run(file, "code", {
      implementer, through,
      run: async (command, args, options) => {
        const result = await runProcess(command, args, options);
        if (args.includes("exec")) wait = true;
        return result;
      },
    });
    assert.equal(changed.reason, "handoff_changed", JSON.stringify(changed));
    assert.equal(c.gh.posted.length, 0);

    // A new push can land during the final Issue read, after the model exits.
    wait = false;
    const moved = await c.run(file, "code", {
      implementer, through,
      run: async (command, args, options) => {
        const result = await runProcess(command, args, options);
        if (args.includes("exec")) push = true;
        return result;
      },
    });
    assert.equal(moved.reason, "head_changed", JSON.stringify(moved));
    assert.equal(moved.stage, "after_review");
    assert.equal(c.gh.posted.length, 0);
  }));

test("Codex can resume after a pushed fix and re-review the same workflow under the same limits", () =>
  lab(async (c) => {
    await removeProjectChat(REPOSITORY, options(c));
    c.world.head = c.origin.previous;
    await c.answers("changes_requested");
    const first = await c.run(await c.request(), "code", { implementer });
    assert.equal(first.result, "posted");
    c.world.head = c.origin.head;
    const reply = c.world.comment("修正しました。\n\nImplementer: Codex (model unknown)\n");
    const file = await c.request("code", { workflow_id: WORKFLOW, responds_to: "issue_comment:" + reply.id });
    await c.answers("approved", { finding_statuses: "F1=resolved" });
    const second = await c.run(file, "code", { implementer });
    assert.equal(second.result, "posted", JSON.stringify(second));
    assert.equal(second.chat, "resumed");
    assert.equal(second.decision, "approved");
    assert.equal((await c.status()).next, "cleanup");
    assert.equal((await c.run(file, "code", { implementer })).result, "duplicate");
    assert.equal(c.gh.posted.length, 2);
    for (const call of (await c.calls()).filter((item) => item.args.includes("exec"))) {
      assert.ok(call.args.some((arg) => arg.includes("network={enabled=false}")));
      assert.ok(!call.env.includes("CODEX_THREAD_ID") && !call.env.includes("GH_TOKEN"));
    }
  }));

test("an outside approval need not be used: the helper can obtain a fresh review of that same SHA", () =>
  lab(async (c) => {
    await removeProjectChat(REPOSITORY, options(c));
    const outside = marker("review", { workflow_id: "22222222-2222-4222-8222-222222222222", origin_event_id: "none", decision: "approved", head_sha: c.world.head, finding_statuses: "none" });
    c.world.comment(c.scope() + outside + "\n\nReviewer: Codex (model unknown)\n");
    const status = await c.status();
    assert.equal(status.next, "cleanup");
    assert.notEqual(status.request.outside_decision, "none");
    await c.answers("changes_requested");
    const file = await c.request("code", { responds_to: status.request.responds_to });
    const result = await c.run(file, "code", { implementer });
    assert.equal(result.result, "posted", JSON.stringify(result));
    assert.equal(result.decision, "changes_requested");
    assert.equal((await c.status()).next, "followup");
  }));

test("CLI rejects a missing implementation ID and guards the active chat even without the flag", () =>
  lab(async (c) => {
    const script = fileURLToPath(new URL("../../skills/dev-cycle/scripts/bridge.mjs", import.meta.url));
    const call = (id, flags) => {
      const result = spawnSync(process.execPath, [script, "project-chat", "--repo", REPOSITORY, ...flags], {
        env: { ...c.source, CODING_AGENT_BRIDGE_HOME: c.home, CODEX_THREAD_ID: id },
        encoding: "utf8",
      });
      assert.ok(!result.stdout.includes(PROJECT_CHAT) && !result.stderr.includes(PROJECT_CHAT));
      return JSON.parse(result.stdout);
    };
    assert.equal(call("", ["--codex-implementer"]).error.code, "usage");
    assert.equal(call(implementer, ["--codex-implementer", PROJECT_CHAT]).error.code, "usage");
    for (const flags of [[], ["--codex-implementer"]]) {
      const result = call(PROJECT_CHAT, flags);
      assert.equal(result.reason, "independence_unverified");
      assert.equal(result.changed, false);
    }
    assert.equal((await c.calls()).length, 0);
  }));
