import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { close } from "../../skills/dev-cycle/scripts/lib/close.mjs";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { readProjectChatId, removeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { cleanup, review } from "./fixtures.mjs";
import { lab, PROJECT_CHAT, REPOSITORY } from "./review-lab.mjs";

const recordFile = (context, id) => join(context.codexHome, "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-00-${id}.jsonl`);

// Start without the lab's pre-existing registration. The code review
// and cleanup are already on the pull request.
async function prepare(context) {
  const { home, world } = context;
  await removeProjectChat(REPOSITORY, { home });
  world.comment(review("approved", "none", { head_sha: world.head }, { mergeBase: context.origin.base }));
  world.comment(cleanup("clean", { before_head_sha: world.head, after_head_sha: world.head }));
  await context.answers("approved", {}, "consistency-review");
  return async (options = {}) => {
    const { request } = await context.status();
    const file = await context.request("consistency", { responds_to: request.responds_to, previous_review: request.consistency.previous_review });
    return context.run(file, "consistency", options);
  };
}

// A completed user turn that did not go through the helper. The registration
// stays exactly the same, and Codex still knows the chat.
const message = "別の PR の実装を始めてください。";
async function addUserTurn(file) {
  const turn_id = "12345678-1111-4222-8333-123456789abc";
  const entry = (type, payload) => JSON.stringify({ timestamp: "2026-01-01T00:01:00.000Z", type, payload });
  const lines = [
    entry("event_msg", { type: "task_started", turn_id }),
    entry("turn_context", { turn_id, model: "model-by-default" }),
    entry("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: message }] }),
    entry("event_msg", { type: "item_completed", turn_id, item: { type: "UserMessage", content: [{ type: "text", text: message }] } }),
    entry("event_msg", { type: "task_complete", turn_id }),
  ];
  await appendFile(file, `${lines.join("\n")}\n`);
}

test("an unrelated turn after a normal project chat resume stops both a consistency check and the merge report", async () => {
  await lab(async (context) => {
    const { home, tmpRoot, source, world, gh } = context;
    const check = await prepare(context);
    const first = await check();
    assert.deepEqual([first.result, first.chat, first.project_chat_registered], ["posted", "project_new", true], JSON.stringify(first));
    const resumed = await check();
    assert.deepEqual([resumed.result, resumed.chat], ["posted", "project"], JSON.stringify(resumed));
    const registration = await readProjectChatId(REPOSITORY, { home });
    const { chatId } = registration;
    assert.notEqual(chatId, PROJECT_CHAT);
    const before = await context.calls();
    assert.deepEqual(before.map(({ args }) => args[0]), ["exec", "exec"]);
    assert.ok(!before[0].args.includes("resume"));
    assert.deepEqual(before[1].args.slice(-3), ["resume", chatId, "-"]);

    const history = recordFile(context, chatId);
    assert.equal(JSON.parse((await readFile(history, "utf8")).split("\n")[0]).payload.id, chatId);
    await addUserTurn(history);
    const changed = await readFile(history, "utf8");
    const blocked = await check();
    world.merged = true;
    const reportFile = join(context.directory, "report.md");
    await writeFile(reportFile, "マージしました。\n");
    const closed = await close(gh, { target: { number: 7 }, repository: null, reportFile }, { home, tmpRoot, source });

    assert.deepEqual(
      [blocked.result, blocked.reason, closed.result, closed.report.result, closed.report.reason],
      ["no_project_chat", "chat_history_unverified", "partial", "failed", "chat_history_unverified"],
    );
    assert.deepEqual(await context.calls(), before);
    assert.equal(gh.posted.length, 2);
    assert.deepEqual(await readProjectChatId(REPOSITORY, { home }), registration);
    assert.equal(await readFile(history, "utf8"), changed);
    const visible = JSON.stringify([gh.posted, blocked, closed]);
    assert.ok(!visible.includes(chatId) && !visible.includes(message));
  });
});

test("a fork cannot establish an independent project chat even on the first consistency check", async () => {
  await lab(async (context) => {
    const check = await prepare(context);
    const registration = () => readProjectChatId(REPOSITORY, { home: context.home });
    const before = await registration();
    assert.equal(before.chatId, null);
    let fork;
    const result = await check({
      // The stand-in returned a new id, but the record says it inherited
      // another chat. No previous digest exists to detect a change.
      run: async (command, args, options) => {
        const outcome = await runProcess(command, args, options);
        if (args.includes("exec")) {
          fork = (await context.state()).chats.find((id) => id !== PROJECT_CHAT);
          const file = recordFile(context, fork);
          const lines = (await readFile(file, "utf8")).split("\n");
          const meta = JSON.parse(lines[0]);
          assert.equal(meta.payload.id, fork);
          meta.payload.forked_from_id = PROJECT_CHAT;
          lines[0] = JSON.stringify(meta);
          await writeFile(file, lines.join("\n"));
        }
        return outcome;
      },
    });
    assert.ok(fork);
    assert.deepEqual([result.result, result.reason], ["no_project_chat", "chat_history_unverified"]);
    assert.deepEqual(await registration(), before);
    assert.deepEqual(context.gh.posted, []);
    assert.deepEqual((await context.calls()).map(({ args }) => args[0]), ["exec"]);
    assert.ok((await context.state()).chats.includes(fork));
    assert.ok(!JSON.stringify(result).includes(fork) && !JSON.stringify(result).includes(PROJECT_CHAT));
  });
});
