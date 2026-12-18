import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs, { appendFile, readFile, readdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { askPullRequestChat, askProjectChat, deletePullRequestChat, keepInNote, whyNoProjectChat } from "../../skills/dev-cycle/scripts/lib/chats.mjs";
import { close } from "../../skills/dev-cycle/scripts/lib/close.mjs";
import { keepIndependent } from "../../skills/dev-cycle/scripts/lib/independence.mjs";
import { readProjectChatId, readPullRequestChat, removeProjectChat, writeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { chatEvidence, checkHandoff, handoffState } from "../../skills/dev-cycle/scripts/lib/handoff.mjs";
import { readIssue } from "../../skills/dev-cycle/scripts/lib/read.mjs";
import { computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { BASE, HEAD, MERGE_BASE, WF, WF2, checkRequest, cleanup, consistency, review, finalReport, followup, marker, revisionRequest, snapshot, userRequest, userResult } from "./fixtures.mjs";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { lab, PROJECT_CHAT, REPOSITORY, WORKFLOW } from "./review-lab.mjs";

const implementer = "aaaaaaaa-aaaa-4bbb-8ccc-dddddddddddd";
const options = ({ home, source, tmpRoot }) => ({ repository: REPOSITORY, number: 7, home, source, tmpRoot, cwd: tmpRoot, implementer, request: "check", search: "disabled" });

async function guarded(c, kind = "code", fields = {}, through = c.gh) {
  const { handoff } = await c.status({ implementer }, through);
  return c.request(kind, { handoff_sha: handoff.sha, ...fields });
}

test("Codex handoff keeps an unknown project registration and refuses even a code review", () =>
  lab(async (c) => {
    const opts = options(c);
    for (const id of [PROJECT_CHAT, implementer]) {
      assert.equal((await whyNoProjectChat({ ...opts, implementer: id })).reason, "independence_unverified");
      assert.equal((await askProjectChat({ ...opts, implementer: id, create: true })).reason, "independence_unverified");
    }
    const result = await c.run(await guarded(c), "code", { implementer });
    assert.equal(result.reason, "independence_unverified");
    assert.equal(c.world.comments.length, 0);
    assert.equal((await c.calls()).filter((call) => call.args.includes("exec")).length, 0);
  }));

test("guarded review posts only once and refuses a chat that changed between runs", () =>
  lab(async (c) => {
    const opts = options(c);
    await removeProjectChat(REPOSITORY, opts);
    await c.answers();
    const file = await guarded(c);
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
    const result = await c.run(await guarded(c), "code", { implementer: old });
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
  const pr = { pr_trust: { trusted: true }, next: "followup", target: { issue_links: [{ issue: 81, scope: "partial" }] }, user_requests: [], events: [], diagnostics: [] };
  const issue = { events: [], diagnostics: [], target: { issue_version: "v1", state: "open" }, user_requests: [] };
  const snapshot = { events: [], pr: {} };
  const assess = (status) => handoffState({ status: pr, snapshot }, () => status && { status, snapshot });
  for (const state of ["waiting", "declined"]) {
    assert.equal(await assess(({ ...issue, next: "user", user_requests: [{ state, blocking: true }] })), null);
  }
  assert.equal(await assess(undefined), null);
  const bad = { reasons: [], records: ["user-request"], used: false, trusted: false };
  assert.notEqual(await assess(({ ...issue, events: [bad] })), null);
  assert.equal(await assess(({ ...issue, events: [{ ...bad, trusted: true }] })), null);
  const first = await assess(issue);
  assert.notEqual(first, null);
  issue.target.issue_version = "v2";
  assert.notEqual((await assess(issue)).sha, first.sha);
});

// Exercise the normal GitHub reader with a change on each side of the link.
test("an Issue-only wait blocks launch, and a new decision or push during the final reads prevents publication", () =>
  lab(async (c) => {
    await removeProjectChat(REPOSITORY, options(c));
    await c.answers();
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
    const file = await guarded(c, "code", {}, through);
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
    const first = await c.run(await guarded(c), "code", { implementer });
    assert.equal(first.result, "posted");
    c.world.head = c.origin.head;
    const reply = c.world.comment("修正しました。\n\nImplementer: Codex (model unknown)\n");
    const file = await guarded(c, "code", { workflow_id: WORKFLOW, responds_to: "issue_comment:" + reply.id });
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
    const file = await guarded(c, "code", { responds_to: status.request.responds_to });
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

test("resuming chat A after an outside approval B reads the full PR through C", () =>
  lab(async (c) => {
    await removeProjectChat(REPOSITORY, options(c));
    c.world.head = c.origin.previous;
    await c.answers();
    assert.equal((await c.run(await guarded(c), "code", { implementer })).result, "posted");
    c.world.head = c.origin.head;
    c.world.comment(c.scope() + marker("review", {
      workflow_id: WORKFLOW, origin_event_id: "none", decision: "approved", head_sha: c.world.head, finding_statuses: "none",
    }));
    c.world.head = await c.origin.commit("feature", "cleanup.js", "// tidy\n");
    const request = (await c.status()).request;
    assert.notEqual(request.outside_decision, "none");
    const next = request.code.workflow_id === "new" ? "33333333-3333-4333-8333-333333333333" : request.code.workflow_id;
    await c.answers("approved", { workflow_id: next });
    const file = await guarded(c, "code", { workflow_id: request.code.workflow_id, responds_to: request.responds_to });
    const result = await c.run(file, "code", { implementer });
    assert.equal(result.result, "posted", JSON.stringify(result));
    assert.equal(result.chat, "resumed");
    assert.equal(result.diff.required, "full");
    assert.equal(result.diff.from, c.origin.base);
  }));

test("a decision from a verified outsider is ignored, a permission outage holds publication", () =>
  lab(async (c) => {
    await removeProjectChat(REPOSITORY, options(c));
    await c.answers();
    const file = await guarded(c);
    const through = (args, options) => args.at(-1).endsWith("/collaborators/outsider/permission")
      ? { code: 1, stdout: "{}", stderr: "gh: Service Unavailable (HTTP 503)" } : c.gh(args, options);
    const result = await c.run(file, "code", {
      implementer, through,
      run: async (command, args, options) => {
        const result = await runProcess(command, args, options);
        if (args.includes("exec")) c.world.comment(userRequest("waiting"), { user: { login: "outsider", type: "User" } });
        return result;
      },
    });
    assert.equal(result.reason, "handoff_changed", JSON.stringify(result));
    assert.equal(c.gh.posted.length, 0);
    assert.equal((await c.status({ implementer }, through)).handoff, null);
    assert.ok((await c.status({ implementer })).handoff);
  }));

test("a matching accepted repost clears only the corresponding malformed decision", () =>
  lab(async (c) => {
    const read = () => c.status({ implementer });
    c.world.comment(userRequest("waiting"));
    c.world.comment("\n" + userResult("decision"));
    assert.equal((await read()).handoff, null);
    c.world.comment(userResult("operation"));
    assert.equal((await read()).handoff, null);
    c.world.comment(userResult("decision"));
    const fixed = await read();
    assert.equal(fixed.user_requests[0].state, "answered");
    assert.ok(fixed.handoff);
    c.world.comment("\n" + userResult("decision", { required: "no" }));
    assert.equal((await read()).handoff, null);
  }));

test("an explicit, trusted PR can proceed past only its own edited-body selection stop", async () => {
  const pull = { number: 7, state: "open", scope: "partial", reasons: ["body_edited"] };
  const common = { events: [], diagnostics: [], user_requests: [] };
  const snapshot = { pr: {}, events: [] };
  const status = { ...common, pr_trust: { trusted: true }, target: { number: 7, issue_links: [{ issue: 81, scope: "partial" }] } };
  const linked = { ...common, next: "user", target: { issue_version: "v1" }, state_reasons: ["untrusted_open_pull_request"], pull_requests: { linked: [pull] } };
  const read = () => handoffState({ status, snapshot }, () => ({ status: linked, snapshot }));
  assert.ok(await read());
  pull.number = 8;
  assert.equal(await read(), null);
  pull.number = 7;
  pull.reasons.push("author_permission_unverified");
  assert.equal(await read(), null);
  pull.reasons.pop();
  pull.reasons = [];
  linked.pull_requests.linked.push({ number: 6, state: "merged", scope: "plan", reasons: [] });
  linked.state_reasons = ["multiple_pull_requests"];
  assert.ok(await read());
  linked.state_reasons.push("events_incomplete");
  assert.equal(await read(), null);
  linked.state_reasons.pop();
  linked.user_requests = [{ blocking: true }];
  assert.equal(await read(), null);
});

test("the draft binds linked Issue versions, PR terms and ordinary trusted Issue comments through post verification", () =>
  lab(async (c) => {
    await removeProjectChat(REPOSITORY, options(c));
    await c.answers();
    const link = marker("issue-link", { issue: 81, scope: "partial" });
    let base = "main", body = link, terms = "terms";
    const comments = [];
    const through = async (args, options) => {
      const path = args.at(-1).split("?")[0];
      const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
      if (path.endsWith("/issues/81")) return ok({ state: "open", title: "Issue", body: terms });
      if (path.endsWith("/issues/81/comments")) return ok(comments);
      if (path.endsWith("/issues/81/timeline")) return ok([]);
      if (path.endsWith("/branches/trunk")) return ok({ commit: { sha: c.world.base } });
      const response = await c.gh(args, options);
      if (!path.endsWith("/pulls/7")) return response;
      const pr = JSON.parse(response.stdout);
      return ok({ ...pr, body, base: { ...pr.base, ref: base } });
    };
    const read = () => c.status({ implementer }, through);
    const draft = (await read()).handoff;
    const issue = draft.issues[0];
    assert.equal(issue.issue, 81);
    assert.equal(issue.scope, "partial");
    const file = await guarded(c, "code", {}, through);
    for (const request of [await c.request(), file]) {
      if (request === file) terms = "new";
      const stale = await c.run(request, "code", { implementer, through });
      assert.equal(stale.reason, "handoff_changed");
      assert.equal(stale.stage, "before_review");
    }
    assert.equal((await c.calls()).length, 0);
    terms = "terms";
    const add = (text) => {
      c.world.comment(text);
      comments.push(c.world.comments.pop());
    };
    for (const change of [() => { base = "trunk"; }, () => { body += "\nChanged"; }, () => add("判断を撤回します")]) {
      const result = await c.run(file, "code", {
        implementer, through,
        run: async (command, args, options) => {
          const result = await runProcess(command, args, options);
          if (args.includes("exec")) change();
          return result;
        },
      });
      assert.equal(result.reason, "handoff_changed", JSON.stringify(result));
      assert.equal(result.stage, "after_review");
      base = "main";
      body = link;
      comments.length = 0;
    }
    assert.equal(c.gh.posted.length, 0);
    c.world.beforePost = () => add(userRequest("waiting", { workflow_id: "none", head_sha: issue.issue_version }));
    const late = await c.run(file, "code", { implementer, through });
    assert.equal(late.stage, "after_post", JSON.stringify(late));
    assert.equal(late.reason, "handoff_changed");
    assert.equal(late.result, "stale");
    assert.equal(late.handoff_sha, draft.sha);
    assert.equal(c.gh.posted.length, 1);
    assert.equal((await read()).handoff, null);
    assert.equal((await c.run(file, "code", { implementer, through })).reason, "handoff_blocked");
  }));

test("changing implementers never unprotects a changed PR chat or its deletion", () =>
  lab(async (c) => {
    await removeProjectChat(REPOSITORY, options(c));
    c.world.head = c.origin.previous;
    await c.answers("changes_requested");
    const first = await c.run(await guarded(c), "code", { implementer });
    assert.equal(first.result, "posted");
    const { implementer: _, ...claude } = options(c);
    const { entry } = await readPullRequestChat(REPOSITORY, 7, claude);
    assert.equal(entry.independence_required, true);
    const folder = join(c.codexHome, "sessions");
    const record = (await readdir(folder, { recursive: true })).find((file) => file.endsWith(entry.chat_id + ".jsonl"));
    await appendFile(join(folder, record), '{"type":"event_msg","payload":{"message":"unrelated session"}}\n');
    assert.equal((await deletePullRequestChat(claude)).result, "not_deleted");
    c.world.head = c.origin.head;
    const reply = c.world.comment("修正しました。");
    await c.answers("approved", { finding_statuses: "F1=resolved" });
    const result = await c.run(await guarded(c, "code", { workflow_id: WORKFLOW, responds_to: "issue_comment:" + reply.id }));
    assert.equal(result.result, "posted", JSON.stringify(result));
    assert.equal(result.chat, "replaced");
    assert.equal(result.diff.required, "full");
    const prompts = (await c.calls()).filter((call) => call.args.includes("exec"));
    assert.match(prompts[0].input, /実装担当は Codex です/);
    assert.match(prompts.at(-1).input, /実装担当は Claude Code です/);
    assert.doesNotMatch(prompts.at(-1).input, /実装担当は Codex です/);
    assert.equal((await c.calls()).some(({ args }) => args.includes("delete") || args.includes("resume")), false);
    assert.notEqual((await readPullRequestChat(REPOSITORY, 7, claude)).entry.chat_id, entry.chat_id);
  }));

test("both implementers can hand off a verified project chat, but neither can resume it after a change", () =>
  lab(async (c) => {
    const codex = options(c);
    const { implementer: _, ...claude } = codex;
    await removeProjectChat(REPOSITORY, codex);
    await c.answers();
    assert.equal((await askProjectChat({ ...claude, create: true })).registered, true);
    for (const opts of [codex, claude, codex]) {
      assert.equal(await whyNoProjectChat(opts), null);
      assert.equal((await askProjectChat(opts)).result, "ok");
    }
    const folder = join(c.codexHome, "sessions");
    const { chatId } = await readProjectChatId(REPOSITORY, claude);
    const record = (await readdir(folder, { recursive: true })).find((name) => name.endsWith(chatId + ".jsonl"));
    await appendFile(join(folder, record), '{"type":"event_msg","payload":{"message":"unrelated"}}\n');
    for (const opts of [claude, codex]) {
      assert.equal((await whyNoProjectChat(opts)).reason, "independence_unverified");
      assert.equal((await askProjectChat(opts)).reason, "independence_unverified");
    }
  }));

test("a corrected answer stays accepted when a later answer covers a different check", async () => {
  const answer = (checks) => userResult("verification", { checks, verified_sha: HEAD });
  const first = answer("V1=passed,V2=not_checked");
  const data = snapshot([checkRequest("V1=not_checked,V2=not_checked"), "\n" + first, first, answer("V1=not_checked,V2=passed")]);
  const status = computeStatus(data);
  assert.equal(status.user_requests[0].state, "answered");
  assert.deepEqual(status.user_requests[0].verified.map((item) => item.result), ["passed", "passed"]);
  assert.ok(await handoffState({ status, snapshot: data }));
});

test("the handoff includes earlier ordinary PR feedback and holds an unverified revision", async () => {
  const read = (posts) => {
    const data = snapshot(posts);
    return handoffState({ status: computeStatus(data), snapshot: data });
  };
  const before = await read(["terms", "reply"]);
  assert.notEqual((await read([{ body: "terms", edited: true }, "reply"])).sha, before.sha);
  assert.notEqual((await read(["different", "reply"])).sha, before.sha);
  const applied = followup("applied", "F1=applied");
  const answered = await read([applied, "tests"]);
  assert.notEqual(answered.sha, (await read([{ body: applied, edited: true }, "tests"])).sha);
  assert.notEqual(answered.sha, (await read(["other evidence\n" + applied, "tests"])).sha);
  assert.equal(await read(["terms", "reply", { author: "stranger", body: revisionRequest() }]), null);
  assert.equal((await read(["terms", "reply", { author: "outsider", body: revisionRequest() }])).sha, before.sha);
  assert.equal((await read(["terms", "reply", finalReport()])).sha, before.sha);
});

test("a competing PR changes the assessed selection even when an explicit PR can proceed", async () => {
  const data = snapshot();
  data.pr.body = marker("issue-link", { issue: 81, scope: "full" });
  const pr = { status: computeStatus(data), snapshot: data };
  const chosen = { number: 7, scope: "full", reasons: [], state: "open" };
  const other = { number: 8, scope: "full", reasons: [], state: "open" };
  const pull = { head_sha: HEAD, body: "rival" };
  const read = (linked) => handoffState(pr, () => ({
    snapshot: { events: [], mentions: [{ number: 8, pull }] },
    status: { user_requests: [], events: [], diagnostics: [], target: { issue_version: "v1", state: "open" },
      next: linked.length > 1 ? "user" : "pr", state_reasons: ["multiple_pull_requests"], pull_requests: { linked } },
  }));
  const first = await read([chosen]);
  const competing = await read([chosen, other]);
  assert.notEqual(first.sha, competing.sha);
  assert.equal((await read([chosen, other])).sha, competing.sha);
  pull.head_sha = "b".repeat(40);
  assert.notEqual((await read([chosen, other])).sha, competing.sha);
  other.scope = "partial";
  assert.notEqual((await read([chosen, other])).sha, competing.sha);
});

for (const kind of ["code", "consistency"]) {
  for (const verdict of ["approved", "changes_requested"]) {
    test(kind + " restores findings after a stale " + verdict + " and refuses omissions on restart", () =>
      lab(async (c) => {
        await removeProjectChat(REPOSITORY, options(c));
        const first = c.world.comment("Accepted terms");
        const head = c.world.head;
        const type = kind === "code" ? "review" : "consistency-review";
        const decision = (value, findings) => c.world.comment(c.scope() + marker(type, {
          workflow_id: WORKFLOW, head_sha: head, decision: value, finding_statuses: findings,
          ...(kind === "code" ? { origin_event_id: "none" } : { base_sha: c.world.base }),
        }));
        if (kind === "consistency") {
          c.world.comment(c.scope() + marker("review", { workflow_id: WORKFLOW, origin_event_id: "none", decision: "approved", head_sha: head, finding_statuses: "none" }));
          c.world.comment(marker("cleanup", { status: "clean", before_head_sha: head, after_head_sha: head, cleanup_items: "none" }));
        }
        const open = decision("changes_requested", "F1=open");
        const reply = c.world.comment(followup("applied", "F1=applied", { workflow_id: WORKFLOW, reviewed_head_sha: head, result_head_sha: head }));
        const input = { workflow_id: WORKFLOW, responds_to: "issue_comment:" + reply.id };
        const mixed = verdict === "changes_requested";
        await c.answers(verdict, { finding_statuses: mixed ? "F1=resolved,F2=open" : "F1=resolved" }, type);
        c.world.beforePost = () => c.world.edited.add(first.node_id);
        const late = await c.run(await guarded(c, kind, input), kind, { implementer });
        assert.equal(late.stage, "after_post", JSON.stringify(late));
        assert.equal(late.reason, "handoff_changed");
        c.world.beforePost = null;
        const status = await c.status({ implementer });
        const next = status.request[kind];
        const side = kind === "code" ? status.review : status.consistency;
        assert.equal(side.recheck[0].followup, input.responds_to);
        assert.deepEqual(next.carried, [{ workflow_id: WORKFLOW, id: "F1", event: "issue_comment:" + open.id }]);
        const retry = (fields) => guarded(c, kind, { ...input, workflow_id: next.workflow_id, ...fields });
        const missing = await c.run(await retry({}), kind, { implementer });
        assert.equal(missing.reason, "carried_findings_changed");
        const file = await retry({ carried_findings: "F1=issue_comment:" + open.id + "/F1" });
        const workflow_id = next.workflow_id === "new" ? WF2 : next.workflow_id;
        await c.answers("approved", { workflow_id, finding_statuses: mixed ? "F2=resolved" : "none" }, type);
        assert.equal((await c.run(file, kind, { implementer })).reason, "open_finding_not_named");
        assert.equal(c.gh.posted.length, 1);
        await c.answers("approved", { workflow_id, finding_statuses: mixed ? "F1=resolved,F2=resolved" : "F1=resolved" }, type);
        await showMapping(c, "F1=issue_comment:" + open.id + "/F1");
        const verified = await c.run(file, kind, { implementer });
        assert.equal(verified.result, "posted", JSON.stringify(verified));
        assert.equal(c.gh.posted.length, 2);
      }));
  }
}

async function showMapping(c, mapping) {
  const { answer } = await c.state();
  await c.setState({ answer: answer.replace("### 確認した範囲\n", "### 確認した範囲\n\n- 指摘の引き継ぎ: " + mapping + "\n") });
}

for (const kind of ["code", "consistency"]) {
  async function startTransfer(c, existing) {
    await removeProjectChat(REPOSITORY, options(c));
    const head = c.world.head;
    const type = kind === "code" ? "review" : "consistency-review";
    const post = (decision, finding_statuses) => c.world.comment(c.scope() + marker(type, {
      workflow_id: WORKFLOW, head_sha: head, decision, finding_statuses,
      ...(kind === "code" ? { origin_event_id: "none" } : { base_sha: c.world.base }),
    }));
    const reply = (workflow_id, id) => c.world.comment(followup("applied", id + "=applied", { workflow_id, reviewed_head_sha: head, result_head_sha: head }));
    const source = post("changes_requested", "F1=open");
    reply(WORKFLOW, "F1");
    post("approved", "F1=resolved");
    if (kind === "consistency" || existing) {
      c.world.comment(c.scope() + marker("review", {
        workflow_id: WF2, origin_event_id: "none", head_sha: head, decision: kind === "code" ? "commented" : "approved",
        finding_statuses: existing ? "F1=resolved" : "none",
      }));
    }
    if (kind === "consistency") {
      c.world.comment(marker("cleanup", { status: "clean", before_head_sha: head, after_head_sha: head, cleanup_items: "none" }));
    }
    return { source, type, reply };
  }

  test(kind + " carries A/F1 into B once, keeps B's ID on the next review and rejects an incorrect mapping", () =>
    lab(async (c) => {
      const { source, type, reply } = await startTransfer(c, false);
      const first = (await c.status({ implementer })).request;
      const id = kind === "code" ? "F1" : "F3";
      const mapping = id + "=issue_comment:" + source.id + "/F1";
      const file = await guarded(c, kind, { workflow_id: first[kind].workflow_id, responds_to: first.responds_to, carried_findings: mapping });
      const answer = () => c.answers("changes_requested", { workflow_id: WF2, finding_statuses: id + "=open" }, type);
      await answer();
      assert.equal((await c.run(file, kind, { implementer })).reason, "carried_mapping_mismatch");
      await showMapping(c, mapping.replace("/F1", "/F9"));
      assert.equal((await c.run(file, kind, { implementer })).reason, "carried_mapping_mismatch");
      assert.equal(c.gh.posted.length, 0);
      await answer();
      await showMapping(c, mapping);
      const sent = await c.run(file, kind, { implementer });
      assert.equal(sent.result, "posted", JSON.stringify(sent));
      reply(WF2, id);
      const next = await c.status({ implementer });
      assert.equal(next.request[kind].workflow_id, WF2);
      assert.deepEqual(next.request[kind].carried, []);
      const retry = await guarded(c, kind, { workflow_id: WF2, responds_to: next.request.responds_to });
      await c.answers("approved", { workflow_id: WF2, finding_statuses: "none" }, type);
      assert.equal((await c.run(retry, kind, { implementer })).reason, "open_finding_not_named");
      await c.answers("approved", { workflow_id: WF2, finding_statuses: id + "=resolved" }, type);
      assert.equal((await c.run(retry, kind, { implementer })).result, "posted");
      assert.deepEqual((await c.status({ implementer })).request[kind].carried, [{ event: sent.comment.id, id, workflow_id: WF2 }]);
      assert.equal(c.gh.posted.length, 2);
    }));

  test(kind + " retains a transfer retried with the same ID after an overtaken resolution", () =>
    lab(async (c) => {
      const { source, type, reply } = await startTransfer(c, true);
      const mapping = "F2=issue_comment:" + source.id + "/F1";
      const request = async (carried_findings) => guarded(c, kind, {
        workflow_id: WF2, responds_to: (await c.status({ implementer })).request.responds_to, carried_findings,
      });
      const review = async (decision, finding_statuses) => {
        await c.answers(decision, { workflow_id: WF2, finding_statuses }, type);
        await showMapping(c, mapping);
        return c.run(await request(mapping), kind, { implementer });
      };
      c.world.beforePost = () => c.world.comment("New information before publication");
      const late = await review("approved", "F2=resolved");
      c.world.beforePost = null;
      assert.equal(late.stage, "after_post", JSON.stringify(late));
      const seen = await c.status({ implementer });
      assert.ok(seen.diagnostics.some((item) => item.event === late.comment.id && item.problem === "outdated_request"));
      assert.deepEqual(seen.request[kind].carried, [{ event: "issue_comment:" + source.id, id: "F1", workflow_id: WORKFLOW }]);
      // F1 was used by an accepted code review, including for a consistency request.
      assert.equal((await c.run(await request(mapping.replace("F2", "F1")), kind, { implementer })).reason, "carried_id_conflict");
      const accepted = await review("changes_requested", "F2=open");
      assert.equal(accepted.result, "posted", JSON.stringify(accepted));
      reply(WF2, "F2");
      assert.deepEqual((await c.status({ implementer })).request[kind].carried, []);
      await c.answers("approved", { workflow_id: WF2, finding_statuses: "F2=resolved" }, type);
      const final = await c.run(await request("none"), kind, { implementer });
      assert.equal(final.result, "posted", JSON.stringify(final));
      assert.deepEqual((await c.status({ implementer })).request[kind].carried, [{ event: accepted.comment.id, id: "F2", workflow_id: WF2 }]);
    }));
}

for (const kind of ["code", "consistency"]) {
  for (const race of ["overtaken", "edited", "waiting", "changed", "unreadable", "none"]) {
    test(kind + " checks protected approval after switching to Claude: " + race, () =>
      lab(async (c) => {
        await removeProjectChat(REPOSITORY, options(c));
        const head = c.world.head;
        const base = c.world.base;
        const comments = [];
        const displaced = race === "overtaken" || race === "edited";
        const waiting = race === "waiting" || displaced;
        let terms = "terms", unavailable = false;
        const through = async (args, opts) => {
          const path = args.at(-1).split("?")[0];
          const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
          if (path.endsWith("/issues/81")) {
            if (unavailable) return { code: 1, stdout: "", stderr: "HTTP 502" };
            return ok({ state: "open", title: "Issue", body: terms });
          }
          if (path.endsWith("/issues/81/comments")) return ok(comments);
          if (path.endsWith("/issues/81/timeline")) return ok([]);
          const response = await c.gh(args, opts);
          if (!path.endsWith("/pulls/7")) return response;
          return ok({ ...JSON.parse(response.stdout), body: marker("issue-link", { issue: 81, scope: "partial" }) });
        };
        const read = (options = {}) => c.status({ home: c.home, ...options }, through);
        const clean = () => c.world.comment(marker("cleanup", { status: "clean", before_head_sha: head, after_head_sha: head, cleanup_items: "none" }));
        if (kind === "consistency") {
          c.world.comment(c.scope() + marker("review", { workflow_id: WORKFLOW, origin_event_id: "none", decision: "approved", head_sha: head, finding_statuses: "none" }));
          clean();
        }
        const earlier = race === "edited" ? c.world.comment("条件の確認") : null;
        const draft = await read({ implementer });
        const request = (s) => c.request(kind, { responds_to: s.request.responds_to, handoff_sha: s.handoff.sha });
        const file = await request(draft);
        c.world.beforePost = () => {
          if (race === "overtaken") c.world.comment("追記");
          if (earlier) c.world.edited.add(earlier.node_id);
          if (waiting) {
            c.world.comment(userRequest("waiting", { workflow_id: "none", head_sha: draft.handoff.issues[0].issue_version }));
            comments.push(c.world.comments.pop());
          }
          if (race === "changed") terms = "new terms";
          if (race === "unreadable") unavailable = true;
        };
        const type = kind === "code" ? "review" : "consistency-review";
        await c.answers("approved", {}, type);
        const result = await c.run(file, kind, { implementer, through });
        c.world.beforePost = null;
        unavailable = false;
        assert.equal(result.result, race === "none" ? "posted" : race === "unreadable" ? "failed" : "stale", JSON.stringify(result));
        assert.equal(result.reason, race === "none" ? undefined : race === "unreadable" ? "post_not_verified" : "handoff_changed");
        const posted = "issue_comment:" + c.gh.posted[0].id;
        const initial = await read();
        if (displaced) {
          assert.ok(initial.diagnostics.some((entry) => entry.event === posted && entry.problem === "outdated_request"));
          assert.equal(initial.guarded, true);
        }
        const good = kind === "code" ? "cleanup" : "final_confirmation";
        const retry = kind === "code" ? "review" : "consistency";
        assert.equal(initial.next, race === "none" ? good : waiting ? "user" : retry);
        if (kind === "code") clean();
        const event = kind === "code" ? posted : draft.review.latest.event;
        const report = c.world.comment(finalReport({ head_sha: head, base_sha: base, review_event: event, consistency_event: kind === "code" ? "none" : posted }));
        if (race === "none") {
          assert.deepEqual((await read()).final_reports.current, ["issue_comment:" + report.id]);
          const file = join(result.log, "result.json");
          const saved = JSON.parse(await readFile(file, "utf8"));
          await writeFile(file, JSON.stringify({ ...saved, comment: { id: "issue_comment:7" } }));
          assert.equal((await read()).next, retry);
          await writeFile(file, "incomplete");
          assert.equal((await read()).next, retry);
          assert.equal((await read({ home: join(c.home, "missing") })).next, retry);
          await writeFile(file, JSON.stringify(saved));
          assert.equal((await read()).next, kind === "code" ? "consistency" : good);
          terms = "new terms";
        }
        for (const role of [{}, { implementer }]) {
          const state = await read(role);
          assert.deepEqual(state.final_reports.current, []);
          assert.ok(!Object.values(state.final_reports.basis).includes(posted));
          assert.equal(state.consistency.valid, false);
          assert.equal(state.next, waiting ? "user" : retry);
          if (kind === "code") assert.equal(state.request.consistency, null);
          else assert.equal(state.ready_if_consistency_is_skipped, false);
        }
        if (waiting) {
          const blocked = await c.run(await c.request("consistency", { responds_to: (await read()).request.responds_to }), "consistency", { through });
          assert.equal(blocked.reason, "handoff_blocked");
          comments.length = 0;
        }
        terms = "terms";
        if (race !== "none") {
          const again = await read();
          assert.equal(again.next, retry);
          await c.answers("approved", { workflow_id: kind === "code" ? WF2 : WORKFLOW }, type);
          const fresh = await c.run(await request(again), kind, { through });
          assert.equal(fresh.result, "posted", JSON.stringify(fresh));
          assert.equal((await read()).next, kind === "code" ? "consistency" : good);
        }
      }));
  }
}

for (const required of [false, true]) {
  test("guarded consistency decision returns via code review after " + (required ? "a required answer" : "a comment"), () =>
    lab(async (c) => {
      await removeProjectChat(REPOSITORY, options(c));
      const head = c.world.head;
      const fields = { workflow_id: WORKFLOW, head_sha: head };
      const ask = async (kind, role, decision, workflow_id) => {
        const { request, handoff } = await c.status(role);
        const file = await c.request(kind, { workflow_id: request[kind].workflow_id, responds_to: request.responds_to, handoff_sha: handoff.sha });
        await c.answers(decision, { workflow_id }, kind === "code" ? "review" : "consistency-review");
        const reply = await c.run(file, kind, role);
        assert.equal(reply.result, "posted", JSON.stringify(reply));
      };
      await ask("code", { implementer }, "approved", WORKFLOW);
      c.world.comment(marker("cleanup", { status: "clean", before_head_sha: head, after_head_sha: head, cleanup_items: "none" }));
      await ask("consistency", { implementer }, "needs_user_decision", WORKFLOW);
      if (required) {
        c.world.comment(userRequest("waiting", fields));
        for (const role of [{}, { implementer }]) {
          const blocked = await c.status(role);
          assert.deepEqual(blocked.state_reasons, ["consistency_needs_user_decision", "user_request_waiting", "handoff_blocked"]);
          assert.equal(blocked.resume_after_answer, undefined);
        }
        c.world.comment(userRequest("answered", fields));
      } else {
        c.world.comment("回答とは無関係のコメント");
        assert.equal((await c.status()).next, "user");
        c.world.comment("判断を記録しました。");
      }
      for (const role of [{}, { implementer }]) {
        const before = await c.status(role);
        assert.equal(before.next, "user");
        assert.equal(before.request.consistency, null);
        assert.equal(before.resume_after_answer, "review");
      }
      const role = required ? {} : { implementer };
      await ask("code", role, "approved", WF2);
      const reviewed = await c.status(role);
      assert.equal(reviewed.next, "user");
      assert.equal(reviewed.resume_after_answer, "consistency");
      await ask("consistency", role, "approved", WF2);
      assert.equal((await c.status(role)).next, "final_confirmation");
    }));
}

test("guarded handoff keeps partial and declined request reasons", () =>
  lab(async (c) => {
    await removeProjectChat(REPOSITORY, options(c));
    await c.answers();
    assert.equal((await c.run(await guarded(c), "code", { implementer })).result, "posted");
    const fields = { workflow_id: WORKFLOW, head_sha: c.world.head };
    const checks = "V1=not_checked,V2=not_checked";
    c.world.comment(checkRequest(checks, fields));
    c.world.comment(userResult("verification", { ...fields, checks: "V1=passed,V2=not_checked", verified_sha: c.world.head }));
    for (const reason of ["user_request_waiting", "user_request_declined"]) {
      if (reason === "user_request_declined") c.world.comment(userResult("verification", { ...fields, checks, state: "declined" }));
      for (const role of [{}, { implementer }]) {
        const state = await c.status(role);
        assert.deepEqual(state.state_reasons, [reason, "handoff_blocked"]);
        assert.equal(state.next, "user");
      }
    }
  }));

for (const kind of ["code", "consistency"]) {
  test(kind + " cannot restore an older approval while the protected author's permission is unknown", async () => {
    const posts = [review("approved"), cleanup("clean"), consistency("approved"), finalReport()];
    const id = requestId({
      repository: "example/project", number: 7, kind, guarded: true, head_sha: HEAD, workflow_id: WF,
      responds_to: "issue_comment:101", outside_decision: "issue_comment:102",
      ...(kind === "code" ? { merge_base_sha: MERGE_BASE, previous_review: "issue_comment:100" }
        : { base_sha: BASE, previous_review: "issue_comment:102" }),
    });
    const decision = kind === "code" ? review("changes_requested", "F1=open")
      : consistency("changes_requested", { finding_statuses: "F1=open" });
    const data = snapshot([...posts, { author: "stranger", body: decision + "\n\n" + requestIdLine(id, true) }]);
    for (const guarded of [false, true]) {
      const state = computeStatus(data, { guarded });
      await checkHandoff({ status: state, snapshot: data });
      assert.equal(state.next, "user");
      assert.equal(state.handoff, null);
      assert.ok(state.state_reasons.includes("handoff_blocked"));
      assert.equal(state.events.at(-1).used, false);
      assert.deepEqual(state.final_reports.current, []);
      assert.equal(state.request.consistency, null);
    }
    data.permissions.stranger = false;
    const denied = computeStatus(data);
    assert.equal(denied.guarded, undefined);
    assert.equal(denied.next, "final_confirmation");
    assert.deepEqual(denied.final_reports.current, ["issue_comment:103"]);
    data.permissions.stranger = true;
    const restored = computeStatus(data);
    assert.equal(restored.guarded, true);
    assert.equal(restored.events.at(-1).used, true);
    assert.equal(restored.next, "followup");
  });
}

test("a question after a consistency decision still needs an answer, never a fix", async () => {
  const posts = [review("approved"), cleanup("clean"), consistency("needs_user_decision"), "回答を記録しました。"];
  const fields = { repository: "example/project", number: 7, kind: "code", guarded: true, head_sha: HEAD, workflow_id: WF2,
    responds_to: "issue_comment:103", outside_decision: "issue_comment:102", merge_base_sha: MERGE_BASE, previous_review: "issue_comment:100" };
  posts.push(review("commented", "none", { workflow_id: WF2 }) + "\n\n" + requestIdLine(requestId(fields), true));
  for (const guarded of [false, true]) {
    const data = snapshot(posts);
    const status = computeStatus(data, { guarded });
    await checkHandoff({ status, snapshot: data });
    assert.equal(status.next, "user");
    assert.equal(status.resume_after_answer, "answer");
    const replied = computeStatus(snapshot([...posts, "質問への回答"]), { guarded });
    assert.equal(replied.resume_after_answer, "review");
  }
});

for (const kind of ["code", "consistency"]) {
  for (const stage of ["after_review", "after_post"]) {
    test(kind + " detects a permission outage that introduces a guard " + stage, () =>
      lab(async (c) => {
        const head = c.world.head;
        if (kind === "consistency") {
          c.world.comment(c.scope() + review("approved", "none", { workflow_id: WORKFLOW, head_sha: head }, { mergeBase: null }));
          c.world.comment(marker("cleanup", { status: "clean", before_head_sha: head, after_head_sha: head, cleanup_items: "none" }));
        }
        // The outsider cannot change the review state. Use a verified
        // project chat so that its independent protection allows a run.
        await removeProjectChat(REPOSITORY, options(c));
        assert.equal((await askProjectChat({ ...options(c), create: true })).registered, true);
        c.world.comment(review("changes_requested", "F1=open", { workflow_id: WF2 }) + "\n\n" + requestIdLine("a".repeat(32), true),
          { user: { login: "outsider", type: "User" } });
        const initial = await c.status();
        assert.equal(initial.guarded, undefined);
        assert.equal(initial.next, kind === "code" ? "review" : "consistency");
        const file = await c.request(kind, { responds_to: initial.request.responds_to });
        await c.answers("approved", {}, kind === "code" ? "review" : "consistency-review");
        let outage = false;
        const through = (args, opts) => outage && args.at(-1).endsWith("/collaborators/outsider/permission")
          ? { code: 1, stdout: "{}", stderr: "gh: Service Unavailable (HTTP 503)" } : c.gh(args, opts);
        if (stage === "after_post") c.world.beforePost = () => { outage = true; };
        const result = await c.run(file, kind, {
          through,
          run: async (command, args, opts) => {
            const answer = await runProcess(command, args, opts);
            if (stage === "after_review" && args.includes("exec")) outage = true;
            return answer;
          },
        });
        assert.equal(result.result, "stale", JSON.stringify(result));
        assert.equal(result.stage, stage);
        assert.equal(c.gh.posted.length, stage === "after_review" ? 0 : 1);
        const stopped = await c.status({}, through);
        assert.equal(stopped.next, "user");
        assert.equal(stopped.handoff, null);
      }));
  }
}

async function switchHome(c) {
  // The Codex records are shared. The second installation knows neither the
  // previous review receipts nor the origin of its pre-existing project chat.
  const legacy = join(c.codexHome, "sessions", "2026", "01", "01", "rollout-2026-01-01T00-00-00-" + PROJECT_CHAT + ".jsonl");
  await appendFile(legacy, '{"type":"event_msg","payload":{"message":"implementation"}}\n');
  const home = join(c.directory, "first-installation");
  await c.answers();
  const first = await c.run(await guarded(c), "code", { home, implementer: PROJECT_CHAT });
  assert.equal(first.result, "posted", JSON.stringify(first));
  const state = await c.status();
  assert.equal(state.guarded, true);
  assert.equal(state.next, "review");
  await c.answers("approved", { workflow_id: WF2 });
  return c.request("code", { handoff_sha: state.handoff.sha });
}

test("a guarded PR cannot use an earlier implementation chat from another installation", () =>
  lab(async (c) => {
    const file = await switchHome(c);
    const first = await c.run(file);
    assert.equal(first.result, "no_project_chat");
    assert.equal(first.reason, "independence_unverified", JSON.stringify(first));
    assert.equal(c.gh.posted.length, 1);
    assert.equal((await readProjectChatId(REPOSITORY, options(c))).chatId, PROJECT_CHAT);
    await removeProjectChat(REPOSITORY, options(c));
    const second = await c.run(file);
    assert.equal(second.result, "posted", JSON.stringify(second));
    const head = c.world.head;
    c.world.comment(marker("cleanup", { status: "clean", before_head_sha: head, after_head_sha: head, cleanup_items: "none" }));
    const status = await c.status();
    assert.equal(status.next, "consistency");
    const check = await c.request("consistency", { workflow_id: WF2, responds_to: status.request.responds_to, handoff_sha: status.handoff.sha });
    await c.answers("approved", { workflow_id: WF2 }, "consistency-review");
    const register = () => writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: c.home });
    const raced = await c.run(check, "consistency", { askProject: async (opts) => {
      await register();
      return askProjectChat(opts);
    } });
    assert.equal(raced.result, "no_project_chat");
    assert.equal(raced.reason, "independence_unverified", JSON.stringify(raced));
    const stopped = await c.run(check, "consistency");
    assert.equal(stopped.reason, "independence_unverified");
    assert.equal((await readProjectChatId(REPOSITORY, options(c))).chatId, PROJECT_CHAT);
    assert.equal(c.gh.posted.length, 2);
    assert.equal((await c.status()).next, "consistency");
    assert.equal((await c.calls()).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
    await removeProjectChat(REPOSITORY, options(c));
    const { implementer: _, ...claude } = options(c);
    assert.equal((await askProjectChat({ ...claude, create: true })).registered, true);
    const valid = await c.run(check, "consistency");
    assert.equal(valid.result, "posted", JSON.stringify(valid));
    assert.equal((await c.status()).next, "final_confirmation");
    const resumed = (await c.calls()).filter(({ args }) => args.includes("resume"));
    assert.equal(resumed.length, 1);
    assert.ok(!resumed[0].args.includes(PROJECT_CHAT));
    const receipt = join(valid.log, "result.json");
    const saved = JSON.parse(await readFile(receipt, "utf8"));
    assert.equal(saved.independence_verified, true);
    delete saved.independence_verified;
    await writeFile(receipt, JSON.stringify(saved));
    assert.equal((await c.status()).next, "consistency");
  }));

test("a guarded PR replaces a legacy code chat without resuming or deleting it", () =>
  lab(async (c) => {
    const file = await switchHome(c);
    await removeProjectChat(REPOSITORY, options(c));
    assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: PROJECT_CHAT }), options(c)));
    const result = await c.run(file);
    assert.equal(result.result, "posted", JSON.stringify(result));
    assert.equal(result.chat, "replaced");
    assert.equal(result.diff.required, "full");
    assert.equal((await c.calls()).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
    assert.equal((await readPullRequestChat(REPOSITORY, 7, options(c))).entry.independence_required, true);
  }));

test("a guarded PR never approves a fresh Claude-initiated review without a chat record", () =>
  lab(async (c) => {
    const file = await switchHome(c);
    await removeProjectChat(REPOSITORY, options(c));
    await c.setState({ behavior: { shown: "none" } });
    const result = await c.run(file);
    assert.equal(result.reason, "independence_changed", JSON.stringify(result));
    assert.equal(c.gh.posted.length, 1);
    assert.equal((await c.status()).next, "review");
  }));

async function afterMerge(c, launch = {}) {
  c.world.state = "closed";
  c.world.merged = true;
  const reportFile = join(c.directory, "report.md");
  await writeFile(reportFile, "merged 7\n");
  const { home, source, tmpRoot } = c;
  return (gh = c.gh) => close(gh, { target: { number: 7 }, reportFile }, { home, source, tmpRoot, ...launch });
}

test("close refuses a legacy project chat after a guarded PR changes installations", () =>
  lab(async (c) => {
    await switchHome(c);
    const finish = await afterMerge(c);
    const old = await readProjectChatId(REPOSITORY, options(c));
    const first = await finish();
    assert.equal(first.report.reason, "independence_unverified", JSON.stringify(first));
    assert.equal(first.result, "partial");
    assert.deepEqual(await readProjectChatId(REPOSITORY, options(c)), old);

    assert.equal((await c.calls()).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
  }));

test("close refuses to delete the implementation chat recorded in a legacy PR note", () =>
  lab(async (c) => {
    // The guarded answer is on the second page of the discussion.
    for (let i = 0; i < 100; i++) c.world.comment("update " + i, { user: { login: "outsider", type: "User" } });
    await switchHome(c);
    const finish = await afterMerge(c);
    await removeProjectChat(REPOSITORY, options(c));
    assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: PROJECT_CHAT }), options(c)));
    const before = await readPullRequestChat(REPOSITORY, 7, options(c));
    const result = await finish();
    assert.equal(result.report.result, "skipped");
    assert.equal(result.temporary_chat.reason, "independence_unverified", JSON.stringify(result));
    assert.equal(result.result, "partial");
    assert.deepEqual(await readPullRequestChat(REPOSITORY, 7, options(c)), before);
    assert.equal((await c.calls()).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
  }));

test("close checks each protected chat separately and retries only the missing step", () =>
  lab(async (c) => {
    await switchHome(c);
    const { implementer: _, ...claude } = options(c);
    assert.equal((await askPullRequestChat(claude)).result, "ok");
    const finish = await afterMerge(c);
    const first = await finish();
    assert.equal(first.report.reason, "independence_unverified", JSON.stringify(first));
    assert.equal(first.temporary_chat.result, "deleted");
    await removeProjectChat(REPOSITORY, options(c));
    assert.equal((await askProjectChat({ ...claude, create: true })).registered, true);
    const second = await finish();
    assert.equal(second.report.result, "sent", JSON.stringify(second));
    assert.equal(second.temporary_chat.result, "already_deleted");
    assert.equal(second.result, "done");
    assert.equal((await finish()).report.result, "already_sent");
    const calls = (await c.calls()).filter(({ args }) => args.includes("resume") || args.includes("delete"));
    assert.equal(calls.length, 2);
    assert.ok(calls.every(({ args }) => !args.includes(PROJECT_CHAT)));
  }));

test("close starts neither step if the PR discussion cannot be read", () =>
  lab(async (c) => {
    const finish = await afterMerge(c);
    const broken = (args, options) => args.at(-1).includes("issues/7/comments")
      ? { code: 1, stdout: "", stderr: "gh: Server Error (HTTP 502)" } : c.gh(args, options);
    await assert.rejects(finish(broken), { code: "github" });
    assert.equal((await c.calls()).length, 0);
  }));

// The writer could push when the review was posted, but cannot push now.
// A different maintainer owns the PR and takes over from another home.
async function revokeReviewer(c) {
  await switchHome(c);
  c.gh.posted[0].user = { login: "outsider", type: "User" };
  const status = await c.status();
  assert.equal(status.guarded, undefined);
  assert.equal(status.events[0].used, false);
  assert.ok(status.events[0].reasons.includes("no_push_permission"));
  assert.equal(status.next, "review");
}

for (const role of ["project", "temporary"]) {
  test("close after permission loss keeps the legacy " + role + " chat on every retry", () =>
    lab(async (c) => {
      await revokeReviewer(c);
      if (role === "temporary") {
        await removeProjectChat(REPOSITORY, options(c));
        assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: PROJECT_CHAT }), options(c)));
      }
      const read = () => role === "project" ? readProjectChatId(REPOSITORY, options(c)) : readPullRequestChat(REPOSITORY, 7, options(c));
      const before = await read();
      const finish = await afterMerge(c);
      for (let i = 0; i < 2; i++) {
        const outcome = await finish();
        const step = role === "project" ? outcome.report : outcome.temporary_chat;
        assert.equal(step.reason, "independence_unverified", JSON.stringify(outcome));
        assert.equal(outcome.result, "partial");
        assert.deepEqual(await read(), before);
      }
      assert.equal((await c.calls()).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
    }));
}

test("review after permission loss protects the old chat without trusting the decision", () =>
  lab(async (c) => {
    await revokeReviewer(c);
    const file = await c.request("code", { previous_review: "none" });
    const first = await c.run(file);
    assert.equal(first.reason, "independence_unverified", JSON.stringify(first));
    assert.equal((await c.calls()).some(({ args }) => args.includes("resume")), false);
    await removeProjectChat(REPOSITORY, options(c));
    const fresh = await c.run(file);
    assert.equal(fresh.result, "posted", JSON.stringify(fresh));
    assert.equal((await c.status()).review.latest.workflow_id, WF2);
  }));

// A deletion from page one moves the guarded answer from 101 to 100.
// Even a replacement that keeps the count unchanged must be detected.
const outside = { user: { login: "outsider", type: "User" } };
const fillPage = (c) => {
  for (let i = 0; i < 100; i++) c.world.comment("note " + i, outside);
};
function betweenPages(c, update) {
  let pages = 0;
  return async (args, opts) => {
    const reply = await c.gh(args, opts);
    if (args.at(-1).endsWith("/issues/7/comments?per_page=100&page=1")) update(++pages);
    return reply;
  };
}
const moveGuard = (c, replace) => betweenPages(c, (pass) => {
  if (pass !== 1) return;
  c.world.comments.shift();
  if (replace) c.world.comment("another note", outside);
});

for (const role of ["project", "temporary"]) {
  for (const replace of [false, true]) {
    test("page boundary protects the " + role + " chat even on retry, replacement=" + replace, () =>
      lab(async (c) => {
        fillPage(c);
        await switchHome(c);
        if (role === "temporary") {
          await removeProjectChat(REPOSITORY, options(c));
          assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: PROJECT_CHAT }), options(c)));
        }
        const read = () => role === "project" ? readProjectChatId(REPOSITORY, options(c)) : readPullRequestChat(REPOSITORY, 7, options(c));
        const before = await read();
        const finish = await afterMerge(c);
        const through = moveGuard(c, replace);
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await finish(through);
          const step = role === "project" ? result.report : result.temporary_chat;
          assert.equal(step.reason, "independence_unverified", JSON.stringify(result));
          assert.deepEqual(await read(), before);
        }
        assert.equal((await c.calls()).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
      }));
  }
}

test("page boundary protects a legacy PR chat after permission loss", () =>
  lab(async (c) => {
    fillPage(c);
    await switchHome(c);
    c.gh.posted[0].user = outside.user;
    await removeProjectChat(REPOSITORY, options(c));
    assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: PROJECT_CHAT }), options(c)));
    const result = await c.run(await c.request(), "code", { through: moveGuard(c, true) });
    assert.equal(result.result, "posted", JSON.stringify(result));
    assert.equal(result.chat, "replaced");
    assert.equal(result.independence_verified, true);
    assert.equal(result.diff.required, "full");
    assert.equal((await c.calls()).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
  }));

test("page boundary edits that do not settle leave both steps pending", () =>
  lab(async (c) => {
    fillPage(c);
    const through = betweenPages(c, (pass) => {
      c.world.comments[0].updated_at = `2026-01-02T00:00:0${pass}Z`;
    });
    const finish = await afterMerge(c);
    await assert.rejects(finish(through), { code: "changed_while_reading" });
    assert.equal((await c.calls()).length, 0);
    assert.equal((await finish()).report.result, "sent");
    assert.equal((await finish()).report.result, "already_sent");
    assert.equal((await c.calls()).filter(({ args }) => args.includes("resume")).length, 1);
  }));

for (const agent of ["Claude", "Codex"]) {
  test(agent + " close waits for stable comments, reviews and inline comments before either step", () =>
    lab(async (c) => {
      await removeProjectChat(REPOSITORY, options(c));
      assert.equal((await askPullRequestChat(options(c))).result, "ok");
      assert.equal((await askProjectChat({ ...options(c), create: true })).registered, true);
      const finish = await afterMerge(c, agent === "Codex" ? { implementer } : {});
      const before = (await c.calls()).length;
      const items = Array.from({ length: 100 }, () => c.world.comment("note", outside));
      c.world.comments.length = 0;
      for (const endpoint of ["issues/7/comments", "pulls/7/reviews", "pulls/7/comments"]) {
        let reads = 0;
        const through = async (args, opts) => {
          if (!args.at(-1).endsWith("/" + endpoint + "?per_page=100&page=1")) return c.gh(args, opts);
          reads++;
          const page = items.map((item) => ({ ...item, submitted_at: item.created_at }));
          page[0].body = "change " + reads;
          return { code: 0, stdout: JSON.stringify(page), stderr: "" };
        };
        await assert.rejects(finish(through), { code: "changed_while_reading" });
        assert.equal(reads, 3);
        assert.equal((await c.calls()).length, before);
      }
      c.world.comments.push(...items);
      const first = await finish();
      assert.deepEqual([first.report.result, first.temporary_chat.result], ["sent", "deleted"]);
      const second = await finish();
      assert.deepEqual([second.report.result, second.temporary_chat.result], ["already_sent", "already_deleted"]);
      const calls = (await c.calls()).slice(before);
      for (const action of ["resume", "delete"]) {
        assert.equal(calls.filter(({ args }) => args.includes(action)).length, 1);
      }
    }));
}

test("Codex close still requires independence on a stable PR with no protection marker", () =>
  lab(async (c) => {
    assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: implementer }), options(c)));
    const finish = await afterMerge(c, { implementer });
    const result = await finish();
    assert.equal(result.report.reason, "independence_unverified");
    assert.equal(result.temporary_chat.reason, "independence_unverified");
    assert.equal((await c.calls()).length, 0);
  }));

for (const kind of ["code", "consistency"]) {
  test(kind + " rechecks chat protection before posting even if the new decision is untrusted", () =>
    lab(async (c) => {
      const head = c.world.head;
      if (kind === "consistency") {
        c.world.comment(c.scope() + review("approved", "none", { workflow_id: WORKFLOW, head_sha: head }, { mergeBase: null }));
        c.world.comment(marker("cleanup", { status: "clean", before_head_sha: head, after_head_sha: head, cleanup_items: "none" }));
      }
      const initial = await c.status();
      const file = await c.request(kind, { responds_to: initial.request.responds_to });
      await c.answers("approved", {}, kind === "code" ? "review" : "consistency-review");
      const result = await c.run(file, kind, {
        run: async (command, args, opts) => {
          const answer = await runProcess(command, args, opts);
          if (args.includes("exec")) c.world.comment(review("approved", "none", { workflow_id: WF2 }) + "\n\n" + requestIdLine("a".repeat(32), true), outside);
          return answer;
        },
      });
      assert.equal(result.result, "stale", JSON.stringify(result));
      assert.equal(result.reason, "handoff_changed");
      assert.equal(result.stage, "after_review");
      assert.equal(c.gh.posted.length, 0);
      assert.equal((await c.status()).next, initial.next);
    }));
}

// Inject a transient failure for this test's log paths only. Windows
// permissions and the on-disk records themselves stay unchanged.
async function failLogIO(c, method, operation) {
  const logs = join(c.home, "logs");
  const original = fs[method];
  let hit = false;
  fs[method] = async (path, ...args) => {
    if (path === logs || (String(path).startsWith(logs) && String(path).endsWith("result.json"))) {
      hit = true;
      throw Object.assign(new Error("cannot access log"), { code: "EACCES" });
    }
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    const result = await operation();
    assert.ok(hit, method);
    return result;
  } finally {
    fs[method] = original;
    syncBuiltinESMExports();
  }
}

for (const kind of ["code", "consistency"]) {
  test(kind + " cannot revive a stale approval through status or duplicate detection after a chat protection race", () =>
    lab(async (c) => {
      const head = c.world.head;
      const type = kind === "code" ? "review" : "consistency-review";
      if (kind === "code") {
        await removeProjectChat(REPOSITORY, options(c));
        assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: PROJECT_CHAT }), options(c)));
      } else {
        c.world.comment(c.scope() + review("approved", "none", { workflow_id: WORKFLOW, head_sha: head }, { mergeBase: null }));
        c.world.comment(marker("cleanup", { status: "clean", before_head_sha: head, after_head_sha: head, cleanup_items: "none" }));
      }
      while (c.world.comments.length < 100) c.world.comment("ordinary", outside);
      c.world.nextId = 630; // Keep the next timestamps after the trusted records.
      const request = async () => c.request(kind, { responds_to: (await c.status()).request.responds_to });
      const file = await request();
      await c.answers("approved", {}, type);
      c.world.beforePost = () => {
        c.world.beforePost = null;
        c.world.comment(review("approved", "none", { workflow_id: WF2 }) + "\n\n" + requestIdLine("a".repeat(32), true), outside);
      };
      const raced = await c.run(file, kind);
      assert.deepEqual([raced.result, raced.reason, raced.stage], ["stale", "handoff_changed", "after_post"]);
      const retry = kind === "code" ? "review" : "consistency";
      const state = await c.status();
      const repeated = await c.run(file, kind);
      assert.deepEqual([state.next, repeated.result, repeated.decision], [retry, "stale", undefined]);
      assert.equal(state.guarded, undefined);
      assert.equal(state.ready_if_consistency_is_skipped, false);
      assert.equal(state.final_reports.basis.consistency_event, "none");
      if (kind === "code") assert.equal(state.request.consistency, null);
      assert.equal(c.gh.posted.length, 1);

      const copy = c.world.comments.at(-2);
      const original = copy.body;
      copy.body = "edited";
      c.world.edited.add(copy.node_id);
      // Only evidence about this exact post can invalidate an otherwise
      // ordinary approval after the last visible protection marker is gone.
      const log = join(raced.log, "result.json");
      const raw = await readFile(log, "utf8");
      const other = JSON.parse(raw);
      other.comment.id = "issue_comment:1";
      await writeFile(log, JSON.stringify(other));
      assert.equal((await c.status()).next, kind === "code" ? "cleanup" : "final_confirmation");
      await writeFile(log, raw);
      const retryState = async () => [(await c.status()).next, (await c.run(file, kind)).result];
      for (const method of ["readdir", "readFile"]) {
        assert.deepEqual(await failLogIO(c, method, retryState), [retry, "stale"]);
      }
      assert.deepEqual(await retryState(), [retry, "stale"]);
      // With the copy still edited, keep the old registration for the retry.
      const calls = (await c.calls()).length;
      if (kind === "consistency") {
        const blocked = await c.run(await request(), kind);
        assert.equal(blocked.reason, "independence_unverified");
        assert.equal((await readProjectChatId(REPOSITORY, options(c))).chatId, PROJECT_CHAT);
      }

      // A new request with an independent chat can proceed, including on
      // replay. A missing or incomplete receipt cannot authorize the same.
      if (kind === "consistency") await removeProjectChat(REPOSITORY, options(c));
      const freshFile = await request();
      await c.answers("approved", kind === "code" ? { workflow_id: "33333333-3333-4333-8333-333333333333" } : {}, type);
      const fresh = await c.run(freshFile, kind);
      assert.equal(fresh.result, "posted", JSON.stringify(fresh));
      assert.equal(fresh.independence_verified, true);
      assert.equal((await c.status()).next, kind === "code" ? "cleanup" : "final_confirmation");
      assert.equal((await c.run(freshFile, kind)).result, "duplicate");
      if (kind === "code") assert.equal(fresh.chat, "replaced");
      assert.equal((await c.calls()).slice(calls).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
      copy.body = original;
      assert.equal((await c.status({ home: join(c.directory, "empty") })).next, retry);
      copy.body = "edited";
      const receipt = join(fresh.log, "result.json");
      const saved = JSON.parse(await readFile(receipt, "utf8"));
      delete saved.independence_verified;
      await writeFile(receipt, JSON.stringify(saved));
      assert.equal((await c.status()).next, retry);
      assert.equal((await c.run(freshFile, kind)).result, "stale");
      assert.equal(c.gh.posted.length, 2);
    }));
}

for (const kind of ["code", "consistency"]) {
  for (const scenario of ["approved", "changes_requested", "log write failure"]) {
    test(kind + " restores findings after a chat protection race on " + scenario, () =>
      lab(async (c) => {
        const head = c.world.head;
        const type = kind === "code" ? "review" : "consistency-review";
        if (kind === "consistency") {
          c.world.comment(c.scope() + review("approved", "none", { workflow_id: WORKFLOW, head_sha: head }, { mergeBase: null }));
          c.world.comment(marker("cleanup", { status: "clean", before_head_sha: head, after_head_sha: head, cleanup_items: "none" }));
        }
        await c.answers("changes_requested", { finding_statuses: "F1=open" }, type);
        const first = await c.run(await c.request(kind, { responds_to: (await c.status()).request.responds_to }), kind);
        assert.equal(first.result, "posted", JSON.stringify(first));
        const reply = c.world.comment(followup("applied", "F1=applied", { workflow_id: WORKFLOW, reviewed_head_sha: head, result_head_sha: head }));
        const input = { workflow_id: WORKFLOW, responds_to: "issue_comment:" + reply.id };
        const mixed = scenario !== "approved";
        const lost = scenario === "log write failure";
        await c.answers(mixed ? "changes_requested" : "approved", { finding_statuses: mixed ? "F1=resolved,F2=open" : "F1=resolved" }, type);
        c.world.beforePost = () => {
          c.world.beforePost = null;
          c.world.comment(review("approved", "none", { workflow_id: WF2 }) + "\n\n" + requestIdLine("a".repeat(32), true), outside);
        };
        const original = await c.request(kind, input);
        const late = lost ? await failLogIO(c, "writeFile", () => c.run(original, kind)) : await c.run(original, kind);
        if (lost) assert.equal(late.log, null);
        assert.deepEqual([late.result, late.reason, late.stage], ["stale", "handoff_changed", "after_post"]);
        const copy = c.world.comments.at(-2);
        if (mixed) c.world.comment(followup("applied", "F2=applied", { workflow_id: WORKFLOW, reviewed_head_sha: head, result_head_sha: head }));
        const responds_to = (await c.status()).request.responds_to;
        await removeProjectChat(REPOSITORY, options(c));
        const other = { home: join(c.directory, "another-installation") };
        for (const second of [false, true]) {
          if (second && !lost) c.world.comments.splice(c.world.comments.indexOf(copy), 1);
          const options = second && lost ? other : {};
          assert.equal((await c.run(original, kind, options)).result, "stale");
          const status = await c.status(options);
          assert.equal(status.guarded, undefined);
          const side = kind === "code" ? status.review : status.consistency;
          const next = status.request[kind];
          assert.deepEqual(next.carried, [{ workflow_id: WORKFLOW, id: "F1", event: first.comment.id }]);
          assert.equal(side.recheck[0].followup, input.responds_to);
          const retry = await c.request(kind, { responds_to, workflow_id: next.workflow_id });
          assert.equal((await c.run(retry, kind, options)).reason, "carried_findings_changed");
        }
        const next = (await c.status()).request[kind];
        const mapping = "F1=" + first.comment.id + "/F1";
        const file = await c.request(kind, { responds_to, workflow_id: next.workflow_id, carried_findings: mapping });
        const workflow_id = next.workflow_id === "new" ? WF2 : next.workflow_id;
        await c.answers("approved", { workflow_id, finding_statuses: mixed ? "F2=resolved" : "none" }, type);
        assert.equal((await c.run(file, kind)).reason, "open_finding_not_named");
        assert.equal(c.gh.posted.length, 2);
        await c.answers("approved", { workflow_id, finding_statuses: mixed ? "F1=resolved,F2=resolved" : "F1=resolved" }, type);
        await showMapping(c, mapping);
        const verified = await c.run(file, kind);
        assert.equal(verified.result, "posted", JSON.stringify(verified));
        assert.equal(verified.independence_verified, true);
        assert.equal(c.gh.posted.length, 3);
        assert.equal((await c.status()).next, kind === "code" ? "cleanup" : "final_confirmation");
      }));
  }
}

test("close keeps both legacy registrations after a local race and removal of the copy", () =>
  lab(async (c) => {
    await c.answers("approved");
    c.world.beforePost = () => {
      c.world.comment(review("approved", "none", { workflow_id: WF2 }) + "\n\n" + requestIdLine("a".repeat(32), true), outside);
    };
    const late = await c.run(await c.request());
    assert.equal(late.reason, "handoff_changed");
    c.world.comments.splice(-2, 1);
    await c.setState({ chats: [PROJECT_CHAT, implementer] });
    assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: implementer }), options(c)));
    const finish = await afterMerge(c);
    const calls = (await c.calls()).length;
    for (const method of [null, "readdir", "readFile", null]) {
      const result = method ? await failLogIO(c, method, finish) : await finish();
      assert.equal(result.report.reason, "independence_unverified");
      assert.equal(result.temporary_chat.reason, "independence_unverified");
      assert.equal((await readProjectChatId(REPOSITORY, options(c))).chatId, PROJECT_CHAT);
      assert.equal((await readPullRequestChat(REPOSITORY, 7, options(c))).entry.chat_id, implementer);
    }
    assert.equal((await c.calls()).slice(calls).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
  }));

async function holdIssue(c) {
  const comments = [];
  const through = async (args, opts) => {
    const path = args.at(-1).split("?")[0];
    const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
    if (path.endsWith("/issues/81")) return ok({ state: "open", title: "Issue", body: "terms" });
    if (path.endsWith("/issues/81/comments")) return ok(comments);
    if (path.endsWith("/issues/81/timeline")) return ok([]);
    const response = await c.gh(args, opts);
    if (!path.endsWith("/pulls/7")) return response;
    return ok({ ...JSON.parse(response.stdout), body: marker("issue-link", { issue: 81, scope: "partial" }) });
  };
  const issue = await readIssue(through, { owner: "example", repo: "project", number: 81 });
  c.world.comment(userRequest("waiting", { workflow_id: "none", head_sha: issue.status.target.issue_version }));
  comments.push(c.world.comments.pop());
  return { comments, through };
}

test("appending to a protected review keeps the Issue hold across implementers without trusting the edit", () =>
  lab(async (c) => {
    await switchHome(c);
    const post = c.gh.posted[0];
    const original = post.body;
    c.world.edited.add(post.node_id);
    const { comments, through } = await holdIssue(c);
    const file = await c.request();
    const before = (await c.calls()).length;
    for (const body of ["note\n" + original, original + "\nnote", original.trimEnd() + "note"]) {
      post.body = body;
      for (const role of [{}, { implementer }]) {
        const state = await c.status(role, through);
        assert.equal(state.events[0].used, false);
        assert.equal(state.guarded, true);
        assert.equal(state.next, "user");
        assert.ok(state.state_reasons.includes("handoff_blocked"));
        assert.equal((await c.run(file, "code", { ...role, through })).reason, "handoff_blocked");
      }
    }
    comments.length = 0;
    const ready = await c.status({}, through);
    assert.equal(ready.next, "review");
    const retry = await c.request("code", { handoff_sha: ready.handoff.sha, outside_decision: ready.request.outside_decision });
    assert.equal((await c.run(retry, "code", { through })).reason, "independence_unverified");
    assert.equal(c.gh.posted.length, 1);
    assert.equal((await c.calls()).slice(before).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
  }));

for (const permission of ["retained", "lost"]) {
  test("appending to a protected review keeps both legacy registrations on close, permission " + permission, () =>
    lab(async (c) => {
      await switchHome(c);
      const post = c.gh.posted[0];
      post.body += "\n追加の説明";
      c.world.edited.add(post.node_id);
      if (permission === "lost") post.user = outside.user;
      const state = await c.status();
      assert.equal(state.guarded, permission === "lost" ? undefined : true);
      assert.equal(state.events[0].used, false);
      assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: implementer }), options(c)));
      const finish = await afterMerge(c);
      const before = (await c.calls()).length;
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await finish();
        assert.equal(result.report.reason, "independence_unverified");
        assert.equal(result.temporary_chat.reason, "independence_unverified");
        assert.equal((await readProjectChatId(REPOSITORY, options(c))).chatId, PROJECT_CHAT);
        assert.equal((await readPullRequestChat(REPOSITORY, 7, options(c))).entry.chat_id, implementer);
      }
      assert.equal((await c.calls()).slice(before).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
    }));
}

for (const kind of ["code", "consistency"]) {
  async function prepare(c, protect) {
    if (protect) await removeProjectChat(REPOSITORY, options(c));
    if (kind === "consistency") {
      const head = c.world.head;
      c.world.comment(c.scope() + review("approved", "none", { workflow_id: WORKFLOW, head_sha: head }, { mergeBase: null }));
      c.world.comment(marker("cleanup", { status: "clean", before_head_sha: head, after_head_sha: head, cleanup_items: "none" }));
    }
    const input = { responds_to: (await c.status()).request.responds_to };
    await c.answers("approved", {}, kind === "code" ? "review" : "consistency-review");
    return protect ? guarded(c, kind, input) : c.request(kind, input);
  }

  test(kind + " keeps a linked Issue hold when a fenced request with open findings loses its basis", () =>
    lab(async (c) => {
      c.world.comment("implementation terms");
      const file = await prepare(c, true);
      const basis = c.world.comments.at(-1);
      await c.answers("changes_requested", { finding_statuses: "F1=open" }, kind === "code" ? "review" : "consistency-review");
      const result = await c.run(file, kind, { implementer });
      assert.equal(result.result, "posted", JSON.stringify(result));
      const post = c.gh.posted[0];
      post.body = post.body.replace("Reviewer: Codex", "~~~\nReviewer: Codex");
      const { through } = await holdIssue(c);
      for (const change of ["edit", "delete"]) {
        if (change === "edit") c.world.edited.add(basis.node_id);
        else {
          c.world.comments.splice(c.world.comments.indexOf(basis), 1);
          post.body += "\n~~~";
        }
        const state = await c.status({}, through);
        assert.equal(state.guarded, true);
        assert.equal(state.next, "user");
        assert.ok(state.state_reasons.includes("handoff_blocked"));
      }
    }));

  for (const protect of [true, false]) {
    test(kind + " reports a conflicting external approval during posting, protected " + protect, () =>
      lab(async (c) => {
        const file = await prepare(c, protect);
        await c.answers("changes_requested", { finding_statuses: "F1=open" }, kind === "code" ? "review" : "consistency-review");
        const through = (args, opts) => args.at(-1).endsWith("/collaborators/second/permission")
          ? { code: 0, stdout: JSON.stringify({ permission: "write", user: { permissions: { push: true } } }), stderr: "" } : c.gh(args, opts);
        let incoming;
        c.world.onPost = () => {
          const fields = { workflow_id: WORKFLOW, head_sha: c.world.head, finding_statuses: "F1=resolved" };
          const approval = kind === "code"
            ? c.scope() + review("approved", "F1=resolved", fields, { mergeBase: null })
            : consistency("approved", { ...fields, base_sha: c.world.base });
          incoming = c.world.comment(approval + "\n~~~\n" + requestIdLine("a".repeat(32), true) + "\n~~~", { user: { login: "second", type: "User" } });
        };
        const result = await c.run(file, kind, { through, ...(protect ? { implementer } : {}) });
        assert.deepEqual([result.result, result.reason, result.stage], ["stale", "outside_decision", "after_post"]);
        const state = await c.status({}, through);
        assert.deepEqual(state.unexpected_decisions, ["issue_comment:" + incoming.id]);
        assert.equal(state.events.at(-1).used, false);
        assert.equal(state.request.outside_decision, "issue_comment:" + incoming.id);
        assert.notEqual(state.next, "final_confirmation");
        if (!protect) {
          // An outside decision and a change of protection arrived together.
          // The latter must survive removal of the outside post.
          c.world.comments.splice(c.world.comments.indexOf(incoming), 1);
          await c.setState({ chats: [PROJECT_CHAT, implementer] });
          assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: implementer }), options(c)));
          const finish = await afterMerge(c);
          const closed = await finish();
          assert.equal(closed.report.reason, "independence_unverified");
          assert.equal(closed.temporary_chat.reason, "independence_unverified");
        }
      }));
  }

  for (const scenario of ["missing", "missing after conflict", "missing with copy", "missing with example", "no push permission", "protected without permission"]) {
    test(kind + " holds an unverified request before retry, " + scenario, () =>
      lab(async (c) => {
        const missing = scenario.startsWith("missing");
        const protect = scenario === "protected without permission";
        const file = await prepare(c, protect);
        if (!missing && !protect) await removeProjectChat(REPOSITORY, options(c));
        if (!missing) c.world.poster = "outsider";
        let incoming;
        if (missing && scenario !== "missing") {
          c.world.onPost = () => {
            incoming = c.world.comment(review("approved", "none", { workflow_id: WF2, head_sha: c.world.head }) +
              "\n~~~\n" + requestIdLine("a".repeat(32), true) + "\n~~~");
          };
        }
        const through = async (args, opts) => {
          const response = await c.gh(args, opts);
          if (!missing || args.includes("POST") || !args.at(-1).split("?")[0].endsWith("/issues/7/comments")) return response;
          return { ...response, stdout: JSON.stringify(JSON.parse(response.stdout).filter(({ id }) => !c.gh.posted.some((item) => item.id === id))) };
        };
        const launch = { through, ...(protect ? { implementer } : {}) };
        const first = await c.run(file, kind, launch);
        assert.deepEqual([first.result, first.reason], ["failed", "post_not_verified"]);
        if (incoming) c.world.comments.splice(c.world.comments.indexOf(incoming), 1);
        if (scenario === "missing with copy") c.world.comment(c.gh.posted[0].body, outside);
        if (scenario === "missing with example") {
          const other = kind === "code" ? consistency("approved") : review("approved");
          c.world.comment(other + "\n~~~\n" + requestIdLine(first.request_id) + "\n~~~", outside);
        }
        if (kind === "code") await c.answers("approved", { workflow_id: WF2 });
        const before = (await c.calls()).length;
        if (scenario === "missing") {
          const path = join(first.log, "result.json");
          const record = JSON.parse(await readFile(path, "utf8"));
          const evidence = () => chatEvidence(snapshot([], { repository: REPOSITORY }), c.home);
          assert.equal((await evidence()).pending.has(first.request_id), true);
          for (const changed of [
            { target: { ...record.target, repository: "other/project" } },
            { target: { ...record.target, number: 8 } },
            { kind: kind === "code" ? "consistency" : "code" },
            { request_id: record.request_id.slice(0, -1) + (record.request_id.endsWith("0") ? "1" : "0") },
            { comment: null },
          ]) {
            await writeFile(path, JSON.stringify({ ...record, ...changed }));
            assert.equal((await evidence()).pending.has(first.request_id), false);
          }
          await writeFile(path, JSON.stringify(record));
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          const retry = await c.run(file, kind, launch);
          assert.deepEqual([retry.result, retry.reason, retry.stage], ["failed", "post_not_verified", "before_review"]);
        }
        assert.equal(c.gh.posted.length, 1);
        assert.equal((await c.calls()).length, before);
        if (!missing) return;
        await c.setState({ chats: [PROJECT_CHAT, implementer] });
        assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: implementer }), options(c)));
        const finish = await afterMerge(c);
        const closed = await finish(through);
        assert.equal(closed.report.reason, "independence_unverified");
        assert.equal(closed.temporary_chat.reason, "independence_unverified");
        assert.equal((await c.calls()).slice(before).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
      }));
  }

  for (const failure of ["delayed", "edited", "unavailable"]) {
    test(kind + " retains a failed post verification after a simultaneous outside approval, " + failure, () =>
      lab(async (c) => {
        const file = await prepare(c, false);
        let incoming;
        c.world.onPost = () => {
          incoming = c.world.comment(review("approved", "none", { workflow_id: WF2, head_sha: c.world.head }) +
            "\n~~~\n" + requestIdLine("a".repeat(32), true) + "\n~~~");
          if (failure === "edited") c.gh.posted[0].body += "\n追加";
        };
        const through = async (args, opts) => {
          const result = await c.gh(args, opts);
          if (!incoming || args.includes("POST") || !args.at(-1).split("?")[0].endsWith("/issues/7/comments")) return result;
          if (failure === "unavailable") return { code: 1, stderr: "offline", stdout: "" };
          if (failure !== "delayed") return result;
          return { ...result, stdout: JSON.stringify(JSON.parse(result.stdout).filter(({ id }) => id !== c.gh.posted[0].id)) };
        };
        const result = await c.run(file, kind, { through });
        assert.deepEqual([result.result, result.reason], ["failed", "post_not_verified"]);
        c.world.comments.splice(c.world.comments.indexOf(incoming), 1);
        const status = await c.status();
        assert.equal(status.next, kind === "code" ? "review" : "consistency");
        assert.equal((await c.run(file, kind)).result, "stale");
        assert.equal(c.gh.posted.length, 1);
        const saved = JSON.parse(await readFile(join(result.log, "result.json"), "utf8"));
        assert.equal(saved.stage, "after_post");
        if (failure !== "unavailable") assert.equal(saved.handoff_changed, true);
        if (failure === "delayed") {
          const path = join(result.log, "result.json");
          // The same failure from an earlier helper, without the new fields.
          delete saved.stage;
          delete saved.handoff_changed;
          await writeFile(path, JSON.stringify({ ...saved, comment: { id: "issue_comment:1" } }));
          assert.equal((await c.status()).next, kind === "code" ? "cleanup" : "final_confirmation");
          await writeFile(path, JSON.stringify(saved));
          assert.equal((await c.status()).next, status.next);
          assert.equal((await c.run(file, kind)).result, "stale");
        }
        await c.setState({ chats: [PROJECT_CHAT, implementer] });
        assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: implementer }), options(c)));
        const finish = await afterMerge(c);
        const calls = (await c.calls()).length;
        const closed = await finish();
        assert.equal(closed.report.reason, "independence_unverified");
        assert.equal(closed.temporary_chat.reason, "independence_unverified");
        assert.equal((await c.calls()).slice(calls).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
      }));
  }

  test(kind + " keeps a local race after an ordinary footer gains text and the copy is removed", () =>
    lab(async (c) => {
      const file = await prepare(c, false);
      c.world.beforePost = () => {
        c.world.comment(review("approved", "none", { workflow_id: WF2 }) + "\n\n" + requestIdLine("a".repeat(32), true), outside);
      };
      const late = await c.run(file, kind);
      assert.deepEqual([late.reason, late.stage], ["handoff_changed", "after_post"]);
      c.world.comments.splice(-2, 1);
      const post = c.gh.posted[0];
      c.world.edited.add(post.node_id);
      const original = post.body.trimEnd();
      await c.setState({ chats: [PROJECT_CHAT, implementer] });
      assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: implementer }), options(c)));
      const finish = await afterMerge(c);
      const calls = (await c.calls()).length;
      const extra = "\n" + followup("applied");
      const range = original.split("\n").find((line) => line.startsWith("- PR 全体の差分:"));
      const suffixes = ["\n追記", "追記", "\n" + requestIdLine("b".repeat(32)), extra, "\n" + review("approved")];
      if (kind === "code") {
        assert.ok(range);
        suffixes.unshift("\n" + range);
      }
      for (const suffix of suffixes) {
        post.body = original + suffix;
        const result = await finish();
        assert.equal(result.report.reason, "independence_unverified");
        assert.equal(result.temporary_chat.reason, "independence_unverified");
      }
      assert.equal((await c.calls()).slice(calls).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
    }));

  test(kind + " keeps a legacy footer below an unclosed fence on edit, replay and close", () =>
    lab(async (c) => {
      const file = await prepare(c, true);
      const first = await c.run(file, kind, { implementer });
      assert.equal(first.result, "posted", JSON.stringify(first));
      const post = c.gh.posted[0];
      post.body = post.body.replace("Reviewer: Codex", "~~~\nReviewer: Codex");
      assert.equal((await c.status()).guarded, true);
      post.body += "\n追記";
      assert.equal((await c.status()).guarded, true);
      post.body += "\n~~~\n";
      const state = await c.status();
      assert.equal(state.guarded, true);
      assert.equal(state.events.at(-1).used, false);
      assert.equal(state.request[kind].previous_review, first.comment.id);
      assert.equal((await c.run(file, kind, { implementer })).result, "stale");
      assert.equal(c.gh.posted.length, 1);
      c.world.edited.add(post.node_id);
      assert.equal((await c.status()).guarded, true);
      await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: c.home });
      await c.setState({ chats: [PROJECT_CHAT, implementer] });
      assert.ok(await keepInNote(REPOSITORY, 7, () => ({ chat_id: implementer }), options(c)));
      const finish = await afterMerge(c);
      const calls = (await c.calls()).length;
      const result = await finish();
      assert.equal(result.report.reason, "independence_unverified");
      assert.equal(result.temporary_chat.reason, "independence_unverified");
      assert.equal((await c.calls()).slice(calls).some(({ args }) => args.includes("resume") || args.includes("delete")), false);
    }));

  test(kind + " rejects a replay after a footer gains text even when edit history is unavailable", () =>
    lab(async (c) => {
      const file = await prepare(c, true);
      const first = await c.run(file, kind, { implementer });
      assert.equal(first.result, "posted", JSON.stringify(first));
      const post = c.gh.posted[0];
      post.body += "\n追記";
      c.world.edited.add(post.node_id);
      const through = (args, opts) => args[1] === "graphql" && opts.input.includes("lastEditedAt")
        ? { code: 1, stdout: "", stderr: "unavailable" } : c.gh(args, opts);
      const state = await c.status({ implementer }, through);
      assert.ok(state.diagnostics.some(({ problem }) => problem === "edit_status_from_rest_timestamps"));
      if (kind === "code") await c.answers("approved", { workflow_id: WF2 });
      const retry = await c.run(file, kind, { implementer, through });
      assert.equal(retry.result, "stale", JSON.stringify(retry));
      assert.equal(state.request[kind].previous_review, first.comment.id);
      assert.equal((await c.status({ implementer })).request[kind].previous_review, first.comment.id);
      assert.equal(c.gh.posted.length, 1);
    }));
}
