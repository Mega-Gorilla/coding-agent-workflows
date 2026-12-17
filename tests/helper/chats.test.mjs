import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { askProjectChat, askPullRequestChat, deletePullRequestChat, execArguments, searchNotice, withPullRequestLock } from "../../skills/dev-cycle/scripts/lib/chats.mjs";
import { close, CLOSE_SCHEMA } from "../../skills/dev-cycle/scripts/lib/close.mjs";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { noteAsking, noteSettled, readProjectChatId, readPullRequestChat, RegistryError, removeProjectChat, stopChat, whyNotToAsk, writeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";

const REPOSITORY = "example/project";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const PROJECT_CHAT = "99999999-aaaa-4bbb-8ccc-dddddddddddd";

// A scratch folder with the stand-in Codex, a bridge home, and a work area.
// No real Codex is started and no real credential is read.
async function lab(run) {
  const directory = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    const script = join(directory, "fake-codex.mjs");
    await copyFile(fileURLToPath(new URL("./fake-codex.mjs", import.meta.url)), script);
    const home = join(directory, "home");
    const cwd = join(directory, "work");
    const tmpRoot = join(directory, "tmp");
    await Promise.all([mkdir(home), mkdir(cwd), mkdir(tmpRoot)]);
    const source = { ...process.env, CODING_AGENT_BRIDGE_CODEX: script, GH_TOKEN: "synthetic", GITHUB_TOKEN: "synthetic" };
    const state = async () => JSON.parse(await readFile(join(directory, "state.json"), "utf8").catch(() => '{"chats":[]}'));
    const setState = (value) => writeFile(join(directory, "state.json"), JSON.stringify(value));
    const behave = async (behavior) => setState({ ...(await state()), behavior });
    const calls = async () =>
      (await readFile(join(directory, "calls.jsonl"), "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    return await run({ directory, home, cwd, tmpRoot, source, state, setState, behave, calls });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const ask = (context, number, extra = {}) =>
  askPullRequestChat({ repository: REPOSITORY, number, request: `review ${number}`, search: "disabled", read: ["/target"], cwd: context.cwd, home: context.home, source: context.source, platform: "win32", ...extra });
const askProject = (context, extra = {}) =>
  askProjectChat({ repository: REPOSITORY, request: "check", search: "disabled", home: context.home, tmpRoot: context.tmpRoot, source: context.source, ...extra });
const remove = (context, number) => deletePullRequestChat({ repository: REPOSITORY, number, home: context.home, source: context.source });
const noted = async (context, number) => (await readPullRequestChat(REPOSITORY, number, { home: context.home })).entry;
// The revision of the registration of the project chat.
const revision = async (context) => (await readProjectChatId(REPOSITORY, { home: context.home })).revision;
// Puts `run` in the place of a run of a model. What Codex is asked before it
// is still answered by the stand-in.
const inPlaceOfRun = (run) => (command, args, options) => (args.includes("features") || args.includes("app-server") ? runProcess(command, args, options) : run(command, args, options));
// A result without the event log, which is compared separately.
const plain = ({ events, ...rest }) => rest;

function gh(pulls) {
  const calls = [];
  const fake = async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "repo") {
      return { code: 0, stdout: `${REPOSITORY}\n`, stderr: "" };
    }
    const path = args.at(-1);
    const empty = ["issues/7/comments", "pulls/7/reviews", "pulls/7/comments"]
      .some((endpoint) => path === `repos/${REPOSITORY}/${endpoint}?per_page=100&page=1`);
    const value = pulls[path] ?? (empty ? [] : undefined);
    return value === undefined ? { code: 1, stdout: "{}", stderr: "gh: Not Found (HTTP 404)" } : { code: 0, stdout: JSON.stringify(value), stderr: "" };
  };
  fake.calls = calls;
  return fake;
}

// A pull request with a temporary chat, a registered project chat, a report
// file, and a GitHub that says the pull request is merged.
async function merged(context) {
  await ask(context, 7);
  const temporary = (await noted(context, 7)).chat_id;
  await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home });
  await context.setState({ chats: [temporary, PROJECT_CHAT] });
  const reportFile = join(context.directory, "report.md");
  await writeFile(reportFile, "merged 7\n");
  const pulls = gh({ "repos/example/project/pulls/7": { merged: true, merge_commit_sha: "a".repeat(40) } });
  const options = { home: context.home, source: context.source, tmpRoot: context.tmpRoot };
  const run = (extra = {}) => close(pulls, { target: { number: 7 }, repository: null, reportFile }, { ...options, ...extra });
  return { temporary, run, before: (await context.calls()).length };
}

test("builds the same launch settings for a new chat and for a resumed one", () => {
  const options = { read: ["/target"], cwd: "/work", search: "live", outputFile: "/work/out.txt", platform: "win32" };
  const fresh = execArguments(options);
  const resumed = execArguments({ ...options, resumeId: PROJECT_CHAT });
  assert.deepEqual(fresh, [
    "exec",
    "--ignore-user-config",
    "--ignore-rules",
    "--disable",
    "apps",
    "--disable",
    "plugins",
    "--disable",
    "hooks",
    "-c",
    "windows.sandbox=mxc",
    "-c",
    'permissions.review={filesystem={":minimal"="read","/target"="read","/work"="write"},network={enabled=false}}',
    "-c",
    'default_permissions="review"',
    "-c",
    'approval_policy="never"',
    "-c",
    'web_search="live"',
    "-C",
    "/work",
    "--skip-git-repo-check",
    "--json",
    "-o",
    "/work/out.txt",
    "-",
  ]);
  // Resuming adds only `resume <id>`; every setting is passed again.
  assert.deepEqual(resumed, [...fresh.slice(0, -1), "resume", PROJECT_CHAT, "-"]);
  assert.ok(execArguments({ ...options, search: "disabled" }).includes('web_search="disabled"'));
});

test("refuses to start without an explicit search setting or by a chat name", () => {
  const options = { read: [], cwd: "/work", outputFile: "/work/out.txt" };
  assert.throws(() => execArguments(options), TypeError);
  assert.throws(() => execArguments({ ...options, search: "cached" }), TypeError);
  assert.throws(() => execArguments({ ...options, search: "live", resumeId: "PR 7 review" }), TypeError);
});

test("starts a temporary chat on the first review and resumes the same chat afterwards", async () => {
  await lab(async (context) => {
    const first = await ask(context, 7);
    assert.deepEqual(plain(first), { result: "ok", mode: "new", last_message: "answer 1", logged_message: "answer 1", mentions_chat: false });
    // The event log is returned for the run log, with the chat id taken out.
    assert.ok(first.events.includes('"thread_id":"<chat>"'));
    const entry = await noted(context, 7);
    assert.match(entry.chat_id, UUID);
    assert.deepEqual((await context.state()).chats, [entry.chat_id]);

    const second = await ask(context, 7, { search: "live" });
    assert.deepEqual(plain(second), { result: "ok", mode: "resumed", last_message: "answer 2", logged_message: "answer 2", mentions_chat: false });
    assert.equal((await noted(context, 7)).chat_id, entry.chat_id);
    assert.equal((await context.state()).chats.length, 1);
    // No result carries the chat id.
    assert.ok(!JSON.stringify([first, second]).includes(entry.chat_id));

    const [started, resumed] = await context.calls();
    assert.deepEqual(resumed.args.slice(-3), ["resume", entry.chat_id, "-"]);
    assert.ok(!started.args.includes("resume"));
    for (const call of [started, resumed]) {
      assert.equal(call.args[0], "exec");
      assert.ok(call.args.includes("--ignore-user-config"));
      assert.ok(call.args.includes("windows.sandbox=mxc"));
      assert.ok(call.args.includes('default_permissions="review"'));
      // Codex cannot ask anyone to let it out of these limits.
      assert.equal(call.args[call.args.indexOf('approval_policy="never"') - 1], "-c");
      assert.equal(call.args[call.args.indexOf("-C") + 1], context.cwd);
      // Codex is started inside the work area, not where the helper was run.
      assert.ok(call.cwd.endsWith("work"));
      const names = call.env.map((name) => name.toUpperCase());
      assert.ok(!names.includes("GH_TOKEN") && !names.includes("GITHUB_TOKEN"));
    }
    // Same permission profile both times; the search setting is always explicit.
    const profile = (call) => call.args.find((value) => value.startsWith("permissions.review="));
    assert.equal(profile(started), profile(resumed));
    assert.ok(started.args.includes('web_search="disabled"'));
    assert.ok(resumed.args.includes('web_search="live"'));
    // The request is passed on standard input, followed by the matching search line.
    assert.equal(started.input, `review 7\n\n${searchNotice("disabled")}\n`);
    assert.equal(resumed.input, `review 7\n\n${searchNotice("live")}\n`);
    // The answer file is the only thing left in the work area.
    assert.ok((await readdir(context.cwd)).every((name) => name.startsWith("bridge-last-message-")));
  });
});

test("keeps the chats of different pull requests apart", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    await ask(context, 8);
    await ask(context, 7);
    const [seven, eight] = [await noted(context, 7), await noted(context, 8)];
    assert.notEqual(seven.chat_id, eight.chat_id);
    const calls = await context.calls();
    assert.deepEqual(calls[2].args.slice(-3), ["resume", seven.chat_id, "-"]);
  });
});

test("after the note is lost, starts a new chat and leaves the old one alone", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const old = (await noted(context, 7)).chat_id;
    await rm(join(context.home, "pr-chats.json"));

    const again = await ask(context, 7, { earlierChatMayRemain: true });
    assert.equal(again.mode, "new");
    const current = await noted(context, 7);
    assert.notEqual(current.chat_id, old);
    assert.equal(current.earlier_chat_may_remain, true);
    // The old chat was neither resumed nor deleted.
    assert.ok(!(await context.calls()).some((call) => call.args.includes(old) && call.args.includes("resume")));

    assert.deepEqual(await remove(context, 7), { result: "deleted", earlier_chat_may_remain: true });
    assert.deepEqual((await context.state()).chats, [old]);
  });
});

test("replaces a lost chat on request without deleting the old one", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const old = (await noted(context, 7)).chat_id;
    const replaced = await ask(context, 7, { replace: true });
    assert.equal(replaced.mode, "new");
    const current = await noted(context, 7);
    assert.notEqual(current.chat_id, old);
    assert.equal(current.earlier_chat_may_remain, true);
    assert.equal((await context.state()).chats.length, 2);
  });
});

test("reports why a resumed chat could not be used and keeps the note", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const id = (await noted(context, 7)).chat_id;

    await context.behave({ exec: "fail" });
    const failed = await ask(context, 7);
    assert.equal(failed.result, "failed");
    assert.equal(failed.mode, "resumed");
    assert.equal(failed.reason, "codex_failed");
    assert.equal(failed.detail, "Error: synthetic failure for <chat>");

    await context.behave({ exec: "active_writer" });
    assert.equal((await ask(context, 7)).reason, "chat_in_use");

    await context.behave({ exec: "no_answer" });
    assert.equal((await ask(context, 7)).reason, "no_answer");

    await context.behave({ exec: "other_chat" });
    assert.equal((await noted(context, 7)).earlier_chat_may_remain, false);
    assert.equal((await ask(context, 7)).reason, "unexpected_chat");
    // The chat Codex started instead is not used, and the note says one may remain.
    assert.equal((await noted(context, 7)).earlier_chat_may_remain, true);

    // Nothing is known of the chat that was asked, so it is not asked again.
    await context.behave({});
    const starts = (await context.calls()).length;
    assert.deepEqual([plain(await ask(context, 7)), (await context.calls()).length], [{ ...UNSETTLED, mode: "resumed" }, starts]);
    assert.equal((await noted(context, 7)).chat_id, id);
  });
});

test("notes a new chat even when its first run fails, and fails when no id is reported", async () => {
  await lab(async (context) => {
    await context.behave({ exec: "fail_after_start" });
    const failed = await ask(context, 7);
    assert.deepEqual([failed.result, failed.mode, failed.reason], ["failed", "new", "codex_failed"]);
    const entry = await noted(context, 7);
    assert.deepEqual((await context.state()).chats, [entry.chat_id]);
    // Its id is there to delete it, not to resume it: how far it came is not known.
    await context.behave({});
    const starts = (await context.calls()).length;
    assert.deepEqual([plain(await ask(context, 7)), (await context.calls()).length], [{ ...UNSETTLED, mode: "resumed" }, starts]);
    assert.equal((await remove(context, 7)).result, "deleted");
    assert.deepEqual((await context.state()).chats, []);

    // A run that failed, but told its end, leaves a chat that is resumed.
    await context.behave({ exec: "refused" });
    assert.deepEqual([(await ask(context, 9)).reason, (await noted(context, 9)).chat_id !== null], ["codex_failed", true]);
    await context.behave({});
    assert.deepEqual([(await ask(context, 9)).mode, (await ask(context, 9)).result], ["resumed", "ok"]);

    await context.behave({ exec: "no_event" });
    const silent = await ask(context, 8);
    assert.deepEqual([silent.result, silent.reason], ["failed", "no_chat_id"]);
    assert.equal(await noted(context, 8), null);
  });
});

const OUTSIDE = { server: "synthetic", tool: "read_mail" };
const SAW_OUTSIDE = { result: "failed", reason: "chat_saw_outside_tool", detail: "a tool outside Codex's limits was used in this chat before" };

test("does not accept an answer when Codex used a tool outside its limits, and never resumes that chat", async () => {
  await lab(async (context) => {
    await context.behave({ outside: OUTSIDE });
    const review = await ask(context, 7);
    assert.deepEqual([review.result, review.mode, review.reason, review.last_message], ["failed", "new", "outside_tool_used", undefined]);
    assert.equal(review.detail, "Codex used a tool outside its limits: synthetic/read_mail");
    // The chat is there, so it is noted and can be deleted later.
    const id = (await noted(context, 7)).chat_id;
    assert.deepEqual((await context.state()).chats, [id]);
    // A call that names nothing is still a call.
    await context.behave({ outside: { status: "failed" } });
    assert.deepEqual([(await ask(context, 8)).detail, (await noted(context, 8)).chat_id !== id], ["Codex used a tool outside its limits: unnamed", true]);

    // What the tool returned is in the chat, so it is not asked again, even
    // when no such tool is there any more. Codex is not started.
    await context.behave({});
    const starts = (await context.calls()).length;
    assert.deepEqual(plain(await ask(context, 7)), { ...SAW_OUTSIDE, mode: "resumed" });
    assert.equal((await context.calls()).length, starts);
    // Nor can it become the project chat, whatever the other note says of it.
    const replaced = await ask(context, 7, { replace: true });
    assert.deepEqual([replaced.result, replaced.mode, (await noted(context, 7)).earlier_chat_may_remain], ["ok", "new", true]);
    await assert.rejects(writeProjectChat(REPOSITORY, id.toUpperCase(), { home: context.home }), (error) => error instanceof RegistryError && error.code === "chat_saw_outside_tool");
    // The chat that took over, and those of others, are resumed as ever.
    assert.deepEqual([(await ask(context, 7)).result, (await ask(context, 9)).result, (await ask(context, 9)).mode], ["ok", "ok", "resumed"]);
  });
});

test("never resumes a project chat in which a tool outside the limits was used", async () => {
  await lab(async (context) => {
    const { temporary, run } = await merged(context);
    const check = (extra) => askProject(context, extra);
    await context.behave({ outside: OUTSIDE });
    // A run that was waiting for the chat meanwhile does not resume it either.
    const both = await Promise.all([check({ lock: { pollMs: 10 } }), check({ lock: { pollMs: 10 } })]);
    assert.deepEqual(both.map(({ reason }) => reason).sort(), ["chat_saw_outside_tool", "outside_tool_used"]);
    assert.deepEqual(both.map(({ last_message }) => last_message), [undefined, undefined]);

    await context.behave({});
    const starts = (await context.calls()).length;
    assert.deepEqual(plain(await check()), { ...SAW_OUTSIDE, project_chat: "resumed", revision: await revision(context) });
    assert.equal((await context.calls()).length, starts);
    // The report of a merge is not sent to it, and the rest goes on.
    const closed = await run();
    assert.deepEqual([closed.result, closed.report, closed.temporary_chat.result], ["partial", SAW_OUTSIDE, "deleted"]);
    assert.ok(!(await context.state()).chats.includes(temporary));

    // Registering it again changes nothing. Another chat takes its place.
    await assert.rejects(writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home }), (error) => error.code === "chat_saw_outside_tool");
    const other = "88888888-aaaa-4bbb-8ccc-dddddddddddd";
    await context.setState({ chats: [other] });
    await writeProjectChat(REPOSITORY, other, { home: context.home });
    assert.equal((await check()).result, "ok");
  });
});

test("notices a tool outside the limits however the run ended", async () => {
  await lab(async (context) => {
    const printed = (id) => [{ type: "thread.started", thread_id: id }, { type: "item.started", item: { id: "item_0", type: "mcp_tool_call", ...OUTSIDE } }].map((event) => `${JSON.stringify(event)}\n`).join("");
    const cases = [
      ["failed", () => context.behave({ exec: "fail_after_start", outside: OUTSIDE })],
      ["no answer", () => context.behave({ exec: "no_answer", outside: OUTSIDE })],
      ["no id", () => context.behave({ exec: "no_event", outside: OUTSIDE })],
      ["too long", (id) => ({ run: inPlaceOfRun(async () => ({ code: null, signal: "SIGKILL", stdout: printed(id), stderr: "", timed_out: true })) })],
      ["cancelled", (id) => ({ run: inPlaceOfRun(async () => ({ code: null, signal: "SIGKILL", stdout: printed(id), stderr: "", timed_out: false, cancelled: true })) })],
    ];
    for (const [index, [what, arrange]] of cases.entries()) {
      const number = 20 + index;
      await context.behave({});
      assert.equal((await ask(context, number)).result, "ok", what);
      const used = await ask(context, number, (await arrange((await noted(context, number)).chat_id)) ?? {});
      assert.deepEqual([used.result, used.mode, used.reason], ["failed", "resumed", "outside_tool_used"], what);
      await context.behave({});
      assert.equal((await ask(context, number)).reason, "chat_saw_outside_tool", what);
    }

    // When another chat answered in the place of the noted one, neither is
    // asked again: nothing says which of them was given what.
    assert.equal((await ask(context, 30)).result, "ok");
    await context.behave({ exec: "other_chat", outside: OUTSIDE });
    assert.equal((await ask(context, 30)).reason, "unexpected_chat");
    await context.behave({});
    assert.equal((await ask(context, 30)).reason, "chat_saw_outside_tool");
    const stopped = Object.keys(await stoppedChats(context));
    assert.equal(stopped.length, cases.length + 2);
    assert.deepEqual((await context.state()).chats.filter((id) => stopped.includes(id)).length, cases.length + 2);
  });
});

test("resumes no chat when the note of the chats not to resume cannot be read", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const { chat_id: id } = await noted(context, 7);
    // An entry that is not understood counts as one of the worst kind.
    for (const entry of [null, "x", {}, { asked_at: 1 }, { asked_at: "x", stopped_at: "y" }]) {
      await writeFile(join(context.home, "stopped-chats.json"), JSON.stringify({ version: 1, chats: { [id]: entry } }));
      assert.equal((await ask(context, 7)).reason, "chat_saw_outside_tool", JSON.stringify(entry));
    }
    for (const text of ["{ not json", "[]", '{"version":1}', '{"version":1,"chats":["x"]}']) {
      await writeFile(join(context.home, "stopped-chats.json"), text);
      const starts = (await context.calls()).length;
      const refused = await ask(context, 7);
      assert.deepEqual([refused.result, refused.reason, (await context.calls()).length], ["failed", "unreadable_note", starts], text);
      await assert.rejects(writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home }), (error) => error.code === "unreadable_note", text);
    }
    // A new chat is not resumed, so it can be started. When a tool is used in
    // it and that cannot be noted, the result says so, and its id is not kept.
    await context.behave({ outside: OUTSIDE });
    const used = await ask(context, 8);
    assert.deepEqual([used.reason, used.detail], ["outside_tool_used", "Codex used a tool outside its limits: synthetic/read_mail (this could not be noted: do not register the chat again)"]);
    assert.deepEqual([(await noted(context, 8)).chat_id, (await noted(context, 8)).earlier_chat_may_remain], [null, true]);

    // That a tool was used is told rather than that the chat was not noted.
    await rm(join(context.home, "stopped-chats.json"));
    const other = "77777777-aaaa-4bbb-8ccc-dddddddddddd";
    const run = inPlaceOfRun(async () => {
      await writeFile(join(context.home, "pr-chats.json"), "{ not json");
      return { code: 0, signal: null, stdout: `${JSON.stringify({ type: "thread.started", thread_id: other })}\n${JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", ...OUTSIDE } })}\n`, stderr: "", timed_out: false };
    });
    assert.equal((await ask(context, 9, { run })).reason, "outside_tool_used");
  });
});

// The entries of the note of the chats not to resume.
const stoppedChats = async (context) => JSON.parse(await readFile(join(context.home, "stopped-chats.json"), "utf8").catch(() => '{"chats":{}}')).chats;
// Makes every write of that note fail, while reads still work. Returns the
// function that lets it be written again.
async function blockStoppedNote(context) {
  const path = join(context.home, `stopped-chats.json.${process.pid}.tmp`);
  await mkdir(path);
  return () => rm(path, { recursive: true });
}
const UNSETTLED = { result: "failed", reason: "chat_unsettled", detail: "the last run on this chat is not known to have ended, so a tool outside Codex's limits may have been used in it" };

// What Codex leaves behind in a run on the chat `id`, and whether that tells
// what was used in the chat: `free` is true when the chat may be asked again.
const COMPLETED = { type: "turn.completed" };
const FAILED = { type: "turn.failed", error: { message: "synthetic" } };
const log = (...events) => events.map((event) => `${JSON.stringify(event)}\n`).join("");
const wholeLog = (id) => log({ type: "thread.started", thread_id: id }, COMPLETED);
const ENDS = [
  ["ended well", true, (id) => ({ stdout: wholeLog(id) })],
  ["failed, and said so", true, (id) => ({ code: 1, stdout: log({ type: "thread.started", thread_id: id }, FAILED) })],
  ["opened no chat", true, () => ({ code: 1, stderr: "Error: synthetic" })],
  ["too long, with a whole log", false, (id) => ({ stdout: wholeLog(id), timed_out: true })],
  ["too long, with a log of a failure", false, (id) => ({ code: 1, stdout: log({ type: "thread.started", thread_id: id }, FAILED), timed_out: true })],
  ["too long, with no log", false, () => ({ code: 1, timed_out: true })],
  ["cancelled, with a whole log", false, (id) => ({ stdout: wholeLog(id), cancelled: true })],
  ["cancelled, with no log", false, () => ({ code: 1, cancelled: true })],
  ["stopped by a signal", false, (id) => ({ code: null, signal: "SIGKILL", stdout: wholeLog(id) })],
  ["not started", false, () => ({ code: null, stderr: "spawn EPERM" })],
  ["ended in the middle", false, (id) => ({ code: 1, stdout: log({ type: "thread.started", thread_id: id }, { type: "turn.started" }) })],
  ["ended in the middle, as if well", false, (id) => ({ stdout: log({ type: "thread.started", thread_id: id }, { type: "turn.started" }) })],
  ["ended in the middle of a line", false, (id) => ({ code: 1, stdout: `${log({ type: "thread.started", thread_id: id })}{"type":"turn.compl` })],
  ["went on after its end", false, (id) => ({ stdout: `${wholeLog(id)}${log({ type: "turn.started" })}` })],
  ["named the end in a message", false, (id) => ({ stdout: log({ type: "thread.started", thread_id: id }, { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(COMPLETED) } }) })],
  ["failed after a good end", false, (id) => ({ code: 1, stdout: wholeLog(id) })],
  ["ended well after a failure", false, (id) => ({ stdout: log({ type: "thread.started", thread_id: id }, FAILED) })],
  ["said nothing", false, () => ({})],
  ["named no chat", false, () => ({ stdout: log(COMPLETED) })],
  ["named another chat", false, () => ({ stdout: wholeLog("66666666-aaaa-4bbb-8ccc-dddddddddddd") })],
  ["named no chat, and failed", false, () => ({ code: 1, stdout: log(FAILED) })],
];

test("asks a chat again only when its last run told its end", async () => {
  const each = ([what, free, left]) =>
    lab(async (context) => {
      const { temporary } = await merged(context);
      const fresh = "77777777-aaaa-4bbb-8ccc-dddddddddddd";
      await context.setState({ chats: [temporary, PROJECT_CHAT, fresh, "66666666-aaaa-4bbb-8ccc-dddddddddddd"] });
      const check = (extra) => askProject(context, extra);
      // A new chat, one that is resumed, and the project chat.
      for (const [id, send] of [[fresh, (extra) => ask(context, 8, extra)], [temporary, (extra) => ask(context, 7, extra)], [PROJECT_CHAT, check]]) {
        const end = { code: 0, signal: null, stdout: "", stderr: "", timed_out: false, ...left(id) };
        if (id === fresh && !end.stdout.includes(id)) {
          // Codex named no such new chat, so there is none to resume.
          continue;
        }
        const run = inPlaceOfRun(async (command, args) => {
          await writeFile(args[args.indexOf("-o") + 1], "an answer");
          return end;
        });
        const first = await send({ run });
        const accepted = free && end.code === 0;
        assert.deepEqual([first.result, first.last_message], accepted ? ["ok", "an answer"] : ["failed", undefined], what);

        const starts = (await context.calls()).length;
        const { mode, project_chat, revision, ...next } = plain(await send({}));
        if (free) {
          assert.deepEqual([next.result, (await context.calls()).length], ["ok", starts + 1], what);
        } else {
          assert.deepEqual([next, (await context.calls()).length], [UNSETTLED, starts], what);
        }
      }
    });
  await Promise.all(ENDS.map(each));
});

test("does not accept an answer when Codex does not say that its turn ended", async () => {
  await lab(async (context) => {
    const { run } = await merged(context);
    await context.behave({ exec: "no_end" });
    const refused = { result: "failed", reason: "no_turn_end", detail: "Codex did not report the end of its turn" };
    assert.deepEqual(plain(await ask(context, 8)), { ...refused, mode: "new" });
    assert.deepEqual(plain(await ask(context, 7)), { ...refused, mode: "resumed" });
    // The report of a merge does not count as sent.
    const closed = await run();
    assert.deepEqual([closed.result, closed.report.result, closed.report.reason, (await noted(context, 7)).reported_at], ["partial", "failed", "no_turn_end", undefined]);
  });
});

test("does not resume a chat when the end of its last run could not be noted", async () => {
  // The note can be written before the run, but not after it.
  const blocking = (context) => {
    const held = {};
    held.run = inPlaceOfRun(async (command, args, options) => {
      const result = await runProcess(command, args, options);
      held.unblock = await blockStoppedNote(context);
      return result;
    });
    return held;
  };
  // With and without a tool, and with a note that was there before or not.
  for (const outside of [OUTSIDE, undefined]) {
    for (const before of [{}, { "66666666-aaaa-4bbb-8ccc-dddddddddddd": { stopped_at: "2026-01-01T00:00:00.000Z" } }]) {
      await lab(async (context) => {
        const { temporary } = await merged(context);
        if (Object.keys(before).length > 0) {
          await writeFile(join(context.home, "stopped-chats.json"), JSON.stringify({ version: 1, chats: before }));
        }
        for (const [chat, send] of [[temporary, (extra) => ask(context, 7, extra)], [PROJECT_CHAT, (extra) => askProject(context, extra)]]) {
          await context.behave({ outside });
          const held = blocking(context);
          const result = await send({ run: held.run });
          assert.deepEqual([result.result, result.reason], outside ? ["failed", "outside_tool_used"] : ["ok", undefined]);
          assert.equal(result.detail, outside && "Codex used a tool outside its limits: synthetic/read_mail (this could not be noted: do not register the chat again)");
          await held.unblock();

          // The note that was written before the run still says no. Codex is
          // not started, and nothing is told of the chat but that.
          await context.behave({});
          const starts = (await context.calls()).length;
          const { mode, project_chat, revision, ...refused } = plain(await send({}));
          assert.deepEqual(refused, UNSETTLED);
          assert.equal((await context.calls()).length, starts);
          assert.deepEqual(Object.keys(await stoppedChats(context)).includes(chat), true);
        }
        // What was noted before is still there.
        assert.deepEqual(Object.keys(await stoppedChats(context)).sort(), [...Object.keys(before), temporary, PROJECT_CHAT].sort());
      });
    }
  }
});

test("nothing but the end of a run frees a chat, and nothing frees one in which a tool was used", async () => {
  await lab(async ({ home }) => {
    const why = () => whyNotToAsk(PROJECT_CHAT.toUpperCase(), { home });
    assert.equal(await why(), null);
    await noteSettled(PROJECT_CHAT, { home });
    assert.equal(await why(), null);
    // A run after another that was not settled settles both.
    await noteAsking(PROJECT_CHAT, { home });
    await noteAsking(PROJECT_CHAT.toUpperCase(), { home });
    assert.equal(await why(), "chat_unsettled");
    await noteSettled(PROJECT_CHAT.toUpperCase(), { home });
    assert.equal(await why(), null);

    await noteAsking(PROJECT_CHAT, { home });
    await stopChat(PROJECT_CHAT.toUpperCase(), { home });
    await noteSettled(PROJECT_CHAT, { home });
    await assert.rejects(noteAsking(PROJECT_CHAT, { home }), (error) => error.code === "chat_saw_outside_tool");
    assert.equal(await why(), "chat_saw_outside_tool");
  });
});

test("does not keep the id of a new chat that must not be resumed when that could not be noted", async () => {
  await lab(async (context) => {
    // The same for one whose run is not known to have ended.
    for (const [number, behavior, reason] of [[7, { outside: OUTSIDE }, "outside_tool_used"], [8, { exec: "fail_after_start" }, "codex_failed"], [9, { exec: "no_end" }, "no_turn_end"]]) {
      await context.behave(behavior);
      const unblock = await blockStoppedNote(context);
      const used = await ask(context, number);
      assert.deepEqual([used.mode, used.reason], ["new", reason]);
      const entry = await noted(context, number);
      assert.deepEqual([entry.chat_id, entry.earlier_chat_may_remain], [null, true], reason);
      await unblock();
      await context.behave({});
      const next = await ask(context, number);
      assert.deepEqual([next.result, next.mode, (await noted(context, number)).earlier_chat_may_remain], ["ok", "new", true]);
      assert.equal((await ask(context, number)).mode, "resumed");
    }
  });
});

test("does not resume a chat that cannot be noted first, and leaves it as it was", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const unblock = await blockStoppedNote(context);
    const starts = (await context.calls()).length;
    const refused = await ask(context, 7);
    assert.deepEqual([refused.result, refused.mode, refused.reason, (await context.calls()).length], ["failed", "resumed", "chat_not_noted", starts]);
    await unblock();
    assert.deepEqual([(await ask(context, 7)).mode, (await ask(context, 7)).result], ["resumed", "ok"]);
    // A run that told its end, and no such tool, leaves nothing behind.
    assert.deepEqual(await stoppedChats(context), {});
    for (const exec of ["refused", "no_answer", "active_writer"]) {
      await context.behave({ exec });
      assert.equal((await ask(context, 7)).result, "failed", exec);
      assert.deepEqual(await stoppedChats(context), {}, exec);
    }
  });
});

test("does not resume a chat after a run on it that was killed, until the user registers it again", async () => {
  await lab(async (context) => {
    const { temporary } = await merged(context);
    const check = (extra) => askProject(context, extra);
    // Nothing after the start of the run is reached.
    const killed = { run: inPlaceOfRun(async () => { throw new Error("killed"); }) };
    await assert.rejects(ask(context, 7, killed), /killed/);
    await assert.rejects(check(killed), /killed/);
    const starts = (await context.calls()).length;
    assert.deepEqual(plain(await ask(context, 7)), { ...UNSETTLED, mode: "resumed" });
    assert.deepEqual(plain(await check()), { ...UNSETTLED, project_chat: "resumed", revision: await revision(context) });
    assert.equal((await context.calls()).length, starts);

    // The user, who knows the chat, may say to go on with it. That holds for
    // this chat only.
    assert.deepEqual(await writeProjectChat(REPOSITORY, PROJECT_CHAT.toUpperCase(), { home: context.home }), { changed: false });
    assert.equal((await check()).result, "ok");
    assert.equal((await ask(context, 7)).reason, "chat_unsettled");
    await assert.rejects(check(killed), /killed/);
    assert.deepEqual(await writeProjectChat("example/other", PROJECT_CHAT, { home: context.home }), { changed: true });
    assert.equal((await check()).result, "ok");
    assert.deepEqual(Object.keys(await stoppedChats(context)), [temporary]);
    // A registration that is refused settles nothing.
    await assert.rejects(writeProjectChat(REPOSITORY, temporary, { home: context.home }), (error) => error.code === "chat_is_temporary");
    assert.equal((await ask(context, 7)).reason, "chat_unsettled");
  });
});

test("starts no model unless Codex says that it would give no tool outside its limits", async () => {
  await lab(async (context) => {
    const { temporary, run } = await merged(context);
    const check = () => askProject(context);
    const cases = [
      [{ servers: ["mail", "wiki"] }, "outside_servers_configured: mail,wiki"],
      [{ on: ["apps"] }, "outside_tools_offered: apps"],
      [{ mute: true }, "outside_servers_configured: unconfirmed (exit code 3)"],
      [{ on: ["hooks"], servers: ["mail"] }, "outside_tools_offered: hooks; outside_servers_configured: mail"],
    ];
    const starts = (await context.calls()).length;
    for (const [behavior, detail] of cases) {
      const refused = { result: "failed", reason: "outside_tools_not_ruled_out", detail };
      await context.behave(behavior);
      // A chat that is resumed, a new one, and the project chat.
      assert.deepEqual(plain(await ask(context, 7)), { ...refused, mode: "resumed" });
      assert.deepEqual(plain(await ask(context, 8)), { ...refused, mode: "new" });
      assert.deepEqual(plain(await check()), { ...refused, project_chat: "resumed", revision: await revision(context) });
      assert.equal(await noted(context, 8), null);
    }
    // No chat is started in place of none, and none is said to be.
    await removeProjectChat(REPOSITORY, { home: context.home });
    const fresh = await askProject(context, { create: true });
    assert.deepEqual([fresh.reason, fresh.project_chat, fresh.registered], ["outside_tools_not_ruled_out", "none", false]);
    await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home });
    // The report of a merge is not sent either. Deleting a chat starts no model.
    const closed = await run();
    assert.deepEqual([closed.report.reason, closed.temporary_chat.result], ["outside_tools_not_ruled_out", "deleted"]);
    assert.deepEqual((await context.calls()).slice(starts).map(({ args }) => args[0]), ["delete"]);
    assert.ok(!(await context.state()).chats.includes(temporary));

    // It is asked anew each time, about the folder the run is made in, and
    // nothing of the refusals stays.
    await context.behave({});
    const asked = async () => (await readFile(join(context.directory, "asked.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const before = (await asked()).length;
    assert.deepEqual([(await ask(context, 8)).result, (await ask(context, 8)).mode, (await check()).result], ["ok", "resumed", "ok"]);
    const folders = (await context.calls()).slice(-3).map(({ cwd }) => cwd);
    assert.deepEqual((await asked()).slice(before).map(({ args, cwd }) => [args[0], cwd]), folders.flatMap((cwd) => [["features", cwd], ["app-server", cwd]]));
    assert.deepEqual(await stoppedChats(context), {});
  });
});

test("starts no model when the run is cancelled while Codex is asked about its tools", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    for (const what of ["features", "app-server"]) {
      const started = [];
      const run = async (command, args, options) => {
        started.push(args.find((value) => ["features", "app-server", "exec"].includes(value)));
        return args.includes(what) ? { code: null, signal: null, stdout: "", stderr: "", timed_out: false, cancelled: true } : runProcess(command, args, options);
      };
      const result = await ask(context, 7, { run });
      assert.deepEqual([result.result, result.reason, started.at(-1)], ["failed", "cancelled", what]);
    }
    assert.equal((await ask(context, 7)).result, "ok");
  });
});

test("does not start Codex when the note cannot be read or Codex is missing", async () => {
  await lab(async (context) => {
    await writeFile(join(context.home, "pr-chats.json"), "{ not json");
    const unreadable = await ask(context, 7);
    assert.deepEqual([unreadable.result, unreadable.reason], ["failed", "unreadable_note"]);
    assert.deepEqual(await context.calls(), []);
    assert.deepEqual(await remove(context, 7), { result: "none_noted", reason: "unreadable_note", earlier_chat_may_remain: true });

    await rm(join(context.home, "pr-chats.json"));
    const missing = await ask(context, 7, { source: { ...context.source, CODING_AGENT_BRIDGE_CODEX: join(context.directory, "missing.mjs") } });
    assert.deepEqual([missing.result, missing.reason], ["failed", "codex_not_found"]);
  });
});

test("deletes only the chat noted for the pull request", async () => {
  await lab(async (context) => {
    assert.deepEqual(await remove(context, 7), { result: "none_noted", earlier_chat_may_remain: true });
    await ask(context, 7);
    await ask(context, 8);
    const other = (await noted(context, 8)).chat_id;

    assert.deepEqual(await remove(context, 7), { result: "deleted", earlier_chat_may_remain: null });
    assert.deepEqual((await context.state()).chats, [other]);
    const entry = await noted(context, 7);
    assert.equal(entry.chat_id, null);
    assert.ok(entry.deleted_at);
    // Running again does not ask Codex again.
    const before = (await context.calls()).length;
    assert.deepEqual(await remove(context, 7), { result: "already_deleted", earlier_chat_may_remain: null });
    assert.equal((await context.calls()).length, before);
  });
});

test("reports a chat it could not delete and keeps its note", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const id = (await noted(context, 7)).chat_id;
    await context.behave({ delete: "fail" });
    const result = await remove(context, 7);
    assert.deepEqual(result, { result: "not_deleted", reason: "delete_failed", detail: "Error: failed to delete session", earlier_chat_may_remain: null });
    assert.equal((await noted(context, 7)).chat_id, id);
  });
});

test("ignores a note entry whose stored target does not match", async () => {
  await lab(async (context) => {
    await ask(context, 8);
    const note = JSON.parse(await readFile(join(context.home, "pr-chats.json"), "utf8"));
    // An entry filed under pull request 7 that says it belongs to 8.
    note.pull_requests[`${REPOSITORY}#7`] = note.pull_requests[`${REPOSITORY}#8`];
    await writeFile(join(context.home, "pr-chats.json"), JSON.stringify(note));
    assert.equal(await noted(context, 7), null);
    assert.deepEqual(await remove(context, 7), { result: "none_noted", earlier_chat_may_remain: true });
    assert.equal((await context.state()).chats.length, 1);
    assert.equal((await ask(context, 7)).mode, "new");
    assert.equal((await context.state()).chats.length, 2);
  });
});

test("asks the registered project chat in a scratch folder that is removed", async () => {
  await lab(async (context) => {
    const options = { repository: REPOSITORY, request: "merged", search: "disabled", home: context.home, tmpRoot: context.tmpRoot, source: context.source };
    // Without `create`, nothing is started when no chat is registered.
    assert.equal((await askProjectChat(options)).reason, "not_registered");
    assert.deepEqual(await context.calls(), []);

    await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home });
    await context.setState({ chats: [PROJECT_CHAT] });
    const answered = await askProjectChat(options);
    assert.deepEqual(plain(answered), { result: "ok", project_chat: "resumed", revision: await revision(context), last_message: "answer 1", logged_message: "answer 1", mentions_chat: false });
    assert.ok(!answered.events.includes(PROJECT_CHAT));
    const [call] = await context.calls();
    assert.deepEqual(call.args.slice(-3), ["resume", PROJECT_CHAT, "-"]);
    assert.ok(call.args.includes('web_search="disabled"'));
    assert.ok(call.args[call.args.indexOf("-C") + 1].startsWith(context.tmpRoot));
    assert.deepEqual(await readdir(context.tmpRoot), []);
    // The lock leaves no file behind.
    assert.deepEqual(await readdir(context.home), ["project-chats.json", "stopped-chats.json"]);

    await context.behave({ exec: "active_writer" });
    assert.equal((await askProjectChat(options)).reason, "chat_in_use");
  });
});

test("two first requests for one repository start one project chat between them", async () => {
  await lab(async (context) => {
    // Each run takes a while, so that the second one starts meanwhile.
    const slow = async (command, args, options) => {
      if (args.includes("exec")) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return runProcess(command, args, options);
    };
    const both = await Promise.all([1, 2].map(() => askProject(context, { create: true, run: slow, lock: { pollMs: 10 } })));
    assert.deepEqual(both.map((result) => [result.result, result.project_chat, result.registered]).sort(), [["ok", "new", true], ["ok", "resumed", undefined]]);
    const { chatId } = await readProjectChatId(REPOSITORY, { home: context.home });
    const runs = (await context.calls()).filter(({ args }) => args[0] === "exec");
    assert.deepEqual(runs.map(({ args }) => (args.includes("resume") ? args.at(-2) : "new")), ["new", chatId]);
    assert.deepEqual((await context.state()).chats, [chatId]);
    assert.ok(!JSON.stringify(both).includes(chatId));
  });
});

test("a project chat that the helper starts is registered only when its run ended well and its answer is accepted", async () => {
  await lab(async (context) => {
    const registered = async () => (await readProjectChatId(REPOSITORY, { home: context.home })).chatId;
    const cases = [
      [{ exec: "fail_after_start" }, () => true, "codex_failed"],
      [{ exec: "no_end" }, () => true, "no_turn_end"],
      [{ outside: { server: "synthetic", tool: "read_mail" } }, () => true, "outside_tool_used"],
      [{}, () => false, undefined],
    ];
    for (const [behavior, accept, reason] of cases) {
      await context.behave(behavior);
      const before = (await context.state()).chats.length;
      const result = await askProject(context, { create: true, accept: async () => accept() });
      assert.deepEqual([result.reason, result.project_chat, result.registered], [reason, "new", false], JSON.stringify(behavior));
      assert.equal(await registered(), null);
      // The chat stays in Codex, unregistered.
      assert.equal((await context.state()).chats.length, before + 1);
    }
    // The next request starts another one.
    await context.behave({});
    const result = await askProject(context, { create: true });
    assert.deepEqual([result.result, result.project_chat, result.registered], ["ok", "new", true]);
    const chats = (await context.state()).chats;
    assert.equal(await registered(), chats.at(-1));
    // A chat in which a tool outside the limits was used is never asked again.
    assert.equal(await whyNotToAsk(chats[2], { home: context.home }), "chat_saw_outside_tool");
  });
});

test("a project chat that the helper starts does not take the place of a registration made meanwhile", async () => {
  await lab(async (context) => {
    const other = "12121212-aaaa-4bbb-8ccc-dddddddddddd";
    const registerOther = async () => {
      await writeProjectChat(REPOSITORY, other, { home: context.home });
      return true;
    };
    const first = await askProject(context, { create: true, accept: registerOther });
    assert.deepEqual([first.result, first.project_chat, first.registered], ["ok", "new", false]);
    assert.equal((await readProjectChatId(REPOSITORY, { home: context.home })).chatId, other);

    // The registered chat is gone, and the user removes the registration
    // while a new one is asked.
    const removeIt = async () => {
      await removeProjectChat(REPOSITORY, { home: context.home });
      return true;
    };
    const second = await askProject(context, { create: true, accept: removeIt });
    assert.deepEqual([second.result, second.project_chat, second.registered], ["ok", "replaced", false]);
    assert.equal((await readProjectChatId(REPOSITORY, { home: context.home })).chatId, null);

    // None is registered, and the user registers a chat and removes it again
    // while a new one is asked. The registration is none again, as it was
    // read, but the removal is the user's and is kept.
    const registerAndRemove = async () => (await registerOther()) && removeIt();
    const third = await askProject(context, { create: true, accept: registerAndRemove });
    assert.deepEqual([third.result, third.project_chat, third.registered], ["ok", "new", false]);
    assert.equal((await readProjectChatId(REPOSITORY, { home: context.home })).chatId, null);
  });
});

// A run of Codex that takes `ms` longer than it would.
const slowly = (ms) => async (command, args, options) => {
  if (args.includes("exec")) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
  return runProcess(command, args, options);
};

test("a request to the project chat waits for another one as long as the longest run for that chat may take", async () => {
  await lab(async (context) => {
    const first = askProject(context, { create: true, run: slowly(2500), timeoutMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Waiting has a limit.
    const short = await askProject(context, { create: true, timeoutMs: 200, lock: { pollMs: 10, longestRunMs: 200, marginMs: 0 } });
    assert.deepEqual([short.result, short.reason], ["failed", "project_chat_busy"]);
    // A request whose own run may take less than the first one, as the
    // report after a merge, still waits as long as the longest run for the
    // chat may take, and then asks the chat that the first one started.
    const second = askProject(context, { create: true, timeoutMs: 1500, lock: { pollMs: 10, marginMs: 0 } });
    const both = await Promise.all([first, second]);
    assert.deepEqual(both.map((result) => [result.result, result.project_chat]), [["ok", "new"], ["ok", "resumed"]]);
  });
});

test("the report of a merge waits for a consistency check that is asking the project chat, and then goes to it", async () => {
  await lab(async (context) => {
    const { run } = await merged(context);
    const check = askProject(context, { run: slowly(1500) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const closed = await run({ lock: { pollMs: 10, marginMs: 0 } });
    assert.deepEqual([closed.result, closed.report.result], ["done", "sent"]);
    assert.deepEqual([(await check).result, (await check).project_chat], ["ok", "resumed"]);
    const runs = (await context.calls()).filter(({ args }) => args.includes("exec"));
    assert.deepEqual(runs.slice(-2).map(({ args, input }) => [args.at(-2), input.startsWith("merged 7")]), [[PROJECT_CHAT, false], [PROJECT_CHAT, true]]);
  });
});

test("the report of a merge waits for the first consistency check, which starts the project chat, and then goes to it", async () => {
  await lab(async (context) => {
    const { run } = await merged(context);
    await removeProjectChat(REPOSITORY, { home: context.home });
    const check = askProject(context, { create: true, run: slowly(1500) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const closed = await run({ lock: { pollMs: 10, marginMs: 0 } });
    assert.deepEqual([closed.result, closed.report.result], ["done", "sent"]);
    const first = await check;
    assert.deepEqual([first.result, first.project_chat, first.registered], ["ok", "new", true]);
    const created = (await readProjectChatId(REPOSITORY, { home: context.home })).chatId;
    const runs = (await context.calls()).filter(({ args }) => args.includes("exec"));
    assert.deepEqual(runs.slice(-2).map(({ args, input }) => [args.includes(created), input.startsWith("merged 7")]), [[false, false], [true, true]]);
  });
});

test("without a registered project chat, the report of a merge is left out also when nothing else could be made for it", async () => {
  await lab(async (context) => {
    const { run } = await merged(context);
    await removeProjectChat(REPOSITORY, { home: context.home });
    const runs = async () => (await context.calls()).filter(({ args }) => args.includes("exec")).length;
    const ran = await runs();
    // No scratch folder can be made, and the settings cannot be read.
    const blocked = join(context.directory, "not-a-folder");
    await writeFile(blocked, "");
    await writeFile(join(context.home, "settings.json"), "{ not json");
    const closed = await run({ tmpRoot: blocked });
    assert.deepEqual(closed.report, { result: "skipped", reason: "not_registered" });
    assert.equal(await runs(), ran);
  });
});

test("the report of a merge reads the settings once the first consistency check has registered the chat, and can be sent again", async () => {
  await lab(async (context) => {
    const { run } = await merged(context);
    await removeProjectChat(REPOSITORY, { home: context.home });
    const check = askProject(context, { create: true, run: slowly(1500) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The settings are being written while the check runs.
    await writeFile(join(context.home, "settings.json"), "{ not json");
    const closed = await run({ lock: { pollMs: 10, marginMs: 0 } });
    assert.deepEqual([closed.result, closed.report.result, closed.report.reason], ["partial", "failed", "settings_unreadable"]);
    assert.deepEqual([(await check).project_chat, (await check).registered], ["new", true]);
    // Once they can be read, the report goes to the chat the check started.
    await rm(join(context.home, "settings.json"));
    const again = await run();
    assert.deepEqual([again.result, again.report.result], ["done", "sent"]);
    const created = (await readProjectChatId(REPOSITORY, { home: context.home })).chatId;
    const last = (await context.calls()).filter(({ args }) => args.includes("exec")).at(-1);
    assert.deepEqual([last.args.includes(created), last.input.startsWith("merged 7")], [true, true]);
  });
});

test("finds the chat's own id in an answer also where other digits of its shape run on into it", async () => {
  await lab(async (context) => {
    await context.setState({ chats: [], answer: "記録 aaaaaaaa-bbbb-4ccc-8ddd-eeee{chat_id} と {CHAT_ID}1 です" });
    const temporary = await ask(context, 7);
    assert.deepEqual([temporary.mentions_chat, temporary.logged_message], [true, "記録 aaaaaaaa-bbbb-4ccc-8ddd-eeee<chat> と <chat>1 です"]);
  });
});

test("tells when an answer names its own chat, and hides the id in the copy for the log", async () => {
  await lab(async (context) => {
    await context.setState({ chats: [], answer: "chat {chat_id}, {CHAT_ID}" });
    const temporary = await ask(context, 7);
    const id = (await noted(context, 7)).chat_id;
    assert.deepEqual([temporary.mentions_chat, temporary.logged_message, temporary.last_message], [true, "chat <chat>, <chat>", `chat ${id}, ${id.toUpperCase()}`]);
    const project = await askProject(context, { create: true });
    assert.deepEqual([project.result, project.mentions_chat, project.logged_message], ["ok", true, "chat <chat>, <chat>"]);
    // The id of another chat is not the chat's own.
    await context.setState({ ...(await context.state()), answer: `chat ${id}` });
    const other = await askProject(context);
    assert.deepEqual([other.project_chat, other.mentions_chat, other.logged_message], ["resumed", false, `chat ${id}`]);
  });
});

test("a project chat that may not be asked, or that is put away, is not replaced", async () => {
  await lab(async (context) => {
    await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home });
    await context.setState({ chats: [PROJECT_CHAT], archived: [PROJECT_CHAT] });
    const archived = await askProject(context, { create: true });
    assert.deepEqual([archived.reason, archived.project_chat], ["chat_archived", "resumed"]);
    await context.setState({ chats: [PROJECT_CHAT], archived: [] });
    await noteAsking(PROJECT_CHAT, { home: context.home });
    const starts = (await context.calls()).length;
    const unsettled = await askProject(context, { create: true });
    assert.deepEqual([unsettled.reason, unsettled.project_chat], ["chat_unsettled", "resumed"]);
    assert.equal((await context.calls()).length, starts);
    await context.behave({ exec: "active_writer" });
    await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home });
    const held = await askProject(context, { create: true });
    assert.deepEqual([held.reason, held.project_chat], ["chat_in_use", "resumed"]);
    assert.deepEqual([(await context.state()).chats, (await readProjectChatId(REPOSITORY, { home: context.home })).chatId], [[PROJECT_CHAT], PROJECT_CHAT]);
  });
});

test("close does nothing for a pull request that is not merged", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const reportFile = join(context.directory, "report.md");
    await writeFile(reportFile, "merged 7\n");
    const before = (await context.calls()).length;
    const result = await close(gh({ "repos/example/project/pulls/7": { merged: false } }), { target: { number: 7 }, repository: null, reportFile }, { home: context.home, source: context.source, tmpRoot: context.tmpRoot });
    assert.deepEqual(result, {
      schema: CLOSE_SCHEMA,
      target: { repository: REPOSITORY, number: 7, merged: false },
      result: "not_merged",
      report: { result: "skipped" },
      temporary_chat: { result: "skipped" },
    });
    assert.equal((await context.calls()).length, before);
    assert.match((await noted(context, 7)).chat_id, UUID);
  });
});

test("close reports to the project chat, deletes the temporary chat, and repeats neither", async () => {
  await lab(async (context) => {
    const { temporary, run } = await merged(context);
    // That the user turned search on is for reviews, not for a report.
    await writeFile(join(context.home, "settings.json"), JSON.stringify({ repositories: { [REPOSITORY]: { review_web_search: "enabled" } } }));

    const first = await run();
    assert.deepEqual(first, {
      schema: CLOSE_SCHEMA,
      target: { repository: REPOSITORY, number: 7, merged: true, merge_commit_sha: "a".repeat(40) },
      result: "done",
      report: { result: "sent" },
      temporary_chat: { result: "deleted", earlier_chat_may_remain: null },
    });
    // The project chat is never deleted.
    assert.deepEqual((await context.state()).chats, [PROJECT_CHAT]);
    const calls = await context.calls();
    const report = calls.at(-2);
    assert.deepEqual(report.args.slice(-3), ["resume", PROJECT_CHAT, "-"]);
    // A report never searches, and carries no credential.
    assert.deepEqual(report.args.filter((value) => value.startsWith("web_search=")), ['web_search="disabled"']);
    assert.equal(report.input, `merged 7\n\n${searchNotice("disabled")}\n`);
    assert.ok(!report.env.map((name) => name.toUpperCase()).includes("GH_TOKEN"));
    assert.deepEqual(calls.at(-1).args, ["delete", temporary, "--force"]);
    assert.ok(!JSON.stringify(first).includes(temporary) && !JSON.stringify(first).includes(PROJECT_CHAT));

    const second = await run();
    assert.deepEqual([second.result, second.report.result, second.temporary_chat.result], ["done", "already_sent", "already_deleted"]);
    assert.equal((await context.calls()).length, calls.length);
  });
});

test("close still deletes when the report fails, and a second run only reports", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const reportFile = join(context.directory, "report.md");
    await writeFile(reportFile, "merged 7\n");
    const pulls = gh({ "repos/example/project/pulls/7": { merged: true, merge_commit_sha: "a".repeat(40) } });
    const options = { home: context.home, source: context.source, tmpRoot: context.tmpRoot };

    // The registered project chat is gone. A report never starts another.
    await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home });
    const first = await close(pulls, { target: { owner: "example", repo: "project", number: 7 }, repository: null, reportFile }, options);
    assert.equal(first.result, "partial");
    assert.deepEqual([first.report.result, first.report.reason], ["failed", "chat_not_found"]);
    assert.equal(first.temporary_chat.result, "deleted");
    assert.deepEqual((await context.state()).chats, []);
    assert.equal((await context.calls()).filter(({ args }) => args[0] === "exec" && !args.includes("resume")).length, 1);

    await context.setState({ chats: [PROJECT_CHAT] });
    const before = (await context.calls()).length;
    const second = await close(pulls, { target: { number: 7 }, repository: { owner: "example", repo: "project" }, reportFile }, options);
    assert.deepEqual([second.result, second.report.result, second.temporary_chat.result], ["done", "sent", "already_deleted"]);
    const added = (await context.calls()).slice(before);
    assert.equal(added.length, 1);
    assert.equal(added[0].args[0], "exec");
  });
});

test("close without a noted chat reports and says that nothing was deleted", async () => {
  await lab(async (context) => {
    await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home });
    await context.setState({ chats: [PROJECT_CHAT, "12121212-3434-4565-8787-909090909090"] });
    const reportFile = join(context.directory, "report.md");
    await writeFile(reportFile, "merged 7\n");
    const pulls = gh({ "repos/example/project/pulls/7": { merged: true, merge_commit_sha: "a".repeat(40) } });
    const result = await close(pulls, { target: { number: 7 }, repository: null, reportFile }, { home: context.home, source: context.source, tmpRoot: context.tmpRoot });
    assert.deepEqual([result.result, result.report.result, result.temporary_chat.result], ["done", "sent", "none_noted"]);
    // Nothing was looked up by name or title, and nothing was deleted.
    assert.equal((await context.state()).chats.length, 2);
    assert.ok(!(await context.calls()).some((call) => call.args[0] === "delete"));
    // The report is kept, so a second run does not send it again.
    assert.ok((await noted(context, 7)).reported_at);
  });
});

test("close rejects a missing or empty report and wrong arguments", async () => {
  await lab(async (context) => {
    const printed = [];
    const write = (text) => printed.push(JSON.parse(text));
    const empty = join(context.directory, "empty.md");
    await writeFile(empty, "  \n");
    const pulls = gh({});
    for (const argv of [
      ["close"],
      ["close", "7"],
      ["close", "7", "--report"],
      ["close", "7", "8", "--report", empty],
      ["close", "7", "--report", empty],
      ["close", "7", "--report", join(context.directory, "missing.md")],
      ["status", "7", "--report", empty],
    ]) {
      assert.equal(await main(argv, { gh: pulls, write }), 2, argv.join(" "));
      assert.equal(printed.at(-1).error.code, "usage");
    }
    assert.deepEqual(pulls.calls, []);
  });
});

// Makes every write of the note of temporary chats fail, while reads still work.
const blockNoteWrites = (context) => mkdir(join(context.home, `pr-chats.json.${process.pid}.tmp`));

// Runs a module script in its own process and waits for it.
function runScript(source, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source, ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}: ${err}`))));
  });
}

const ASK_IN_PROCESS = `
  const [chatsUrl, home, cwd, codex, number] = process.argv.slice(-5);
  const { askPullRequestChat } = await import(chatsUrl);
  const result = await askPullRequestChat({ repository: "example/project", number: Number(number), request: "review", search: "disabled", cwd, home, source: { ...process.env, CODING_AGENT_BRIDGE_CODEX: codex }, lock: { pollMs: 10 } });
  if (result.result !== "ok") { console.error(JSON.stringify(result)); process.exit(3); }
`;
const chatsUrl = new URL("../../skills/dev-cycle/scripts/lib/chats.mjs", import.meta.url).href;

test("first reviews of one pull request made at the same time share one chat", async () => {
  await lab(async (context) => {
    const codex = join(context.directory, "fake-codex.mjs");
    await Promise.all(Array.from({ length: 3 }, () => runScript(ASK_IN_PROCESS, [chatsUrl, context.home, context.cwd, codex, "7"])));
    const calls = await context.calls();
    assert.equal(calls.filter((call) => !call.args.includes("resume")).length, 1);
    assert.equal(calls.filter((call) => call.args.includes("resume")).length, 2);
    assert.deepEqual((await context.state()).chats, [(await noted(context, 7)).chat_id]);
    assert.equal((await noted(context, 7)).earlier_chat_may_remain, false);
  });
});

test("reviews of different pull requests made at the same time are all noted", async () => {
  await lab(async (context) => {
    // These runs do not wait for each other, and the stand-in's own state
    // file is not made for that: each run gets a stand-in of its own.
    await Promise.all(
      [1, 2, 3, 4].map(async (number) => {
        const own = join(context.directory, `codex-${number}`);
        await mkdir(own);
        const codex = join(own, "fake-codex.mjs");
        await copyFile(join(context.directory, "fake-codex.mjs"), codex);
        await runScript(ASK_IN_PROCESS, [chatsUrl, context.home, context.cwd, codex, String(number)]);
      }),
    );
    const ids = [];
    for (const number of [1, 2, 3, 4]) {
      ids.push((await noted(context, number)).chat_id);
    }
    assert.equal(new Set(ids).size, 4);
  });
});

test("says so when a new chat was started but could not be noted", async () => {
  await lab(async (context) => {
    await blockNoteWrites(context);
    const result = await ask(context, 7);
    assert.deepEqual([result.result, result.mode, result.reason], ["failed", "new", "chat_not_noted"]);
  });
});

test("never deletes a chat that is registered as a project chat", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    await writeProjectChat("example/other", PROJECT_CHAT, { home: context.home });
    // A note of temporary chats that names the project chat, as after a hand edit.
    const path = join(context.home, "pr-chats.json");
    const note = JSON.parse(await readFile(path, "utf8"));
    note.pull_requests[`${REPOSITORY}#7`].chat_id = PROJECT_CHAT;
    await writeFile(path, JSON.stringify(note));
    await context.setState({ chats: [PROJECT_CHAT] });

    assert.deepEqual(await remove(context, 7), { result: "not_deleted", reason: "is_project_chat", earlier_chat_may_remain: null });
    // When the registrations cannot be read, nothing is deleted either.
    await writeFile(join(context.home, "project-chats.json"), "{ not json");
    assert.deepEqual(await remove(context, 7), { result: "not_deleted", reason: "unreadable_note", earlier_chat_may_remain: null });
    assert.deepEqual((await context.state()).chats, [PROJECT_CHAT]);
    assert.ok(!(await context.calls()).some((call) => call.args[0] === "delete"));
  });
});

test("refuses to register a temporary chat as the project chat", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const temporary = (await noted(context, 7)).chat_id;
    await assert.rejects(writeProjectChat(REPOSITORY, temporary, { home: context.home }), (error) => error instanceof RegistryError && error.code === "chat_is_temporary");
    await assert.rejects(writeProjectChat("example/other", temporary.toUpperCase(), { home: context.home }), (error) => error.code === "chat_is_temporary");
  });
});

test("close still deletes when Codex fails to take the report", async () => {
  await lab(async (context) => {
    const { run } = await merged(context);
    await context.behave({ exec: "fail" });
    const result = await run();
    assert.deepEqual([result.result, result.report.result, result.report.reason, result.temporary_chat.result], ["partial", "failed", "codex_failed", "deleted"]);
    assert.deepEqual((await context.state()).chats, [PROJECT_CHAT]);
    assert.equal((await noted(context, 7)).reported_at, undefined);
  });
});

test("close finishes both steps and says so when neither can be noted", async () => {
  await lab(async (context) => {
    const { run } = await merged(context);
    await blockNoteWrites(context);
    const result = await run();
    assert.deepEqual(result.report, { result: "sent", noted: false });
    assert.deepEqual(result.temporary_chat, { result: "deleted", noted: false, earlier_chat_may_remain: null });
    assert.equal(result.result, "done");
    assert.deepEqual((await context.state()).chats, [PROJECT_CHAT]);
  });
});

test("tells a chat that no longer exists apart, so that the caller can start a new one", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const lost = (await noted(context, 7)).chat_id;
    await context.setState({ chats: [] });

    const missing = await ask(context, 7);
    assert.deepEqual(plain(missing), {
      result: "failed",
      reason: "chat_not_found",
      detail: "Error: thread/resume: thread/resume failed: no rollout found for thread id <chat> (code -32600)",
      mode: "resumed",
    });
    // Nothing is started in its place until the caller asks for it.
    assert.deepEqual((await context.state()).chats, []);
    assert.equal((await noted(context, 7)).chat_id, lost);

    const replaced = await ask(context, 7, { replace: true });
    assert.deepEqual([replaced.result, replaced.mode], ["ok", "new"]);
    assert.notEqual((await noted(context, 7)).chat_id, lost);
  });
});

test("close runs made at the same time report once and delete once", async () => {
  await lab(async (context) => {
    const { run, before } = await merged(context);
    const results = await Promise.all(Array.from({ length: 3 }, () => run({ lock: { pollMs: 10 } })));
    const calls = (await context.calls()).slice(before);
    assert.deepEqual(calls.map((call) => (call.args.includes("resume") ? "report" : call.args[0])), ["report", "delete"]);
    assert.deepEqual(results.map((result) => result.result), ["done", "done", "done"]);
    assert.deepEqual(
      results.map((result) => `${result.report.result} ${result.temporary_chat.result}`).sort(),
      ["already_sent already_deleted", "already_sent already_deleted", "sent deleted"],
    );
    assert.deepEqual((await context.state()).chats, [PROJECT_CHAT]);
  });
});

test("close and delete do nothing while another run holds the pull request, and say so", async () => {
  await lab(async (context) => {
    const { temporary, run, before } = await merged(context);
    const held = await withPullRequestLock(
      REPOSITORY,
      7,
      async () => {
        const result = await run({ lock: { waitMs: 0 } });
        assert.deepEqual(
          [result.result, result.report.result, result.report.reason, result.temporary_chat.result, result.temporary_chat.reason],
          ["partial", "failed", "chat_busy", "not_deleted", "chat_busy"],
        );
        const removed = await deletePullRequestChat({ repository: REPOSITORY, number: 7, home: context.home, source: context.source, lock: { waitMs: 0 } });
        assert.deepEqual(removed, { result: "not_deleted", reason: "chat_busy", detail: "another helper run is still working on this pull request", earlier_chat_may_remain: null });
      },
      { home: context.home },
    );
    assert.equal(held.busy, false);
    assert.equal((await context.calls()).length, before);
    const entry = await noted(context, 7);
    assert.deepEqual([entry.chat_id, entry.reported_at, entry.deleted_at], [temporary, undefined, undefined]);
    // Once the other run is done, the same command does both steps.
    assert.equal((await run()).result, "done");
  });
});

test("does not accept an answer when Codex does not say which chat it resumed", async () => {
  await lab(async (context) => {
    const { temporary, run } = await merged(context);
    await context.behave({ exec: "no_event" });

    const review = await ask(context, 7);
    assert.deepEqual([review.result, review.mode, review.reason, review.last_message], ["failed", "resumed", "no_chat_id", undefined]);
    assert.equal(review.detail, "Codex did not report which chat it resumed");
    assert.equal((await noted(context, 7)).chat_id, temporary);

    const project = await askProjectChat({ repository: REPOSITORY, request: "merged", search: "disabled", home: context.home, tmpRoot: context.tmpRoot, source: context.source });
    assert.deepEqual([project.result, project.reason, project.last_message], ["failed", "no_chat_id", undefined]);

    // The report is not kept as sent, so a later run sends it again, once the
    // user has said that the chat may be used.
    const register = () => writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home });
    await register();
    const closed = await run();
    assert.deepEqual([closed.result, closed.report.result, closed.report.reason], ["partial", "failed", "no_chat_id"]);
    assert.equal((await noted(context, 7)).reported_at, undefined);
    await context.behave({});
    assert.equal((await run()).report.reason, "chat_unsettled");
    await register();
    assert.deepEqual([(await run()).report.result], ["sent"]);
  });
});

test("does not accept the result of a run that was stopped for taking too long", async () => {
  await lab(async (context) => {
    const { temporary, run } = await merged(context);
    // The run is stopped, yet ends with exit code 0, names the chat, and
    // leaves a complete answer.
    const stopped = (chat) => async (command, args) => {
      if (args.includes("-o")) {
        await writeFile(args[args.indexOf("-o") + 1], "an answer");
      }
      const stdout = chat ? `${JSON.stringify({ type: "thread.started", thread_id: chat })}\n` : "";
      return { code: 0, signal: null, stdout, stderr: "", timed_out: true };
    };

    const review = await ask(context, 7, { run: inPlaceOfRun(stopped(temporary)) });
    assert.deepEqual([review.result, review.mode, review.reason, review.last_message], ["failed", "resumed", "codex_timed_out", undefined]);
    assert.equal(review.detail, "stopped for taking too long");

    const project = await askProjectChat({ repository: REPOSITORY, request: "merged", search: "disabled", home: context.home, tmpRoot: context.tmpRoot, source: context.source, run: inPlaceOfRun(stopped(PROJECT_CHAT)) });
    assert.deepEqual([project.result, project.reason, project.last_message], ["failed", "codex_timed_out", undefined]);

    const removed = await deletePullRequestChat({ repository: REPOSITORY, number: 7, home: context.home, source: context.source, run: stopped(null) });
    assert.deepEqual([removed.result, removed.reason], ["not_deleted", "codex_timed_out"]);

    // Neither step of close is kept as done.
    await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home });
    const closed = await run({ run: inPlaceOfRun(stopped(PROJECT_CHAT)) });
    assert.deepEqual([closed.result, closed.report.reason, closed.temporary_chat.reason], ["partial", "codex_timed_out", "codex_timed_out"]);
    const entry = await noted(context, 7);
    assert.deepEqual([entry.chat_id, entry.reported_at, entry.deleted_at], [temporary, undefined, undefined]);
  });
});
