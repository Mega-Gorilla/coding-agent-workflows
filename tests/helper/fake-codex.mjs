// A stand-in for the Codex CLI, used by the tests through
// CODING_AGENT_BRIDGE_CODEX. It keeps its chats in files beside itself, so
// each test copies it into its own scratch folder. It never calls a model.
//
//   state.json     { chats: [ids], archived: [ids], behavior: { exec?, delete?, read?, issue?, shown?, tamper?, model?, moved?, outside?, on?, servers?, mute? }, answers: n, answer? }
//   calls.jsonl    one line per start: arguments, variable names, input, cwd
//   asked.jsonl    one line per question without a model: arguments, cwd
//   hanging.jsonl  one line per program of a run that does not end (`exec: "hang"`)
//
// When the folder next to the working folder holds diff files (as in a
// review run), it "reads" them: it prints one command event per file, as
// `behavior.read` says. It does the same with the files about a changed
// Issue, unless `behavior.issue` is "none". `answer` replaces the last message it writes; in it,
// `{diff_range}` stands for the range of the diff the request asks it to
// read, `{pr_range}` for the whole diff of the pull request, `{issue_change}`
// for the line on a changed Issue that it is told to copy, `{chat_id}` for
// the id of the chat, and `{CHAT_ID}` for the same in capitals.
//
// Like Codex, it keeps a record of each chat under CODEX_HOME, with what the
// model was given as the output of each command. `behavior.shown` says how
// that differs from what the command printed: `all` (the same), `cut` (the
// middle left out), `plain` (stored as plain text), `none` (nothing is kept) or
// `garbage` (a record that cannot be read). `together` is one output with all
// files, as when one call prints them in turn, and `together_cut` is the same
// with the first file left incomplete. `split` divides each output into two
// items inside a line, and `apart` divides each into two outputs. The record
// is written only into a folder the tests marked as theirs, never into a real
// Codex folder.
//
// The record also names the model of each turn: the one it was started with,
// or `behavior.model`. `behavior.moved` is a model it says, in an event, that
// the run was moved to. `exec: "refused"` is a model it cannot use.
// `behavior.outside` is the event of a tool outside its limits that it uses.
// `exec: "no_end"` leaves an answer but not the end of its turn.
//
// Asked about its settings, it names the features in `behavior.on` as on
// although it is told to turn them off, and the MCP servers in
// `behavior.servers` as set for the whole computer. With `behavior.mute` it
// does not tell its settings. Asked about a chat, it has those in `chats`,
// of which those in `archived` are put away. `behavior.thread` replaces that
// answer: { result } or { error }, or { exit } for a code it ends with.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (name) => new URL(`./${name}`, import.meta.url);
const args = process.argv.slice(2);
if (args[0] === "--sleep") {
  // The command of a run that does not end (see `hang` below).
  appendFileSync(here("hanging.jsonl"), `${JSON.stringify({ role: "command", pid: process.pid })}\n`);
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
if (args[0] === "--version") {
  console.log("codex-cli 9.9.9");
  process.exit(0);
}
const state = existsSync(here("state.json")) ? JSON.parse(readFileSync(here("state.json"), "utf8")) : {};
state.chats ??= [];
state.behavior ??= {};
state.answers ??= 0;
const save = () => writeFileSync(here("state.json"), JSON.stringify(state));
if (args[0] === "features" || args[0] === "app-server") {
  appendFileSync(here("asked.jsonl"), `${JSON.stringify({ args, cwd: process.cwd() })}\n`);
}
if (args[0] === "features") {
  for (const name of ["apps", "hooks", "plugins"]) {
    const off = args.some((value, index) => value === name && args[index - 1] === "--disable");
    console.log(`${name}   stable   ${!off || (state.behavior.on ?? []).includes(name)}`);
  }
  process.exit(0);
}
if (args[0] === "app-server") {
  if (state.behavior.mute) {
    process.exit(3);
  }
  // Like Codex, it goes on until its input ends.
  process.stdin.on("end", () => process.exit(0));
  let text = "";
  for await (const chunk of process.stdin) {
    text += chunk;
    const question = text.split("\n").find((line) => /"(?:config|thread)\/read"/.test(line) && line.endsWith("}"));
    if (question?.includes('"thread/read"')) {
      text = "";
      const { id, params } = JSON.parse(question);
      const path = join(process.env.CODEX_HOME, (state.archived ?? []).includes(params.threadId) ? "archived_sessions" : "sessions", `rollout-${params.threadId}.jsonl`);
      const known = state.chats.includes(params.threadId) ? { result: { thread: { id: params.threadId, path } } } : { error: { code: -32600, message: `thread not loaded: ${params.threadId}` } };
      if (state.behavior.thread?.exit) {
        process.exit(state.behavior.thread.exit);
      }
      console.log(JSON.stringify({ id, ...(state.behavior.thread ?? known) }));
    } else if (question) {
      text = "";
      const set = Object.fromEntries((state.behavior.servers ?? []).map((name) => [name, {}]));
      const layers = [{ name: { type: "user", file: "x" }, version: "1", config: { mcp_servers: { own: {} } } }, { name: { type: "system", file: "y" }, version: "1", config: { mcp_servers: set } }];
      console.log(JSON.stringify({ id: JSON.parse(question).id, result: { config: {}, origins: {}, layers } }));
    }
  }
}
const input = readFileSync(0, "utf8");
appendFileSync(here("calls.jsonl"), `${JSON.stringify({ args, env: Object.keys(process.env), git_config: process.env.GIT_CONFIG_GLOBAL ?? null, input, cwd: process.cwd() })}\n`);

// The file with the record of the chat, or null when none is kept.
function recordFile(id) {
  const home = process.env.CODEX_HOME;
  const how = state.behavior.shown ?? "all";
  if (!home || !existsSync(join(home, "synthetic-codex-home")) || how === "none") {
    return null;
  }
  const directory = join(home, "sessions", "2026", "01", "01");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  if (how === "garbage") {
    writeFileSync(file, "this is not a record\n");
    return null;
  }
  if (!existsSync(file)) {
    writeFileSync(file, `${JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", type: "session_meta", payload: { id } })}\n`);
  }
  return file;
}

// The value of a `-c name="value"` option, or null.
function option(name) {
  const found = args.find((value) => value.startsWith(`${name}=`));
  return found === undefined ? null : JSON.parse(found.slice(name.length + 1));
}

// Adds to the record of the chat which model takes the turn.
function keepModel(id) {
  const file = recordFile(id);
  if (file !== null) {
    const effort = option("model_reasoning_effort");
    const payload = { turn_id: randomUUID(), model: state.behavior.model ?? option("model") ?? "model-by-default", ...(effort === null ? {} : { effort }), summary: "none" };
    appendFileSync(file, `${JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", type: "turn_context", payload })}\n`);
  }
}

// Codex keeps the top and the end of a long output and drops the middle.
function withoutMiddle(output) {
  const lines = output.trimEnd().split("\r\n");
  return `${[...lines.slice(0, 2), "…40 tokens truncated…", ...lines.slice(-1)].join("\r\n")}\r\n`;
}

const isImageRecord = (line) => /^\[bridge-diff \S+ image \d+\/\d+, (?:content not shown|shown as text only)\] /.test(line);

// What the model was given for the commands that printed `printed`: the items
// of text of each tool output.
function given(how, printed) {
  // The place right after the first line, and a place inside the second one.
  const second = (output) => output.indexOf("\r\n") + 2;
  const inside = (output) => second(output) + 4;
  switch (how) {
    case "cut":
      return printed.map((output) => [withoutMiddle(output)]);
    case "trim":
      return printed.map((output) => [output.replace(/[ \t]+\r\n/g, "\r\n")]);
    case "omit_cr":
      return printed.map((output) => [output.replaceAll("␍r", "")]);
    case "omit_images":
      return printed.map((output) => [output.split("\r\n").filter((line) => !isImageRecord(line)).join("\r\n")]);
    case "together":
    case "together_cut":
      // Each file is followed by the outcome of its command, which does not
      // end with a line break.
      return [printed.flatMap((output, at) => [how === "together_cut" && at === 0 ? withoutMiddle(output) : output, '{"exit_code":0}'])];
    case "split":
      return printed.map((output) => [output.slice(0, inside(output)), output.slice(inside(output))]);
    case "apart":
      return printed.flatMap((output) => [[output.slice(0, second(output))], [output.slice(second(output))]]);
    default:
      return printed.map((output) => [output]);
  }
}

// Adds one tool output to the record of the chat.
function keepRecord(id, texts) {
  const file = recordFile(id);
  if (file === null) {
    return;
  }
  const how = state.behavior.shown ?? "all";
  const items = ["Script completed\nWall time 0.1 seconds\nOutput:\n", ...texts].map((text) => ({ type: "input_text", text }));
  const entry = (payload) => `${JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", type: "response_item", payload })}\n`;
  const call = `call_${randomUUID()}`;
  appendFileSync(file, entry({ type: "custom_tool_call", status: "completed", call_id: call, name: "exec", input: "const r = await tools.exec_command({cmd:\"…\"}); text(r.output);\n" }));
  appendFileSync(file, entry({ type: "custom_tool_call_output", call_id: call, output: how === "plain" ? `Script completed\nOutput:\n${texts.join("")}` : JSON.stringify(items) }));
}

// One command event per file to read, with the output a shell would print.
function readFiles(how, id) {
  // The project chat works in a folder of its own, so the place comes from
  // the note of the helper.
  const place = /^- レビュー用チェックアウト（[0-9a-f]{40} の内容）: (.+)[\\/]checkout$/m.exec(input)?.[1] ?? join(dirname(process.cwd()), "input");
  const folders = ["diff", ...(state.behavior.issue === "none" ? [] : ["issue"])].map((name) => join(place, name)).filter((directory) => existsSync(directory));
  const paths = folders.flatMap((directory) => readdirSync(directory).sort().map((file) => join(directory, file)));
  if (paths.length === 0 || how === "none") {
    return;
  }
  const wanted = how === "full" || how === "since" ? how : null;
  const printed = [];
  paths.forEach((path, index) => {
    const file = basename(path);
    if (wanted !== null && !file.startsWith(wanted)) {
      return;
    }
    let lines = readFileSync(path, "utf8").trimEnd().split("\n");
    if (how === "head") {
      // Only the top of the file, as `Select-Object -First 3` would give.
      lines = lines.slice(0, 3);
    } else if (how === "cut") {
      // The middle left out, as a tool does with long output.
      lines = [...lines.slice(0, 2), "[... 40 tokens truncated ...]", ...lines.slice(-1)];
    } else if (how === "trim") {
      lines = lines.map((line) => line.trimEnd());
    } else if (how === "omit_cr") {
      lines = lines.map((line) => line.replaceAll("␍r", ""));
    } else if (how === "omit_images") {
      lines = lines.filter((line) => !isImageRecord(line));
    } else if (how === "numbered") {
      lines = lines.map((line, at) => `${at + 1}: ${line}`);
    }
    const ended = how === "failed" ? { exit_code: 1, status: "failed" } : { exit_code: 0, status: "completed" };
    const item = { id: `item_${index + 1}`, type: "command_execution", command: `Get-Content -LiteralPath ${file}`, aggregated_output: `${lines.join("\r\n")}\r\n`, ...ended };
    console.log(JSON.stringify({ type: "item.completed", item }));
    printed.push(item.aggregated_output);
  });
  for (const texts of given(state.behavior.shown ?? "all", printed)) {
    keepRecord(id, texts);
  }
  if (state.behavior.tamper) {
    writeFileSync(paths.at(state.behavior.tamper === "last" ? -1 : 0), "changed by the reviewer\n");
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (args[0] === "delete") {
  if (state.behavior.delete === "fail" || !state.chats.includes(args[1]) || args[2] !== "--force") {
    fail("Error: failed to delete session");
  }
  state.chats = state.chats.filter((id) => id !== args[1]);
  save();
  process.exit(0);
}

if (args[0] === "exec") {
  const behavior = state.behavior.exec ?? "ok";
  const resumeAt = args.indexOf("resume");
  let id = resumeAt === -1 ? randomUUID() : args[resumeAt + 1];
  if (behavior === "active_writer") {
    fail("Error: thread already has an active writer");
  }
  if (behavior === "fail") {
    fail(`Error: synthetic failure for ${id}`);
  }
  if (resumeAt !== -1 && !state.chats.includes(id)) {
    // The wording of codex-cli 0.160.0 for a chat that does not exist.
    fail(`Error: thread/resume: thread/resume failed: no rollout found for thread id ${id} (code -32600)`);
  }
  if (resumeAt !== -1 && (state.archived ?? []).includes(id)) {
    // The wording of codex-cli 0.175.0 for a chat that is archived.
    fail(`Error: thread/resume: thread/resume failed: session ${id} is archived. Run \`codex unarchive ${id}\` to unarchive it first. (code -32600)`);
  }
  if (behavior === "other_chat") {
    id = randomUUID();
  }
  if (!state.chats.includes(id)) {
    state.chats.push(id);
  }
  state.answers += 1;
  save();
  // The record is there as soon as the chat is.
  recordFile(id);
  if (behavior !== "no_event") {
    console.log(JSON.stringify({ type: "thread.started", thread_id: id }));
  }
  if (state.behavior.outside) {
    console.log(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "mcp_tool_call", status: "completed", ...state.behavior.outside } }));
  }
  if (behavior === "refused") {
    // Told as codex-cli 0.160.0 tells an error of the service: in its events,
    // with a message that is JSON itself. Standard error has only a log line.
    const message = JSON.stringify({ type: "error", status: 400, error: { message: `The synthetic service cannot use '${option("model")}' in ${id}.` } }, null, 2);
    console.log(JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }));
    console.log(JSON.stringify({ type: "error", message }));
    console.log(JSON.stringify({ type: "turn.failed", error: { message } }));
    fail("2026-01-01T00:00:00Z ERROR synthetic log line");
  }
  if (behavior === "fail_after_start") {
    fail("Error: synthetic failure after the chat started");
  }
  if (behavior === "hang") {
    // Like Codex in the middle of a command: a program of another kind sits
    // between this one and the command, so the command does not end by
    // itself when only this program is ended. Its command line names the
    // working folder, as a command that reads the given files does.
    const command = `""${process.execPath}" "${fileURLToPath(import.meta.url)}" --sleep "${process.cwd()}""`;
    const middle = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", command], { stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true });
    appendFileSync(here("hanging.jsonl"), `${JSON.stringify({ role: "codex", pid: process.pid })}\n${JSON.stringify({ role: "middle", pid: middle.pid })}\n`);
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  keepModel(id);
  if (state.behavior.moved) {
    console.log(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "error", message: `model rerouted: ${option("model")} -> ${state.behavior.moved} (HighRiskCyberActivity)` } }));
  }
  readFiles(state.behavior.read ?? "all", id);
  if (behavior !== "no_end") {
    console.log(JSON.stringify({ type: "turn.completed" }));
  }
  if (behavior !== "no_answer") {
    // Copies the range of the diff from the note of the helper, as the
    // template asks a reviewer to.
    const range = /判定の前に読む差分の範囲: ([0-9a-f]{40}\.\.[0-9a-f]{40})/.exec(input)?.[1] ?? "no-range-asked";
    const whole = /PR 全体の差分の範囲（共通祖先から HEAD まで）: ([0-9a-f]{40}\.\.[0-9a-f]{40})/.exec(input)?.[1] ?? "no-range-given";
    const change = /^- Issue の変更: (.*)$/m.exec(input)?.[1] ?? "no-line-given";
    writeFileSync(args[args.indexOf("-o") + 1], (state.answer ?? `answer ${state.answers}`).replaceAll("{diff_range}", range).replaceAll("{pr_range}", whole).replaceAll("{issue_change}", change).replaceAll("{chat_id}", id).replaceAll("{CHAT_ID}", id.toUpperCase()));
  }
  process.exit(0);
}

fail(`unexpected arguments: ${args.join(" ")}`);
