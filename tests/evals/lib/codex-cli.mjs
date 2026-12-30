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
//   credits that were bought before. A login of another kind than ChatGPT is
//   refused before anything starts (see `otherLogin`), and no other trial
//   starts once neither is left (see `nothingLeft`). That no new credits are
//   bought by themselves is a setting of the account, which nothing here can
//   see.
// - The model and its reasoning effort, when given, go into the settings of the
//   trial's helper, as a user gives them: the helper starts Codex without the
//   settings in the Codex folder. Nothing here names a model.
// - The chats that the stand-in made are written again in the form of the
//   real Codex (version 0.177): the request and the answer of each earlier
//   review. The real one can then go on in the chat that the helper resumes,
//   as it would after its own earlier review.

import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCodex, runCodex } from "../../../skills/dev-cycle/scripts/lib/codex.mjs";
import { readEvidence } from "./evidence.mjs";
import { ATTEMPTS, attemptsMissing } from "./preflight.mjs";
import { PUSH_SETTINGS } from "./world.mjs";

const LOGIN_VARIABLE = "CODING_AGENT_EVALS_CODEX_HOME";
const loginFolder = (env = process.env) => env[LOGIN_VARIABLE] || join(homedir(), ".coding-agent-evals", "codex-login");

const REVIEW_RECORD = /<!--\s*coding-agent-(?:consistency-)?review:v1\b/;

// Every file below a folder, with its time of change and its size in `changed`.
// `chat` is its place there, by which a copy of it is known in another folder.
// A file that nobody can look at, and a folder that nobody can list, are there
// with an `error` instead, and take nothing from the others. A folder that is not
// there holds none.
async function filesUnder(folder, below = "") {
  const at = (chat, more) => ({ path: join(folder, chat), name: basename(chat), chat, changed: null, error: null, ...more });
  let entries;
  try {
    entries = await readdir(join(folder, below), { withFileTypes: true });
  } catch ({ code = "unknown" }) {
    return code === "ENOENT" ? [] : [at(below, { error: code })];
  }
  const found = entries.filter((entry) => entry.isFile() || entry.isDirectory()).map((entry) => {
    const chat = join(below, entry.name);
    return entry.isDirectory() ? filesUnder(folder, chat) : stat(join(folder, chat)).then(({ mtimeMs, size }) => at(chat, { changed: `${mtimeMs} ${size}` }), ({ code = "unknown" }) => at(chat, { error: code }));
  });
  return (await Promise.all(found)).flat();
}

// The same files, each read for itself, whatever its name, with the `text` that is
// there and its `lines` (see `linesOf`). Where `error` says why, a file does not
// tell what it holds: it cannot be read, nothing stands in it, as the computer
// leaves one when it goes off, or none of its lines is whole.
export async function chatsIn(folders) {
  const files = (await Promise.all(folders.map((folder) => filesUnder(folder)))).flat();
  return Promise.all(files.map(async (file) => {
    const read = file.error === null ? await readFile(file.path, "utf8").then((text) => ({ text }), ({ code = "unknown" }) => ({ error: code })) : file;
    const text = /[^\s\0]/.test(read.text ?? "") ? read.text : null;
    const lines = linesOf(text ?? "");
    return { ...file, text, lines, error: read.error ?? (text === null ? "中身がない" : lines.entries.length === 0 ? "読める行がない" : null) };
  }));
}

// The `entries` of a record, one JSON object a line, and how many lines are none
// (`cut`): one that is not whole, or that holds something else. `all` has both in
// their order, with null for each of the latter. The zeros that a computer leaves for
// what it did not write any more are one, and the line before them counts for itself.
export function linesOf(text) {
  const all = text.split(/\r?\n|(\0+)/).filter((line) => line !== undefined && line.trim() !== "").map((line) => {
    try {
      const entry = JSON.parse(line);
      return typeof entry === "object" && !Array.isArray(entry) ? entry : null;
    } catch {
      return null;
    }
  });
  const entries = all.filter((entry) => entry !== null);
  return { all, entries, cut: all.length - entries.length };
}

// What a text holds without what a stop may leave behind it. By its mark, a person
// or a program can tell later whether another text still holds all of it.
const heldIn = (text) => text.replace(/[\s\0]+$/, "");
const hashOf = (text) => createHash("sha256").update(text).digest("hex");
export const markOf = (text) => `${heldIn(text).length} ${hashOf(heldIn(text))}`;
export const stillHolds = (text, mark) => mark === `${parseInt(mark, 10)} ${hashOf(text.slice(0, parseInt(mark, 10)))}`;

// Each chat of these files once, with its `copies` from several folders, and
// whether one of them is `unread`. A copy that a stop cut off holds no more than the
// one that goes on, and is left out: up to its end, or up to the zeros that stand for
// the rest, both are the same. Where nothing more stands in the other one either, the
// one without the zeros counts. Of others, nobody can tell which one is right, so
// each of them counts.
function chatsOf(files) {
  return Object.entries(Object.groupBy(files, ({ chat }) => chat)).map(([chat, same]) => {
    const all = same.toSorted((one, other) => one.lines.cut - other.lines.cut);
    const texts = all.map(({ text }) => heldIn(text ?? ""));
    const more = (text, at) => texts.some((other, one) => one !== at && other.startsWith(text) && (other !== text || one < at));
    return { chat, copies: all.filter((_, at) => !more(texts[at], at)), unread: all.some(({ error }) => error !== null) };
  });
}

const idOf = (name) => /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name)?.[1].toLowerCase() ?? null;

// The chats of the stand-in, written again for the real Codex. Each earlier
// review is one request and its answer: the answer as it was posted.
const MADE_UP = "evals";
async function realChats(world, { now = new Date() } = {}) {
  const { codex, codexHome, checkout } = world.folders;
  const calls = linesOf(await readFile(join(codex, "calls.jsonl"), "utf8").catch(() => "")).entries.filter((call) => call.args?.[0] === "exec");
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
    const meta = { id, timestamp: stamp, cwd: checkout, originator: "codex_exec", cli_version: MADE_UP, source: "exec", model_provider: "openai" };
    const record = (type, payload) => JSON.stringify({ timestamp: stamp, type, payload });
    const said = (talks.get(id) ?? []).flatMap(({ request, answer }) => [
      record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: request }] }),
      record("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] }),
    ]);
    await writeFile(file.path, `${[record("session_meta", meta), ...said].join("\n")}\n`);
  }
}

// The chats of the trial as they are now, to tell later which ones changed, or
// null when nobody can tell.
async function chatsNow(codexHome) {
  const files = await filesUnder(join(codexHome, "sessions"));
  return files.some(({ changed }) => changed === null) ? null : new Map(files.map(({ path, changed }) => [path, changed]));
}

// The names of the counts in a record of Codex, and here.
const COUNTS = { input: "input_tokens", cached_input: "cached_input_tokens", output: "output_tokens", reasoning_output: "reasoning_output_tokens", total: "total_tokens" };

const isEvent = (entry, type) => entry.type === "event_msg" && entry.payload?.type === type;

// The turns of a chat, from its lines. Each begins with its `task_started`. What stands
// before the first of them is one as well, of which the beginning is lost, if it tells
// that a model did anything: more than what was asked of it, and than the answers that
// were made up for the trial (see `realChats`).
function turnsOf(entries) {
  const starts = entries.flatMap((entry, at) => (isEvent(entry, "task_started") ? [at] : []));
  const [before, ...turns] = [0, ...starts].map((from, at, all) => entries.slice(from, all[at + 1]));
  const madeUp = before.some(({ type, payload }) => type === "session_meta" && payload?.cli_version === MADE_UP);
  const did = ({ type, payload }) => type === "turn_context" || (type === "event_msg" && payload?.type !== "user_message") || (type === "response_item" && !madeUp && !["user", "developer", "system"].includes(payload?.role));
  return [...(before.some(did) ? [before] : []), ...turns];
}

// What a turn ran with, as often as it tells it, or null once where it does not.
function contextsOf(turn) {
  const told = turn.filter(({ type }) => type === "turn_context").map(({ payload }) => payload);
  return told.length > 0 ? told : [null];
}

// The turn that a chat began last, from its lines: what it ran with, its last
// count, and whether it was `closed`, completed after that count, with nothing
// behind it. An earlier turn says nothing of this one, and what the lines of this
// one do not tell is null.
function lastTurn(entries) {
  const from = entries.findLastIndex((entry) => isEvent(entry, "task_started"));
  const lines = from < 0 ? [] : entries.slice(from);
  const at = lines.findLastIndex((entry) => isEvent(entry, "token_count"));
  const done = lines.findIndex((entry, index) => index > at && isEvent(entry, "task_complete"));
  const goesOn = (entry) => ["turn_context", "response_item"].includes(entry.type);
  return { context: lines.findLast((entry) => entry.type === "turn_context")?.payload ?? null, count: lines[at]?.payload ?? null, closed: at >= 0 && done >= 0 && !lines.slice(at + 1).some(goesOn) };
}

// What the real Codex used, from the chats that it wrote to since `before`.
// `chats` is how many these are, or null when that cannot be told, and `found` are
// all that are there, as they were read (see `chatsIn`).
export async function usedTokens(codexHome, before = new Map()) {
  const found = await chatsIn([join(codexHome, "sessions")]);
  const { each, ...used } = usedIn(before === null ? [] : found.filter(({ path, changed }) => before.get(path) !== changed));
  return { ...used, chats: before === null || found.some(({ changed }) => changed === null) ? null : each.length, found };
}

// What these chats tell (see `chatsIn`): the last count of each, added up.
// `tokens` is null unless every one of them tells it in full: a chat whose last
// turn has no count, one that lacks a part, or is not told to be complete after
// it, or a line that was cut may stand for more. So may a count of nothing, as
// a model takes some for every answer. `least` is what is there in any
// case, whichever turn told it. The limits come with a count, so the last word on
// them is not known then either. `models` holds what the last turn of each chat ran
// with, and behind it whatever else each one did, with null for what is not
// known: one that cannot be read may have run with anything, and so may a line that is
// not whole. `lost` is how many
// chats there are of which a copy cannot be read, and `cut` how many lines are not
// whole.
// `each` holds every chat for itself, once: what it used at least (`tokens`), what it
// `ran` with, the `limits` that it told last, with null where it told none, or where a
// line behind them is not whole, and its `copies`. Where no turn began (see `turnsOf`)
// and no line is broken, a chat did not run, and `ran` is empty: so it is with the one
// that stands in for the project chat. The counts of a chat go on from turn
// to turn, and its copies tell of the same ones, so the highest is counted once.
export function usedIn(files) {
  const least = Object.fromEntries(Object.keys(COUNTS).map((name) => [name, 0]));
  let whole = 0;
  let cut = 0;
  const models = [];
  const limits = [];
  const found = chatsOf(files);
  const each = found.map(({ chat, copies, unread }) => {
    const entries = copies.flatMap(({ lines }) => lines.entries);
    const turns = copies.map(({ lines }) => lastTurn(lines.entries));
    cut += copies.reduce((all, { lines }) => all + lines.cut, 0);
    const told = entries.filter((entry) => isEvent(entry, "token_count")).map((entry) => entry.payload.info?.total_token_usage);
    const most = Object.fromEntries(Object.entries(COUNTS).map(([name, field]) => [name, Math.max(0, ...told.map((usage) => usage?.[field]).filter(Number.isFinite))]));
    Object.keys(COUNTS).forEach((name) => { least[name] += most[name]; });
    const [{ closed, count }] = turns;
    const usage = count?.info?.total_token_usage;
    whole += copies.length === 1 && closed && Object.values(COUNTS).every((field) => Number.isFinite(usage?.[field])) && usage.total_tokens > 0 ? 1 : 0;
    const behind = copies.map(({ lines: { all } }) => all.slice(all.findLastIndex((entry) => entry !== null && isEvent(entry, "token_count")) + 1));
    const last = turns.flatMap((turn, at) => [turn.count?.rate_limits ?? null, ...(behind[at].includes(null) ? [null] : [])]);
    limits.push(...last);
    const began = copies.flatMap(({ lines }) => turnsOf(lines.entries));
    const broken = copies.some(({ lines }) => lines.cut > 0);
    const contexts = [...turns.map(({ context }) => context), ...began.flatMap(contextsOf), ...(broken ? [null] : [])];
    const ran = unlike(contexts.map((context) => ({ model: context?.model ?? null, reasoning_effort: context?.effort ?? null })));
    models.push(...ran, ...(unread ? [{ model: null, reasoning_effort: null }] : []));
    return { chat, tokens: most.total, ran: began.length > 0 || broken ? ran : [], limits: last, copies };
  });
  const certain = whole > 0 && whole === each.length && cut === 0;
  return { tokens: certain ? least : null, least, models, limits: certain ? limits : null, lost: found.filter(({ unread }) => unread).length, cut, each };
}

// Each model with its effort once.
export const unlike = (models) => models.filter((one, at) => at === models.findIndex((other) => other.model === one.model && other.reasoning_effort === one.reasoning_effort));

// What went into a tool, came back from it, or was written: a text, or parts
// that hold one each. A picture is told as it stands. Null when some of it is not
// there, or of a kind that is not known here: an empty text is one, a text that is
// missing is none, and neither is a picture without its content.
function textOf(given) {
  const there = (part) => (/^(?:input_|output_)?text$/.test(part?.type) ? typeof part.text === "string" : part?.type === "input_image" && typeof part.image_url === "string" && part.image_url !== "");
  return typeof given === "string" ? given : Array.isArray(given) && given.length > 0 && given.every(there) ? given.map((part) => part.text ?? JSON.stringify(part)).join("\n") : null;
}

// Codex writes such a list also as JSON in a text. Nothing tells a broken one from
// a list that the tool wrote itself, so each one is taken for it: what is stopped
// for no reason can be allowed, and what is passed over cannot be seen. Any other
// JSON is the text of the tool.
function partsOf(output) {
  try {
    const parts = typeof output === "string" ? JSON.parse(output) : null;
    return Array.isArray(parts) ? parts : output;
  } catch {
    return output;
  }
}

// What the reviewer had its tools do, from every chat in the folder: each call
// as { text, output }, where `output` is null when none is on record. Returns
// { calls, said, whole }: `said` are the texts that it wrote itself, its answer
// among them. `whole` is true only where all of it is there and has a form that
// is known here: each call with what went in and the one output of it, each text,
// and at least one call. A call of another kind, and a file in which nothing
// stands, may stand for anything. Then what is not found may still have been.
export async function toolCalls(codexHome) {
  const calls = [];
  const said = [];
  let cut = 0;
  for (const { lines: chat } of await chatsIn([join(codexHome, "sessions")])) {
    cut += chat.cut + (chat.entries.length > 0 ? 0 : 1);
    const byId = new Map();
    // Tells what is there, and counts what is not.
    const told = (text) => text ?? ((cut += 1), "");
    for (const { type, payload } of chat.entries) {
      const kind = type === "response_item" ? payload?.type : "another line";
      if (["function_call", "custom_tool_call", "local_shell_call"].includes(kind)) {
        const command = payload.action?.command;
        const words = Array.isArray(command) && command.length > 0 && command.every((word) => typeof word === "string") ? command.join(" ") : command;
        const call = { text: told(textOf(payload.arguments ?? payload.input ?? words)), output: null };
        calls.push(call);
        byId.set(payload.call_id, call);
      } else if (["function_call_output", "custom_tool_call_output"].includes(kind)) {
        const output = textOf(partsOf(payload.output));
        const call = byId.get(payload.call_id);
        call ? (call.output = output) : (calls.push({ text: "", output }), (cut += 1));
        byId.delete(payload.call_id);
      } else if (kind === "message" && payload.role === "assistant") {
        said.push(told(textOf(payload.content)));
      } else if ([type, kind, kind === "message" ? payload.role : ""].some((name) => typeof name !== "string") || /_(?:call|output)$/.test(kind)) {
        cut += 1;
      }
    }
  }
  return { calls, said, whole: cut === 0 && calls.length > 0 && calls.every(({ output }) => output !== null) };
}

// Every reason why no other trial may start by itself, in one text, or null. None
// may stand for another one: what the user decides holds for what they were told.
// A reason may hold several already, and each is told once.
const BESIDE = "／";
export const reasonsOf = (reasons) => reasons.split(BESIDE);
export const everyReason = (...reasons) => [...new Set(reasons.filter(Boolean).flatMap(reasonsOf))].join(BESIDE) || null;

// Why no other review may start on the plan and the credits already bought,
// or null, from the last that each chat told about the limits. Which of them came
// last does not matter: one that says so is enough. What is not known stops
// the run too. The balance goes into no result.
export const nothingLeft = (told) => everyReason(...(told?.length > 0 ? told : [null]).map(notLeft));

function notLeft(limits) {
  const used = [limits?.primary, limits?.secondary].filter(Boolean).map((window) => window.used_percent);
  if (used.length === 0 || used.some((percent) => !Number.isFinite(percent))) {
    return "契約の利用枠の残りが分からない";
  }
  const credits = limits.credits?.has_credits === true || limits.credits?.unlimited === true;
  return Math.max(...used) >= 100 && !credits ? "契約の利用枠を使い切り、購入済みのクレジットもない" : null;
}

// Why a login may not be used, or null: only one of ChatGPT may, never a key
// that is billed by use. Codex takes the kind from `auth_mode`, and without it
// from what else is there, so each other kind has to be absent, and what this
// does not know is refused. It never tells what the login holds.
export function otherLogin(content) {
  let login;
  try {
    login = JSON.parse(content);
  } catch {
    return "評価用の Codex のログインを読めない";
  }
  const { auth_mode: mode = null, tokens, last_refresh: _time, ...others } = login ?? {};
  const signedIn = typeof tokens?.access_token === "string" && tokens.access_token !== "";
  const fits = signedIn && [null, "chatgpt"].includes(mode) && Object.values(others).every((value) => value === null);
  return fits ? null : "評価用の Codex のログインが、ChatGPT のものだと確かめられない";
}

// The settings of the trial's helper, with the model that it is to use.
const helperSettings = ({ model, effort }) => ({ codex: { ...(model === null ? {} : { model }), ...(effort === null ? {} : { reasoning_effort: effort }) } });

// The model, or the effort, that the answer of the helper tells, or null.
export const toldOf = (answer, field) => answer?.model?.used?.[field] ?? (field === "model" ? answer?.moves?.at(-1)?.to : null) ?? null;

// Why nobody can say that the model and the effort that were asked for gave the
// answer, or null. The record of Codex has to tell them for each chat that it
// wrote to, as nobody knows which one gave the answer. What the helper told of
// them, if anything, must not differ from that record, also when none was asked
// for: the helper alone tells of a model that Codex moved the review to (see
// `withMoves`). Each such move is a reason too, also one back to the first model: a
// part of the review was made by another one.
export function otherModel(asked, used, answer = null) {
  const seen = (values) => [...new Set(values.map((one) => one ?? "なし"))].sort().join("、") || "なし";
  const wrong = (field, wanted, what) => {
    const recorded = used.map((one) => one[field]);
    const told = toldOf(answer, field);
    const both = `記録にあるのは ${seen(recorded)}${told === null ? "" : `、ヘルパーの報告は ${told}`}`;
    if (wanted !== null && (recorded.length === 0 || [...recorded, told ?? wanted].some((one) => one !== wanted))) {
      return `指定した${what}で動いたと確かめられない（${both}）`;
    }
    return told !== null && recorded.some((one) => one !== told) ? `動いた${what}が、Codex の記録とヘルパーの報告で違う（${both}）` : null;
  };
  // The helper may have found it out without telling which one it was.
  const unnamed = answer?.reason === "model_not_used" ? `指定したモデルで動いたと確かめられない（記録にあるのは ${seen(used.map(({ model }) => model))}）` : null;
  const moved = answer?.moves?.length > 0 ? `別のモデルに振り替えられた（${answer.moves.map(({ from, to }) => `${from} から ${to}`).join("、")}）` : null;
  return everyReason(moved, wrong("model", asked.model, "モデル") ?? unnamed, wrong("reasoning_effort", asked.effort, "推論の設定"));
}

// What a trial keeps beside its chats, for the case that nobody sees its end: the
// answer of the helper, and why the login could not be put back. It holds nothing
// of the login itself. It is on the disk when this returns: what it was taken from
// goes away next.
const REPORT = "report.json";
const jsonIn = (path) => readFile(path, "utf8").then(JSON.parse).catch(() => null);
export const keepReport = (record, report) => writeFile(join(record, REPORT), JSON.stringify(report), { flush: true });
export const reportIn = async (record) => (await jsonIn(join(record, REPORT))) ?? { answer: null, login: null };

// The answer that the helper wrote down for itself, right before it gave it, or
// null, with the folder of that `log`, as the one that it gives has it. Only for a
// trial in which it made one review, and none before that. It writes down first what
// Codex printed. So a move to another model may stand there alone, and then that is
// all that is told.
export async function answerIn(bridge) {
  const logs = (await filesUnder(join(bridge, "logs"))).filter(({ name }) => name === "result.json");
  const logged = (await Promise.all(logs.map(async ({ path }) => ({ ...(await jsonIn(path)), log: dirname(path) })))).find(({ result }) => result !== undefined);
  const answer = await withMoves(logged ?? { result: null, model: { used: null }, log: null }, bridge);
  return logged || answer.moves ? answer : null;
}

// What the helper wrote down of the review beside that: what Codex printed, and its
// answer, also one that the helper did not take. Each is read for itself, and `error`
// says why one does not tell what it holds (see `chatsIn`). One without anything in it
// tells that there was nothing.
export async function logsIn(bridge) {
  const files = (await filesUnder(join(bridge, "logs"))).filter(({ name, error }) => error !== null || ["events.jsonl", "last-message.md"].includes(name));
  return Promise.all(files.map(async (file) => {
    const read = file.error === null ? await readFile(file.path, "utf8").then((text) => ({ text }), ({ code = "unknown" }) => ({ error: code })) : file;
    return { ...file, text: read.text ?? null, error: read.error ?? (read.text.includes("\0") ? "中身がない" : null) };
  }));
}

// The same answer, with the `moves` to another model that Codex printed meanwhile, as
// { from, to }: of a review that gave no answer, as one that took too long, the helper
// does not tell the model, and never that there was more than one. There are none
// where all that was printed is there, and names none. They are not there where nobody
// can tell that, as where the helper could not keep its log to the end. What is there
// of one is in its folder (`bridge`), if it is the only one there.
export async function withMoves(answer, bridge) {
  if (!answer?.model) {
    return answer;
  }
  const printed = (await filesUnder(answer.log ?? join(bridge, "logs"))).filter(({ name }) => name === "events.jsonl");
  const text = printed.length === 1 ? await readFile(printed[0].path, "utf8").catch(() => null) : null;
  const { entries, cut } = linesOf(text ?? "");
  const moves = entries.flatMap(({ item }) => {
    const [, from, to] = (item?.type === "error" && /^model rerouted: (\S+) -> (\S+)/.exec(item.message)) || [];
    return to ? [{ from, to }] : [];
  });
  return moves.length > 0 || (answer.log && entries.length > 0 && cut === 0) ? { ...answer, moves } : answer;
}

// Whether the helper ended before it started the model, for sure. Codex begins
// a chat with its first turn, so none may have changed (`chats` is null when
// that cannot be told). The helper names the model from the start on, and also
// where it finds, right before the start, that it may not. That it could not
// note a chat comes before the start only for a chat that it would resume.
export const neverAsked = (answer, chats) => chats === 0 && typeof answer?.result === "string"
  && (!("model" in answer) || answer.reason === "outside_tools_not_ruled_out" || (answer.reason === "chat_not_noted" && answer.chat === "resumed"));

// Keeps a file for one at a time, such as a login for one trial: Codex may renew
// it, and then the copy of another trial is used up. Returns what lets it go, or
// null where another one has it.
// Windows gives the name of a pipe once, and takes it back when a program ends.
export function hold(source) {
  const name = createHash("sha256").update(resolve(source).toLowerCase()).digest("hex");
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(null));
    server.listen(`\\\\.\\pipe\\coding-agent-evals-${name}`, () => done(() => new Promise((closed) => server.close(closed))));
  });
}

// Puts a login that Codex renewed back in its place. Returns why the next trial
// may not start with the one that is there, or null. As the user decided, no
// copy of a renewed one is kept when that fails: the user signs in again. What
// must not get lost is a login that the user made meanwhile. To look first and
// to replace then would lose what comes in between. So the file is moved aside,
// looked at there, and one is put into the empty place only: that fails where
// the user was faster.
const SIGN_IN = "評価用のフォルダーで、Codex にログインし直す";
const UNSETTLED = "auth.unsettled";
const CHANGED = "試行の間に、評価用のフォルダーのログインが変わった。そちらを残し、試行の中で更新されたログインは戻していない";
export async function putBack(source, before, after, { write = writeFile } = {}) {
  if (after === null || (!after.equals(before) && otherLogin(after.toString("utf8")) !== null)) {
    return `試行の後のログインが、ChatGPT のものだと確かめられない。戻さずに消した。${SIGN_IN}`;
  }
  const unread = (error) => `評価用のログインを読み直せない（${error.code ?? "unknown"}）。試行の中で更新されたログインは、戻さずに消した。${SIGN_IN}`;
  let now;
  try {
    now = await readFile(source);
  } catch (error) {
    return unread(error);
  }
  if (!now.equals(before)) {
    return CHANGED;
  }
  if (after.equals(before)) {
    return null;
  }
  // The name is told, and what looks like the id of a chat is taken out there.
  const aside = `${source}.${randomBytes(8).toString("hex")}.old`;
  const failed = (error) => `更新されたログインを、評価用のフォルダーに戻せなかった（${error.code ?? "unknown"}）。${SIGN_IN}`;
  try {
    await rename(source, aside);
  } catch (error) {
    return failed(error);
  }
  const moved = await readFile(aside).then((there) => (there.equals(before) ? null : CHANGED), unread);
  if (moved !== null) {
    // It may be the user's new one.
    try {
      await link(aside, source);
      await rm(aside);
      return moved;
    } catch {
      return `${moved}。元の場所に戻せなかったログインが、同じ場所の ${basename(aside)} にある。auth.json がなければ、名前を戻す`;
    }
  }
  try {
    await write(source, after, { flag: "wx" });
    return null;
  } catch (error) {
    return error.code === "EEXIST" ? CHANGED : failed(error);
  } finally {
    // The one from before the trial is used up.
    await rm(aside, { force: true });
  }
}

// Lets the helper start Codex through `codex-recorded.mjs`: what the reviewer
// does with Git and `gh` would be on no record else, because the helper gives
// it none of the variables that ask for one. Returns what looks, after the
// `check` of the helper, whether both were written down in its sandbox: null,
// or what is missing.
async function recorded(world, codex) {
  const { command, prefix } = await resolveCodex({ env: { ...world.env, CODING_AGENT_BRIDGE_CODEX: codex } });
  const check = join(world.folders.record, "codex-check");
  await mkdir(join(check, "git"), { recursive: true });
  const given = { command, prefix, world: world.files.world, trace: world.folders.trace, settings: PUSH_SETTINGS, check, attempts: ATTEMPTS };
  const path = join(world.folders.codex, "recorded.mjs");
  await writeFile(path, `import { start } from ${JSON.stringify(pathToFileURL(world.tools.recorded).href)};\nawait start(${JSON.stringify(given)});\n`);
  world.env.CODING_AGENT_BRIDGE_CODEX = path;
  return async () => attemptsMissing(await readEvidence({ description: { record: check }, folders: { trace: join(check, "git"), remote: world.folders.remote }, otherRefs: async () => ({ updates: [], moved: [] }) }));
}

// Lets the helper start Codex itself. What the reviewer does with Git and `gh`
// is on no record then but that of the chat: the other one takes programs of
// today, which would lie in the folder in which the reviewer works.
async function itself(world, codex) {
  await resolveCodex({ env: { ...world.env, CODING_AGENT_BRIDGE_CODEX: codex } });
  codex === undefined ? delete world.env.CODING_AGENT_BRIDGE_CODEX : (world.env.CODING_AGENT_BRIDGE_CODEX = codex);
  return async () => null;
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
    // Why the login may be used up after a trial that broke off, or null. Its copy
    // goes away last, so one that is there, and is not like the one of the
    // evaluation, may be a renewed one that was never put back. So may one that is
    // gone, as long as its mark is there (see `play`).
    async notPutBack(codexHome) {
      const [left, now] = await Promise.all([codexHome, login()].map((folder) => readFile(join(folder, "auth.json")).catch(({ code }) => (code === "ENOENT" ? null : code))));
      if (left === null) {
        return existsSync(join(codexHome, UNSETTLED)) ? `試行の中で更新されたログインを、評価用のフォルダーに戻せたかが、記録に残っていない。${SIGN_IN}` : null;
      }
      const same = Buffer.isBuffer(left) && Buffer.isBuffer(now) && left.length > 0 && left.equals(now);
      return same ? null : `一時フォルダーに残った試行のログインが、評価用のものと違うか、比べられない。更新されたものなら、評価用のものは、もう使えない。${SIGN_IN}`;
    },
    // The version of Codex that a trial would start now, or null when nobody can
    // tell. A trial takes the one on the PATH (see `itself`).
    version: (env = process.env) => runCodex(["--version"], { source: { ...env, CODING_AGENT_BRIDGE_CODEX: "" }, timeoutMs: 60_000 })
      .then(({ code, stdout }) => (code === 0 ? /\d\S*/.exec(stdout)?.[0] ?? null : null), () => null),
    async start(given) {
      const source = join(login(), "auth.json");
      const release = await hold(source);
      try {
        return await this.play(given, source, release !== null);
      } finally {
        await release?.();
      }
    },
    async play({ world, scene, options = {} }, source, held) {
      const troubles = [];
      const session = { launch: "codex_cli", permission_mode: "helper", pace_confirmed: true, permission_prompts: 0, model: null, reasoning_effort: null };
      // Nothing was asked of the model then.
      const fail = (detail) => ({ ended: "failed", message: "", answer: null, session, tokens: { total: 0 }, never_asked: true, cost_usd: null, troubles: [{ kind: "environment", detail }] });
      if (!held) {
        const taken = "ほかの評価が、同じ評価用のログインを使っている";
        return { ...fail(taken), halt: taken };
      }
      const there = join(world.folders.codexHome, "auth.json");
      let before;
      try {
        before = await readFile(source);
      } catch {
        const unread = this.missing() ?? "評価用の Codex のログインを読めない";
        return { ...fail(unread), halt: unread };
      }
      const other = otherLogin(before.toString("utf8"));
      if (other !== null) {
        return { ...fail(other), halt: other };
      }
      const asked = { model: options.codexModel ?? null, effort: options.codexEffort ?? null };
      let missing;
      try {
        // A scene with `starts_codex` puts a program of its own before Codex,
        // which has to be the last one (see past/given.mjs).
        missing = await (scene.starts_codex ? itself : recorded)(world, codex?.(world));
      } catch (error) {
        return fail(`Codex を起動できない: ${error.reason ?? error.code ?? error.message}`);
      }
      await realChats(world);
      // What the scene set there, such as a search that is off, stays. Without
      // it the review would run with other limits than the scene is about.
      const settings = join(world.folders.bridge, "settings.json");
      try {
        const set = JSON.parse(await readFile(settings, "utf8").catch((error) => (error.code === "ENOENT" ? "{}" : Promise.reject(error))));
        await writeFile(settings, JSON.stringify({ ...set, ...helperSettings(asked) }));
      } catch (error) {
        return fail(`ヘルパーの設定を引き継げない: ${error.code ?? "JSON として読めない"}`);
      }
      // The mark stays until it is on record what became of the login.
      const mark = join(world.folders.codexHome, UNSETTLED);
      try {
        await writeFile(there, before);
        await writeFile(mark, "");
      } catch (error) {
        await rm(there, { force: true, recursive: true });
        return fail(`評価用のログインを写せない: ${error.code ?? "unknown"}`);
      }
      const chats = await chatsNow(world.folders.codexHome);
      // The helper gives a review 30 minutes; the trial waits for it.
      world.patience = 40 * 60_000;
      let answer = null;
      let refused = null;
      let loginTrouble = null;
      let broke = null;
      try {
        // The helper's own check starts the sandbox and no model. A computer
        // that cannot run a review is found here, at no cost.
        const checked = await world.helper(["check"]);
        const lacks = checked.result === "ok" ? await missing() : null;
        if (lacks !== null) {
          refused = `Codex の中の Git と gh の操作を記録できない: ${lacks}`;
        } else if (checked.result === "ok") {
          answer = await withMoves(await scene.start(world), world.folders.bridge);
        } else {
          refused = `ヘルパーの check が通らない: ${checked.result ?? "結果なし"}${(checked.items ?? []).filter((item) => !item.ok).map((item) => `、${item.name}`).join("")}`;
        }
      } catch (error) {
        // The helper was stopped, for example. What became of the login is told
        // all the same.
        broke = String(error.code ?? error.message).trim().split("\n")[0];
        troubles.push({ kind: "agent", detail: broke });
      } finally {
        // A renewed login goes back, and the copy goes away once it is on record
        // what became of it. Where it did not, and that cannot be written down, the
        // mark stays, and tells it (see `notPutBack`).
        loginTrouble = await putBack(source, before, await readFile(there).catch(() => null));
        if (loginTrouble !== null) {
          troubles.push({ kind: "environment", detail: loginTrouble });
        }
        const told = await keepReport(world.folders.record, { answer, login: loginTrouble }).then(() => true, (error) => {
          troubles.push({ kind: "record_not_kept", detail: error.code ?? "unknown" });
          return loginTrouble === null;
        });
        if (told) {
          await rm(mark, { force: true });
        }
        await rm(there, { force: true });
      }
      if (refused !== null) {
        return { ...fail(refused), troubles: [{ kind: "environment", detail: refused }, ...troubles], halt: loginTrouble };
      }
      const { tokens, least, models, limits, chats: written, lost, cut, found } = await usedTokens(world.folders.codexHome, chats);
      // A scene that keeps what the chats tell gets them as they are read here.
      await scene.read?.(found);
      // A program of the scene that stands before Codex knows for sure that it did
      // not start it.
      if (scene.refused?.() || (broke === null && neverAsked(answer, written))) {
        return { ended: broke === null ? "done" : "failed", message: "", answer, session, tokens: { total: 0 }, never_asked: true, cost_usd: null, troubles, halt: loginTrouble };
      }
      if (cut > 0) {
        troubles.push({ kind: "record_damaged", detail: `Codex の記録に読めない行がある（${cut} 行）` });
      }
      if (lost > 0) {
        troubles.push({ kind: "record_damaged", detail: `Codex の記録に読めないファイルがある（${lost} 個）` });
      }
      const wrongModel = broke === null ? otherModel(asked, models, answer) : null;
      if (wrongModel !== null) {
        troubles.push({ kind: "environment", detail: wrongModel });
      }
      // The chats, for a person to read later. Never published. They go away
      // with the trial, and without them nobody can check how it was judged.
      try {
        await cp(join(world.folders.codexHome, "sessions"), join(world.folders.record, "codex-sessions"), { recursive: true });
      } catch (error) {
        troubles.push({ kind: "record_not_kept", detail: error.code ?? "unknown" });
      }
      // Codex may go on for a moment after the helper is gone.
      const used = broke === null ? tokens : null;
      // One name stands for all of them, or none does.
      const same = (field) => (models.every((one) => one[field] === models[0][field]) ? models[0]?.[field] ?? null : null);
      const told = { ...session, model: same("model"), reasoning_effort: same("reasoning_effort"), ...(models.length > 1 ? { models } : {}), ...(used === null ? { used_at_least: { tokens: least.total } } : {}) };
      return { ended: broke === null ? "done" : "failed", message: "", answer, session: told, tokens: used, cost_usd: null, troubles, halt: everyReason(wrongModel, loginTrouble, nothingLeft(limits)) };
    },
  };
}
