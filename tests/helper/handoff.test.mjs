import assert from "node:assert/strict";
import { appendFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { askPullRequestChat, askProjectChat, deletePullRequestChat, whyNoProjectChat } from "../../skills/dev-cycle/scripts/lib/chats.mjs";
import { keepIndependent } from "../../skills/dev-cycle/scripts/lib/independence.mjs";
import { readPullRequestChat, removeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { handoffState } from "../../skills/dev-cycle/scripts/lib/review.mjs";
import { lab, PROJECT_CHAT, REPOSITORY } from "./review-lab.mjs";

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

test("guarded review posts only once and starts fresh if another conversation used the chat", () =>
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

test("reject inherited conversation metadata and extra turns on new and resumed runs", async () => {
  const id = PROJECT_CHAT;
  for (const turns of [[], [{ id: "prior" }]]) {
    const before = { turns, raw: "prior" };
    const after = { turns: [...turns, { id: "current" }], raw: "prior+current" };
    for (const meta of [{ forked_from_id: "indirect" }, { attached_to_thread_id: "side" }, { parent_thread_id: "parent" }, { source: { subagent: {} } }]) {
      assert.equal(await keepIndependent({ implementer }, id, before, { ...after, meta: { id, ...meta } }), false);
    }
    assert.equal(await keepIndependent({ implementer }, id, before, { ...after, meta: { id }, turns: [...after.turns, { id: "another" }] }), false);
  }
});

test("linked Issue waits and refusals take precedence over PR followup, and changed terms invalidate the read", async () => {
  const pr = { next: "followup", target: { issue_links: [{ issue: 81, scope: "partial" }] }, user_requests: [], diagnostics: [] };
  const issue = { target: { issue_version: "v1", state: "open" }, user_requests: [] };
  for (const state of ["waiting", "declined"]) {
    assert.equal(await handoffState(pr, async () => ({ ...issue, next: "user", user_requests: [{ state, blocking: true }] })), null);
  }
  const first = await handoffState(pr, async () => issue);
  assert.notEqual(first, null);
  issue.target.issue_version = "v2";
  assert.notEqual(await handoffState(pr, async () => issue), first);
});
