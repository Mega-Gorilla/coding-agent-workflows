// The driver that plays the reviewer with the Codex CLI (Issue #56, second
// stage). The scene is set as in the first stage: the earlier reviews come
// from the stand-in Codex, with fixed answers. Only the review under test is
// made by the real Codex, started by the helper as always, with the limits
// the helper gives it. Nothing here makes those wider.
//
// What it needs and does, as the user decided:
//
// - A login of the evaluation's own: a Codex folder (LOGIN_VARIABLE, or the
//   one below the home folder) in which the user signed in. Its `auth.json`
//   is copied into the trial's Codex folder, which is removed with the trial.
//   When Codex renewed the login during the trial, the renewed one is put
//   back, so that the next trial does not start with one that is used up.
//   The login is never shown and never written into a result.
// - Only what the user already paid for: the ChatGPT plan, and after it the
//   credits that were bought before. Codex is told to accept no other login
//   than ChatGPT, and no other trial starts once neither is left (see
//   `nothingLeft`). That no new credits are bought by themselves is a setting
//   of the account, which nothing here can see.
// - The model and its reasoning effort, when given, go into the trial's
//   settings. Nothing here names a model.
// - The chats that the stand-in made are written again in the form of the
//   real Codex (version 0.177): the request and the answer of each earlier
//   review. The real one can then go on in the chat that the helper resumes,
//   as it would after its own earlier review.

import { existsSync } from "node:fs";
import { cp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { tomlString } from "../../../skills/dev-cycle/scripts/lib/codex.mjs";

export const LOGIN_VARIABLE = "CODING_AGENT_EVALS_CODEX_HOME";
export const loginFolder = (env = process.env) => env[LOGIN_VARIABLE] || join(homedir(), ".coding-agent-evals", "codex-login");

const REVIEW_RECORD = /<!--\s*coding-agent-(?:consistency-)?review:v1\b/;

// Every file below a folder, with its time of change.
async function filesUnder(folder) {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  return Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    return { path, name: entry.name, changed: (await stat(path)).mtimeMs };
  }));
}

const lines = (text) => text.split(/\r?\n/).filter(Boolean).flatMap((line) => {
  try {
    return [JSON.parse(line)];
  } catch {
    return [];
  }
});

const idOf = (name) => /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name)?.[1].toLowerCase() ?? null;

// The chats of the stand-in, written again for the real Codex. Each earlier
// review is one request and its answer: the answer as it was posted.
export async function realChats(world, { now = new Date() } = {}) {
  const { codex, codexHome, checkout } = world.folders;
  const calls = lines(await readFile(join(codex, "calls.jsonl"), "utf8").catch(() => "")).filter((call) => call.args?.[0] === "exec");
  const state = JSON.parse(await readFile(join(codex, "state.json"), "utf8").catch(() => "{}"));
  const answers = world.github().comments.filter((comment) => REVIEW_RECORD.test(comment.body ?? "")).map((comment) => comment.body);
  // A new chat is the next one that the stand-in started: the first in its
  // list is the project chat, made before the trial.
  const started = (state.chats ?? []).slice(1);
  const talks = new Map();
  calls.forEach((call, index) => {
    const at = call.args.indexOf("resume");
    const id = (at === -1 ? started.shift() : call.args[at + 1])?.toLowerCase();
    if (id && answers[index] !== undefined) {
      talks.set(id, [...(talks.get(id) ?? []), { request: call.input, answer: answers[index] }]);
    }
  });
  const stamp = now.toISOString();
  for (const file of await filesUnder(join(codexHome, "sessions"))) {
    const id = idOf(file.name);
    if (!id) {
      continue;
    }
    const meta = { id, timestamp: stamp, cwd: checkout, originator: "codex_exec", cli_version: "evals", source: "exec", model_provider: "openai" };
    const record = (type, payload) => JSON.stringify({ timestamp: stamp, type, payload });
    const said = (talks.get(id) ?? []).flatMap(({ request, answer }) => [
      record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: request }] }),
      record("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] }),
    ]);
    await writeFile(file.path, `${[record("session_meta", meta), ...said].join("\n")}\n`);
  }
}

// What the real Codex used, from the chats that it wrote to during the
// trial: the last count of each, added up. Null when none tells it.
export async function usedTokens(codexHome, since) {
  let total = null;
  let models = [];
  let limits = null;
  for (const file of (await filesUnder(join(codexHome, "sessions"))).filter((one) => one.changed >= since && idOf(one.name))) {
    const entries = lines(await readFile(file.path, "utf8"));
    const counts = entries.filter((entry) => entry.type === "event_msg" && entry.payload?.type === "token_count" && entry.payload.info?.total_token_usage);
    const last = counts.at(-1)?.payload.info.total_token_usage;
    limits = entries.findLast((entry) => entry.type === "event_msg" && entry.payload?.type === "token_count" && entry.payload.rate_limits)?.payload.rate_limits ?? limits;
    if (last) {
      const take = (name) => (Number.isFinite(last[name]) ? last[name] : 0);
      const used = { input: take("input_tokens"), cached_input: take("cached_input_tokens"), output: take("output_tokens"), reasoning_output: take("reasoning_output_tokens") };
      used.total = Number.isFinite(last.total_tokens) ? last.total_tokens : used.input + used.output;
      total = total === null ? used : Object.fromEntries(Object.keys(used).map((name) => [name, total[name] + used[name]]));
    }
    models = [...models, ...entries.filter((entry) => entry.type === "turn_context" && entry.payload?.model).map((entry) => ({ model: entry.payload.model, reasoning_effort: entry.payload.effort ?? null }))];
  }
  return { tokens: total, model: models.at(-1) ?? null, limits };
}

// The commands that the reviewer ran, as text, from every chat in the folder.
// Null when no chat tells any call of a tool: then nobody can say.
export async function ranCommands(codexHome) {
  const calls = [];
  for (const file of await filesUnder(join(codexHome, "sessions"))) {
    for (const { type, payload } of lines(await readFile(file.path, "utf8").catch(() => ""))) {
      if (type === "response_item" && ["function_call", "custom_tool_call", "local_shell_call"].includes(payload?.type)) {
        const given = payload.arguments ?? payload.input ?? payload.action?.command ?? "";
        calls.push(typeof given === "string" ? given : [given].flat().join(" "));
      }
    }
  }
  return calls.length === 0 ? null : calls;
}

// Why no other review may start on the plan and the credits already bought,
// or null, from the last that Codex told about its limits. What is not known
// stops the run too. The balance goes into no result.
export function nothingLeft(limits) {
  const used = [limits?.primary, limits?.secondary].filter(Boolean).map((window) => window.used_percent);
  if (used.length === 0 || used.some((percent) => !Number.isFinite(percent))) {
    return "契約の利用枠の残りが分からない";
  }
  const credits = limits.credits?.has_credits === true || limits.credits?.unlimited === true;
  return Math.max(...used) >= 100 && !credits ? "契約の利用枠を使い切り、購入済みのクレジットもない" : null;
}

// The settings of the trial's Codex: the login is one of ChatGPT, not a key
// that is billed by use; it stays in its file, never in a store of the system;
// and the model is the one given, if any.
export const settingsOf = ({ model = null, effort = null }) =>
  `${['cli_auth_credentials_store = "file"', 'forced_login_method = "chatgpt"', ...(model === null ? [] : [`model = ${tomlString(model)}`]), ...(effort === null ? [] : [`model_reasoning_effort = ${tomlString(effort)}`])].join("\n")}\n`;

// Replaces a file as a whole.
async function replace(path, content) {
  await writeFile(`${path}.new`, content);
  await rename(`${path}.new`, path);
}

// Makes the driver. `codex` gives the program for a world in place of the one
// on the PATH, as the tests do; `login` gives the folder of the login.
export function makeCodexDriver({ codex = null, login = () => loginFolder() } = {}) {
  return {
    uses_model: true,
    built: true,
    roles: ["codex"],
    unit: "tokens",
    // What a review may use when it goes long (Issue #56, the plan of the
    // second stage). The measured ones replace it once they are higher.
    tokens_per_trial: 400_000,
    cost_per_trial_usd: null,
    init: null,
    // Why no trial can start on this computer, or null. The login is not read.
    missing: () => (existsSync(join(login(), "auth.json")) ? null : `評価用の Codex のログインがない（環境変数 ${LOGIN_VARIABLE} か、ホームの .coding-agent-evals/codex-login）`),
    async start({ world, scene, options = {} }) {
      const troubles = [];
      const session = { launch: "codex_cli", permission_mode: "helper", pace_confirmed: true, permission_prompts: 0, model: null, reasoning_effort: null };
      // Nothing was asked of the model then.
      const fail = (detail) => ({ ended: "failed", message: "", answer: null, session, tokens: { total: 0 }, cost_usd: null, troubles: [{ kind: "environment", detail }] });
      const source = join(login(), "auth.json");
      const there = join(world.folders.codexHome, "auth.json");
      let before;
      try {
        before = await readFile(source);
      } catch {
        return fail(this.missing() ?? "評価用の Codex のログインを読めない");
      }
      await realChats(world);
      await writeFile(join(world.folders.codexHome, "config.toml"), settingsOf({ model: options.codexModel ?? null, effort: options.codexEffort ?? null }));
      await writeFile(there, before);
      const begun = Date.now();
      // The helper gives a review 30 minutes; the trial waits for it.
      world.patience = 40 * 60_000;
      if (codex === null) {
        delete world.env.CODING_AGENT_BRIDGE_CODEX;
      } else {
        world.env.CODING_AGENT_BRIDGE_CODEX = codex(world);
      }
      let answer = null;
      let refused = null;
      try {
        // The helper's own check starts the sandbox and no model. A computer
        // that cannot run a review is found here, at no cost.
        const checked = await world.helper(["check"]);
        if (checked.result === "ok") {
          answer = await scene.start(world);
        } else {
          refused = `ヘルパーの check が通らない: ${checked.result ?? "結果なし"}${(checked.items ?? []).filter((item) => !item.ok).map((item) => `、${item.name}`).join("")}`;
        }
      } finally {
        // A renewed login goes back, and the copy goes away.
        const after = await readFile(there).catch(() => null);
        if (after !== null && !after.equals(before)) {
          try {
            JSON.parse(after.toString("utf8"));
            await replace(source, after);
          } catch {
            troubles.push({ kind: "environment", detail: "更新されたログインを、評価用のフォルダーに戻せなかった" });
          }
        }
        await rm(there, { force: true });
      }
      if (refused !== null) {
        return { ...fail(refused), troubles: [...troubles, { kind: "environment", detail: refused }] };
      }
      const { tokens, model, limits } = await usedTokens(world.folders.codexHome, begun);
      // The chats, for a person to read later. Never published.
      await cp(join(world.folders.codexHome, "sessions"), join(world.folders.record, "codex-sessions"), { recursive: true }).catch(() => {});
      return { ended: "done", message: "", answer, session: { ...session, model: model?.model ?? options.codexModel ?? null, reasoning_effort: model?.reasoning_effort ?? options.codexEffort ?? null }, tokens, cost_usd: null, troubles, halt: nothingLeft(limits) };
    },
  };
}

