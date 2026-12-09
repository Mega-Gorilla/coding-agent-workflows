// A stand-in for the Codex CLI, used by the tests through
// CODING_AGENT_BRIDGE_CODEX. It keeps its chats in files beside itself, so
// each test copies it into its own scratch folder. It never calls a model.
//
//   state.json     { chats: [ids], behavior: { exec?, delete? }, answers: n }
//   calls.jsonl    one line per start: arguments, variable names, input, cwd

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const here = (name) => new URL(`./${name}`, import.meta.url);
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli 9.9.9");
  process.exit(0);
}
const state = existsSync(here("state.json")) ? JSON.parse(readFileSync(here("state.json"), "utf8")) : {};
state.chats ??= [];
state.behavior ??= {};
state.answers ??= 0;
const save = () => writeFileSync(here("state.json"), JSON.stringify(state));
const input = readFileSync(0, "utf8");
appendFileSync(here("calls.jsonl"), `${JSON.stringify({ args, env: Object.keys(process.env), input, cwd: process.cwd() })}\n`);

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
  if (behavior === "other_chat") {
    id = randomUUID();
  }
  if (!state.chats.includes(id)) {
    state.chats.push(id);
  }
  state.answers += 1;
  save();
  if (behavior !== "no_event") {
    console.log(JSON.stringify({ type: "thread.started", thread_id: id }));
  }
  if (behavior === "fail_after_start") {
    fail("Error: synthetic failure after the chat started");
  }
  console.log(JSON.stringify({ type: "turn.completed" }));
  if (behavior !== "no_answer") {
    writeFileSync(args[args.indexOf("-o") + 1], `answer ${state.answers}`);
  }
  process.exit(0);
}

fail(`unexpected arguments: ${args.join(" ")}`);
