import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { askProjectChat, askPullRequestChat, execArguments, searchNotice, withPullRequestLock } from "../../skills/dev-cycle/scripts/lib/chats.mjs";
import { close, CLOSE_SCHEMA } from "../../skills/dev-cycle/scripts/lib/close.mjs";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { hold } from "../../skills/dev-cycle/scripts/lib/lock.mjs";
import { noteAsking, noteSettled, readProjectChatId, readPullRequestChat, RegistryError, removeProjectChat, startWhileRegistered, stopChat, whyNotToAsk, writeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { registerProject } from "./project-fixture.mjs";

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
    const codexHome = join(directory, "codex-home");
    await Promise.all([mkdir(home), mkdir(cwd), mkdir(tmpRoot), mkdir(codexHome)]);
    await writeFile(join(codexHome, "synthetic-codex-home"), "");
    const source = { ...process.env, CODING_AGENT_BRIDGE_CODEX: script, CODEX_HOME: codexHome, GH_TOKEN: "synthetic", GITHUB_TOKEN: "synthetic" };
    const state = async () => JSON.parse(await readFile(join(directory, "state.json"), "utf8").catch(() => '{"chats":[]}'));
    const setState = (value) => writeFile(join(directory, "state.json"), JSON.stringify(value));
    const behave = async (behavior) => setState({ ...(await state()), behavior });
    const calls = async () =>
      (await readFile(join(directory, "calls.jsonl"), "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    return await run({ directory, home, cwd, tmpRoot, codexHome, source, state, setState, behave, calls });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const ask = (context, number, extra = {}) =>
  askPullRequestChat({ repository: REPOSITORY, number, request: `review ${number}`, search: "disabled", read: ["/target"], cwd: context.cwd, home: context.home, source: context.source, platform: "win32", ...extra });
const askProject = (context, extra = {}) =>
  askProjectChat({ repository: REPOSITORY, request: "check", search: "disabled", home: context.home, tmpRoot: context.tmpRoot, source: context.source, ...extra });
const lastChat = async (context) => (await context.state()).chats.at(-1);
async function register(context, id = PROJECT_CHAT) {
  const state = await context.state();
  await context.setState({ ...state, chats: [...state.chats, id] });
  return registerProject(context, REPOSITORY, id);
}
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
    const value = pulls[args.at(-1)];
    return value === undefined ? { code: 1, stdout: "{}", stderr: "gh: Not Found (HTTP 404)" } : { code: 0, stdout: JSON.stringify(value), stderr: "" };
  };
  fake.calls = calls;
  return fake;
}

// A pull request with a temporary chat, a registered project chat, a report
// file, and a GitHub that says the pull request is merged.
async function merged(context) {
  await ask(context, 7);
  const temporary = await lastChat(context);
  const projectRecord = await register(context);
  const reportFile = join(context.directory, "report.md");
  await writeFile(reportFile, "merged 7\n");
  const pulls = gh({ "repos/example/project/pulls/7": { merged: true, merge_commit_sha: "a".repeat(40) } });
  const options = { home: context.home, source: context.source, tmpRoot: context.tmpRoot };
  const run = (extra = {}) => close(pulls, { target: { number: 7 }, repository: null, reportFile }, { ...options, ...extra });
  return { temporary, projectRecord, run, before: (await context.calls()).length };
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

test("every code review starts a new chat even on the same PR", async () => {
  await lab(async (context) => {
    const first = await ask(context, 7);
    assert.deepEqual(plain(first), { result: "ok", mode: "new", last_message: "answer 1", logged_message: "answer 1", mentions_chat: false });
    // The event log is returned for the run log, with the chat id taken out.
    assert.ok(first.events.includes('"thread_id":"<chat>"'));
    const firstId = await lastChat(context);
    assert.match(firstId, UUID);
    assert.equal(await noted(context, 7), null);

    const second = await ask(context, 7, { search: "live" });
    assert.deepEqual(plain(second), { result: "ok", mode: "new", last_message: "answer 2", logged_message: "answer 2", mentions_chat: false });
    assert.notEqual(await lastChat(context), firstId);
    assert.ok(!JSON.stringify([first, second]).includes(firstId));
    const [started, next] = await context.calls();
    for (const call of [started, next]) {
      assert.ok(!call.args.some((arg) => ["resume", "fork", "--ephemeral"].includes(arg)));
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
    assert.equal(profile(started), profile(next));
    assert.ok(started.args.includes('web_search="disabled"'));
    assert.ok(next.args.includes('web_search="live"'));
    // The request is passed on standard input, followed by the matching search line.
    assert.equal(started.input, `review 7\n\n${searchNotice("disabled")}\n`);
    assert.equal(next.input, `review 7\n\n${searchNotice("live")}\n`);
    // The answer file is the only thing left in the work area.
    assert.ok((await readdir(context.cwd)).every((name) => name.startsWith("bridge-last-message-")));
  });
});

test("legacy review ids can neither direct a new review nor become project chats", async () => {
  await lab(async (context) => {
    const legacy = { repository: REPOSITORY, number: 7, chat_id: PROJECT_CHAT };
    await writeFile(join(context.home, "pr-chats.json"), JSON.stringify({ version: 1, pull_requests: { [REPOSITORY + "#7"]: legacy } }));
    await assert.rejects(writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home }), (e) => e.code === "chat_is_temporary");
    const result = await ask(context, 7, { resumeId: PROJECT_CHAT });
    assert.equal(result.mode, "new");
    assert.equal(result.result, "ok");
    assert.ok(!(await context.calls())[0].args.includes(PROJECT_CHAT));
    assert.deepEqual(await noted(context, 7), legacy);
  });
});

test("after a failed run the next review starts fresh", async () => {
  await lab(async (context) => {
    await context.behave({ exec: "fail_after_start" });
    assert.equal((await ask(context, 7)).reason, "codex_failed");
    const failed = await lastChat(context);
    await context.behave({});
    assert.deepEqual([(await ask(context, 7)).result, (await ask(context, 8)).mode], ["ok", "new"]);
    assert.equal(await whyNotToAsk(failed, { home: context.home }), "chat_is_temporary");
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
    const id = await lastChat(context);
    assert.deepEqual((await context.state()).chats, [id]);
    // A call that names nothing is still a call.
    await context.behave({ outside: { status: "failed" } });
    assert.deepEqual([(await ask(context, 8)).detail, await lastChat(context) !== id], ["Codex used a tool outside its limits: unnamed", true]);

    await context.behave({});
    assert.equal((await ask(context, 7)).mode, "new");
    await assert.rejects(writeProjectChat(REPOSITORY, id.toUpperCase(), { home: context.home }), (error) => error instanceof RegistryError && error.code === "chat_saw_outside_tool");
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
    assert.deepEqual([closed.result, closed.report, closed.temporary_chat.result], ["partial", SAW_OUTSIDE, "skipped"]);
    assert.ok((await context.state()).chats.includes(temporary));

    // Registering it again changes nothing. Another chat takes its place.
    await assert.rejects(writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home }), (error) => error.code === "chat_saw_outside_tool");
    const other = "88888888-aaaa-4bbb-8ccc-dddddddddddd";
    await register(context, other);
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
      await context.behave({});
      const id = `11111111-1111-4111-8111-11111111111${index}`;
      await register(context, id);
      const used = await askProject(context, (await arrange(id)) ?? {});
      assert.deepEqual([used.result, used.project_chat, used.reason], ["failed", "resumed", "outside_tool_used"], what);
      await context.behave({});
      assert.equal((await askProject(context)).reason, "chat_saw_outside_tool", what);
    }

    // When another chat answered in the place of the noted one, neither is
    // asked again: nothing says which of them was given what.
    await register(context);
    await context.behave({ exec: "other_chat", outside: OUTSIDE });
    assert.equal((await askProject(context)).reason, "unexpected_chat");
    await context.behave({});
    assert.equal((await askProject(context)).reason, "chat_saw_outside_tool");
    const stopped = Object.keys(await stoppedChats(context));
    assert.equal(stopped.length, cases.length + 2);
    assert.deepEqual((await context.state()).chats.filter((id) => stopped.includes(id)).length, cases.length + 2);
  });
});

test("resumes no chat when the note of the chats not to resume cannot be read", async () => {
  await lab(async (context) => {
    await register(context);
    const id = PROJECT_CHAT;
    // An entry that is not understood counts as one of the worst kind.
    for (const entry of [null, "x", {}, { asked_at: 1 }, { asked_at: "x", stopped_at: "y" }]) {
      await writeFile(join(context.home, "stopped-chats.json"), JSON.stringify({ version: 1, chats: { [id]: entry } }));
      assert.equal((await askProject(context)).reason, "chat_saw_outside_tool", JSON.stringify(entry));
    }
    for (const text of ["{ not json", "[]", '{"version":1}', '{"version":1,"chats":["x"]}']) {
      await writeFile(join(context.home, "stopped-chats.json"), text);
      const starts = (await context.calls()).length;
      const refused = await askProject(context);
      assert.deepEqual([refused.result, refused.reason, (await context.calls()).length], ["failed", "unreadable_note", starts], text);
      await assert.rejects(writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home }), (error) => error.code === "unreadable_note", text);
    }
    // A new chat is not resumed, so it can be started. When a tool is used in
    // it and that cannot be noted, the result says so, and its id is not kept.
    await context.behave({ outside: OUTSIDE });
    const used = await ask(context, 8);
    assert.deepEqual([used.reason, used.detail], ["outside_tool_used", "Codex used a tool outside its limits: synthetic/read_mail (this could not be noted: do not register the chat again)"]);
    assert.equal(await noted(context, 8), null);

    // The warning must also survive a note that breaks during the run.
    await rm(join(context.home, "stopped-chats.json"));
    const other = "77777777-aaaa-4bbb-8ccc-dddddddddddd";
    const run = inPlaceOfRun(async () => {
      await writeFile(join(context.home, "stopped-chats.json"), "{ not json");
      return { code: 0, signal: null, stdout: `${JSON.stringify({ type: "thread.started", thread_id: other })}\n${JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", ...OUTSIDE } })}\n`, stderr: "", timed_out: false };
    });
    const otherResult = await ask(context, 9, { run });
    assert.deepEqual([otherResult.reason, otherResult.detail], [used.reason, used.detail]);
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
  ["unknown start", false, () => ({ code: null, stderr: "spawn EPERM" })],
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
      await register(context);
      const fresh = "77777777-aaaa-4bbb-8ccc-dddddddddddd";
      for (const id of [fresh, PROJECT_CHAT]) {
        const send = (extra) => (id === fresh ? ask(context, 8, extra) : askProject(context, extra));
        const end = { code: 0, signal: null, stdout: "", stderr: "", timed_out: false, ...left(id) };
        if (id === fresh && !end.stdout.includes(id)) {
          // Codex named no such new chat, so there is none to resume.
          continue;
        }
        const run = inPlaceOfRun(async (command, args, options) => {
          if (id === PROJECT_CHAT && free && end.code === 0) {
            // A successful resume records the turn for the following run.
            await runProcess(command, args, options);
          }
          await writeFile(args[args.indexOf("-o") + 1], "an answer");
          return end;
        });
        const first = await send({ run });
        const accepted = free && end.code === 0;
        assert.deepEqual([first.result, first.last_message], accepted ? ["ok", "an answer"] : ["failed", undefined], what);

        const starts = (await context.calls()).length;
        const { mode, project_chat, revision, ...next } = plain(await send({}));
        if (id === fresh || free) {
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
    // The report of a merge does not count as sent.
    const closed = await run();
    assert.deepEqual([closed.result, closed.report.result, closed.report.reason], ["partial", "failed", "no_turn_end"]);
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
        await register(context);
        if (Object.keys(before).length > 0) {
          await writeFile(join(context.home, "stopped-chats.json"), JSON.stringify({ version: 1, chats: before }));
        }
        const send = (extra) => askProject(context, extra);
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
        assert.deepEqual(Object.keys(await stoppedChats(context)).sort(), [...Object.keys(before), PROJECT_CHAT].sort());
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

test("does not resume a chat that cannot be noted first, and leaves it as it was", async () => {
  await lab(async (context) => {
    await register(context);
    const unblock = await blockStoppedNote(context);
    const starts = (await context.calls()).length;
    const refused = await askProject(context);
    assert.deepEqual([refused.result, refused.reason, (await context.calls()).length], ["failed", "chat_not_noted", starts]);
    await unblock();
    assert.equal((await askProject(context)).result, "ok");
    // A run that told its end, and no such tool, leaves nothing behind.
    assert.deepEqual(await stoppedChats(context), {});
    // Each failure is tried against a known history. An unsuccessful
    // attempt can add an unverified turn even if it ended cleanly.
    for (const [index, [exec, reason]] of [["refused", "codex_failed"], ["no_answer", "no_answer"], ["active_writer", "chat_in_use"]].entries()) {
      await register(context, `11111111-1111-4111-8111-11111111111${index}`);
      await context.behave({ exec });
      const failed = await askProject(context);
      assert.deepEqual([failed.result, failed.reason], ["failed", reason], exec);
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
    assert.deepEqual(plain(await check()), { ...UNSETTLED, project_chat: "resumed", revision: await revision(context) });
    assert.equal((await context.calls()).length, starts);

    // The user, who knows the chat, may say to go on with it. That holds for
    // this chat only.
    assert.deepEqual(await writeProjectChat(REPOSITORY, PROJECT_CHAT.toUpperCase(), { home: context.home }), { changed: false });
    assert.equal((await check()).result, "ok");
    await assert.rejects(check(killed), /killed/);
    assert.deepEqual(await writeProjectChat("example/other", PROJECT_CHAT, { home: context.home }), { changed: true });
    assert.equal((await check()).result, "ok");
    assert.deepEqual(Object.keys(await stoppedChats(context)), [temporary]);
    // A registration that is refused settles nothing.
    await assert.rejects(writeProjectChat(REPOSITORY, temporary, { home: context.home }), (error) => error.code === "chat_is_temporary");
    assert.equal((await ask(context, 7)).mode, "new");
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
      assert.deepEqual(plain(await ask(context, 8)), { ...refused, mode: "new" });
      assert.deepEqual(plain(await check()), { ...refused, project_chat: "resumed", revision: await revision(context) });
      assert.equal(await noted(context, 8), null);
    }
    // No chat is started in place of none, and none is said to be.
    await removeProjectChat(REPOSITORY, { home: context.home });
    const fresh = await askProject(context, { create: true });
    assert.deepEqual([fresh.reason, fresh.project_chat, fresh.registered], ["outside_tools_not_ruled_out", "none", false]);
    await register(context, "66666666-aaaa-4bbb-8ccc-dddddddddddd");
    // The report of a merge is not sent either. Deleting a chat starts no model.
    const closed = await run();
    assert.deepEqual([closed.report.reason, closed.temporary_chat.result], ["outside_tools_not_ruled_out", "skipped"]);
    assert.equal((await context.calls()).length, starts);
    assert.ok((await context.state()).chats.includes(temporary));

    // It is asked anew each time, about the folder the run is made in, and
    // nothing of the refusals stays.
    await context.behave({});
    const asked = async () => (await readFile(join(context.directory, "asked.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const before = (await asked()).length;
    assert.deepEqual([(await ask(context, 8)).result, (await ask(context, 8)).mode, (await check()).result], ["ok", "new", "ok"]);
    const folders = (await context.calls()).slice(-3).map(({ cwd }) => cwd);
    assert.deepEqual((await asked()).slice(before).map(({ args, cwd }) => [args[0], cwd]), folders.flatMap((cwd) => [["features", cwd], ["app-server", cwd]]));
    assert.ok(Object.values(await stoppedChats(context)).every((entry) => entry.code_review));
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

test("fresh reviews ignore the legacy PR note and fail when Codex is missing", async () => {
  await lab(async (context) => {
    await writeFile(join(context.home, "pr-chats.json"), "{ not json");
    assert.equal((await ask(context, 7)).result, "ok");

    await rm(join(context.home, "pr-chats.json"));
    const missing = await ask(context, 7, { source: { ...context.source, CODING_AGENT_BRIDGE_CODEX: join(context.directory, "missing.mjs") } });
    assert.deepEqual([missing.result, missing.reason], ["failed", "codex_not_found"]);
  });
});

test("asks the registered project chat in a scratch folder that is removed", async () => {
  await lab(async (context) => {
    const options = { repository: REPOSITORY, request: "merged", search: "disabled", home: context.home, tmpRoot: context.tmpRoot, source: context.source };
    // Without `create`, nothing is started when no chat is registered.
    assert.equal((await askProjectChat(options)).reason, "not_registered");
    assert.deepEqual(await context.calls(), []);

    await register(context);
    const answered = await askProjectChat(options);
    assert.deepEqual(plain(answered), { result: "ok", project_chat: "resumed", revision: await revision(context), last_message: "answer 1", logged_message: "answer 1", mentions_chat: false });
    assert.ok(!answered.events.includes(PROJECT_CHAT));
    const [call] = await context.calls();
    assert.deepEqual(call.args.slice(-3), ["resume", PROJECT_CHAT, "-"]);
    assert.ok(call.args.includes('web_search="disabled"'));
    assert.ok(call.args[call.args.indexOf("-C") + 1].startsWith(context.tmpRoot));
    assert.deepEqual(await readdir(context.tmpRoot), []);
    // The lock leaves no file behind.
    assert.deepEqual(await readdir(context.home), ["logs", "project-chats.json", "stopped-chats.json"]);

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

test("losing a registered chat's rollout blocks both a new check and a merge report until explicit removal", async () => {
  await lab(async (context) => {
    const { run, projectRecord } = await merged(context);
    const registration = () => readProjectChatId(REPOSITORY, { home: context.home });
    const before = await registration();
    const starts = await context.calls();
    const chats = (await context.state()).chats;
    await rm(projectRecord);
    const blocked = await askProject(context, { create: true });
    const closed = await run();
    assert.deepEqual([blocked.result, blocked.reason, closed.result, closed.report.reason], ["failed", "chat_history_unverified", "partial", "chat_history_unverified"]);
    assert.deepEqual(await registration(), before);
    assert.deepEqual(await context.calls(), starts);
    assert.deepEqual((await context.state()).chats, chats);
    assert.ok(!JSON.stringify([blocked, closed]).includes(PROJECT_CHAT));
    assert.equal((await removeProjectChat(REPOSITORY, { home: context.home, revision: before.revision })).changed, true);
    const fresh = await askProject(context, { create: true });
    assert.deepEqual([fresh.result, fresh.project_chat, fresh.registered], ["ok", "new", true]);
    assert.notEqual((await registration()).chatId, PROJECT_CHAT);
    assert.deepEqual((await context.state()).chats, [...chats, (await registration()).chatId]);
    assert.equal((await run()).report.result, "sent");
  });
});

test("a changed registration during launch checks prevents sending to the old chat", async () => {
  await lab(async (context) => {
    const original = await register(context);
    const history = await readFile(original, "utf8");
    const other = "88888888-aaaa-4bbb-8ccc-dddddddddddd";
    await context.setState({ chats: [PROJECT_CHAT, other] });
    const run = async (command, args, options) => {
      const result = await runProcess(command, args, options);
      if (args.includes("features")) await registerProject(context, REPOSITORY, other);
      return result;
    };
    const blocked = await askProject(context, { create: true, run });
    assert.deepEqual([blocked.result, blocked.reason], ["failed", "registration_changed"]);
    assert.deepEqual(await context.calls(), []);
    assert.equal(await readFile(original, "utf8"), history);
    assert.equal((await readProjectChatId(REPOSITORY, { home: context.home })).chatId, other);
    assert.equal((await askProject(context)).result, "ok");
    assert.deepEqual((await context.calls()).map(({ args }) => args.slice(-3)), [["resume", other, "-"]]);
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

    // Even with create, the missing chat is never silently replaced.
    const registered = await readProjectChatId(REPOSITORY, { home: context.home });
    const before = await context.calls();
    const second = await askProject(context, { create: true });
    assert.deepEqual([second.result, second.reason], ["failed", "chat_history_unverified"]);
    assert.deepEqual(await readProjectChatId(REPOSITORY, { home: context.home }), registered);
    assert.deepEqual(await context.calls(), before);

    // Only the user removes the registration.
    await removeProjectChat(REPOSITORY, { home: context.home, revision: registered.revision });
    assert.equal((await readProjectChatId(REPOSITORY, { home: context.home })).chatId, null);
    const removeIt = async () => {
      await removeProjectChat(REPOSITORY, { home: context.home });
      return true;
    };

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
    const id = await lastChat(context);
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
    await register(context);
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
    assert.equal(await noted(context, 7), null);
  });
});

test("close reports once and never deletes a legacy chat", async () => {
  await lab(async (context) => {
    const { temporary, run } = await merged(context);
    const legacy = { repository: REPOSITORY, number: 7, chat_id: temporary };
    await writeFile(join(context.home, "pr-chats.json"), JSON.stringify({ version: 1, pull_requests: { [REPOSITORY + "#7"]: legacy } }));
    await writeFile(join(context.home, "settings.json"), JSON.stringify({ repositories: { [REPOSITORY]: { review_web_search: "enabled" } } }));

    const first = await run();
    assert.deepEqual(first, {
      schema: CLOSE_SCHEMA,
      target: { repository: REPOSITORY, number: 7, merged: true, merge_commit_sha: "a".repeat(40) },
      result: "done",
      report: { result: "sent" },
      temporary_chat: { result: "skipped" },
    });
    // The project chat is never deleted.
    assert.deepEqual((await context.state()).chats, [temporary, PROJECT_CHAT]);
    const calls = await context.calls();
    const report = calls.at(-1);
    assert.deepEqual(report.args.slice(-3), ["resume", PROJECT_CHAT, "-"]);
    // A report never searches, and carries no credential.
    assert.deepEqual(report.args.filter((value) => value.startsWith("web_search=")), ['web_search="disabled"']);
    assert.equal(report.input, `merged 7\n\n${searchNotice("disabled")}\n`);
    assert.ok(!report.env.map((name) => name.toUpperCase()).includes("GH_TOKEN"));
    assert.ok(calls.every((call) => call.args[0] !== "delete"));
    assert.equal((await noted(context, 7)).chat_id, temporary);
    assert.ok(!JSON.stringify(first).includes(temporary) && !JSON.stringify(first).includes(PROJECT_CHAT));

    const second = await run();
    assert.deepEqual([second.result, second.report.result, second.temporary_chat.result], ["done", "already_sent", "skipped"]);
    assert.equal((await context.calls()).length, calls.length);
  });
});

test("close retries a failed report without touching review chats", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const reportFile = join(context.directory, "report.md");
    await writeFile(reportFile, "merged 7\n");
    const pulls = gh({ "repos/example/project/pulls/7": { merged: true, merge_commit_sha: "a".repeat(40) } });
    const options = { home: context.home, source: context.source, tmpRoot: context.tmpRoot };

    // The registered project chat is gone. A report never starts another.
    await registerProject(context, REPOSITORY, PROJECT_CHAT);
    const first = await close(pulls, { target: { owner: "example", repo: "project", number: 7 }, repository: null, reportFile }, options);
    assert.equal(first.result, "partial");
    assert.deepEqual([first.report.result, first.report.reason], ["failed", "chat_not_found"]);
    assert.equal(first.temporary_chat.result, "skipped");
    assert.equal((await context.state()).chats.length, 1);
    assert.equal((await context.calls()).filter(({ args }) => args[0] === "exec" && !args.includes("resume")).length, 1);

    await context.setState({ chats: [PROJECT_CHAT] });
    const before = (await context.calls()).length;
    const second = await close(pulls, { target: { number: 7 }, repository: { owner: "example", repo: "project" }, reportFile }, options);
    assert.deepEqual([second.result, second.report.result, second.temporary_chat.result], ["done", "sent", "skipped"]);
    const added = (await context.calls()).slice(before);
    assert.equal(added.length, 1);
    assert.equal(added[0].args[0], "exec");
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

// Makes every write of the note of reports fail, while reads still work.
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
  const [chatsUrl, home, cwd, codex, codexHome, number] = process.argv.slice(-6);
  const { askPullRequestChat } = await import(chatsUrl);
  const result = await askPullRequestChat({ repository: "example/project", number: Number(number), request: "review", search: "disabled", cwd, home, source: { ...process.env, CODING_AGENT_BRIDGE_CODEX: codex, CODEX_HOME: codexHome }, lock: { pollMs: 10 } });
  if (result.result !== "ok") { console.error(JSON.stringify(result)); process.exit(3); }
`;
const chatsUrl = new URL("../../skills/dev-cycle/scripts/lib/chats.mjs", import.meta.url).href;

test("simultaneous reviews of one PR are serialized and start distinct chats", async () => {
  await lab(async (context) => {
    const codex = join(context.directory, "fake-codex.mjs");
    await Promise.all(Array.from({ length: 3 }, () => runScript(ASK_IN_PROCESS, [chatsUrl, context.home, context.cwd, codex, context.codexHome, "7"])));
    const calls = await context.calls();
    assert.equal(calls.length, 3);
    assert.ok(calls.every((call) => !call.args.includes("resume")));
    assert.equal(new Set((await context.state()).chats).size, 3);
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
        await runScript(ASK_IN_PROCESS, [chatsUrl, context.home, context.cwd, codex, context.codexHome, String(number)]);
      }),
    );
    const ids = Object.keys(await stoppedChats(context));
    assert.equal(new Set(ids).size, 4);
  });
});

test("says so when a new chat was started but could not be noted", async () => {
  await lab(async (context) => {
    await blockStoppedNote(context);
    const result = await ask(context, 7);
    assert.deepEqual([result.result, result.mode, result.reason], ["failed", "new", "chat_not_noted"]);
  });
});

test("refuses to register a temporary chat as the project chat", async () => {
  await lab(async (context) => {
    await ask(context, 7);
    const temporary = await lastChat(context);
    await assert.rejects(writeProjectChat(REPOSITORY, temporary, { home: context.home }), (error) => error instanceof RegistryError && error.code === "chat_is_temporary");
    await assert.rejects(writeProjectChat("example/other", temporary.toUpperCase(), { home: context.home }), (error) => error.code === "chat_is_temporary");
  });
});

test("a generic Codex failure cannot prove non-delivery of a report", async () => {
  await lab(async (context) => {
    const { run } = await merged(context);
    await context.behave({ exec: "fail" });
    const result = await run();
    assert.deepEqual([result.result, result.report.result, result.report.reason, result.temporary_chat.result], ["partial", "failed", "codex_failed", "skipped"]);
    assert.equal(result.report.delivery_unknown, true);
    assert.equal((await noted(context, 7)).reported_at, undefined);
  });
});

test("close says when a sent report cannot be noted", async () => {
  await lab(async (context) => {
    const { run } = await merged(context);
    await blockNoteWrites(context);
    const result = await run();
    assert.deepEqual(result.report, { result: "sent", noted: false });
    assert.deepEqual(result.temporary_chat, { result: "skipped" });
    assert.equal(result.result, "done");
    assert.equal((await context.state()).chats.length, 2);
  });
});

test("close runs made at the same time report once", async () => {
  await lab(async (context) => {
    const { run, before } = await merged(context);
    const results = await Promise.all(Array.from({ length: 3 }, () => run({ lock: { pollMs: 10 } })));
    const calls = (await context.calls()).slice(before);
    assert.deepEqual(calls.map((call) => call.args.includes("resume")), [true]);
    assert.deepEqual(results.map((result) => result.result), ["done", "done", "done"]);
    assert.deepEqual(
      results.map((result) => `${result.report.result} ${result.temporary_chat.result}`).sort(),
      ["already_sent skipped", "already_sent skipped", "sent skipped"],
    );
    assert.equal((await context.state()).chats.length, 2);
  });
});

test("close waits for the PR lock", async () => {
  await lab(async (context) => {
    const { run, before } = await merged(context);
    const held = await withPullRequestLock(
      REPOSITORY,
      7,
      async () => {
        const result = await run({ lock: { waitMs: 0 } });
        assert.deepEqual([result.result, result.report.reason, result.temporary_chat.result], ["partial", "chat_busy", "skipped"]);
      },
      { home: context.home },
    );
    assert.equal(held.busy, false);
    assert.equal((await context.calls()).length, before);
    assert.equal(await noted(context, 7), null);
    // Once the lock is free, close can send the report.
    assert.equal((await run()).result, "done");
  });
});

test("rejects answers without a chat ID for both new reviews and resumed project chats", async () => {
  await lab(async (context) => {
    const { run } = await merged(context);
    await context.behave({ exec: "no_event" });

    const review = await ask(context, 7);
    assert.deepEqual([review.result, review.mode, review.reason, review.last_message], ["failed", "new", "no_chat_id", undefined]);

    const project = await askProjectChat({ repository: REPOSITORY, request: "merged", search: "disabled", home: context.home, tmpRoot: context.tmpRoot, source: context.source });
    assert.deepEqual([project.result, project.reason, project.last_message], ["failed", "no_chat_id", undefined]);

    // Confirming the old id clears the unsettled note, not the change to
    // its history. No report is sent to the unverified conversation.
    await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home });
    const starts = await context.calls();
    assert.equal((await run()).report.reason, "chat_history_unverified");
    assert.deepEqual(await context.calls(), starts);

    // A report with no chat id also does not count as sent.
    await removeProjectChat(REPOSITORY, { home: context.home, revision: await revision(context) });
    await register(context, "77777777-aaaa-4bbb-8ccc-dddddddddddd");
    const closed = await run();
    assert.deepEqual([closed.result, closed.report.result, closed.report.reason], ["partial", "failed", "no_chat_id"]);
    assert.equal(closed.report.delivery_unknown, true);
    assert.equal((await noted(context, 7)).reported_at, undefined);
    await context.behave({});
    assert.equal((await run()).report.reason, "delivery_unknown");
    await removeProjectChat(REPOSITORY, { home: context.home, revision: await revision(context) });
    assert.equal((await askProject(context, { create: true })).registered, true);
    const beforeRetry = await context.calls();
    assert.equal((await run()).report.reason, "delivery_unknown");
    assert.deepEqual(await context.calls(), beforeRetry);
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
    assert.deepEqual([review.result, review.mode, review.reason, review.last_message], ["failed", "new", "codex_timed_out", undefined]);
    assert.equal(review.detail, "stopped for taking too long");

    const project = await askProjectChat({ repository: REPOSITORY, request: "merged", search: "disabled", home: context.home, tmpRoot: context.tmpRoot, source: context.source, run: inPlaceOfRun(stopped(PROJECT_CHAT)) });
    assert.deepEqual([project.result, project.reason, project.last_message], ["failed", "codex_timed_out", undefined]);

    // A timed-out report is not recorded as sent.
    await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home: context.home });
    const closed = await run({ run: inPlaceOfRun(stopped(PROJECT_CHAT)) });
    assert.deepEqual([closed.result, closed.report.reason, closed.temporary_chat.result], ["partial", "codex_timed_out", "skipped"]);
    assert.equal(closed.report.delivery_unknown, true);
    assert.equal((await noted(context, 7)).reported_at, undefined);
  });
});

test("a report that reached a chat cannot be sent again when its answer or events were lost", async () => {
  for (const [exec, reason] of [["no_answer", "no_answer"], ["no_event", "no_chat_id"], ["no_end", "no_turn_end"], ["fail_after_start", "codex_failed"]]) {
    await lab(async (context) => {
      const { run, projectRecord } = await merged(context);
      await context.behave({ exec });
      const first = await run();
      assert.equal(first.report.reason, reason);
      assert.ok((await readFile(projectRecord, "utf8")).includes("merged 7"));
      await context.behave({});
      await removeProjectChat(REPOSITORY, { home: context.home, revision: await revision(context) });
      assert.equal((await askProject(context, { create: true })).registered, true);
      const beforeRetry = await context.calls();
      const again = await run();
      assert.equal(again.report.reason, "delivery_unknown", exec);
      assert.deepEqual(await context.calls(), beforeRetry);
      assert.equal(first.report.delivery_unknown, true);
      assert.equal((await noted(context, 7)).reported_at, undefined);
    });
  }
});

test("a failed spawn leaves the same project chat available for both a check and a report", async () => {
  await lab(async (context) => {
    const { run, before } = await merged(context);
    const missing = { run: inPlaceOfRun((_, args, options) => runProcess(join(context.directory, "missing.exe"), args, options)) };
    const check = await askProject(context, missing);
    assert.equal(check.reason, "codex_not_started");
    assert.equal(await whyNotToAsk(PROJECT_CHAT, { home: context.home }), null);
    const { report } = await run(missing);
    assert.deepEqual([report.reason, report.delivery_unknown], ["codex_not_started", undefined]);
    assert.equal(await noted(context, 7), null);
    assert.equal((await context.calls()).length, before);
    assert.equal((await askProject(context)).result, "ok");
    assert.equal((await run()).report.result, "sent");
  });
});

test("a timeout waiting for the notes lock leaves the report unsent and retryable", async () => {
  await lab(async (context) => {
    const { run, before } = await merged(context);
    const release = await hold(context.home, "notes");
    try {
      const { report } = await run();
      assert.deepEqual([report.reason, report.delivery_unknown], ["chat_not_noted", undefined]);
    } finally {
      await release();
    }
    assert.equal(await whyNotToAsk(PROJECT_CHAT, { home: context.home }), null);
    assert.equal(await noted(context, 7), null);
    assert.equal((await context.calls()).length, before);
    assert.equal((await run()).report.result, "sent");
  });
});

test("the notes lock covers the pending note, final check and dispatch, and is free during the answer", async () => {
  await lab(async ({ home }) => {
    const check = async () => {
      assert.equal(await whyNotToAsk(PROJECT_CHAT, { home }), "chat_unsettled");
      const unexpected = await hold(home, "notes");
      if (unexpected) await unexpected();
      assert.equal(unexpected, null);
      return true;
    };
    const options = { resumeId: PROJECT_CHAT };
    const refused = await startWhileRegistered(home, async () => { await check(); return false; }, assert.fail, options);
    assert.equal(refused, null);
    assert.equal(await whyNotToAsk(PROJECT_CHAT, { home }), null);
    const failed = async () => { throw new Error("check failed"); };
    await assert.rejects(startWhileRegistered(home, failed, assert.fail, options), /check failed/);
    assert.equal(await whyNotToAsk(PROJECT_CHAT, { home }), null);
    let answer;
    const { pending } = await startWhileRegistered(home, check, () => new Promise((resolve) => { answer = resolve; }), options);
    const release = await hold(home, "notes");
    assert.ok(release);
    await release();
    answer();
    await pending;
  });
});

test("an error without proof that spawn failed holds a report even with no output", async () => {
  await lab(async (context) => {
    const { run, before } = await merged(context);
    const { report } = await run({ run: inPlaceOfRun(async (...args) => {
      const result = await runProcess(...args);
      return { ...result, code: null, signal: null, stdout: "", stderr: "process error" };
    }) });
    assert.deepEqual([report.reason, report.delivery_unknown], ["codex_failed", true]);
    assert.equal((await run()).report.reason, "delivery_unknown");
    assert.equal((await context.calls()).length, before + 1);
  });
});

test("close distinguishes cancellation before launch from a silent interruption after dispatch", async () => {
  await lab(async (context) => {
    const { run, before } = await merged(context);
    const early = await run({ run: inPlaceOfRun((command, args, options) =>
      runProcess(command, args, { ...options, stopper: { cancelled: true } })) });
    assert.deepEqual([early.report.reason, early.report.delivery_unknown], ["cancelled", undefined]);
    assert.equal(await noted(context, 7), null);
    assert.equal((await context.calls()).length, before);
    const late = await run({ run: inPlaceOfRun(async (...args) => {
      const result = await runProcess(...args);
      return { ...result, code: null, signal: "SIGKILL", stdout: "", cancelled: true };
    }) });
    assert.deepEqual([late.report.reason, late.report.delivery_unknown], ["cancelled", true]);
    assert.equal((await run()).report.reason, "delivery_unknown");
    assert.equal((await context.calls()).length, before + 1);
  });
});

test("a refusal to resume permits retry only when the original history is unchanged", async () => {
  await lab(async (context) => {
    const { run } = await merged(context);
    await context.behave({ exec: "active_writer" });
    const early = await run();
    assert.deepEqual([early.report.reason, early.report.delivery_unknown], ["chat_in_use", undefined]);
    await context.behave({});
    const late = await run({ run: inPlaceOfRun(async (...args) => {
      const result = await runProcess(...args);
      return { ...result, code: 1, stdout: "", stderr: "Error: thread already has an active writer" };
    }) });
    assert.deepEqual([late.report.reason, late.report.delivery_unknown], ["chat_in_use", true]);
    assert.equal((await run()).report.reason, "delivery_unknown");
  });
});

test("close retries a refusal before sending, but holds an uncertain delivery even after registration changes", async () => {
  await lab(async (context) => {
    const { run, before, projectRecord } = await merged(context);
    const history = await readFile(projectRecord, "utf8");
    await writeFile(projectRecord, history + "{}\n");
    const refused = await run();
    assert.deepEqual([refused.report.reason, refused.report.delivery_unknown], ["chat_history_unverified", undefined]);
    assert.equal(await noted(context, 7), null);
    assert.equal((await context.calls()).length, before);

    // The original history is available again. This time the report reaches
    // Codex, but the registration is removed before the helper can verify it.
    await writeFile(projectRecord, history);
    const sent = await run({ run: inPlaceOfRun(async (...args) => {
      const result = await runProcess(...args);
      await removeProjectChat(REPOSITORY, { home: context.home, revision: await revision(context) });
      return result;
    }) });
    await register(context, "77777777-aaaa-4bbb-8ccc-dddddddddddd");
    const retry = await run();
    assert.equal((await context.calls()).length, before + 1);
    assert.deepEqual([sent.result, sent.report.reason, sent.report.delivery_unknown], ["partial", "chat_history_unverified", true]);
    assert.deepEqual([retry.result, retry.report.reason, retry.report.delivery_unknown], ["partial", "delivery_unknown", true]);
    const note = await noted(context, 7);
    assert.ok(note.report_delivery_unknown_at);
    assert.equal(note.reported_at, undefined);
    assert.ok(!JSON.stringify([note, sent, retry]).match(UUID));
  });
});

test("close reports whether it could hold a retry after the history write failed", async () => {
  for (const writable of [true, false]) {
    await lab(async (context) => {
      const { run, before } = await merged(context);
      if (!writable) await blockNoteWrites(context);
      const sent = await run({ run: inPlaceOfRun(async (...args) => {
        const result = await runProcess(...args);
        // Make the synthetic chat's digest impossible to update.
        const directory = join(context.home, "logs", "project-history");
        const [file] = await readdir(directory);
        await rm(join(directory, file));
        await mkdir(join(directory, file));
        return result;
      }) });
      assert.deepEqual([sent.result, sent.report.reason, sent.report.delivery_unknown], ["partial", "chat_history_unverified", true]);
      if (writable) {
        assert.equal(sent.report.hold_failed, undefined);
        assert.equal((await run()).report.reason, "delivery_unknown");
      } else {
        assert.equal(sent.report.hold_failed, true);
        assert.equal(await noted(context, 7), null);
      }
      assert.equal((await context.calls()).length, before + 1);
    });
  }
});
