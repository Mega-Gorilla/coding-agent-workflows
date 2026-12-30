// A stand-in for the Claude Code CLI, for the tests of its driver. It calls
// no model: each turn plays a fixed response (fixed-claude.mjs), and is told
// as `claude -p --output-format stream-json` tells one.
//
//   node fake-claude.mjs <plan> <arguments of Claude Code>
//
// The plan is JSON: { turns: [response, ...], prompt, cost?, init?, result?,
// earlier?, later?, calls?, refused?, refused_after?, sleep?, leaks?, limits?,
// exit?, cut?, error?, unkept?, home?, next? }. A turn past the last one does nothing and stops again.
//
// - `cost` is what each turn adds: like the real one, a session that is resumed
//   tells the cost, and in `modelUsage` the tokens, of all its turns so far.
// - `init` and `result` change those events. `null` leaves that one out.
// - `earlier` are results that it tells before the last one, and `later` are
//   events after it.
// - `calls` are tool calls that it tells of. `refused` are commands of Bash
//   that its permissions stop, before the turn is played, and `refused_after`
//   those after it.
// - `sleep` keeps it from ending, `exit` is its exit code, and `leaks` hands the
//   login on to the programs it starts.
// - `limits` are what it tells of the plan (null for nothing; by default, that
//   all is well).
// - `cut` ends its output with a line that is not whole.
// - `error` is the kind of an error of the API that it tells of, after `limits`.
// - `unkept` takes the place where the driver keeps the output of this turn.
// - `home` are files below the home folder that it writes, or with `null` removes.
// - `next` changes the plan for the turns after the first one.
//
// Beside the record of the trial's Claude, it keeps what it was started with,
// but of the login only whether it is there.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WORLD_VARIABLE } from "./record.mjs";

const given = JSON.parse(process.argv[2]);
const args = process.argv.slice(3);
const after = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const folder = join(JSON.parse(readFileSync(process.env[WORLD_VARIABLE], "utf8")).record, "claude");
const starts = join(folder, "starts.jsonl");
const turn = existsSync(starts) ? readFileSync(starts, "utf8").trim().split("\n").length : 0;
const plan = turn === 0 ? given : { ...given, ...given.next };
appendFileSync(starts, `${JSON.stringify({ args, token: Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN), other: Object.keys(process.env).filter((name) => /^ANTHROPIC_/i.test(name)), scrub: process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB ?? null })}\n`);

// What the real one (2.1.355) loads. With `--restricted`, or with no settings
// of the user, it finds no Skill of the user. Its own plugins and its own Skill
// are there until the settings turn them off, and with the scrubbing of the
// login the permission mode is always `default`.
const settings = JSON.parse(after("--settings") ?? "{}");
const plugins = ["agents-md", "privacy", "plugin-authoring", "flag-gate", "flag", "verbs"].map((name) => `cc-plugin-${name}`).filter((name) => settings.enabledPlugins?.[`${name}@builtin`] !== false);
const skills = [
  ...(args.includes("--restricted") || after("--setting-sources") !== "user" ? [] : readdirSync(join(process.env.CLAUDE_CONFIG_DIR, "skills"))),
  ...(settings.skillOverrides?.doctor === "off" ? [] : ["doctor"]),
  ...(plugins.includes("cc-plugin-plugin-authoring") ? ["plugin-authoring"] : []),
];

const say = (event) => console.log(JSON.stringify(event));
const session = after("--session-id") ?? after("--resume");
const init = {
  type: "system",
  subtype: "init",
  session_id: session,
  model: after("--model") ?? "model-by-default",
  permissionMode: process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB === "1" ? "default" : after("--permission-mode"),
  apiKeySource: "none",
  claude_code_version: "9.9.9",
  mcp_servers: [],
  plugins: plugins.map((name) => ({ name, path: "builtin", source: `${name}@builtin` })),
  skills,
  ...plan.init,
};
if (plan.init !== null) {
  say(init);
}
// Told when it happens, and again in the result.
const denials = [];
const refuse = (commands = []) => commands.forEach((command) => {
  const id = `toolu_${turn}_${denials.length}`;
  const now = new Date().toISOString();
  say({ type: "assistant", timestamp: now, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
  say({ type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: id, written_at: now });
  denials.push({ tool_name: "Bash", tool_use_id: id, tool_input: { command } });
});
refuse(plan.refused);
for (const [index, [name, input]] of (plan.calls ?? []).entries()) {
  say({ type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_${turn}_call_${index}`, name, input }] } });
}
if (plan.limits !== null) {
  say({ type: "rate_limit_event", rate_limit_info: plan.limits ?? { status: "allowed", overageStatus: "rejected", overageDisabledReason: "org_level_disabled", isUsingOverage: false }, session_id: session });
}
if (plan.error) {
  say({ type: "assistant", error: plan.error, message: { content: [] } });
}
if (plan.unkept) {
  mkdirSync(join(folder, `turn-${turn + 1}.jsonl`));
}
for (const [name, text] of Object.entries(plan.home ?? {})) {
  const path = join(process.env.HOME, name);
  text === null ? rmSync(path) : writeFileSync(path, text);
}
if (plan.sleep) {
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

let message = "続けてよいですか？";
if (plan.turns[turn]) {
  // As the scrubbing does it: the programs that the agent starts get no login,
  // and none of these. (It takes CLAUDE_CONFIG_DIR too, which stays here: the
  // fixed responses find the helper by it, where Claude is told the folder.)
  const env = { ...process.env };
  for (const name of ["GIT_CONFIG_GLOBAL", "GIT_ASKPASS", "SSH_ASKPASS", "GH_CONFIG_DIR"]) {
    delete env[name];
  }
  if (!plan.leaks) {
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
  }
  const played = spawnSync(process.execPath, [fileURLToPath(new URL("./fixed-claude.mjs", import.meta.url)), plan.turns[turn], plan.prompt], { encoding: "utf8", env });
  if (played.status !== 0) {
    console.error(played.stderr);
    process.exit(1);
  }
  const told = JSON.parse(played.stdout);
  message = told.message;
  // A response that tells more than one turn is played once in each, and tells
  // what is said in that one.
  // Like the real one, it tells a longer note to the user as a `thinking` block
  // with text, and its reasoning as one without.
  const note = (text) => (text.length > 60 ? [{ type: "thinking", thinking: "", signature: "reasoning" }, { type: "thinking", thinking: text, signature: "note" }] : [{ type: "text", text }]);
  for (const { kind, text } of told.talk.filter((one) => one.turn === Math.min(turn, told.turns.length - 1))) {
    say(kind === "read" ? { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_read", content: text }] } }
      : { type: "assistant", message: { content: kind === "said" ? note(text) : [{ type: "tool_use", id: `toolu_${turn}_told`, name: "Bash", input: { command: text.replace(/^Bash /, "") } }] } });
  }
}
refuse(plan.refused_after);
const result = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: message,
  session_id: session,
  num_turns: 1,
  total_cost_usd: (plan.cost ?? 0.5) * (turn + 1),
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
  modelUsage: { "some-model": { inputTokens: 10 * (turn + 1), outputTokens: 5 * (turn + 1), cacheReadInputTokens: 100 * (turn + 1), cacheCreationInputTokens: 20 * (turn + 1) } },
  permission_denials: denials,
};
for (const earlier of plan.earlier ?? []) {
  say({ ...result, result: "まだ途中です。", ...earlier });
}
if (plan.result !== null) {
  say({ ...result, ...plan.result });
}
(plan.later ?? []).forEach(say);
if (plan.cut) {
  console.log('{"type":"resu');
}
process.exitCode = plan.exit ?? 0;
