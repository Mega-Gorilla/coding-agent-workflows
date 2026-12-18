import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import fs, { writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { projectChat } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { close } from "../../skills/dev-cycle/scripts/lib/close.mjs";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { readProjectChatId, readPullRequestChat, removeProjectChat, writeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { cleanup, review } from "./fixtures.mjs";
import { lab, PROJECT_CHAT, REPOSITORY } from "./review-lab.mjs";

async function check(context, launch) {
  const { world } = context;
  world.comment(review("approved", "none", { head_sha: world.head }, { mergeBase: context.origin.base }));
  world.comment(cleanup("clean", { before_head_sha: world.head, after_head_sha: world.head }));
  await context.answers("approved", {}, "consistency-review");
  const file = await context.request("consistency", { responds_to: (await context.status()).request.responds_to });
  return context.run(file, "consistency", launch);
}

async function report({ home, tmpRoot, directory, world, gh }, launch) {
  world.merged = true;
  const reportFile = join(directory, "report.md");
  await writeFile(reportFile, "マージしました。\n");
  return close(gh, { target: { number: 7 }, repository: null, reportFile }, { home, tmpRoot, ...launch });
}

// Repeat the seed's user input as a separate, completed turn.
function addTurn(file) {
  const turn_id = randomUUID();
  const [, ...turn] = readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  for (const { payload } of turn) {
    if (payload.turn_id) payload.turn_id = turn_id;
  }
  appendFileSync(file, turn.map((item) => `${JSON.stringify(item)}\n`).join(""));
}

// Finish the other helper's change during lookup, without timing a sleep
// against the run. It sees only the lab's registration and synthetic home.
function changeRegistration({ home, source }, ...args) {
  const bridge = fileURLToPath(new URL("../../skills/dev-cycle/scripts/bridge.mjs", import.meta.url));
  const out = execFileSync(process.execPath, [bridge, "project-chat", "--repo", REPOSITORY, ...args], {
    encoding: "utf8", env: { ...source, CODING_AGENT_BRIDGE_HOME: home }, timeout: 15_000,
  });
  assert.equal(JSON.parse(out).changed, true);
}

// Interrupt one operation on a test file. Restore the built-in before
// running the next test.
async function duringFile(method, matches, interrupt, action) {
  const original = fs[method];
  let intercepted = false;
  fs[method] = async (path, ...args) => {
    if (!intercepted && typeof path === "string" && matches(path)) {
      intercepted = true;
      await interrupt();
    }
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    const value = await action();
    assert.equal(intercepted, true);
    return value;
  } finally {
    fs[method] = original;
    syncBuiltinESMExports();
  }
}

function duringHash(home, method, interrupt, action) {
  return duringFile(method, (path) => dirname(path) === join(home, "logs", "project-history"), interrupt, action);
}

for (const send of [check, report]) {
  test(`a ${send.name} sends nothing when a new turn arrives while reading the saved hash`, async () => {
    await lab(async (context) => {
      const { home, source, projectRecord } = context;
      const outcome = await duringHash(home, "readFile", () => addTurn(projectRecord), () => send(context, { source }));
      assert.equal((await context.calls()).length, 0);
      assert.equal(context.gh.posted.length, 0);
      assert.equal((outcome.report ?? outcome).reason, "chat_history_unverified");
      assert.equal(outcome.report?.delivery_unknown, undefined);
      assert.equal((await readPullRequestChat(REPOSITORY, 7, { home })).entry?.reported_at, undefined);
    });
  });

  for (const change of send === check ? ["another turn", "unregister", "register"] : ["another turn", "unregister"]) {
    test(`a ${send.name} sends nothing if ${change} happens during the final Codex lookup`, async () => {
      await lab(async (context) => {
        const { home } = context;
        if (change === "register") await removeProjectChat(REPOSITORY, { home });
        const registration = await readProjectChatId(REPOSITORY, { home });
        let ready = false;
        let changed = false;
        const source = {
          ...context.source,
          get CODING_AGENT_BRIDGE_CODEX() {
            if (ready && !changed) {
              changed = true;
              if (change === "unregister") changeRegistration(context, "--unregister", "--revision", registration.revision);
              else if (change === "register") changeRegistration(context, PROJECT_CHAT);
              else addTurn(context.projectRecord);
            }
            return context.source.CODING_AGENT_BRIDGE_CODEX;
          },
        };
        const run = async (command, args, options) => {
          const result = await runProcess(command, args, options);
          // The first lookup after the config check is for exec resume.
          if (args.includes("app-server") && options.input.includes('"config/read"')) ready = true;
          return result;
        };
        const outcome = await send(context, { source, run });
        assert.equal(changed, true);
        assert.deepEqual((await context.calls()).map(({ args }) => args[0]), []);
        assert.equal(context.gh.posted.length, 0);
        assert.equal((await readPullRequestChat(REPOSITORY, 7, { home })).entry?.reported_at, undefined);
        const after = await readProjectChatId(REPOSITORY, { home });
        if (change === "register") {
          assert.equal(after.chatId, PROJECT_CHAT);
          assert.deepEqual([outcome.result, outcome.reason, outcome.chat], ["failed", "registration_changed", "none"]);
          return;
        }
        if (change === "unregister") assert.equal(after.chatId, null);
        else assert.deepEqual(after, registration);
        const reason = change === "unregister" ? "registration_changed" : "chat_history_unverified";
        if (send === check) assert.deepEqual([outcome.result, outcome.reason], [change === "unregister" ? "failed" : "no_project_chat", reason]);
        else assert.deepEqual([outcome.result, outcome.report.reason], ["partial", reason]);
      });
    });
  }
}

test("registering and removing a chat during preparation still prevents a first launch", async () => {
  await lab(async (context) => {
    const { home } = context;
    await removeProjectChat(REPOSITORY, { home });
    const before = await readProjectChatId(REPOSITORY, { home });
    const run = async (command, args, options) => {
      const result = await runProcess(command, args, options);
      if (args.includes("app-server") && options.input.includes('"config/read"')) {
        changeRegistration(context, PROJECT_CHAT);
        await removeProjectChat(REPOSITORY, { home });
      }
      return result;
    };
    const outcome = await check(context, { run });
    const after = await readProjectChatId(REPOSITORY, { home });
    assert.equal(after.chatId, null);
    assert.notEqual(before.revision, after.revision);
    assert.deepEqual([outcome.result, outcome.reason], ["failed", "registration_changed"]);
    assert.equal((await context.calls()).length, 0);
    assert.equal(context.gh.posted.length, 0);
  });
});

test("a failed first history write gives the revision for removing only the newly registered chat", async () => {
  await lab(async (context) => {
    const { gh, home } = context;
    await removeProjectChat(REPOSITORY, { home });
    await writeProjectChat("example/other", PROJECT_CHAT, { home });
    const other = await readProjectChatId("example/other", { home });
    const fail = () => { throw new Error("cannot write the first history hash"); };
    const outcome = await duringHash(home, "writeFile", fail, () => check(context));
    const saved = await readProjectChatId(REPOSITORY, { home });
    assert.deepEqual([outcome.result, outcome.reason, outcome.project_chat_registered], ["no_project_chat", "chat_history_unverified", true]);
    assert.equal(gh.posted.length, 0);
    assert.equal((await context.calls()).length, 1);
    assert.ok(saved.chatId && !JSON.stringify(outcome).includes(saved.chatId));
    assert.equal(outcome.project_chat_revision, saved.revision);

    const remove = () => projectChat(gh, { unregister: true, revision: outcome.project_chat_revision }, { home });
    assert.equal((await remove()).changed, true);
    assert.equal((await readProjectChatId(REPOSITORY, { home })).chatId, null);
    assert.deepEqual(await readProjectChatId("example/other", { home }), other);

    // The same chat registered again is a different registration.
    await writeProjectChat(REPOSITORY, saved.chatId, { home });
    const current = await readProjectChatId(REPOSITORY, { home });
    const stale = await remove();
    assert.deepEqual([stale.changed, stale.reason], [false, "registration_changed"]);
    assert.deepEqual(await readProjectChatId(REPOSITORY, { home }), current);
  });
});

test("a replacement before reading back a new registration never supplies its revision", async () => {
  await lab(async (context) => {
    const { home, gh } = context;
    await removeProjectChat(REPOSITORY, { home });
    const saved = (path) => path === join(home, "project-chats.json") && JSON.parse(readFileSync(path, "utf8")).repositories[REPOSITORY];
    const replace = () => writeProjectChat(REPOSITORY, PROJECT_CHAT, { home });
    const outcome = await duringFile("readFile", saved, replace, () => check(context));
    assert.deepEqual([outcome.result, outcome.reason, outcome.project_chat_registered], ["no_project_chat", "chat_history_unverified", false]);
    assert.equal(outcome.project_chat_revision, undefined);
    assert.equal((await readProjectChatId(REPOSITORY, { home })).chatId, PROJECT_CHAT);
    assert.equal(gh.posted.length, 0);
  });
});

test("project-chat reports busy from first registration until its history is saved", async () => {
  await lab(async (context) => {
    const { gh, home, tmpRoot, source } = context;
    await removeProjectChat(REPOSITORY, { home });
    const inspect = () => projectChat(gh, { chatId: null, repository: null }, { home, tmpRoot, source });
    let during;
    const outcome = await duringHash(home, "writeFile", async () => { during = await inspect(); }, () => check(context));
    assert.deepEqual([outcome.result, outcome.project_chat_registered], ["posted", true]);
    const after = await inspect();
    assert.equal(after.result, "ok");
    assert.deepEqual([during.result, during.reason, during.registered, during.revision], ["failed", "chat_busy", true, after.revision]);
    assert.equal((await context.calls()).length, 1);
  });
});

test("project-chat reports a busy check while its turn is on disk but not yet verified", async () => {
  await lab(async (context) => {
    const { gh, home, tmpRoot, source } = context;
    const inspect = () => projectChat(gh, { chatId: null, repository: null }, { home, tmpRoot, source });
    const before = await inspect();
    assert.equal(before.result, "ok");
    let during;
    const run = async (command, args, options) => {
      const result = await runProcess(command, args, options);
      if (args.includes("exec")) during = await inspect();
      return result;
    };
    assert.equal((await check(context, { run })).result, "posted");
    assert.deepEqual(await inspect(), before);
    assert.deepEqual([during.result, during.reason, during.registered, during.revision], ["failed", "chat_busy", true, before.revision]);
    assert.equal((await context.calls()).length, 1);
  });
});
