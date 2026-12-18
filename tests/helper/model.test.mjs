// The model and the reasoning effort the user chose: read from the local
// settings, passed to every run of Codex, and compared with what was used.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execArguments } from "../../skills/dev-cycle/scripts/lib/chats.mjs";
import { close } from "../../skills/dev-cycle/scripts/lib/close.mjs";
import { postedRequestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { reviewerLine } from "../../skills/dev-cycle/scripts/lib/review.mjs";
import { readSearchChoice } from "../../skills/dev-cycle/scripts/lib/search.mjs";
import { readModelChoice, understoodModel } from "../../skills/dev-cycle/scripts/lib/settings.mjs";
import { marker } from "./fixtures.mjs";
import { lab, PROJECT_CHAT, REPOSITORY, WORKFLOW } from "./review-lab.mjs";

const SECRET = `ghp_${"a1B2".repeat(9)}`;
const CHOICE = { model: "model-x.1", reasoning_effort: "xhigh" };
const starts = async (context) => (await context.calls()).filter((call) => call.args[0] === "exec");
// The options of a start that name a model or an effort.
const chosen = (call) => call.args.filter((value) => /^model/.test(value));
const choose = (context, settings) => writeFile(join(context.home, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));

// Writes the records that a consistency check needs before it, and the
// request for that check. `approved` says that a review approved the head.
function consistencyRequest(context, { approved = false } = {}) {
  if (!approved) {
    context.world.comment(`${context.scope()}${marker("review", { workflow_id: WORKFLOW, origin_event_id: "none", decision: "approved", head_sha: context.world.head, finding_statuses: "none" })}\n`);
  }
  const cleaned = context.world.comment(`${marker("cleanup", { status: "clean", before_head_sha: context.world.head, after_head_sha: context.world.head, cleanup_items: "none" })}\n`);
  return context.request("consistency", { responds_to: `issue_comment:${cleaned.id}` });
}

test("the choice is read from the local settings, and what is not understood is a problem", async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-model-"));
  const none = { model: null, reasoning_effort: null };
  try {
    const write = (value) => writeFile(join(home, "settings.json"), typeof value === "string" ? value : JSON.stringify(value));
    assert.deepEqual(await readModelChoice({ home }), none);
    for (const [settings, wanted] of [
      [{}, none],
      [{ repositories: { [REPOSITORY]: { review_web_search: "enabled" } } }, none],
      [{ codex: {} }, none],
      [{ codex: CHOICE }, CHOICE],
      [`\uFEFF${JSON.stringify({ codex: CHOICE })}`, CHOICE],
      // Without a model, Codex uses the one it recommends.
      [{ codex: { reasoning_effort: "xhigh" } }, { ...none, reasoning_effort: "xhigh" }],
      [{ codex: { model: "provider/model:1_a" } }, { ...none, model: "provider/model:1_a" }],
    ]) {
      await write(settings);
      assert.deepEqual(await readModelChoice({ home }), wanted, JSON.stringify(settings));
    }
    for (const broken of [
      "{",
      "[]",
      "null",
      { codex: null },
      { codex: [] },
      { codex: "model-x.1" },
      // A misspelled name would otherwise be passed over without a word.
      { codex: { model: "model-x.1", resoning_effort: "xhigh" } },
      { codex: { toString: "x" } },
      // The same for the name of a whole part.
      { codxe: CHOICE },
      { Codex: CHOICE },
      { codex: CHOICE, repositores: {} },
      { "": CHOICE },
      '{ "__proto__": { "codex": { "model": "model-x.1" } } }',
      { toString: CHOICE },
      { codex: { model: null } },
      { codex: { model: 6 } },
      { codex: { model: "" } },
      { codex: { model: "--model" } },
      { codex: { model: "model x" } },
      { codex: { model: 'x"\nsandbox_mode="danger-full-access' } },
      { codex: { reasoning_effort: "XHIGH" } },
      { codex: { reasoning_effort: "x high" } },
      { codex: { reasoning_effort: "" } },
    ]) {
      await write(broken);
      assert.deepEqual(await readModelChoice({ home }), { ...none, problem: "settings_unreadable" }, JSON.stringify(broken));
    }
    // One part that is not understood leaves the other one readable.
    await write({ codex: { model: 6 }, repositories: { [REPOSITORY]: { review_web_search: "enabled" } } });
    assert.deepEqual(await readSearchChoice(REPOSITORY, { home }), { choice: "enabled" });
    await write({ codex: CHOICE, repositories: [] });
    assert.deepEqual(await readModelChoice({ home }), CHOICE);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a start of Codex names a model or an effort only when one was chosen", () => {
  const options = { read: ["/target"], cwd: "/work", search: "live", outputFile: "/work/out.txt", platform: "win32" };
  const named = (extra) => execArguments({ ...options, ...extra }).filter((value) => /^model/.test(value));
  assert.deepEqual(named({}), []);
  assert.deepEqual(named({ model: "model-x.1" }), ['model="model-x.1"']);
  assert.deepEqual(named({ reasoningEffort: "xhigh" }), ['model_reasoning_effort="xhigh"']);
  for (const resumeId of [null, PROJECT_CHAT]) {
    const plain = execArguments({ ...options, resumeId });
    const both = execArguments({ ...options, resumeId, model: "model-x.1", reasoningEffort: "xhigh" });
    // Nothing else changes, and each value is an option of its own.
    const at = both.indexOf('model="model-x.1"') - 1;
    assert.deepEqual(both.slice(at, at + 4), ["-c", 'model="model-x.1"', "-c", 'model_reasoning_effort="xhigh"']);
    assert.deepEqual([...both.slice(0, at), ...both.slice(at + 4)], plain);
    assert.ok(resumeId === null || at < both.indexOf("resume"));
  }
});

test("every run of Codex uses the chosen model and effort, and the result names them", async () => {
  await lab(async (context) => {
    await choose(context, { codex: CHOICE });
    await context.answers("changes_requested");
    const first = await context.run(await context.request());
    assert.deepEqual([first.result, first.chat, first.model], ["posted", "new", { requested: CHOICE, used: CHOICE }], first.detail ?? first.reason);

    const followup = context.world.comment("修正しました。\n");
    await context.answers("approved", { finding_statuses: "F1=resolved" });
    const second = await context.run(await context.request("code", { workflow_id: WORKFLOW, responds_to: `issue_comment:${followup.id}` }));
    assert.deepEqual([second.result, second.chat, second.model], ["posted", "new", { requested: CHOICE, used: CHOICE }]);

    await context.answers("approved", {}, "consistency-review");
    const check = await context.run(await consistencyRequest(context, { approved: true }), "consistency");
    assert.deepEqual([check.result, check.chat, check.model], ["posted", "project", { requested: CHOICE, used: CHOICE }]);

    const reportFile = join(context.directory, "report.md");
    await writeFile(reportFile, "merged 7\n");
    const merged = async () => ({ code: 0, stdout: JSON.stringify({ merged: true, merge_commit_sha: "a".repeat(40) }), stderr: "" });
    const closed = await close(merged, { target: { owner: "example", repo: "project", number: 7 }, repository: null, reportFile }, { home: context.home, source: context.source, tmpRoot: context.tmpRoot });
    assert.deepEqual([closed.result, closed.report.result], ["done", "sent"]);

    const runs = await starts(context);
    assert.equal(runs.length, 4);
    for (const run of runs) {
      assert.deepEqual(chosen(run), ['model="model-x.1"', 'model_reasoning_effort="xhigh"']);
    }
    // Every comment names the model that answered, and no chat.
    assert.equal(context.gh.posted.length, 3);
    for (const { body } of context.gh.posted) {
      assert.deepEqual(body.trimEnd().split("\n").slice(-4, -1), ["", "Reviewer: Codex (model-x.1, reasoning effort: xhigh)", ""]);
    }
    const chats = [PROJECT_CHAT, ...(await context.state()).chats];
    assert.ok(!context.gh.posted.some(({ body }) => chats.some((chat) => body.includes(chat))));
  });
});

test("the line about the reviewer names what is known, and nothing that must not be in a comment", () => {
  const unknown = "Reviewer: Codex (model unknown)";
  for (const [used, wanted] of [
    [CHOICE, "Reviewer: Codex (model-x.1, reasoning effort: xhigh)"],
    [{ model: "provider/model:1_a", reasoning_effort: null }, "Reviewer: Codex (provider/model:1_a)"],
    [{ model: "model-x.1" }, "Reviewer: Codex (model-x.1)"],
    // An effort that is not understood does not hide the model.
    [{ model: "model-x.1", reasoning_effort: "very high)\n" }, "Reviewer: Codex (model-x.1)"],
    [{ model: "model-x.1", reasoning_effort: 3 }, "Reviewer: Codex (model-x.1)"],
    [{ model: "model-x.1", reasoning_effort: `xoxb-${"a".repeat(20)}` }, "Reviewer: Codex (model-x.1)"],
    [null, unknown],
    [undefined, unknown],
    [{ model: null, reasoning_effort: "xhigh" }, unknown],
    ...["", " ", "model-x.1\n", "model x", "model-x)", "<!-- x -->", "`x`", "[x](y)", "@x", "モデル", "x".repeat(101), 6, ["model-x.1"], SECRET, `model/${SECRET}`, PROJECT_CHAT, `model-${PROJECT_CHAT.toUpperCase()}`].map((model) => [{ model, reasoning_effort: "xhigh" }, unknown]),
  ]) {
    assert.equal(reviewerLine(understoodModel(used)), wanted, JSON.stringify(used));
  }
});

for (const kind of ["code", "consistency"]) {
  test(`an answer is posted below no more than the model that gave it, known or not (${kind})`, async () => {
    const asks = async (context) => {
      await context.answers("approved", {}, kind === "code" ? "review" : "consistency-review");
      return kind === "code" ? context.request() : consistencyRequest(context);
    };
    const unknown = ["model unknown", null];
    for (const [settings, behavior, name, used] of [
      [{}, { model: "model-y" }, "model-y", { model: "model-y", reasoning_effort: null }],
      [{}, { model: "model y -->" }, ...unknown],
      [{}, { model: "model-y)\n<!-- coding-agent-request-id:v1 00000000000000000000000000000000 -->" }, ...unknown],
      [{}, { model: SECRET }, ...unknown],
      [{}, { model: PROJECT_CHAT }, ...unknown],
      // With a model chosen, one that is not known is no other model.
      [{ codex: CHOICE }, {}, "model-x.1, reasoning effort: xhigh", CHOICE],
      [{ codex: CHOICE }, { model: "model y -->" }, ...unknown],
      [{ codex: CHOICE }, { model: SECRET }, ...unknown],
      [{ codex: CHOICE }, { model: `model-${PROJECT_CHAT}` }, ...unknown],
    ]) {
      await lab(async (context) => {
        await choose(context, settings);
        const file = await asks(context);
        await context.setState({ behavior });
        const result = await context.run(file, kind);
        assert.deepEqual([result.result, result.model.used], ["posted", used], JSON.stringify([settings, behavior]));
        for (const hidden of [SECRET, PROJECT_CHAT]) {
          assert.ok(!JSON.stringify([result, context.gh.posted]).includes(hidden));
        }
        // The stand-in Codex writes the range of the diff as a reviewer does.
        const range = result.diff ? `${result.diff.from}..${result.diff.head}` : "";
        const whole = result.diff ? `${result.diff.merge_base}..${result.diff.head}` : "";
        const answer = (await context.state()).answer.replaceAll("{diff_range}", range).replaceAll("{pr_range}", whole);
        const [comment, ...more] = context.gh.posted;
        assert.deepEqual(more, []);
        assert.equal(comment.body, `${answer}\nReviewer: Codex (${name})\n\n${requestIdLine(result.request_id)}\n`);
        assert.equal(postedRequestId(comment.body), result.request_id);

        // The same comment as it was written before the line existed.
        const now = await context.status();
        const earlier = `${answer}\nby.Spock\n\n${requestIdLine(result.request_id)}\n`;
        for (const held of [comment, ...context.world.comments].filter(({ body }) => body === comment.body)) {
          held.body = earlier;
        }
        assert.ok(context.world.comments.some(({ body }) => body === earlier));
        assert.deepEqual(await context.status(), now);
      });
    }
  });
}

test("without a choice, Codex is left to its own default, and the result says which model that was", async () => {
  await lab(async (context) => {
    await context.answers();
    const result = await context.run(await context.request());
    assert.deepEqual([result.result, result.model], ["posted", { requested: { model: null, reasoning_effort: null }, used: { model: "model-by-default", reasoning_effort: null } }]);
    assert.deepEqual(chosen((await starts(context))[0]), []);

    // A default that Codex moves by itself is reported and stops nothing.
    const again = context.world.comment("もう一度お願いします。\n");
    await choose(context, { codex: { reasoning_effort: "xhigh" } });
    await context.setState({ behavior: { moved: "model-y" } });
    await context.answers("approved", { workflow_id: "44444444-4444-4444-8444-444444444444" });
    const moved = await context.run(await context.request("code", { responds_to: `issue_comment:${again.id}` }));
    assert.deepEqual([moved.result, moved.model], ["posted", { requested: { model: null, reasoning_effort: "xhigh" }, used: { model: "model-y", reasoning_effort: "xhigh" } }]);
    assert.deepEqual(chosen((await starts(context)).at(-1)), ['model_reasoning_effort="xhigh"']);
  });
});

test("settings that are not understood start no Codex and post nothing", async () => {
  await lab(async (context) => {
    await context.answers();
    for (const broken of ["{", { codex: { model: "model-x.1", effort: "xhigh" } }, { codxe: CHOICE }]) {
      await choose(context, broken);
      const result = await context.run(await context.request());
      assert.deepEqual([result.result, result.reason], ["failed", "settings_unreadable"]);
    }
    assert.deepEqual(await starts(context), []);
    assert.equal(context.gh.posted.length, 0);

    // A failed report never deletes review chats.
    await choose(context, {});
    assert.equal((await context.run(await context.request())).result, "posted");
    await choose(context, "{");
    const reportFile = join(context.directory, "report.md");
    await writeFile(reportFile, "merged 7\n");
    const merged = async () => ({ code: 0, stdout: JSON.stringify({ merged: true, merge_commit_sha: "a".repeat(40) }), stderr: "" });
    const closed = await close(merged, { target: { owner: "example", repo: "project", number: 7 }, repository: null, reportFile }, { home: context.home, source: context.source, tmpRoot: context.tmpRoot });
    assert.deepEqual([closed.result, closed.report.reason, closed.temporary_chat.result], ["partial", "settings_unreadable", "skipped"]);
    assert.equal((await starts(context)).length, 1);
  });
});

test("a model that cannot be used is a failure with the reason Codex gave, and no other model is tried", async () => {
  await lab(async (context) => {
    await choose(context, { codex: CHOICE });
    await context.answers();
    await context.setState({ behavior: { exec: "refused" } });
    const file = await context.request();
    const result = await context.run(file);
    assert.deepEqual([result.result, result.reason, result.model], ["failed", "codex_failed", { requested: CHOICE, used: null }]);
    assert.match(result.detail, /The synthetic service cannot use 'model-x\.1' in <chat>\./);
    assert.ok(!result.detail.includes("\n"));
    assert.equal((await starts(context)).length, 1);
    assert.equal(context.gh.posted.length, 0);
    await choose(context, { codex: { ...CHOICE, model: "model-y" } });
    await context.setState({ behavior: {} });
    const next = await context.run(file);
    assert.deepEqual([next.result, next.chat, next.model.used.model], ["posted", "new", "model-y"]);
    assert.ok(!(await starts(context)).at(-1).args.includes("resume"));
  });
});

for (const kind of ["code", "consistency"]) {
  test(`an answer from another model than the chosen one is not posted (${kind})`, async () => {
    await lab(async (context) => {
      await choose(context, { codex: CHOICE });
      await context.answers("approved", {}, kind === "code" ? "review" : "consistency-review");
      const file = kind === "code" ? await context.request() : await consistencyRequest(context);
      for (const behavior of [{ model: "model-y" }, { moved: "model-y" }]) {
        await context.setState({ behavior });
        const result = await context.run(file, kind);
        assert.deepEqual([result.result, result.reason, result.model], ["failed", "model_not_used", { requested: CHOICE, used: { ...CHOICE, model: "model-y" } }], JSON.stringify(behavior));
        // The answer stays in the run log, so that the user can look at it.
        assert.ok((await readFile(join(result.log, "last-message.md"), "utf8")).includes("本文です。"));
      }
      assert.equal(context.gh.posted.length, 0);
      await context.setState({ behavior: {} });
      assert.equal((await context.run(file, kind)).result, "posted");
    });
  });
}

test("only the turn of this run says which model answered, not an earlier one of the same chat", async () => {
  const other = { ...CHOICE, model: "model-y" };
  // An earlier run whose answer came from another model than the chosen one.
  // It leaves its turn in the record and posts nothing.
  const before = async (context, file, kind) => {
    await choose(context, { codex: CHOICE });
    await context.setState({ behavior: { model: other.model } });
    const result = await context.run(file, kind);
    assert.deepEqual([result.reason, result.model.used], ["model_not_used", other]);
  };

  await lab(async (context) => {
    await context.answers("approved", {}, "consistency-review");
    const file = await consistencyRequest(context);
    await before(context, file, "consistency");
    // A model that Codex tells by itself is known, its effort is not.
    await context.setState({ behavior: { model: null, moved: other.model } });
    const moved = await context.run(file, "consistency");
    assert.deepEqual([moved.reason, moved.model], ["model_not_used", { requested: CHOICE, used: { ...other, reasoning_effort: null } }]);
    // This turn names no model. The earlier one neither stops the answer
    // nor names the model that answered this time.
    await context.setState({ behavior: { model: null } });
    const result = await context.run(file, "consistency");
    assert.deepEqual([result.result, result.chat, result.model], ["posted", "project", { requested: CHOICE, used: null }]);
  });

  await lab(async (context) => {
    await context.answers("approved");
    const file = await context.request();
    await before(context, file, "code");
    for (const choice of [CHOICE, other]) {
      await choose(context, { codex: choice });
      await context.setState({ behavior: { shown: "none" } });
      const unknown = await context.run(file);
      // A code review also needs what the model was shown in this run.
      assert.deepEqual([unknown.reason, unknown.chat, unknown.model], ["chat_record_unreadable", "new", { requested: choice, used: null }]);
    }
    await context.setState({ behavior: {} });
    const result = await context.run(file);
    assert.deepEqual([result.result, result.chat, result.model], ["posted", "new", { requested: other, used: other }]);
  });

  await lab(async (context) => {
    // A corrupt record from an earlier run cannot hide the new model.
    await context.answers("approved");
    await context.setState({ behavior: { shown: "garbage" } });
    const file = await context.request();
    assert.equal((await context.run(file)).reason, "chat_record_unreadable");
    await context.setState({ behavior: {} });
    const result = await context.run(file);
    assert.deepEqual([result.result, result.chat, result.model.used.model], ["posted", "new", "model-by-default"]);
  });
});

test("a consistency check is posted even when the record of its chat does not name the model", async () => {
  await lab(async (context) => {
    await choose(context, { codex: CHOICE });
    await context.answers("approved", {}, "consistency-review");
    await context.setState({ behavior: { model: null } });
    const result = await context.run(await consistencyRequest(context), "consistency");
    assert.deepEqual([result.result, result.model], ["posted", { requested: CHOICE, used: null }]);
    // What was chosen does not stand in for it.
    assert.match(context.gh.posted[0].body, /\n\nReviewer: Codex \(model unknown\)\n\n<!-- [^\n]* -->\n$/);
  });
});

test("a consistency check needs a verifiable turn even when the model is unknown", async () => {
  for (const shown of ["none", "garbage"]) {
    await lab(async (context) => {
      await choose(context, { codex: CHOICE });
      await context.answers("approved", {}, "consistency-review");
      await context.setState({ behavior: { shown } });
      const result = await context.run(await consistencyRequest(context), "consistency");
      assert.deepEqual([result.result, result.reason, result.model.used], ["no_project_chat", "chat_history_unverified", null], shown);
      assert.equal(context.gh.posted.length, 0);
    });
  }
});
