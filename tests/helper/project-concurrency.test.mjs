import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { projectChat } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { close } from "../../skills/dev-cycle/scripts/lib/close.mjs";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { readProjectChatId, readPullRequestChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { cleanup, review } from "./fixtures.mjs";
import { lab, REPOSITORY } from "./review-lab.mjs";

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
function unregister({ home, source }, revision) {
  const bridge = fileURLToPath(new URL("../../skills/dev-cycle/scripts/bridge.mjs", import.meta.url));
  const out = execFileSync(process.execPath, [bridge, "project-chat", "--repo", REPOSITORY, "--unregister", "--revision", revision], {
    encoding: "utf8", env: { ...source, CODING_AGENT_BRIDGE_HOME: home }, timeout: 15_000,
  });
  assert.equal(JSON.parse(out).changed, true);
}

for (const send of [check, report]) {
  for (const change of ["another turn", "unregister"]) {
    test(`a ${send.name} sends nothing if ${change} happens during the final Codex lookup`, async () => {
      await lab(async (context) => {
        const { home } = context;
        const registration = await readProjectChatId(REPOSITORY, { home });
        let ready = false;
        let changed = false;
        const source = {
          ...context.source,
          get CODING_AGENT_BRIDGE_CODEX() {
            if (ready && !changed) {
              changed = true;
              if (change === "unregister") unregister(context, registration.revision);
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
        if (change === "unregister") assert.equal(after.chatId, null);
        else assert.deepEqual(after, registration);
        if (send === check) assert.deepEqual([outcome.result, outcome.reason], ["no_project_chat", "chat_history_unverified"]);
        else assert.deepEqual([outcome.result, outcome.report.reason], ["partial", "chat_history_unverified"]);
      });
    });
  }
}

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
