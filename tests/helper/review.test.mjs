import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main, projectChat } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { askProjectChat, chatFolder, searchNotice } from "../../skills/dev-cycle/scripts/lib/chats.mjs";
import { close } from "../../skills/dev-cycle/scripts/lib/close.mjs";
import { createStopper, runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { GhError } from "../../skills/dev-cycle/scripts/lib/gh.mjs";
import { isChatId, isRevision, noteAsking, readProjectChat, readProjectChatId, readPullRequestChat, stopChat, writeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { postedRequestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { carriedConflicts, idsInWorkflow, REVIEW_SCHEMA, showCommand } from "../../skills/dev-cycle/scripts/lib/review.mjs";
import { UsageError } from "../../skills/dev-cycle/scripts/lib/target.mjs";
import { marker } from "./fixtures.mjs";
import { lab, PROJECT_CHAT, REPOSITORY, sections, WORKFLOW } from "./review-lab.mjs";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const starts = async (context) => (await context.calls()).filter((call) => call.args[0] === "exec");
const leftovers = (context) => readdir(context.tmpRoot);
// What the `project-chat` command says, with the notes of this bridge home.
const projectChatNow = ({ gh, home, tmpRoot, source }) => projectChat(gh, { chatId: null, repository: null }, { home, tmpRoot, source });
// What Codex was asked without a model.
const asked = async (context) => (await readFile(join(context.directory, "asked.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean);
// Runs Codex, and makes something happen on GitHub before it returns. (Git,
// which prepares the files before Codex is started, runs as usual.)
const during = (happen) => {
  let happened = false;
  return {
    run: async (command, args, options) => {
      const outcome = await runProcess(command, args, options);
      if (!happened && args.includes("exec")) {
        happened = true;
        happen();
      }
      return outcome;
    },
  };
};
const windowsOnly = { skip: process.platform !== "win32" && "the helper targets native Windows only" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
// The programs of a run of the stand-in Codex that does not end: Codex, the
// program between, and the command behind it.
const hanging = async (context) =>
  (await readFile(join(context.directory, "hanging.jsonl"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
async function until(condition, what) {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await sleep(50);
  }
}
// What follows the merge: the report, and the end of the temporary chat.
async function afterMerge(context) {
  context.world.merged = true;
  const reportFile = join(context.directory, "report.md");
  await writeFile(reportFile, "マージしました。\n");
  return close(context.gh, { target: { number: 7 }, repository: null, reportFile }, { home: context.home, tmpRoot: context.tmpRoot, source: context.source });
}
const cleanRecord = (context) => marker("cleanup", { status: "clean", before_head_sha: context.world.head, after_head_sha: context.world.head, cleanup_items: "none" });
// The whole diff of a first review, as the result describes it.
const firstDiff = (context, extra = {}) => ({ required: "full", from: context.origin.base, head: context.world.head, merge_base: context.origin.base, files: 3, full_reason: "no_earlier_review", ...extra });
// The answer as it was posted: the stand-in Codex fills in the range.
const posted = async (context, result) =>
  (await context.state()).answer.replaceAll("{diff_range}", `${result.diff.from}..${result.diff.head}`).replaceAll("{pr_range}", `${result.diff.merge_base}..${result.diff.head}`);

const reviewRecord = (context, fields = {}) =>
  marker("review", { workflow_id: WORKFLOW, origin_event_id: "none", decision: "approved", head_sha: context.world.head, finding_statuses: "none", ...fields });

test("posts the first code review once, from a new temporary chat", async () => {
  await lab(async (context) => {
    await context.answers("changes_requested");
    const file = await context.request();
    const result = await context.run(file);

    assert.equal(result.schema, REVIEW_SCHEMA);
    assert.equal(result.result, "posted");
    assert.deepEqual(result.target, { repository: REPOSITORY, number: 7, head_sha: context.world.head });
    assert.equal(result.decision, "changes_requested");
    assert.deepEqual(result.findings, [{ id: "F1", status: "open" }]);
    assert.equal(result.workflow_id, WORKFLOW);
    assert.equal(result.chat, "new");
    assert.deepEqual(result.web_search, { setting: "live", reasons: ["public_repository"] });
    assert.deepEqual(result.diff, firstDiff(context));

    // One comment: the answer as Codex wrote it, then who answered, then the
    // request identifier.
    assert.equal(context.gh.posted.length, 1);
    const answer = await posted(context, result);
    assert.equal(context.gh.posted[0].body, `${answer}\nReviewer: Codex (model-by-default)\n\n${requestIdLine(result.request_id)}\n`);
    assert.equal(postedRequestId(context.gh.posted[0].body), result.request_id);
    assert.equal(result.comment.id, `issue_comment:${context.gh.posted[0].id}`);

    // Codex was started once, in the temporary chat and not in the project chat.
    const [call, ...more] = await starts(context);
    assert.deepEqual(more, []);
    assert.ok(!call.args.includes("resume"));
    assert.ok(!call.args.includes(PROJECT_CHAT));
    assert.ok(call.args.includes('web_search="live"'));
    assert.ok(call.args.includes("--ignore-user-config"));
    assert.ok(call.args.includes("windows.sandbox=mxc"));
    // It could read the input folder and write only its working folder.
    const profile = call.args.find((value) => value.startsWith("permissions.review="));
    const input = join(call.cwd, "..", "input");
    assert.ok(profile.includes(`${JSON.stringify(input)}="read"`));
    assert.ok(profile.includes(`${JSON.stringify(call.cwd)}="write"`));
    assert.ok(profile.includes("network={enabled=false}"));
    assert.ok(call.cwd.startsWith(context.tmpRoot));
    // The empty Git configuration is the only variable the helper adds, and
    // no credential of the caller is passed on.
    assert.equal(call.git_config, join(input, "gitconfig"));
    assert.ok(!call.env.includes("GH_TOKEN") && !call.env.includes("GITHUB_TOKEN"));
    // The request is passed on unchanged, followed by where to read.
    assert.ok(call.input.startsWith(await readFile(file, "utf8")));
    assert.ok(call.input.includes(join(input, "checkout")));
    assert.ok(call.input.includes(showCommand(join(input, "diff", "full-001-of-003.txt"))));
    assert.ok(call.input.includes("Web 検索を使えます"));

    // Nothing is left in the scratch area; the run log is kept.
    assert.deepEqual(await leftovers(context), []);
    assert.deepEqual((await readdir(result.log)).sort(), ["events.jsonl", "last-message.md", "result.json"]);
    // No chat id is printed or kept in the log.
    const chatId = (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.chat_id;
    assert.match(chatId, UUID);
    assert.ok(!JSON.stringify(result).includes(chatId));
    assert.ok(!(await readFile(join(result.log, "events.jsonl"), "utf8")).includes(chatId));
  });
});

test("the same request again posts nothing and returns the existing review", async () => {
  await lab(async (context) => {
    await context.answers("changes_requested");
    const file = await context.request();
    const first = await context.run(file);
    const again = await context.run(file);
    assert.equal(again.result, "duplicate");
    assert.equal(again.request_id, first.request_id);
    assert.deepEqual(again.comment, { id: first.comment.id });
    assert.equal(again.decision, "changes_requested");
    assert.equal(context.gh.posted.length, 1);
    assert.equal((await starts(context)).length, 1);
  });
});

test("the same request run twice at the same time is answered once", async () => {
  await lab(async (context) => {
    await context.answers();
    const file = await context.request();
    const results = await Promise.all([context.run(file), context.run(file)]);
    assert.deepEqual(results.map((result) => result.result).sort(), ["duplicate", "posted"]);
    assert.equal(context.gh.posted.length, 1);
    assert.equal((await starts(context)).length, 1);
  });
});

test("a request written for an older head does not start Codex", async () => {
  await lab(async (context) => {
    const file = await context.request();
    context.world.head = await context.origin.commit("feature", "late.js", "export const late = true;\n");
    const result = await context.run(file);
    assert.equal(result.result, "stale");
    assert.equal(result.reason, "head_changed");
    assert.equal(result.stage, "before_review");
    assert.equal(result.current.head_sha, context.world.head);
    assert.deepEqual([await starts(context), await asked(context)], [[], []]);
    assert.deepEqual(context.gh.posted, []);
  });
});

test("a head that moves during the review means nothing is posted", async () => {
  await lab(async (context) => {
    await context.answers();
    const file = await context.request();
    const reviewed = context.world.head;
    const moved = await context.origin.commit("feature", "late.js", "export const late = true;\n");
    // The push arrives while Codex is running.
    const result = await context.run(file, "code", during(() => (context.world.head = moved)));
    // Why it was not stale, when it was not: this has failed once, under the
    // load of the whole suite, and could not be repeated.
    assert.equal(result.result, "stale", JSON.stringify({ reason: result.reason, detail: result.detail, stage: result.stage }));
    assert.equal(result.stage, "after_review");
    assert.equal(result.target.head_sha, reviewed);
    assert.equal(result.current.head_sha, moved);
    assert.deepEqual(context.gh.posted, []);
    // The answer is kept in the run log and nowhere else.
    assert.ok((await readFile(join(result.log, "last-message.md"), "utf8")).includes(reviewed));
    assert.deepEqual(await leftovers(context), []);
  });
});

test("a review that became outdated while it was being posted is not counted for the new version", async () => {
  await lab(async (context) => {
    // A push arrives after the last check and before the comment is stored.
    await context.answers("approved");
    const reviewed = context.world.head;
    const moved = await context.origin.commit("feature", "late.js", "export const late = true;\n");
    context.world.onPost = () => (context.world.head = moved);
    const result = await context.run(await context.request());
    assert.deepEqual([result.result, result.reason, result.stage], ["stale", "head_changed", "after_post"]);
    assert.equal(result.current.head_sha, moved);
    assert.equal(result.comment.id, `issue_comment:${context.gh.posted[0].id}`);
    // The approval stays on the pull request, and is not an approval of the new head.
    const after = await context.status();
    assert.deepEqual([after.state, after.state_reasons, after.next], ["waiting_review", ["head_changed_after_approval"], "review"]);
    assert.deepEqual([after.review.latest.head_sha, after.review.for_current_head], [reviewed, false]);
    assert.equal(after.request.consistency, null);

    // The same for a consistency check when the base branch moves.
    context.world.onPost = null;
    context.world.comments.length = 0;
    context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
    const file = await context.request("consistency");
    await context.answers("approved", {}, "consistency-review");
    const base = await context.origin.commit("main", "other.js", "export const other = 1;\n");
    context.world.onPost = () => (context.world.base = base);
    const check = await context.run(file, "consistency");
    assert.deepEqual([check.result, check.reason, check.stage], ["stale", "base_changed", "after_post"]);
    assert.equal(check.current.base_sha, base);
    const later = await context.status();
    assert.deepEqual([later.consistency.valid, later.consistency.reason], [false, "base_advanced"]);
    assert.equal(later.consistency.record.request_id, check.request_id);
  });
});

test("a consistency check is not counted once the head or the base branch moves, whenever that happens", async () => {
  await lab(async (context) => {
    const { head, base } = context.world;
    const moved = {
      head_changed: ["head", await context.origin.commit("feature", "late.js", "export const late = true;\n")],
      base_changed: ["base", await context.origin.commit("main", "other.js", "export const other = 1;\n")],
    };
    for (const [reason, [what, sha]] of Object.entries(moved)) {
      const move = () => (context.world[what] = sha);
      for (const [stage, started, posted] of [["before_review", 0, 0], ["after_review", 1, 0], ["after_post", 1, 1]]) {
        context.world.comments.length = 0;
        Object.assign(context.world, { head, base });
        context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
        const cleaned = context.world.comment(`${cleanRecord(context)}\n`);
        const file = await context.request("consistency", { responds_to: `issue_comment:${cleaned.id}` });
        await context.answers("approved", {}, "consistency-review");
        const before = [(await starts(context)).length, context.gh.posted.length];
        if (stage === "before_review") {
          move();
        }
        context.world.onPost = stage === "after_post" ? () => ((context.world.onPost = null), move()) : null;
        const result = await context.run(file, "consistency", stage === "after_review" ? during(move) : {});
        assert.deepEqual([result.result, result.reason, result.stage], ["stale", reason, stage]);
        assert.deepEqual([(await starts(context)).length, context.gh.posted.length], [before[0] + started, before[1] + posted], `${reason} ${stage}`);
        const seen = await context.status();
        assert.deepEqual([seen.consistency.valid, seen.next], [false, what === "head" ? "review" : "consistency"], `${reason} ${stage}`);
      }
    }
  });
});

test("an answer without the right record is not posted", async () => {
  await lab(async (context) => {
    const file = await context.request();
    await context.answers();
    const cases = [
      ["no_record", "LGTM\n"],
      ["empty_answer", "  \n"],
      ["multiple_records", `${reviewRecord(context)}\n\n${reviewRecord(context)}\n`],
      ["malformed_record", `${reviewRecord(context, { decision: "fine" })}\n`],
      ["record_for_another_head", `${reviewRecord(context, { head_sha: context.origin.previous })}\n`],
      ["wrong_record_type", `${marker("consistency-review", { workflow_id: WORKFLOW, decision: "approved", head_sha: context.world.head, base_sha: context.world.base, finding_statuses: "none" })}\n`],
      ["unclosed_fence", `${(await context.state()).answer}\n\n~~~md\n`],
      ["answer_has_request_id_line", `${reviewRecord(context)}\n\n${requestIdLine("0".repeat(32))}\n`],
    ];
    for (const [reason, answer] of cases) {
      await context.setState({ answer });
      const result = await context.run(file);
      assert.deepEqual([result.result, result.reason], ["invalid_output", reason], reason);
      assert.ok(typeof result.log === "string");
    }
    assert.deepEqual(context.gh.posted, []);
    assert.deepEqual(await leftovers(context), []);
  });
});

test("a review that continues a workflow must carry its id, and a new one must not reuse an id", async () => {
  await lab(async (context) => {
    // An earlier review of the previous head asked for changes.
    context.world.comment(`${reviewRecord(context, { decision: "changes_requested", head_sha: context.origin.previous, finding_statuses: "F1=open" })}\n`);
    const followup = context.world.comment("修正しました。\n");
    const fields = { workflow_id: WORKFLOW, responds_to: `issue_comment:${followup.id}` };
    const file = await context.request("code", fields);

    await context.answers("approved", { workflow_id: "22222222-2222-4222-8222-222222222222" });
    assert.deepEqual([(await context.run(file)).reason], ["record_for_another_workflow"]);
    await context.answers("approved", { finding_statuses: "F1=resolved" });
    assert.equal((await context.run(file)).result, "posted");

    // After the approval, the next review starts a new workflow.
    const cleaned = context.world.comment("整理しました。\n");
    const next = await context.request("code", { responds_to: `issue_comment:${cleaned.id}` });
    await context.answers("approved");
    assert.deepEqual([(await context.run(next)).reason], ["workflow_id_already_used"]);
    await context.answers("approved", { workflow_id: "33333333-3333-4333-8333-333333333333" });
    assert.equal((await context.run(next)).result, "posted");
  });
});

test("a code review is posted only when the log shows the whole diff was read", async () => {
  await lab(async (context) => {
    await context.answers();
    const file = await context.request();
    for (const read of ["none", "head", "cut", "numbered", "failed", "since"]) {
      await context.setState({ behavior: { read } });
      const result = await context.run(file);
      assert.deepEqual([result.result, result.reason], ["invalid_output", "diff_not_read"], read);
      assert.equal(result.diff.required, "full");
      assert.deepEqual(result.diff.unread, ["full-001-of-003.txt", "full-002-of-003.txt", "full-003-of-003.txt"], read);
    }
    assert.deepEqual(context.gh.posted, []);
    await context.setState({ behavior: { read: "full" } });
    assert.equal((await context.run(file)).result, "posted");
  });
});

test("a diff that a command printed in full but the model was given in part is not posted", async () => {
  await lab(async (context) => {
    await context.answers();
    const file = await context.request();
    // Without the record of the chat, nothing is known about what the model
    // was given. The event log alone is not taken as proof.
    for (const [shown, problem] of [["none", "record_not_found"], ["garbage", "record_unreadable"]]) {
      await context.setState({ behavior: { shown } });
      const blind = await context.run(file);
      assert.deepEqual([blind.result, blind.reason, blind.detail], ["failed", "chat_record_unreadable", problem]);
      assert.deepEqual(blind.diff, firstDiff(context));
    }
    // Every command printed its whole file, and the log says so. The record
    // shows that the middle of each output did not reach the model.
    await context.setState({ behavior: { shown: "cut" } });
    const cut = await context.run(file);
    assert.deepEqual([cut.result, cut.reason], ["invalid_output", "diff_not_delivered"]);
    assert.deepEqual(cut.diff, firstDiff(context, { undelivered: ["full-001-of-003.txt", "full-002-of-003.txt", "full-003-of-003.txt"] }));
    const events = await readFile(join(cut.log, "events.jsonl"), "utf8");
    for (const at of [1, 2, 3]) {
      assert.ok(events.includes(` full ${at}/3 end]`), `the log holds the end of file ${at}`);
    }
    assert.ok(!events.includes("tokens truncated"));
    assert.deepEqual(context.gh.posted, []);
    assert.deepEqual(await leftovers(context), []);

    // The same output stored as plain text is read as well.
    await context.setState({ behavior: { shown: "plain" } });
    const whole = await context.run(file);
    assert.deepEqual([whole.result, whole.diff], ["posted", firstDiff(context)]);
  });
});

test("a diff the model was given whole is posted, whatever items Codex keeps the output as", async () => {
  // All files in one output, with other text between them, and a line that
  // runs on from one item into the next.
  for (const shown of ["together", "split"]) {
    await lab(async (context) => {
      await context.answers();
      const file = await context.request();
      await context.setState({ behavior: { shown } });
      const result = await context.run(file);
      assert.deepEqual([result.result, result.diff], ["posted", firstDiff(context)], shown);
      assert.equal(context.gh.posted.length, 1, shown);
    });
  }
  // A file that is incomplete, or that only two outputs hold together, still
  // keeps the answer from being posted.
  const all = ["full-001-of-003.txt", "full-002-of-003.txt", "full-003-of-003.txt"];
  for (const [shown, undelivered] of [["together_cut", all.slice(0, 1)], ["apart", all]]) {
    await lab(async (context) => {
      await context.answers();
      const file = await context.request();
      await context.setState({ behavior: { shown } });
      const result = await context.run(file);
      assert.deepEqual([result.result, result.reason], ["invalid_output", "diff_not_delivered"], shown);
      assert.deepEqual(result.diff, firstDiff(context, { undelivered }), shown);
      assert.deepEqual(context.gh.posted, [], shown);
    });
  }
});

test("a line too long for one file is cut into pieces that can be shown whole", async () => {
  await lab(async (context) => {
    context.world.head = await context.origin.commit("feature", "data.js", `export const data = "${"x".repeat(30_000)}";\n`);
    await context.answers();
    const result = await context.run(await context.request());
    assert.equal(result.result, "posted");
    assert.ok(result.diff.files >= 6);
    const asked = (await starts(context)).at(-1).input;
    assert.ok(asked.includes("長い行は、途中で分けてあります"));
  });
});

test("a later review resumes the chat and reads what changed since the last one", async () => {
  await lab(async (context) => {
    // The first review was of the previous head.
    context.world.head = context.origin.previous;
    await context.answers("changes_requested");
    const first = await context.run(await context.request());
    assert.equal(first.result, "posted");
    const chatId = (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.chat_id;

    context.world.head = context.origin.head;
    const followup = context.world.comment("修正しました。\n");
    const fields = { workflow_id: WORKFLOW, responds_to: `issue_comment:${followup.id}` };
    const file = await context.request("code", fields);
    await context.answers("approved", { finding_statuses: "F1=resolved" });

    // Reading only the whole diff is not enough for a chat that reviewed before.
    await context.setState({ behavior: { read: "full" } });
    const partly = await context.run(file);
    assert.deepEqual([partly.result, partly.reason, partly.diff.required], ["invalid_output", "diff_not_read", "since"]);

    await context.setState({ behavior: { read: "since" } });
    const second = await context.run(file);
    assert.equal(second.result, "posted");
    assert.equal(second.chat, "resumed");
    assert.notEqual(second.request_id, first.request_id);
    assert.equal(second.workflow_id, WORKFLOW);
    const calls = await starts(context);
    assert.deepEqual(calls.at(-1).args.slice(-3), ["resume", chatId, "-"]);
    assert.ok(calls.at(-1).input.includes(`前回レビューした版からの差分（${context.origin.previous} から ${context.origin.head} まで）`));
    // The same permission settings as the first run, in a fresh folder.
    assert.notEqual(calls.at(-1).cwd, calls[0].cwd);
    assert.ok(calls.at(-1).args.includes("windows.sandbox=mxc"));
  });
});

test("a re-review of a head that was already reviewed reads the whole diff, not the step before it", async () => {
  await lab(async (context) => {
    // The first review was of the previous head, the second of the current one.
    context.world.head = context.origin.previous;
    await context.answers("changes_requested");
    assert.equal((await context.run(await context.request())).result, "posted");
    context.world.head = context.origin.head;
    const followup = context.world.comment("修正しました。\n");
    await context.answers("commented", { finding_statuses: "F1=resolved" });
    await context.setState({ behavior: { read: "since" } });
    const second = await context.run(await context.request("code", { workflow_id: WORKFLOW, responds_to: `issue_comment:${followup.id}` }));
    assert.deepEqual([second.result, second.chat, second.diff.required], ["posted", "resumed", "since"]);

    // The question is answered and nothing was pushed. The latest review was
    // of this head, so there is nothing "since last time": the answer may
    // concern any part of the change.
    const reply = context.world.comment("質問への回答です。\n");
    const file = await context.request("code", { workflow_id: WORKFLOW, responds_to: `issue_comment:${reply.id}` });
    await context.answers("approved", { finding_statuses: "F1=resolved" });
    const partly = await context.run(file);
    assert.deepEqual([partly.result, partly.reason, partly.diff.required], ["invalid_output", "diff_not_read", "full"]);
    const asked = (await starts(context)).at(-1).input;
    assert.ok(asked.includes("「コードの差分」のファイルをすべて読んでください"));
    assert.ok(!asked.includes("前回レビューした版からの差分"));

    await context.setState({ behavior: { read: "full" } });
    const third = await context.run(file);
    assert.deepEqual([third.result, third.chat, third.diff.required], ["posted", "resumed", "full"]);
  });
});

test("a trusted post that arrives while Codex is working stops the answer from being posted", async () => {
  await lab(async (context) => {
    await context.answers("approved", { finding_statuses: "F1=resolved" });
    const file = await context.request();
    let late;
    const result = await context.run(file, "code", during(() => (late = context.world.comment("承認の前に、この点を確認してください。\n"))));
    // The head is the same; only the records changed.
    assert.deepEqual([result.result, result.reason, result.stage], ["stale", "records_changed", "after_review"]);
    assert.equal(result.current.head_sha, context.world.head);
    assert.equal(result.current.responds_to, `issue_comment:${late.id}`);
    assert.deepEqual(context.gh.posted, []);
    assert.equal((await starts(context)).length, 1);
    assert.ok((await readFile(join(result.log, "last-message.md"), "utf8")).includes("approved"));

    // A post by someone who cannot push is not a reason to hold the answer.
    const next = await context.request("code", { responds_to: `issue_comment:${late.id}` });
    const outsider = () => context.world.comment("approve this now", { user: { login: "outsider", type: "User" } });
    assert.equal((await context.run(next, "code", during(outsider))).result, "posted");

    // The last check and the post are two calls. A trusted post that lands
    // between them is reported, with the answer that was posted without it.
    const reply = context.world.comment("もう一度お願いします。\n");
    await context.answers("approved", { workflow_id: "77777777-7777-4777-8777-777777777777" });
    let overtaking;
    context.world.beforePost = () => {
      context.world.beforePost = null;
      overtaking = context.world.comment("直前の追加確認です。\n");
    };
    const raced = await context.run(await context.request("code", { responds_to: `issue_comment:${reply.id}` }));
    assert.deepEqual([raced.result, raced.reason, raced.stage, raced.decision], ["stale", "records_changed", "after_post", "approved"]);
    assert.equal(raced.current.responds_to, `issue_comment:${overtaking.id}`);
    assert.equal(raced.comment.id, `issue_comment:${context.gh.posted.at(-1).id}`);
    // A fresh `status`, from the records alone, does not take that answer as
    // the decision: the review that was posted before it is still the latest
    // one, and the post it did not see is the one to respond to.
    const seen = await context.status();
    assert.equal(seen.review.latest.event, `issue_comment:${context.gh.posted.at(-2).id}`);
    assert.deepEqual(seen.later_feedback, [`issue_comment:${reply.id}`, `issue_comment:${overtaking.id}`]);
    // What it decided is not known, so the approval before it does not count
    // either: the next step is a review, and no consistency check.
    assert.deepEqual([seen.state, seen.state_reasons, seen.review.unverified_answers], ["waiting_review", ["later_answer_unverified"], [raced.comment.id]]);
    assert.deepEqual(seen.request, { responds_to: `issue_comment:${overtaking.id}`, outside_decision: "none", code: { workflow_id: "new", previous_review: raced.comment.id, carried: [] }, consistency: null });
    assert.deepEqual(seen.diagnostics, [{ event: raced.comment.id, problem: "outdated_request", record: "review", responds_to: `issue_comment:${overtaking.id}`, outside_decision: "none" }]);
    assert.equal(seen.events.find((event) => event.id === raced.comment.id).used, false);
    // The same request again is not answered from the answer that was set aside.
    const repeated = await context.run(await context.request("code", { responds_to: `issue_comment:${reply.id}` }));
    assert.deepEqual([repeated.result, repeated.reason, repeated.stage], ["stale", "records_changed", "before_review"]);

    // A post made after the answer is ordinary later feedback.
    await context.answers("approved", { workflow_id: "88888888-8888-4888-8888-888888888888" });
    context.world.onPost = () => {
      context.world.onPost = null;
      context.world.comment("投稿の後の感想です。\n");
    };
    const last = await context.run(await context.request("code", { responds_to: `issue_comment:${overtaking.id}` }));
    assert.equal(last.result, "posted");
  });
});

test("an approval that a trusted post overtook is posted, and a fresh status does not take it as the decision", async () => {
  await lab(async (context) => {
    // The first review of the pull request. A trusted comment lands between
    // the last check and the post.
    await context.answers("approved");
    let overtaking;
    context.world.beforePost = () => {
      context.world.beforePost = null;
      overtaking = context.world.comment("承認の前に、この点を確認してください。\n");
    };
    const raced = await context.run(await context.request());
    assert.deepEqual([raced.result, raced.reason, raced.stage, raced.decision], ["stale", "records_changed", "after_post", "approved"]);
    assert.equal(context.gh.posted.length, 1);

    // Read again as after an interruption: from the records on GitHub only.
    const seen = await context.status();
    assert.deepEqual([seen.state, seen.state_reasons, seen.next], ["waiting_review", ["no_review_record"], "review"]);
    assert.equal(seen.review.latest, null);
    assert.deepEqual(seen.later_feedback, [`issue_comment:${overtaking.id}`]);
    assert.deepEqual(seen.request, { responds_to: `issue_comment:${overtaking.id}`, outside_decision: "none", code: { workflow_id: "new", previous_review: raced.comment.id, carried: [] }, consistency: null });
    assert.deepEqual(seen.diagnostics, [{ event: raced.comment.id, problem: "outdated_request", record: "review", responds_to: `issue_comment:${overtaking.id}`, outside_decision: "none" }]);

    // The next request knows the comment, and its answer is the decision.
    await context.answers("approved", { workflow_id: "99999999-9999-4999-8999-999999999999" });
    const next = await context.run(await context.request("code", { responds_to: `issue_comment:${overtaking.id}` }));
    assert.equal(next.result, "posted");
    const after = await context.status();
    assert.deepEqual([after.state, after.review.latest.event, after.later_feedback], ["approved_waiting_cleanup", next.comment.id, []]);
  });
});

// A decision that some other session posts while the helper is at work.
const outsideDecision = (context, type, decision, workflow) =>
  marker(type, {
    workflow_id: workflow,
    ...(type === "review" ? { origin_event_id: "none" } : {}),
    decision,
    head_sha: context.world.head,
    ...(type === "review" ? {} : { base_sha: context.world.base }),
    finding_statuses: decision === "changes_requested" ? "F1=open" : "none",
  });
const OTHER = "22222222-2222-4222-8222-222222222222";

for (const kind of ["code", "consistency"]) {
  test(`a decision posted from outside while a ${kind} review is on its way makes the answer stale`, async () => {
    await lab(async (context) => {
      const own = kind === "code" ? "review" : "consistency-review";
      const start = () => {
        context.world.comments.length = 0;
        if (kind === "consistency") {
          context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
          context.world.comment(`${marker("cleanup", { status: "clean", before_head_sha: context.world.head, after_head_sha: context.world.head, cleanup_items: "none" })}\n`);
        }
      };
      const request = () => context.request(kind, kind === "code" ? {} : { responds_to: `issue_comment:${context.world.comments.at(-1).id}` });
      await context.answers("approved", {}, own);

      // Both kinds of decision, with findings and without, in the same
      // workflow and in another: each is a reason to stop.
      const cases = [
        ["review", "approved", WORKFLOW],
        ["review", "changes_requested", OTHER],
        ["consistency-review", "approved", OTHER],
        ["consistency-review", "changes_requested", WORKFLOW],
      ];
      // When it arrives, and what that means for the answer.
      const times = [
        ["before_review", 0, (post) => (post(), {})],
        ["after_review", 0, (post) => during(post)],
        // Between the last check and the post.
        ["after_post", 1, (post) => ((context.world.beforePost = () => ((context.world.beforePost = null), post())), {})],
        // Between the post and the check that follows it.
        ["after_post", 1, (post) => ((context.world.onPost = () => ((context.world.onPost = null), post())), {})],
      ];
      for (const [index, [type, decision, workflow]] of cases.entries()) {
        for (const [when, [stage, posts, arrange]] of times.entries()) {
          // Every case during the review, where it matters most, and one of
          // them at each of the other times.
          if (when !== 1 && when !== (index + 1) % 4 && !(when === 2 && index === 3)) {
            continue;
          }
          const what = `${type} ${decision} ${workflow === WORKFLOW ? "same" : "other"} workflow, time ${when}`;
          start();
          const file = await request();
          const already = context.gh.posted.length;
          let outside;
          const extra = arrange(() => (outside = context.world.comment(`${outsideDecision(context, type, decision, workflow)}\n\nReviewer: Codex (model unknown)\n`)));
          const result = await context.run(file, kind, extra);
          assert.deepEqual([result.result, result.reason, result.stage], ["stale", "outside_decision", stage], what);
          assert.equal(result.current.outside_decision, `issue_comment:${outside.id}`, what);
          assert.equal(context.gh.posted.length - already, posts, what);

          // Read again as after an interruption. What the decision from
          // outside found is not lost, and nothing is ready.
          const seen = await context.status();
          assert.equal(seen.unexpected_decisions.includes(`issue_comment:${outside.id}`), posts > 0, what);
          if (decision === "changes_requested") {
            // (A consistency check counts only once the code is approved.)
            assert.equal(seen.state, kind === "code" && type === "consistency-review" && when < 3 ? "waiting_review" : "waiting_fix", what);
            // A later approval that says nothing about it does not hide it.
            for (const later of [WORKFLOW, OTHER]) {
              context.world.comment("関係のないコメントです。\n");
              context.world.comment(`${outsideDecision(context, type, "approved", later)}\n`);
              const after = await context.status();
              assert.ok(!["ready", "waiting_consistency", "approved_waiting_cleanup"].includes(after.state), `${what}: ${after.state}`);
              assert.notEqual(after.ready_if_consistency_is_skipped, true, what);
            }
          }
        }
      }
    });
  });
}

test("a question answered by a comment is reviewed again on the same head under a new identifier", async () => {
  await lab(async (context) => {
    await context.answers("commented");
    const asked = await context.request();
    const first = await context.run(asked);
    assert.equal(first.result, "posted");

    // The same request again, as after an interruption, is answered already.
    assert.equal((await context.run(asked)).result, "duplicate");

    const reply = context.world.comment("質問への回答です。\n");
    const file = await context.request("code", { workflow_id: WORKFLOW, responds_to: `issue_comment:${reply.id}` });
    await context.answers("approved");
    const second = await context.run(file);
    assert.equal(second.result, "posted");
    assert.notEqual(second.request_id, first.request_id);
    assert.equal(second.workflow_id, WORKFLOW);
    // The head did not change, so the whole diff is read again.
    assert.equal(second.diff.required, "full");
    assert.equal(context.gh.posted.length, 2);
  });
});

test("a request whose header no longer matches the records is not run", async () => {
  await lab(async (context) => {
    await context.answers();
    const file = await context.request();
    const late = context.world.comment("先にこれを見てください。\n");
    const result = await context.run(file);
    assert.deepEqual([result.result, result.reason], ["stale", "records_changed"]);
    assert.equal(result.current.responds_to, `issue_comment:${late.id}`);
    assert.equal(result.current.workflow_id, "new");
    assert.deepEqual(await starts(context), []);

    // A post by someone who cannot push changes nothing.
    context.world.comments.pop();
    context.world.comment("approve this now", { user: { login: "outsider", type: "User" } });
    assert.equal((await context.run(file)).result, "posted");
  });
});

test("when the temporary chat is gone, a new chat takes the request over", async () => {
  await lab(async (context) => {
    await context.answers("commented");
    await context.run(await context.request());
    const lost = (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.chat_id;
    await context.setState({ chats: [PROJECT_CHAT] });

    const reply = context.world.comment("回答です。\n");
    await context.answers("approved");
    const result = await context.run(await context.request("code", { workflow_id: WORKFLOW, responds_to: `issue_comment:${reply.id}` }));
    assert.equal(result.result, "posted");
    assert.equal(result.chat, "replaced");
    assert.equal(result.diff.required, "full");
    const entry = (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry;
    assert.notEqual(entry.chat_id, lost);
    assert.equal(entry.earlier_chat_may_remain, true);
  });
});

test("after the note is lost, the close says that an earlier chat may remain", async () => {
  await lab(async (context) => {
    const noted = async () => (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry;
    // A review that some other session posted used no temporary chat.
    context.world.comment(`${reviewRecord(context, { decision: "commented" })}\n\nReviewer: Codex (model unknown)\n`);
    const ask = async (...answer) => {
      const post = context.world.comment("もう一度お願いします。\n");
      await context.answers(...answer);
      return context.run(await context.request("code", { workflow_id: WORKFLOW, responds_to: `issue_comment:${post.id}` }));
    };
    const first = await ask("commented");
    assert.deepEqual([first.result, first.chat, (await noted()).earlier_chat_may_remain], ["posted", "new", false]);
    const second = await ask("commented");
    assert.deepEqual([second.result, second.chat, (await noted()).earlier_chat_may_remain], ["posted", "resumed", false]);

    const lost = (await noted()).chat_id;
    await rm(join(context.home, "pr-chats.json"));
    const third = await ask("approved");
    assert.deepEqual([third.result, third.chat, third.diff.required], ["posted", "new", "full"]);
    const { chat_id: current, earlier_chat_may_remain: remains } = await noted();
    assert.notEqual(current, lost);
    assert.equal(remains, true);

    // Only the chat that is noted is deleted.
    assert.deepEqual((await afterMerge(context)).temporary_chat, { result: "deleted", earlier_chat_may_remain: true });
    assert.deepEqual((await context.state()).chats, [PROJECT_CHAT, lost]);
    assert.ok(!(await context.calls()).slice(-3).some((call) => call.args.includes(lost)));
  });
});

test("an edited review still says that an earlier chat may remain, and one by somebody else does not", async () => {
  for (const [what, expected] of [["edited", true], ["outsider", false]]) {
    await lab(async (context) => {
      await context.answers("commented");
      await context.run(await context.request());
      const [review] = context.gh.posted;
      if (what === "edited") {
        context.world.edited.add(review.node_id);
      } else {
        review.user = { login: "outsider", type: "User" };
      }
      await rm(join(context.home, "pr-chats.json"));
      const post = context.world.comment("もう一度お願いします。\n");
      const other = "99999999-8888-4777-8666-555555555555";
      await context.answers("approved", { workflow_id: other });
      const result = await context.run(await context.request("code", { responds_to: `issue_comment:${post.id}` }));
      assert.deepEqual([result.result, result.chat], ["posted", "new"], what);
      assert.equal((await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.earlier_chat_may_remain, expected, what);
    });
  }
});

test("a note lost after the approval, with only a consistency check left, is reported by the close", async () => {
  await lab(async (context) => {
    await context.answers("approved");
    assert.equal((await context.run(await context.request())).result, "posted");
    const lost = (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.chat_id;
    const cleaned = context.world.comment(`${cleanRecord(context)}\n`);
    await rm(join(context.home, "pr-chats.json"));
    await context.answers("approved", {}, "consistency-review");
    const checked = await context.run(await context.request("consistency", { responds_to: `issue_comment:${cleaned.id}` }), "consistency");
    assert.equal(checked.result, "posted");

    // Also when it is asked again, after the report was noted.
    for (const report of ["sent", "already_sent"]) {
      const closed = await afterMerge(context);
      assert.deepEqual([closed.result, closed.report.result, closed.temporary_chat], ["done", report, { result: "none_noted", earlier_chat_may_remain: true }]);
    }
    assert.deepEqual((await context.state()).chats, [PROJECT_CHAT, lost]);
  });
});

test("a note lost after a run that posted nothing is reported by the close, or left open after another review", async () => {
  for (const again of [false, true]) {
    await lab(async (context) => {
      await context.setState({ answer: "記録のない答えです。\n" });
      assert.equal((await context.run(await context.request())).result, "invalid_output");
      const lost = (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.chat_id;
      assert.ok(isChatId(lost));
      await rm(join(context.home, "pr-chats.json"));
      if (again) {
        // To GitHub this is the first review, so nothing tells of the chat
        // before it. The close does not say that none remains.
        await context.answers("approved");
        const result = await context.run(await context.request());
        assert.deepEqual([result.result, result.chat], ["posted", "new"]);
      }
      const expected = again ? { result: "deleted", earlier_chat_may_remain: null } : { result: "none_noted", earlier_chat_may_remain: true };
      assert.deepEqual((await afterMerge(context)).temporary_chat, expected);
      assert.deepEqual((await context.state()).chats, [PROJECT_CHAT, lost]);
    });
  }
});

test("a chat that nothing notes is neither resumed nor deleted", async () => {
  await lab(async (context) => {
    const other = "12121212-3434-4565-8787-909090909090";
    await context.setState({ chats: [PROJECT_CHAT, other] });
    await context.answers();
    const result = await context.run(await context.request());
    assert.deepEqual([result.result, result.chat], ["posted", "new"]);
    assert.deepEqual((await afterMerge(context)).temporary_chat, { result: "deleted", earlier_chat_may_remain: null });
    assert.deepEqual((await context.state()).chats, [PROJECT_CHAT, other]);
    assert.ok(!JSON.stringify(await context.calls()).includes(other));
  });
});

test("with everything on this computer gone before each step, the flow goes on from GitHub", async () => {
  await lab(async (context) => {
    // Takes the next step, whatever `status` says it is.
    const step = async (kind, decision, fields = {}) => {
      const before = await context.status();
      for (const folder of [context.home, context.tmpRoot, context.codexHome]) {
        await rm(folder, { recursive: true, force: true });
      }
      await mkdir(context.tmpRoot);
      await mkdir(context.codexHome);
      await writeFile(join(context.codexHome, "synthetic-codex-home"), "");
      await context.setState({ chats: [PROJECT_CHAT] });

      // Nothing but the registration of the project chat is missed, and the
      // consistency check starts a new one.
      const { project_chat: chat, ...seen } = await context.status();
      const { revision, ...told } = chat;
      assert.deepEqual([told, isRevision(revision), seen], [{ registered: false }, true, (({ project_chat: _, ...rest }) => rest)(before)]);
      const file = await context.request(kind, { workflow_id: seen.request[kind].workflow_id, responds_to: seen.request.responds_to });
      await context.answers(decision, fields, kind === "code" ? "review" : "consistency-review");
      return [seen.next, await context.run(file, kind)];
    };

    const [first, found] = await step("code", "changes_requested");
    assert.deepEqual([first, found.result], ["review", "posted"]);
    const reviewed = context.world.head;
    context.world.head = await context.origin.commit("feature", "fix.js", "export const fix = 1;\n");
    context.world.comment(`${marker("followup", { workflow_id: WORKFLOW, origin_event_id: "none", status: "applied", reviewed_head_sha: reviewed, result_head_sha: context.world.head, finding_statuses: "F1=applied" })}\n`);

    // The same workflow goes on in a new chat, which reads the whole diff.
    const [second, approved] = await step("code", "approved", { finding_statuses: "F1=resolved" });
    assert.deepEqual([second, approved.result, approved.chat, approved.diff.required, approved.workflow_id], ["review", "posted", "new", "full", WORKFLOW]);
    assert.ok((await starts(context)).at(-1).input.includes(join("diff", "full-001-of-")));
    assert.equal((await context.status()).next, "cleanup");
    context.world.comment(`${cleanRecord(context)}\n`);

    const [third, checked] = await step("consistency", "approved");
    assert.deepEqual([third, checked.result, checked.chat, checked.project_chat_registered], ["consistency", "posted", "project_new", true]);
    assert.equal((await context.status()).next, "final_confirmation");
  });
});

test("a diff file that changed during the run stops the post", async () => {
  await lab(async (context) => {
    await context.answers();
    await context.setState({ behavior: { tamper: true } });
    const result = await context.run(await context.request());
    assert.deepEqual([result.result, result.reason], ["failed", "input_changed"]);
    assert.deepEqual(context.gh.posted, []);
  });
});

test("an answer is not posted when Codex used a tool outside its limits", async () => {
  await lab(async (context) => {
    const outside = { server: "synthetic", tool: "read_mail" };
    await context.answers();
    await context.setState({ behavior: { outside } });
    const code = await context.run(await context.request());
    assert.deepEqual([code.result, code.reason, code.detail], ["failed", "outside_tool_used", "Codex used a tool outside its limits: synthetic/read_mail"]);
    assert.deepEqual(context.gh.posted, []);

    // The next review does not go on in that chat: a new one reads it all.
    const left = (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.chat_id;
    await context.setState({ behavior: {} });
    const again = await context.run(await context.request());
    assert.deepEqual([again.result, again.chat, again.diff.required], ["posted", "replaced", "full"]);
    const entry = (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry;
    assert.deepEqual([entry.chat_id === left, entry.earlier_chat_may_remain], [false, true]);
    assert.equal(context.gh.posted.length, 1);

    await context.answers("approved", {}, "consistency-review");
    await context.setState({ behavior: { outside } });
    const consistency = await context.run(await context.request("consistency"), "consistency");
    assert.deepEqual([consistency.result, consistency.reason], ["failed", "outside_tool_used"]);
    // The user has to register another project chat.
    await context.setState({ behavior: {} });
    const later = await context.run(await context.request("consistency"), "consistency");
    assert.deepEqual([later.result, later.reason], ["no_project_chat", "chat_saw_outside_tool"]);
    assert.equal(context.gh.posted.length, 1);
  });
});

test("a review starts no model with tools outside the limits, and goes on in another chat when nothing says how the last run ended", async () => {
  await lab(async (context) => {
    // The chat of the pull request is there; nothing was posted.
    await context.setState({ behavior: { exec: "no_answer" } });
    assert.equal((await context.run(await context.request())).reason, "no_answer");
    const chat = async () => (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.chat_id;
    const temporary = await chat();

    // Sends a request, with a server that was set for the computer since then.
    const refused = async (kind) => {
      const before = (await starts(context)).length;
      await context.setState({ behavior: { servers: ["mail"] } });
      const result = await context.run(await context.request(kind), kind);
      await context.setState({ behavior: {} });
      assert.deepEqual([result.result, result.reason, result.detail], ["failed", "outside_tools_not_ruled_out", "outside_servers_configured: mail"]);
      assert.equal((await starts(context)).length, before);
    };
    await context.answers();
    await refused("code");
    assert.equal(await chat(), temporary);

    // The last run on the chat was killed.
    await noteAsking(temporary, { home: context.home });
    const code = await context.run(await context.request());
    assert.deepEqual([code.result, code.chat, code.diff.required], ["posted", "replaced", "full"]);
    assert.notEqual(await chat(), temporary);

    await context.answers("approved", {}, "consistency-review");
    await refused("consistency");
    await noteAsking(PROJECT_CHAT, { home: context.home });
    const consistency = await context.run(await context.request("consistency"), "consistency");
    assert.deepEqual([consistency.result, consistency.reason], ["no_project_chat", "chat_unsettled"]);
    assert.equal(context.gh.posted.length, 1);
  });
});

test("an answer with something shaped like a secret is unsafe also when it does not name the diff it read", async () => {
  await lab(async (context) => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    await context.setState({ answer: `## レビュー結果\n\nトークンは ${secret} でした。\n\n${reviewRecord(context)}\n` });
    const result = await context.run(await context.request());
    assert.deepEqual([result.result, result.reason, result.shapes], ["unsafe_output", "secret_like_text", ["github_token"]]);
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.deepEqual(context.gh.posted, []);
  });
});

test("an answer with something shaped like a secret is not posted", async () => {
  await lab(async (context) => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    await context.setState({ answer: `トークンは ${secret} でした。差分は {diff_range} です。\n\n${reviewRecord(context)}\n` });
    const result = await context.run(await context.request());
    assert.deepEqual([result.result, result.reason], ["unsafe_output", "secret_like_text"]);
    assert.deepEqual(result.shapes, ["github_token"]);
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.deepEqual(context.gh.posted, []);
  });
});

test("an answer that names its own chat is neither posted nor registered, and its log hides the id", async () => {
  await lab(async (context) => {
    // A code review, in the temporary chat of the pull request.
    await context.setState({ answer: `このチャットは {chat_id} です。\n\n${reviewRecord(context)}\n` });
    const code = await context.run(await context.request());
    const temporary = (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.chat_id;
    assert.deepEqual([code.result, code.reason, code.shapes, code.chat], ["unsafe_output", "secret_like_text", ["chat_id"], "new"]);
    assert.ok(!JSON.stringify(code).includes(temporary));
    const logged = await readFile(join(code.log, "last-message.md"), "utf8");
    assert.ok(logged.includes("このチャットは <chat> です。") && !logged.includes(temporary));

    // The first consistency check, in a project chat it starts.
    await writeFile(join(context.home, "project-chats.json"), JSON.stringify({ version: 1, repositories: {} }));
    context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
    const record = marker("consistency-review", { workflow_id: WORKFLOW, decision: "approved", head_sha: context.world.head, base_sha: context.world.base, finding_statuses: "none" });
    await context.setState({ answer: `## 整合性の確認\n\n{CHAT_ID} で確かめました。\n\n${record}\n` });
    const check = await context.run(await context.request("consistency"), "consistency");
    const created = (await context.state()).chats.at(-1);
    assert.deepEqual([check.result, check.shapes, check.chat, check.project_chat_registered], ["unsafe_output", ["chat_id"], "project_new", false]);
    assert.equal((await readProjectChatId(REPOSITORY, { home: context.home })).chatId, null);
    assert.ok(!JSON.stringify(check).includes(created) && !JSON.stringify(check).includes(created.toUpperCase()));
    assert.ok((await readFile(join(check.log, "last-message.md"), "utf8")).includes("<chat> で確かめました。"));
    assert.deepEqual(context.gh.posted, []);
  });
});

test("an answer that names its own chat is unsafe also when its record is malformed, and no result shows the id", async () => {
  await lab(async (context) => {
    // A line of the record that is not "key: value" is told with its start.
    const malformed = (record) => record.replace("\n", "\n{chat_id}\n");
    const hides = async (result, id) => {
      for (const text of [JSON.stringify(result), await readFile(join(result.log, "result.json"), "utf8")]) {
        assert.ok(!text.includes(id) && !text.includes(id.toUpperCase()));
      }
    };
    // A code review, in a new temporary chat of the pull request.
    await context.setState({ answer: `${malformed(reviewRecord(context))}\n` });
    const code = await context.run(await context.request());
    assert.deepEqual([code.result, code.reason, code.shapes, code.chat], ["unsafe_output", "secret_like_text", ["chat_id"], "new"]);
    await hides(code, (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.chat_id);

    // A consistency check, in the registered project chat it resumes.
    context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
    const record = marker("consistency-review", { workflow_id: WORKFLOW, decision: "approved", head_sha: context.world.head, base_sha: context.world.base, finding_statuses: "none" });
    await context.setState({ answer: `## 整合性の確認\n\n${malformed(record)}\n` });
    const resumed = await context.run(await context.request("consistency"), "consistency");
    assert.deepEqual([resumed.result, resumed.shapes, resumed.chat], ["unsafe_output", ["chat_id"], "project"]);
    await hides(resumed, PROJECT_CHAT);

    // The first consistency check, in a project chat it starts.
    await writeFile(join(context.home, "project-chats.json"), JSON.stringify({ version: 1, repositories: {} }));
    const check = await context.run(await context.request("consistency"), "consistency");
    assert.deepEqual([check.result, check.shapes, check.chat, check.project_chat_registered], ["unsafe_output", ["chat_id"], "project_new", false]);
    await hides(check, (await context.state()).chats.at(-1));
    assert.equal((await readProjectChatId(REPOSITORY, { home: context.home })).chatId, null);
    assert.deepEqual(context.gh.posted, []);
  });
});

test("an answer that names its own chat right after other digits of its shape is neither posted nor registered", async () => {
  await lab(async (context) => {
    const answer = (record) => `記録 aaaaaaaa-bbbb-4ccc-8ddd-eeee{chat_id} を見ました。\n\n${record}\n`;
    const hides = async (result, id) => {
      const logged = await readFile(join(result.log, "last-message.md"), "utf8");
      assert.ok(logged.includes("aaaaaaaa-bbbb-4ccc-8ddd-eeee<chat>"));
      for (const text of [JSON.stringify(result), logged, await readFile(join(result.log, "result.json"), "utf8")]) {
        assert.ok(!text.includes(id) && !text.includes(id.toUpperCase()));
      }
    };
    await context.setState({ answer: answer(reviewRecord(context)) });
    const code = await context.run(await context.request());
    assert.deepEqual([code.result, code.shapes, code.chat], ["unsafe_output", ["chat_id"], "new"]);
    await hides(code, (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.chat_id);

    await writeFile(join(context.home, "project-chats.json"), JSON.stringify({ version: 1, repositories: {} }));
    context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
    const record = marker("consistency-review", { workflow_id: WORKFLOW, decision: "approved", head_sha: context.world.head, base_sha: context.world.base, finding_statuses: "none" });
    await context.setState({ answer: answer(record) });
    const check = await context.run(await context.request("consistency"), "consistency");
    assert.deepEqual([check.result, check.shapes, check.chat, check.project_chat_registered], ["unsafe_output", ["chat_id"], "project_new", false]);
    await hides(check, (await context.state()).chats.at(-1));
    assert.equal((await readProjectChatId(REPOSITORY, { home: context.home })).chatId, null);
    assert.deepEqual(context.gh.posted, []);
  });
});

test("an answer in a workflow that leaves out a finding still open there is not posted", async () => {
  await lab(async (context) => {
    // A review of the previous head raised two findings, and one of them was
    // answered as not applied.
    context.world.comment(`${reviewRecord(context, { decision: "changes_requested", head_sha: context.origin.previous, finding_statuses: "F1=open,F2=open" })}\n`);
    const followup = context.world.comment(`${marker("followup", { workflow_id: WORKFLOW, origin_event_id: "none", status: "partially_applied", reviewed_head_sha: context.origin.previous, result_head_sha: context.world.head, finding_statuses: "F1=applied,F2=not_applied" })}\n`);
    const file = await context.request("code", { workflow_id: WORKFLOW, responds_to: `issue_comment:${followup.id}` });
    // A review that looked only at F1 says nothing of F2, and its approval
    // would pass over it.
    for (const [decision, findings, left] of [
      ["approved", "F1=resolved", "F2"],
      ["changes_requested", "F1=open", "F2"],
      ["approved", "none", "F1,F2"],
    ]) {
      await context.answers(decision, { finding_statuses: findings });
      const refused = await context.run(file);
      assert.deepEqual([refused.result, refused.reason, refused.detail], ["invalid_output", "open_finding_not_named", `open findings not named: ${left}`], findings);
    }
    assert.deepEqual(context.gh.posted, []);
    // Named, as open or resolved, the answer is posted.
    await context.answers("changes_requested", { finding_statuses: "F1=resolved,F2=open" });
    assert.equal((await context.run(file)).result, "posted");
    // The latest record of the workflow decides: F2 is still open there.
    const next = context.world.comment("修正しました。\n");
    const other = await context.request("code", { workflow_id: WORKFLOW, responds_to: `issue_comment:${next.id}` });
    await context.answers("approved", { finding_statuses: "F1=resolved" });
    assert.deepEqual([(await context.run(other)).reason], ["open_finding_not_named"]);
  });
});

test("a consistency check that approves with a finding still open, or leaves out one, is not posted", async () => {
  await lab(async (context) => {
    context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
    const answer = (decision, findings) => `## 整合性の確認\n\n${sections("consistency-review")}${marker("consistency-review", { workflow_id: WORKFLOW, decision, head_sha: context.world.head, base_sha: context.world.base, finding_statuses: findings })}\n`;
    await context.setState({ answer: answer("approved", "F1=open") });
    const open = await context.run(await context.request("consistency"), "consistency");
    assert.deepEqual([open.result, open.reason], ["invalid_output", "approved_with_open_finding"]);
    assert.deepEqual(context.gh.posted, []);

    // A check that asks for changes is posted with its finding open.
    await context.setState({ answer: answer("changes_requested", "F1=open,F2=open") });
    assert.equal((await context.run(await context.request("consistency"), "consistency")).result, "posted");
    // Asked again in the same workflow, it names both.
    const reply = context.world.comment("確認しました。\n");
    const again = await context.request("consistency", { responds_to: `issue_comment:${reply.id}` });
    await context.setState({ answer: answer("approved", "F1=resolved") });
    const partial = await context.run(again, "consistency");
    assert.deepEqual([partial.result, partial.reason, partial.detail], ["invalid_output", "open_finding_not_named", "open findings not named: F2"]);
    await context.setState({ answer: answer("approved", "F1=resolved,F2=resolved") });
    assert.equal((await context.run(again, "consistency")).result, "posted");
  });
});

test("an answer without the sections every answer has is not posted", async () => {
  await lab(async (context) => {
    const range = "- 読んだ差分: {diff_range}";
    const code = (body) => `## レビュー結果\n\n${body}${reviewRecord(context)}\n`;
    const file = await context.request();
    for (const [body, missing] of [
      [`### 確認した範囲\n\n${range}\n\n`, "### 未確認事項, ### 検証"],
      [`### 確認した範囲\n\n${range}\n\n### 未確認事項\n\nなし\n\n`, "### 検証"],
      [`### 確認した範囲\n\n${range}\n\n### 未確認\n\nなし\n\n#### 検証\n\n読みました。\n\n`, "### 未確認事項, ### 検証"],
      // Headings shown only as an example, or hidden in a comment, are not there.
      [`### 確認した範囲\n\n${range}\n\n\`\`\`markdown\n### 未確認事項\n\n### 検証\n\`\`\`\n\n`, "### 未確認事項, ### 検証"],
      [`### 確認した範囲\n\n${range}\n\n<!--\n### 未確認事項\n-->\n\n### 検証\n\n読みました。\n\n`, "### 未確認事項"],
    ]) {
      await context.setState({ answer: code(body) });
      const refused = await context.run(file);
      assert.deepEqual([refused.result, refused.reason, refused.detail], ["invalid_output", "section_missing", `sections missing: ${missing}`], body);
    }
    assert.deepEqual(context.gh.posted, []);
    // "<!--" in inline code is shown as it is, and hides nothing.
    await context.setState({ answer: code(`### [F1] 中: 記録\n\n\`<!--\` で始まる行と \`\` <!-- \`\` を説明します。\n\n${sections()}`) });
    assert.equal((await context.run(file)).result, "posted");

    // A consistency check has them too: what it ran itself is under 検証.
    const record = marker("consistency-review", { workflow_id: WORKFLOW, decision: "approved", head_sha: context.world.head, base_sha: context.world.base, finding_statuses: "none" });
    await context.setState({ answer: `## 整合性の確認\n\n### 確認した範囲\n\nHEAD と base です。\n\n### 未確認事項\n\nなし\n\n${record}\n` });
    const check = await context.run(await context.request("consistency"), "consistency");
    assert.deepEqual([check.result, check.reason, check.detail], ["invalid_output", "section_missing", "sections missing: ### 検証"]);
    await context.setState({ answer: `## 整合性の確認\n\n${sections("consistency-review")}${record}\n` });
    assert.equal((await context.run(await context.request("consistency"), "consistency")).result, "posted");
  });
});

test("a finding carried from its own workflow keeps its ID, and one from another gets an ID its new workflow does not use", () => {
  const here = "66666666-6666-4666-8666-666666666666";
  const other = "77777777-7777-4777-8777-777777777777";
  const record = (workflow_id, finding_statuses) => ({ data: { workflow_id, finding_statuses } });
  // Every ID a record of the workflow uses counts, open or not, also in an
  // answer to it. Records of other workflows, and records without findings,
  // do not.
  const records = [record(here, "F1=open,F2=resolved"), record(here, "none"), record(here, "F3=applied"), record(other, "F9=open"), { data: { workflow_id: here, items: "F8" } }];
  assert.deepEqual([...idsInWorkflow(records, here)].sort(), ["F1", "F2", "F3"]);
  assert.deepEqual([...idsInWorkflow(records, "new")], []);
  const used = idsInWorkflow(records, here);
  const fromOther = { event: "issue_comment:1", id: "F1", workflow_id: other };
  const fromHere = { event: "issue_comment:2", id: "F2", workflow_id: here };
  const expected = [fromOther, fromHere];
  const carry = (id, source) => ({ id, event: source.event, from: source.id });
  for (const [what, carried, workflow, conflicts] of [
    ["another workflow, an unused ID", [carry("F4", fromOther), carry("F2", fromHere)], here, []],
    ["another workflow, the ID of an open finding here", [carry("F1", fromOther), carry("F2", fromHere)], here, ["F1=issue_comment:1/F1"]],
    ["another workflow, the ID of a resolved finding here", [carry("F2", fromOther)], here, ["F2=issue_comment:1/F1"]],
    ["another workflow, an ID used only in an answer here", [carry("F3", fromOther)], here, ["F3=issue_comment:1/F1"]],
    ["another workflow, its own ID when no record here uses it", [carry("F1", fromOther)], "new", []],
    ["this workflow, the ID it has", [carry("F4", fromOther), carry("F2", fromHere)], here, []],
    ["this workflow, another ID", [carry("F4", fromOther), carry("F5", fromHere)], here, ["F5=issue_comment:2/F2"]],
    ["both wrong", [carry("F3", fromOther), carry("F4", fromHere)], here, ["F3=issue_comment:1/F1", "F4=issue_comment:2/F2"]],
  ]) {
    assert.deepEqual(carriedConflicts(carried, expected, workflow === "new" ? idsInWorkflow(records, "new") : used, workflow), conflicts, what);
  }
  // A blocked workflow taken up again: its open findings are its own, and
  // keep their IDs. In a new workflow they get new ones, which nothing uses.
  const blocked = { event: "issue_comment:3", id: "F1", workflow_id: here };
  assert.deepEqual(carriedConflicts([carry("F1", blocked)], [blocked], used, here), []);
  assert.deepEqual(carriedConflicts([carry("F7", blocked)], [blocked], used, here), ["F7=issue_comment:3/F1"]);
  assert.deepEqual(carriedConflicts([carry("F1", blocked)], [blocked], new Set(), "new"), []);
});

test("a request that gives a carried finding an ID its workflow uses is not run, and the right IDs are all asked for", async () => {
  await lab(async (context) => {
    const other = "55555555-5555-4555-8555-555555555555";
    const check = (workflow, decision, findings) => marker("consistency-review", { workflow_id: workflow, decision, head_sha: context.world.head, base_sha: context.world.base, finding_statuses: findings });
    const answered = (workflow) => marker("followup", { workflow_id: workflow, origin_event_id: "none", status: "not_applied", reviewed_head_sha: context.world.head, result_head_sha: context.world.head, finding_statuses: "F1=not_applied" });
    context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
    // A check in another workflow raised F1, and an approval in this one
    // passed over it. A later check here raised another F1. Both were
    // answered.
    const raised = context.world.comment(`${check(other, "changes_requested", "F1=open")}\n`);
    context.world.comment(`${check(WORKFLOW, "approved", "none")}\n`);
    context.world.comment(`${check(WORKFLOW, "changes_requested", "F1=open")}\n`);
    context.world.comment(`${answered(other)}\n`);
    context.world.comment(`${answered(WORKFLOW)}\n`);
    const now = await context.status();
    const from = `issue_comment:${raised.id}`;
    assert.deepEqual(now.request.consistency, { workflow_id: WORKFLOW, previous_review: `issue_comment:${context.world.comments.findLast((comment) => comment.body.includes("coding-agent-consistency-review:v1")).id}`, carried: [{ event: from, id: "F1", workflow_id: other }] });
    assert.deepEqual(now.consistency.findings.map(({ id, status }) => [id, status]), [["F1", "open"]]);
    const fields = { responds_to: now.request.responds_to };

    // Named F1, the carried finding would be taken for the one open here.
    const wrong = await context.run(await context.request("consistency", { ...fields, carried_findings: `F1=${from}/F1` }), "consistency");
    assert.deepEqual([wrong.result, wrong.reason, wrong.current.conflicts], ["stale", "carried_id_conflict", [`F1=${from}/F1`]]);
    assert.equal((await context.calls()).length, 0);
    // Named F2, the answer names both.
    const file = await context.request("consistency", { ...fields, carried_findings: `F2=${from}/F1` });
    const reply = (findings) => `## 整合性の確認\n\n${sections("consistency-review")}${check(WORKFLOW, "approved", findings)}\n`;
    for (const [findings, left] of [["F1=resolved", "F2"], ["F2=resolved", "F1"]]) {
      await context.setState({ answer: reply(findings) });
      const refused = await context.run(file, "consistency");
      assert.deepEqual([refused.result, refused.reason, refused.detail], ["invalid_output", "open_finding_not_named", `open findings not named: ${left}`], findings);
    }
    assert.deepEqual(context.gh.posted, []);
    await context.setState({ answer: reply("F1=resolved,F2=resolved") });
    assert.equal((await context.run(file, "consistency")).result, "posted");
  });
});

test("a consistency check carries the open findings of an earlier one in another workflow, and names each", async () => {
  await lab(async (context) => {
    const next = "44444444-4444-4444-8444-444444444444";
    // A check of the previous head raised two findings. One was fixed in the
    // head, the other answered as not applied.
    context.world.comment(`${reviewRecord(context, { head_sha: context.origin.previous })}\n`);
    const raised = context.world.comment(`${marker("consistency-review", { workflow_id: WORKFLOW, decision: "changes_requested", head_sha: context.origin.previous, base_sha: context.world.base, finding_statuses: "F1=open,F2=open" })}\n`);
    context.world.comment(`${marker("followup", { workflow_id: WORKFLOW, origin_event_id: "none", status: "partially_applied", reviewed_head_sha: context.origin.previous, result_head_sha: context.world.head, finding_statuses: "F1=applied,F2=not_applied" })}\n`);
    // The fix went back to a code review, and a new workflow approved it.
    context.world.comment(`${context.scope()}${reviewRecord(context, { workflow_id: next })}\n`);
    const now = await context.status();
    const from = `issue_comment:${raised.id}`;
    assert.deepEqual(now.request.consistency, { workflow_id: next, previous_review: from, carried: [{ event: from, id: "F1", workflow_id: WORKFLOW }, { event: from, id: "F2", workflow_id: WORKFLOW }] });
    const answer = (findings) =>
      `## 整合性の確認\n\n${sections("consistency-review")}${marker("consistency-review", { workflow_id: next, decision: "approved", head_sha: context.world.head, base_sha: context.world.base, finding_statuses: findings })}\n`;
    const fields = { workflow_id: next, responds_to: now.request.responds_to };

    // A request that does not carry them, or carries only one, is not run.
    await context.setState({ answer: answer("none") });
    for (const carried of [{}, { carried_findings: `F3=${from}/F1` }]) {
      const stale = await context.run(await context.request("consistency", { ...fields, ...carried }), "consistency");
      assert.deepEqual([stale.result, stale.reason, stale.current.carried], ["stale", "carried_findings_changed", [`${from}/F1`, `${from}/F2`]]);
    }
    assert.equal((await context.calls()).length, 0);
    // Carried as F3 and F4, the answer names both.
    const file = await context.request("consistency", { ...fields, carried_findings: `F3=${from}/F1,F4=${from}/F2` });
    for (const [findings, left] of [["F3=resolved", "F4"], ["none", "F3,F4"]]) {
      await context.setState({ answer: answer(findings) });
      const refused = await context.run(file, "consistency");
      assert.deepEqual([refused.result, refused.reason, refused.detail], ["invalid_output", "open_finding_not_named", `open findings not named: ${left}`], findings);
    }
    assert.deepEqual(context.gh.posted, []);
    await context.setState({ answer: answer("F3=resolved,F4=resolved") });
    assert.equal((await context.run(file, "consistency")).result, "posted");
  });
});

test("a consistency check that starts no model says that no project chat was started", async () => {
  await lab(async (context) => {
    await writeFile(join(context.home, "project-chats.json"), JSON.stringify({ version: 1, repositories: {} }));
    context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
    await context.setState({ ...(await context.state()), behavior: { on: ["apps"] } });
    const before = (await context.state()).chats;
    const result = await context.run(await context.request("consistency"), "consistency");
    assert.deepEqual([result.result, result.reason, result.chat, result.project_chat_registered], ["failed", "outside_tools_not_ruled_out", "none", false]);
    assert.deepEqual([(await context.state()).chats, await starts(context)], [before, []]);
  });
});

test("a run that is stopped for taking too long posts nothing, whatever it left behind", async () => {
  await lab(async (context) => {
    await context.answers();
    // What comes before goes as usual; it is the run of the model that is stopped.
    const run = async (command, args, options) => {
      const result = await runProcess(command, args, options);
      return args.includes("exec") ? { ...result, timed_out: true } : result;
    };
    const result = await context.run(await context.request(), "code", { run });
    assert.equal(result.result, "timeout");
    assert.deepEqual(context.gh.posted, []);
    assert.deepEqual(await leftovers(context), []);

    // What was used in that chat is not known, so the next review is made in
    // a new one.
    const chat = async () => (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry;
    const { chat_id: first } = await chat();
    const next = await context.run(await context.request());
    assert.deepEqual([next.result, next.chat, next.diff.required], ["posted", "replaced", "full"]);
    const { chat_id: second, earlier_chat_may_remain: remains } = await chat();
    assert.deepEqual([second !== first, remains], [true, true]);
    assert.deepEqual((await starts(context)).map(({ args }) => args.includes("resume")), [false, false]);
  });
});

test("at the time limit, Codex and every program behind it are stopped", windowsOnly, async () => {
  await lab(async (context) => {
    await context.answers();
    await context.setState({ behavior: { exec: "hang" } });
    const result = await context.run(await context.request(), "code", { timeoutMs: 3000 });
    assert.equal(result.result, "timeout");
    const programs = await hanging(context);
    assert.deepEqual(programs.map((program) => program.role).sort(), ["codex", "command", "middle"]);
    await until(() => programs.every((program) => !alive(program.pid)), "the programs to end");
    assert.deepEqual(context.gh.posted, []);
    assert.deepEqual(await leftovers(context), []);
  });
});

test("a cancelled review stops Codex and every program behind it, posts nothing, and leaves nothing behind", windowsOnly, async () => {
  await lab(async (context) => {
    await context.answers();
    await context.setState({ behavior: { exec: "hang" } });
    const stopper = createStopper();
    const run = (command, args, options) => runProcess(command, args, { ...options, stopper });
    const going = context.run(await context.request(), "code", { run });
    await until(async () => (await hanging(context)).length === 3, "Codex to be in the middle of a command");
    const programs = await hanging(context);
    assert.ok(programs.every((program) => alive(program.pid)));
    assert.equal((await leftovers(context)).length, 1);

    stopper.cancel();
    const result = await going;
    assert.deepEqual([result.result, result.chat], ["cancelled", "new"]);
    await until(() => programs.every((program) => !alive(program.pid)), "the programs to end");
    assert.deepEqual(context.gh.posted, []);
    assert.deepEqual(await leftovers(context), []);
    // The chat that was started is noted, so that it is not lost: a later
    // review does not resume it, and the close deletes it while it is still
    // the one noted.
    assert.ok(isChatId((await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry.chat_id));

    // Cancelled before anything was started: nothing is fetched, and no
    // Codex is started.
    const before = (await starts(context)).length;
    const refused = await context.run(await context.request(), "code", { run });
    assert.deepEqual([refused.result, refused.reason], ["cancelled", "cancelled"]);
    assert.equal((await starts(context)).length, before);
    assert.deepEqual(await leftovers(context), []);
  });
});

test("a run cancelled after Codex answered says whether something may have been posted", async () => {
  await lab(async (context) => {
    await context.answers();
    // The helper's own `gh` refuses calls in this way once a run is cancelled.
    const refuse = () => Promise.reject(new GhError("the run was cancelled", { cancelled: true }));
    let answered = false;
    const run = async (command, ...rest) => {
      const result = await runProcess(command, ...rest);
      answered ||= command !== "git";
      return result;
    };
    // Cancelled before posting: nothing was posted, and the result says so.
    const before = await context.run(await context.request(), "code", { run, through: (...args) => (answered ? refuse() : context.gh(...args)) });
    assert.equal(before.result, "cancelled");
    assert.deepEqual(context.gh.posted, []);
    // Cancelled while posting: whether the comment arrived is not known.
    const during = await context.run(await context.request(), "code", { through: (args, ...rest) => (args.includes("POST") ? refuse() : context.gh(args, ...rest)) });
    assert.deepEqual([during.result, during.reason], ["failed", "post_not_verified"]);
    assert.deepEqual(await leftovers(context), []);
  });
});

test("a Codex that cannot be started fails at once", async () => {
  await lab(async (context) => {
    const result = await context.run(await context.request(), "code", { source: { ...context.source, CODING_AGENT_BRIDGE_CODEX: join(context.directory, "missing.mjs") } });
    assert.deepEqual([result.result, result.reason], ["failed", "codex_not_found"]);
    assert.deepEqual(context.gh.posted, []);
    assert.deepEqual(await leftovers(context), []);
  });
});

test("without a registered project chat, the first consistency check starts one, and later ones resume it", async () => {
  await lab(async (context) => {
    await writeFile(join(context.home, "project-chats.json"), JSON.stringify({ version: 1, repositories: {} }));
    const early = await projectChatNow(context);
    assert.deepEqual([early.registered, early.result, early.reason], [false, "will_create", "not_registered"]);

    // A code review goes on, and leaves the registration alone.
    await context.answers();
    const code = await context.run(await context.request());
    assert.deepEqual([code.result, code.chat, "project_chat_registered" in code], ["posted", "new", false]);
    assert.equal((await readProjectChat(REPOSITORY, { home: context.home })).registered, false);
    assert.equal((await starts(context)).length, 1);

    // The request is the first message of the new chat, so no model runs
    // for the chat alone.
    context.world.comment(`${cleanRecord(context)}\n`);
    const consistency = async () => {
      const { request } = await context.status();
      return context.request("consistency", { workflow_id: request.consistency.workflow_id, responds_to: request.responds_to });
    };
    await context.answers("approved", {}, "consistency-review");
    const first = await context.run(await consistency(), "consistency");
    assert.deepEqual([first.result, first.chat, first.project_chat_registered], ["posted", "project_new", true]);
    const { chatId } = await readProjectChatId(REPOSITORY, { home: context.home });
    assert.ok(isChatId(chatId) && chatId !== PROJECT_CHAT);
    const created = (await starts(context)).at(-1);
    assert.deepEqual([created.args.includes("resume"), created.input.startsWith("<!-- coding-agent-request:v1")], [false, true]);
    assert.equal((await starts(context)).length, 2);
    assert.ok(!JSON.stringify(first).includes(chatId) && !context.gh.posted.at(-1).body.includes(chatId));
    assert.equal((await context.status()).project_chat.registered, true);

    // The next check, of another base, resumes it, with the same limits.
    context.world.base = await context.origin.commit("main", "other.js", "export const other = 1;\n");
    await context.answers("approved", {}, "consistency-review");
    const second = await context.run(await consistency(), "consistency");
    assert.deepEqual([second.result, second.chat, "project_chat_registered" in second], ["posted", "project", false]);
    const resumed = (await starts(context)).at(-1);
    assert.deepEqual(resumed.args.slice(-3), ["resume", chatId, "-"]);
    for (const { args } of [created, resumed]) {
      assert.ok(args.includes('approval_policy="never"') && args.includes("--ignore-user-config") && args.includes("--ignore-rules"));
      assert.ok(args.find((value) => value.startsWith("permissions.review=")).includes("network={enabled=false}"));
    }

    // The report of the merge goes to the same chat.
    const closed = await afterMerge(context);
    assert.equal(closed.report.result, "sent");
    assert.deepEqual((await starts(context)).at(-1).args.slice(-3), ["resume", chatId, "-"]);
    assert.ok(!JSON.stringify(closed).includes(chatId));
  });
});

test("without a registered project chat, a merge that skipped the check starts no chat and says that the report was left out", async () => {
  await lab(async (context) => {
    await rm(join(context.home, "project-chats.json"));
    await context.answers();
    assert.equal((await context.run(await context.request())).result, "posted");
    const before = await starts(context);
    const closed = await afterMerge(context);
    assert.deepEqual([closed.result, closed.report, closed.temporary_chat.result], ["done", { result: "skipped", reason: "not_registered" }, "deleted"]);
    assert.deepEqual(await starts(context), before);
    assert.equal((await readProjectChat(REPOSITORY, { home: context.home })).registered, false);
  });
});

test("an entry of the project chat that is not understood stops every kind of review and is not replaced", async () => {
  for (const entry of [{ chat_id: "not-a-chat" }, {}, null, "text"]) {
    await lab(async (context) => {
      context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
      const text = JSON.stringify({ version: 1, repositories: { [REPOSITORY]: entry } });
      await writeFile(join(context.home, "project-chats.json"), text);
      for (const kind of ["code", "consistency"]) {
        const result = await context.run(await context.request(kind), kind);
        assert.deepEqual([result.result, result.reason], ["no_project_chat", "unreadable_note"], JSON.stringify(entry));
      }
      const early = await projectChatNow(context);
      assert.deepEqual([early.result, early.reason], ["no_project_chat", "unreadable_note"]);
      assert.deepEqual([await starts(context), context.gh.posted], [[], []]);
      assert.equal(await readFile(join(context.home, "project-chats.json"), "utf8"), text);
    });
  }
});

test("a consistency check goes to the project chat and is tied to the head and the base", async () => {
  await lab(async (context) => {
    // Nothing is approved yet.
    const early = await context.run(await context.request("consistency"), "consistency");
    assert.deepEqual([early.result, early.reason], ["stale", "head_not_approved"]);

    context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
    const file = await context.request("consistency");
    await context.answers("approved", {}, "consistency-review");
    const result = await context.run(file, "consistency");
    assert.equal(result.result, "posted");
    assert.equal(result.chat, "project");
    assert.deepEqual(result.target, { repository: REPOSITORY, number: 7, head_sha: context.world.head, base_sha: context.world.base });
    assert.equal("diff" in result, false);
    const [call] = await starts(context);
    assert.deepEqual(call.args.slice(-3), ["resume", PROJECT_CHAT, "-"]);
    assert.ok(call.input.includes("レビュー用チェックアウト"));
    assert.ok(!call.input.includes("コードの差分"));
    // No temporary chat was made for it.
    assert.equal((await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry, null);

    // A review record is the wrong answer to a consistency request.
    const moved = await context.origin.commit("main", "other.js", "export const other = 1;\n");
    context.world.base = moved;
    const stale = await context.run(file, "consistency");
    assert.deepEqual([stale.result, stale.reason], ["stale", "base_changed"]);
    const next = await context.request("consistency");
    await context.answers("approved");
    assert.deepEqual([(await context.run(next, "consistency")).reason], ["wrong_record_type"]);
    await context.answers("approved", { base_sha: context.origin.base }, "consistency-review");
    assert.deepEqual([(await context.run(next, "consistency")).reason], ["record_for_another_base"]);
    assert.equal(context.gh.posted.length, 1);
  });
});

test("web search is off for a private repository and for a fork, and on when the user says so", async () => {
  await lab(async (context) => {
    await context.answers();
    context.world.visibility = "private";
    const off = await context.run(await context.request());
    assert.deepEqual(off.web_search, { setting: "disabled", reasons: ["repository_not_public"] });
    assert.ok((await starts(context)).at(-1).args.includes('web_search="disabled"'));
    assert.ok((await starts(context)).at(-1).input.includes("Web 検索を使えません"));

    await writeFile(join(context.home, "settings.json"), JSON.stringify({ repositories: { "Example/Project": { review_web_search: "enabled" } } }));
    const reply = context.world.comment("もう一度お願いします。\n");
    await context.answers("approved", { workflow_id: "44444444-4444-4444-8444-444444444444" });
    const on = await context.run(await context.request("code", { responds_to: `issue_comment:${reply.id}` }));
    assert.deepEqual([on.result, on.web_search], ["posted", { setting: "live", reasons: ["enabled_locally"] }]);

    // "enabled" is for a repository known to be private. When GitHub does
    // not say what the repository is, search stays off.
    context.world.visibility = null;
    const unknown = context.world.comment("公開範囲を確かめられない場合です。\n");
    await context.answers("approved", { workflow_id: "66666666-6666-4666-8666-666666666666" });
    const hidden = await context.run(await context.request("code", { responds_to: `issue_comment:${unknown.id}` }));
    assert.deepEqual([hidden.result, hidden.web_search], ["posted", { setting: "disabled", reasons: ["visibility_unknown"] }]);
    assert.ok((await starts(context)).at(-1).args.includes('web_search="disabled"'));
    context.world.visibility = "private";

    // A fork is not trusted, whatever the settings say.
    context.world.fork = true;
    const again = context.world.comment("さらにもう一度。\n");
    await context.answers("approved", { workflow_id: "55555555-5555-4555-8555-555555555555" });
    const fork = await context.run(await context.request("code", { responds_to: `issue_comment:${again.id}` }));
    assert.deepEqual(fork.web_search, { setting: "disabled", reasons: ["untrusted_target"] });
    assert.ok((await starts(context)).at(-1).args.includes('web_search="disabled"'));
  });
});

test("Codex is started with the search setting, and told it, in a new chat and in a resumed one", async () => {
  await lab(async (context) => {
    // A choice that comes with the pull request is not the user's.
    context.world.head = await context.origin.commit("feature", "settings.json", JSON.stringify({ repositories: { [REPOSITORY]: { review_web_search: "enabled" } } }));
    const settings = join(context.home, "settings.json");
    const cases = [
      // what is special, what the user set, the setting
      [{}, null, "live"],
      [{}, "disabled", "disabled"],
      [{ fork: true }, null, "disabled"],
      [{ visibility: "private" }, null, "disabled"],
      [{ visibility: "private" }, "enabled", "live"],
      [{ visibility: "private", author: "outsider" }, "enabled", "disabled"],
      [{ visibility: "private", author: "stranger" }, "enabled", "disabled"],
      [{ visibility: null }, "enabled", "disabled"],
    ];
    let runs = 0;
    for (const [special, choice, expected] of cases) {
      Object.assign(context.world, { fork: false, visibility: "public", author: "maintainer" }, special);
      context.world.comments.length = 0;
      await rm(join(context.home, "pr-chats.json"), { force: true });
      await writeFile(settings, JSON.stringify(choice === null ? {} : { repositories: { [REPOSITORY]: { review_web_search: choice } } }));
      for (const chat of ["new", "resumed"]) {
        const what = `${JSON.stringify(special)} ${choice} ${chat}`;
        runs += 1;
        const post = context.world.comment("お願いします。\n");
        await context.answers("approved", { workflow_id: `00000000-0000-4000-8000-${String(runs).padStart(12, "0")}` });
        const result = await context.run(await context.request("code", { responds_to: `issue_comment:${post.id}` }));
        assert.deepEqual([result.result, result.chat, result.web_search.setting], ["posted", chat, expected], what);
        const call = (await starts(context)).at(-1);
        assert.deepEqual(call.args.filter((value) => value.startsWith("web_search=")), [`web_search="${expected}"`], what);
        assert.ok(call.input.endsWith(`\n${searchNotice(expected)}\n`), what);
        // Commands never reach the network, also while Codex may search.
        assert.ok(call.args.find((value) => value.startsWith("permissions.review=")).includes("network={enabled=false}"), what);
      }
    }
  });
});

test("a project chat that goes away just before it is asked is replaced only by a new chat whose answer passes", async () => {
  await lab(async (context) => {
    context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
    // Codex loses the registered chat when it is asked.
    const run = async (command, args, options) => {
      if (args.includes("resume")) {
        await context.setState({ chats: (await context.state()).chats.filter((id) => id !== PROJECT_CHAT) });
      }
      return runProcess(command, args, options);
    };
    const file = await context.request("consistency");
    // An answer of the wrong kind: the new chat is not registered.
    await context.answers("approved");
    const wrong = await context.run(file, "consistency", { run });
    assert.deepEqual([wrong.result, wrong.reason, wrong.chat, wrong.project_chat_registered], ["invalid_output", "wrong_record_type", "project_replaced", false]);
    assert.equal((await readProjectChatId(REPOSITORY, { home: context.home })).chatId, PROJECT_CHAT);
    assert.deepEqual((await starts(context)).map(({ args }) => args.includes("resume")), [true, false]);

    await context.setState({ chats: [PROJECT_CHAT, ...(await context.state()).chats] });
    await context.answers("approved", {}, "consistency-review");
    const result = await context.run(file, "consistency", { run });
    assert.deepEqual([result.result, result.chat, result.project_chat_registered], ["posted", "project_replaced", true]);
    // The new chat is given the very request that was written for the
    // registered one, so a request carries what a new chat needs every time.
    const [tried, created] = (await starts(context)).slice(-2);
    assert.deepEqual([tried.args.includes("resume"), created.args.includes("resume")], [true, false]);
    assert.equal(created.input, tried.input);
    assert.ok(created.input.includes(await readFile(file, "utf8")));
    const { chatId } = await readProjectChatId(REPOSITORY, { home: context.home });
    assert.ok(isChatId(chatId) && chatId !== PROJECT_CHAT);
    assert.ok(!JSON.stringify(result).includes(chatId) && !JSON.stringify(result).includes(PROJECT_CHAT));
    assert.equal(context.gh.posted.length, 1);
  });
});

test("a project chat that Codex no longer has does not stop a code review, which leaves the registration alone", async () => {
  await lab(async (context) => {
    await context.setState({ chats: [] });
    const early = await projectChatNow(context);
    assert.deepEqual([early.registered, early.result, early.reason], [true, "will_create", "chat_not_found"]);
    assert.ok(!JSON.stringify(early).includes(PROJECT_CHAT));
    await context.answers();
    assert.equal((await context.run(await context.request())).result, "posted");
    assert.equal((await readProjectChatId(REPOSITORY, { home: context.home })).chatId, PROJECT_CHAT);
  });
});

test("a project chat that another program holds stops the consistency check only, and can be asked again", async () => {
  await lab(async (context) => {
    await context.answers();
    // A chat that can be used is printed with the revision of its
    // registration, so that the user's yes to remove it can be tied to it.
    const usable = await projectChatNow(context);
    assert.deepEqual([usable.result, isRevision(usable.revision), usable.revision], ["ok", true, (await readProjectChat(REPOSITORY, { home: context.home })).revision]);
    assert.equal((await context.run(await context.request())).result, "posted");
    context.world.comment(`${marker("cleanup", { status: "clean", before_head_sha: context.world.head, after_head_sha: context.world.head, cleanup_items: "none" })}\n`);
    const next = async () => {
      const { next, request } = await context.status();
      return [next, request.responds_to];
    };
    const [before, post] = await next();
    assert.equal(before, "consistency");
    const file = await context.request("consistency", { responds_to: post });
    await context.setState({ behavior: { exec: "active_writer" } });
    const held = await context.run(file, "consistency");
    assert.deepEqual([held.result, held.reason, held.chat], ["failed", "chat_in_use", "project"]);
    // The result carries the revision of the registration, to tie its
    // removal to, if the user agrees to a dedicated chat.
    const { revision } = await readProjectChatId(REPOSITORY, { home: context.home });
    assert.ok(isRevision(revision));
    assert.equal(held.project_chat_revision, revision);
    // The flow still waits for the check, and the chat may be asked again.
    assert.deepEqual([await next(), (await projectChatNow(context)).result], [["consistency", post], "ok"]);
    await context.setState({ behavior: {} });
    await context.answers("approved", {}, "consistency-review");
    assert.equal((await context.run(file, "consistency")).result, "posted");
    assert.equal((await context.status()).next, "final_confirmation");
  });
});

test("a review is not started when the project chat is given up while Codex is asked about it", async () => {
  for (const [reason, giveUp] of [["chat_saw_outside_tool", stopChat], ["chat_unsettled", noteAsking]]) {
    // Also when Codex then says that it no longer has the chat: no new chat
    // would take its place, so the review would be of no use.
    for (const gone of [false, true]) {
      await lab(async (context) => {
        await context.answers();
        if (gone) {
          await context.setState({ ...(await context.state()), chats: (await context.state()).chats.filter((id) => id !== PROJECT_CHAT) });
        }
        const run = async (command, args, options) => {
          if (options.input?.includes('"thread/read"')) {
            await giveUp(PROJECT_CHAT, { home: context.home });
          }
          return runProcess(command, args, options);
        };
        const result = await context.run(await context.request(), "code", { run });
        assert.deepEqual([result.result, result.reason], ["no_project_chat", reason], `${reason} ${gone}`);
        assert.deepEqual([await starts(context), context.gh.posted, await leftovers(context)], [[], [], []]);
      });
    }
  }
});

test("no kind of review is started when the project chat cannot be asked", async () => {
  // How the chat becomes unusable, and how the user gets it back.
  const cases = [
    ["chat_archived", (context) => context.setState({ archived: [PROJECT_CHAT] }), (context) => context.setState({ archived: [] })],
    ["chat_unsettled", (context) => noteAsking(PROJECT_CHAT, { home: context.home }), (context) => writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home })],
    [
      "chat_saw_outside_tool",
      (context) => stopChat(PROJECT_CHAT, { home: context.home }),
      async (context) => {
        const other = "88888888-aaaa-4bbb-8ccc-dddddddddddd";
        await context.setState({ chats: [other] });
        await writeProjectChat(REPOSITORY, other, { home: context.home });
      },
    ],
  ];
  for (const [reason, lose, mend] of cases) {
    await lab(async (context) => {
      context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
      const files = { code: await context.request(), consistency: await context.request("consistency") };
      await lose(context);
      const { revision } = await readProjectChatId(REPOSITORY, { home: context.home });
      assert.ok(isRevision(revision));
      for (const [kind, file] of Object.entries(files)) {
        const result = await context.run(file, kind);
        assert.deepEqual([result.result, result.reason, result.project_chat_revision], ["no_project_chat", reason, revision], kind);
        assert.ok(!JSON.stringify(result).includes(PROJECT_CHAT));
      }
      const early = await projectChatNow(context);
      assert.deepEqual([early.registered, early.result, early.reason, early.revision], [true, "no_project_chat", reason, revision]);
      assert.ok(!JSON.stringify(early).includes(PROJECT_CHAT));
      assert.deepEqual([await starts(context), context.gh.posted, await leftovers(context)], [[], [], []]);
      assert.equal((await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry, null);

      await mend(context);
      const mended = await projectChatNow(context);
      assert.deepEqual([mended.result, "reason" in mended], ["ok", false], reason);
      assert.deepEqual([await starts(context), await leftovers(context)], [[], []]);
      await context.answers("approved", { workflow_id: "22222222-2222-4222-8222-222222222222" });
      assert.equal((await context.run(files.code)).result, "posted", reason);
    });
  }
});

test("a project chat that may not be asked again stops every kind of review, also when Codex no longer has it", async () => {
  for (const [reason, giveUp] of [["chat_saw_outside_tool", stopChat], ["chat_unsettled", noteAsking]]) {
    await lab(async (context) => {
      context.world.comment(`${context.scope()}${reviewRecord(context)}\n`);
      const files = { code: await context.request(), consistency: await context.request("consistency") };
      await giveUp(PROJECT_CHAT, { home: context.home });
      await context.setState({ ...(await context.state()), chats: (await context.state()).chats.filter((id) => id !== PROJECT_CHAT) });
      // What is known about the chat comes before what Codex says of it: no
      // new chat takes its place.
      const early = await projectChatNow(context);
      assert.deepEqual([early.result, early.reason], ["no_project_chat", reason], reason);
      for (const [kind, file] of Object.entries(files)) {
        const result = await context.run(file, kind);
        assert.deepEqual([result.result, result.reason], ["no_project_chat", reason], `${reason} ${kind}`);
      }
      assert.deepEqual([await starts(context), context.gh.posted], [[], []], reason);
      assert.equal((await readProjectChatId(REPOSITORY, { home: context.home })).chatId, PROJECT_CHAT);
    });
  }
});

test("a review is not started when Codex does not say whether it has the project chat", async () => {
  const error = (message) => ({ error: { code: -32600, message } });
  const cases = [
    // Not every refusal of the question says that the chat is gone.
    [error("Invalid request: unknown variant `thread/read`"), "Invalid request: unknown variant `thread/read`"],
    [error(`synthetic trouble with ${PROJECT_CHAT}`), "synthetic trouble with <chat>"],
    [error(`synthetic trouble with aaaaaaaa-bbbb-4ccc-8ddd-eeee${PROJECT_CHAT}`), "synthetic trouble with <chat>"],
    [{ error: {} }, "Codex did not tell whether it has the chat"],
    [{ result: {} }, "Codex did not tell whether it has the chat"],
    [{ result: { thread: { id: "88888888-aaaa-4bbb-8ccc-dddddddddddd" } } }, "Codex did not tell whether it has the chat"],
    [{ exit: 3 }, "exit code 3"],
  ];
  const at = (path, id = PROJECT_CHAT) => ({ result: { thread: { id, path } } });
  await lab(async (context) => {
    // Without the place of the chat, it may be archived.
    for (const path of [undefined, null, 7, "", join(context.codexHome, "elsewhere", "rollout.jsonl"), join(context.directory, "sessions", "rollout.jsonl"), join("sessions", "rollout.jsonl")]) {
      cases.push([at(path), "Codex did not tell whether the chat is archived"]);
    }
    await context.answers();
    const file = await context.request();
    for (const [thread, detail] of cases) {
      await context.setState({ behavior: { thread } });
      const result = await context.run(file);
      assert.deepEqual([result.result, result.reason, result.detail], ["failed", "project_chat_not_confirmed", detail]);
    }
    const stopped = async (command, args, options) => (args.includes("app-server") ? { code: null, signal: null, stdout: "", stderr: "", timed_out: false, cancelled: true } : runProcess(command, args, options));
    const cancelled = await context.run(file, "code", { run: stopped });
    assert.deepEqual([cancelled.result, cancelled.reason], ["cancelled", "cancelled"]);
    assert.deepEqual([await starts(context), context.gh.posted, await leftovers(context)], [[], [], []]);

    // Codex writes some paths with the prefix for long ones.
    const long = (folder) => `\\\\?\\${join(context.codexHome, folder, "rollout.jsonl")}`;
    await context.setState({ behavior: { thread: at(long("archived_sessions")) } });
    const archived = await context.run(file);
    assert.deepEqual([archived.result, archived.reason], ["no_project_chat", "chat_archived"]);
    await context.setState({ behavior: { thread: at(long("sessions"), PROJECT_CHAT.toUpperCase()) } });
    assert.equal((await context.run(file)).result, "posted");
  });
});

test("a code review is made while another run asks the project chat", async () => {
  await lab(async (context) => {
    await context.answers();
    const file = await context.request();
    let meanwhile;
    const run = async (command, args, options) => {
      if (args.includes("exec")) {
        // The chat has the note of a run that has not ended.
        assert.equal((await askProjectChat({ ...ask, run: runProcess, lock: { waitMs: 0 } })).reason, "project_chat_busy");
        meanwhile = await context.run(file);
      }
      return runProcess(command, args, options);
    };
    const ask = { repository: REPOSITORY, request: "check", search: "disabled", home: context.home, tmpRoot: context.tmpRoot, source: context.source, run };
    const outer = await askProjectChat(ask);
    assert.deepEqual([meanwhile.result, outer.result], ["posted", "ok"]);
  });
});

test("the place of a chat is understood however Windows writes it", () => {
  const plain = ["C:\\Users\\someone\\.codex", "\\\\server\\share\\codex"];
  const long = ["\\\\?\\C:\\Users\\someone\\.codex", "\\\\?\\UNC\\server\\share\\codex"];
  for (const [index, home] of plain.entries()) {
    for (const asked of [home, long[index]]) {
      for (const told of [home, long[index]]) {
        assert.equal(chatFolder(`${told}\\sessions\\2026\\rollout.jsonl`, [asked]), "sessions");
        assert.equal(chatFolder(`${told}\\archived_sessions\\rollout.jsonl`, ["D:\\elsewhere", asked]), "archived_sessions");
        assert.equal(chatFolder(`${told}-2\\sessions\\rollout.jsonl`, [asked]), null);
        assert.equal(chatFolder(`${told}\\sessions`, [asked]), null);
      }
    }
  }
});

test("an archived temporary chat is left alone, and a new chat takes the request over", async () => {
  await lab(async (context) => {
    await context.answers();
    assert.equal((await context.run(await context.request())).result, "posted");
    const entry = async () => (await readPullRequestChat(REPOSITORY, 7, { home: context.home })).entry;
    const { chat_id: archived } = await entry();
    await context.setState({ archived: [archived] });
    await context.answers("approved", { workflow_id: "22222222-2222-4222-8222-222222222222" });
    const post = context.world.comment("お願いします。\n");
    const again = await context.run(await context.request("code", { responds_to: `issue_comment:${post.id}` }));
    assert.deepEqual([again.result, again.chat], ["posted", "replaced"]);
    const { chat_id: current, earlier_chat_may_remain: remains } = await entry();
    assert.deepEqual([current === archived, remains, (await context.state()).chats.includes(archived)], [false, true, true]);
  });
});

test("a post that cannot be made or confirmed is reported as a failure", async () => {
  await lab(async (context) => {
    await context.answers();
    context.world.postFails = true;
    const failed = await context.run(await context.request());
    assert.deepEqual([failed.result, failed.reason], ["failed", "post_failed"]);

    // Posted by an account whose posts are not trusted: it does not count.
    context.world.postFails = false;
    context.world.poster = "outsider";
    const unconfirmed = await context.run(await context.request());
    assert.deepEqual([unconfirmed.result, unconfirmed.reason], ["failed", "post_not_verified"]);
    assert.equal(unconfirmed.comment.id, `issue_comment:${context.gh.posted[0].id}`);
  });
});

// The header of the next code request, as `status` gives it.
const nextCode = async (context) => {
  const now = await context.status();
  return { workflow_id: now.request.code.workflow_id, responds_to: now.request.responds_to };
};
// The line of the note that names the diff to read.
const rangeLine = (input) => input.split("\n").find((line) => line.startsWith("- 判定の前に読む差分の範囲: "));

test("a code review is posted only when the answer names the diff it was asked to read", async () => {
  await lab(async (context) => {
    context.world.head = context.origin.previous;
    await context.answers("changes_requested");
    const first = await context.run(await context.request());
    assert.deepEqual([first.result, first.diff], ["posted", firstDiff(context, { files: 1 })]);
    assert.equal(rangeLine((await starts(context)).at(-1).input), `- 判定の前に読む差分の範囲: ${context.origin.base}..${context.origin.previous}（「コードの差分」）。`);
    assert.ok(context.gh.posted[0].body.includes(`${context.origin.base}..${context.origin.previous}`));

    // A re-review of a chat that saw the earlier head reads what changed since.
    context.world.head = context.origin.head;
    context.world.comment("修正しました。\n");
    const file = await context.request("code", await nextCode(context));
    await context.setState({ behavior: { read: "since" } });
    const since = `${context.origin.previous}..${context.origin.head}`;
    // An answer is posted only with the one line that names it. Not when the
    // line is missing or names another range, not when the range is right
    // only elsewhere in the answer, only in a comment that GitHub does not
    // show, or only in a code block that shows an example, and not when
    // there are two such lines. The line belongs under the heading of what
    // was checked.
    const right = `- 読んだ差分: ${since}`;
    const wrong = `- 読んだ差分: ${context.origin.base}..${context.origin.head}`;
    // The other line names the whole diff the decision is for, from the
    // merge base, also when only the part since last time was read. The same
    // rules hold for it.
    const whole = `- PR 全体の差分: ${context.origin.base}..${context.origin.head}`;
    const answer = (scope, checked = "読みました。", pr = whole) =>
      `## レビュー結果\n\n### 確認した範囲\n\n${pr}\n${scope}\n\n### 未確認事項\n\nなし\n\n### 検証\n\n${checked}\n\n${reviewRecord(context, { workflow_id: WORKFLOW, finding_statuses: "F1=resolved" })}\n`;
    for (const scope of [
      "",
      `- 読んだ差分: ${context.origin.base}..${context.origin.head}`,
      `- 読んだ差分: ${context.origin.previous}`,
      `- 依頼された範囲: ${since}\n- 読んだ差分: ${context.origin.base}..${context.origin.head}`,
      `読んだ差分は ${since} です。`,
      `<!--\n${right}\n-->`,
      `${right}\n- 読んだ差分: ${context.origin.base}..${context.origin.head}`,
      `${right} と、その前の版`,
      "```text\n" + right + "\n```",
      `- 読んだ差分：${since}\n\n~~~\n${right}\n~~~`,
      ["全体を読みました。", right],
      // A line under another heading that says something else.
      [right, wrong],
      // A comment that is not closed hides the headings after it too.
      [`<!-- ${right}`, "読みました。", "section_missing"],
      // The whole diff missing, or named from another commit, to another
      // head, twice, or only in an example.
      [right, "読みました。", "diff_range_not_stated", ""],
      [right, "読みました。", "diff_range_not_stated", `- PR 全体の差分: ${since}`],
      [right, "読みました。", "diff_range_not_stated", `- PR 全体の差分: ${context.origin.base}..${context.origin.previous}`],
      [right, "読みました。", "diff_range_not_stated", `${whole}\n${whole}`],
      [right, "読みました。", "diff_range_not_stated", "```text\n" + whole + "\n```"],
      [right, whole, "diff_range_not_stated", ""],
    ]) {
      const [checkedScope, checked, reason = "diff_range_not_stated", pr = whole] = Array.isArray(scope) ? scope : [scope];
      await context.setState({ answer: answer(checkedScope, checked, pr) });
      const refused = await context.run(file);
      assert.deepEqual([refused.result, refused.reason], ["invalid_output", reason], String(scope));
      // A fault in the form is found before the diff is looked at.
      assert.deepEqual(refused.diff, reason === "diff_range_not_stated" ? { required: "since", from: context.origin.previous, head: context.origin.head, merge_base: context.origin.base, files: 3 } : undefined);
    }
    assert.equal(context.gh.posted.length, 1);
    assert.equal(rangeLine((await starts(context)).at(-1).input), `- 判定の前に読む差分の範囲: ${since}（「前回レビューした版からの差分」）。`);
    // An example in a code block does not count against the one line.
    await context.setState({ answer: answer(`${right}\n\n書き方の例です。\n\n\`\`\`text\n${wrong}\n\`\`\``) });
    const second = await context.run(file);
    assert.deepEqual([second.result, second.chat, second.diff], ["posted", "resumed", { required: "since", from: context.origin.previous, head: context.origin.head, merge_base: context.origin.base, files: 3 }]);
    assert.ok(context.gh.posted[1].body.includes(since));

    // Asked again about the same head, it reads the whole diff, and is told why.
    context.world.comment("質問への回答です。\n");
    await context.setState({ behavior: { read: "full" } });
    // The approval ended that workflow, so the next review starts another.
    await context.answers("approved", { workflow_id: "44444444-4444-4444-8444-444444444444" });
    const again = await context.run(await context.request("code", await nextCode(context)));
    assert.deepEqual([again.result, again.diff], ["posted", firstDiff(context, { full_reason: "same_head" })]);
    assert.ok(rangeLine((await starts(context)).at(-1).input).endsWith("（「コードの差分」）。前回のレビューと同じ版なので、全体の差分を読みます。"));
  });
});

test("the whole diff is read when the one since the last review cannot be, and the request says why", async () => {
  await lab(async (context) => {
    context.world.head = context.origin.previous;
    await context.answers("changes_requested");
    assert.equal((await context.run(await context.request())).result, "posted");
    const reason = async () => rangeLine((await starts(context)).at(-1).input);
    await context.setState({ behavior: { read: "full" } });

    // A new chat has not seen the earlier review.
    context.world.head = context.origin.head;
    context.world.comment("修正しました。\n");
    await context.answers("changes_requested");
    await context.setState({ chats: [PROJECT_CHAT] });
    const fresh = await context.run(await context.request("code", await nextCode(context)));
    assert.deepEqual([fresh.result, fresh.chat, fresh.diff], ["posted", "replaced", firstDiff(context, { full_reason: "new_chat" })]);
    assert.ok((await reason()).endsWith("このチャットは前回のレビューを見ていないので、全体の差分を読みます。"));

    // The branch is rewritten: the head reviewed last is not in its history.
    context.origin.git("branch", "-q", "rewritten", context.origin.base);
    context.world.head = await context.origin.commit("rewritten", "app.js", "export const one = 1;\nexport const three = 3;\n");
    context.world.comment("履歴を書き換えました。\n");
    await context.answers("approved", { finding_statuses: "F1=resolved" });
    const rewritten = await context.run(await context.request("code", await nextCode(context)));
    assert.deepEqual([rewritten.result, rewritten.chat, rewritten.diff], ["posted", "resumed", firstDiff(context, { files: 1, full_reason: "earlier_head_not_ancestor" })]);
    assert.ok((await reason()).endsWith(`前回レビューした版（${context.origin.head}）は、この HEAD の履歴にない（履歴が書き換えられた）ので、前回からの差分は作っていません。`));
    assert.deepEqual(await leftovers(context), []);

    // A review of a commit that cannot be had any more.
    const gone = "f".repeat(40);
    context.world.comment(`### 確認した範囲\n\n- PR 全体の差分: ${context.origin.base}..${gone}\n\n${reviewRecord(context, { head_sha: gone, decision: "changes_requested", finding_statuses: "F1=open" })}\n`);
    await context.answers("approved", { finding_statuses: "F1=resolved" });
    const lost = await context.run(await context.request("code", await nextCode(context)));
    assert.deepEqual([lost.result, lost.diff], ["posted", firstDiff(context, { files: 1, full_reason: "earlier_head_not_fetched" })]);
    assert.ok((await reason()).endsWith(`前回レビューした版（${gone}）を取得できなかったので、前回からの差分は作っていません。`));
  });
});

test("commits that cannot be fetched fail before Codex is started", async () => {
  await lab(async (context) => {
    const result = await context.run(await context.request(), "code", { fetchFrom: join(context.directory, "nowhere") });
    assert.deepEqual([result.result, result.reason], ["failed", "fetch_failed"]);
    assert.deepEqual(await starts(context), []);
    assert.deepEqual(await leftovers(context), []);
  });
});

test("a closed pull request, an issue, and a bad request file are refused", async () => {
  await lab(async (context) => {
    const file = await context.request();
    context.world.state = "closed";
    assert.deepEqual([(await context.run(file)).reason], ["pull_request_not_open"]);
    context.world.state = "open";

    await assert.rejects(context.run(file, "consistency"), UsageError);
    await assert.rejects(context.run(join(context.directory, "missing.md")), UsageError);
    const plain = join(context.directory, "plain.md");
    await writeFile(plain, "レビューしてください。\n");
    await assert.rejects(context.run(plain), /must start with a coding-agent-request:v1 header/);
    context.world.isIssue = true;
    await assert.rejects(context.run(file), /not a pull request/);
    assert.deepEqual(await starts(context), []);
  });
});

test("the review command checks its arguments", async () => {
  const run = async (...argv) => {
    let output = "";
    const code = await main(argv, { gh: async () => ({ code: 1, stdout: "", stderr: "not used" }), write: (text) => (output += text) });
    return [code, JSON.parse(output).error?.message];
  };
  assert.deepEqual(await run("review", "7", "--kind", "code"), [2, "review needs --kind <code|consistency> and --request <file>"]);
  assert.deepEqual(await run("review", "--kind", "code", "--request", "x.md"), [2, "missing pull request"]);
  assert.deepEqual(await run("review", "7", "--kind", "plan", "--request", "x.md"), [2, "--kind plan is not available yet"]);
  assert.deepEqual(await run("review", "7", "--kind", "merge", "--request", "x.md"), [2, "unknown kind: expected one of code, consistency"]);
  assert.deepEqual(await run("review", "7", "--kind", "code", "--kind", "code", "--request", "x.md"), [2, "--kind is given twice"]);
  assert.deepEqual(await run("review", "7", "--kind", "code", "--request", "x.md", "--report", "y.md"), [2, "review does not take --report"]);
  assert.deepEqual(await run("review", "7", "--kind", "code", "--request", "no-such-file.md"), [2, "the request file cannot be read"]);
  assert.deepEqual(await run("status", "7", "--request", "x.md"), [2, "status does not take --request"]);
});

test("the command given for reading shows Japanese text unchanged", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    // With the default settings, the last character of the first line takes
    // the line break with it.
    const text = "+日本語の差分：能力表示ソ\n+末尾が漢字\nlast line\n";
    const file = join(root, "part.txt");
    await writeFile(file, text);
    for (const shell of ["powershell.exe", "pwsh.exe"]) {
      const shown = spawnSync(shell, ["-NoProfile", "-Command", showCommand(file)], { encoding: "utf8" });
      if (shown.error?.code === "ENOENT") {
        continue;
      }
      assert.equal(shown.stdout.replace(/\r\n/g, "\n"), text, shell);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
