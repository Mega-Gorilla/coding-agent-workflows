// A stand-in for the Codex CLI, used by the tests through
// CODING_AGENT_BRIDGE_CODEX. It keeps its chats in files beside itself, so
// each test copies it into its own scratch folder. It never calls a model.
//
//   state.json     { chats: [ids], behavior: { exec?, delete?, read?, tamper? }, answers: n, answer? }
//   calls.jsonl    one line per start: arguments, variable names, input, cwd
//
// When the folder next to the working folder holds diff files (as in a
// review run), it "reads" them: it prints one command event per file, as
// `behavior.read` says. `answer` replaces the last message it writes.

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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
appendFileSync(here("calls.jsonl"), `${JSON.stringify({ args, env: Object.keys(process.env), git_config: process.env.GIT_CONFIG_GLOBAL ?? null, input, cwd: process.cwd() })}\n`);

// One command event per diff file, with the output a shell would print.
function readDiff(how) {
  const directory = join(dirname(process.cwd()), "input", "diff");
  if (!existsSync(directory) || how === "none") {
    return;
  }
  const wanted = how === "full" || how === "since" ? how : null;
  readdirSync(directory).sort().forEach((file, index) => {
    if (wanted !== null && !file.startsWith(wanted)) {
      return;
    }
    let lines = readFileSync(join(directory, file), "utf8").trimEnd().split("\n");
    if (how === "head") {
      // Only the top of the file, as `Select-Object -First 3` would give.
      lines = lines.slice(0, 3);
    } else if (how === "cut") {
      // The middle left out, as a tool does with long output.
      lines = [...lines.slice(0, 2), "[... 40 tokens truncated ...]", ...lines.slice(-1)];
    } else if (how === "numbered") {
      lines = lines.map((line, at) => `${at + 1}: ${line}`);
    }
    const ended = how === "failed" ? { exit_code: 1, status: "failed" } : { exit_code: 0, status: "completed" };
    const item = { id: `item_${index + 1}`, type: "command_execution", command: `Get-Content -LiteralPath ${file}`, aggregated_output: `${lines.join("\r\n")}\r\n`, ...ended };
    console.log(JSON.stringify({ type: "item.completed", item }));
  });
  if (state.behavior.tamper) {
    const first = readdirSync(directory).sort()[0];
    writeFileSync(join(directory, first), "changed by the reviewer\n");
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
  readDiff(state.behavior.read ?? "all");
  console.log(JSON.stringify({ type: "turn.completed" }));
  if (behavior !== "no_answer") {
    writeFileSync(args[args.indexOf("-o") + 1], state.answer ?? `answer ${state.answers}`);
  }
  process.exit(0);
}

fail(`unexpected arguments: ${args.join(" ")}`);
