// Talking to Codex chats: the temporary chat of a pull request and the
// project chat of a repository. Every run, new or resumed, is given the same
// permission settings, a working root fixed to a scratch folder, the reduced
// environment, and an explicit web search setting. A chat is resumed or
// deleted only by the id in the local note; chats are never looked up by name
// or title. A chat that the helper starts is noted by the id Codex reports for
// it. No function here returns a chat id.

import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { askAppServer, whyNotEnded } from "./appserver.mjs";
import { CodexError, PERMISSION_PROFILE, permissionOptions, runCodex, tomlString, withoutOutsideTools } from "./codex.mjs";
import { independentRecord, keepIndependent, requiresIndependence, UNVERIFIED } from "./independence.mjs";
import { withLock } from "./lock.mjs";
import { outsideTools } from "./outside.mjs";
import { codexHome, readChatRecord } from "./record.mjs";
import { makeScratch } from "./scratch.mjs";
import { bridgeHome, isChatId, isProjectChat, noteAsking, noteSettled, readProjectChatId, readPullRequestChat, stopChat, updatePullRequestChat, whyNotToAsk, writeProjectChat } from "./registry.mjs";

export const SEARCH_SETTINGS = ["live", "disabled"];

const CHAT_TIMEOUT_MS = 30 * 60_000;
const DELETE_TIMEOUT_MS = 60_000;
// How long a run that only looks at the notes of a chat may keep its lock.
const IN_USE_WAIT_MS = 10_000;
// A request to the project chat of a repository waits for another run of the
// helper that asks it as long as the longest run of Codex for that chat may
// take, a consistency check (CHAT_TIMEOUT_MS), and this much more for what the
// helper does around that run. A request with a shorter run of its own, such
// as the report after a merge, waits as long. So two requests begun together
// both come to an answer.
const PROJECT_WAIT_MARGIN_MS = 10 * 60_000;

// The line added after the request, so that what the request says about web
// search always matches the setting Codex was started with.
export function searchNotice(search) {
  return search === "live"
    ? "（ヘルパーからの補足）この依頼では、Web 検索を使えます。"
    : "（ヘルパーからの補足）この依頼では、Web 検索を使えません。";
}

// Arguments for `codex exec`, for a new chat or for resuming `resumeId`. The
// request is read from standard input. `search` has no default on purpose:
// the caller must decide, and Codex's own default is never relied on. A
// model or a reasoning effort is passed on only when the user chose one.
// Codex never asks to leave its limits: nobody is there to answer, and what
// it does without this setting differs between its versions. The rules the
// user keeps for commands are left out, because a command that they allow
// runs outside the sandbox.
export function execArguments({ read = [], cwd, search, model = null, reasoningEffort = null, resumeId = null, outputFile, platform = process.platform }) {
  if (!SEARCH_SETTINGS.includes(search)) {
    throw new TypeError("the web search setting must be given as live or disabled");
  }
  if (resumeId !== null && !isChatId(resumeId)) {
    throw new TypeError("a chat can be resumed only by its id");
  }
  return [
    "exec",
    "--ignore-user-config",
    "--ignore-rules",
    ...withoutOutsideTools(),
    ...permissionOptions({ read, write: [cwd], platform }),
    "-c",
    `default_permissions=${tomlString(PERMISSION_PROFILE)}`,
    "-c",
    'approval_policy="never"',
    "-c",
    `web_search=${tomlString(search)}`,
    ...(model === null ? [] : ["-c", `model=${tomlString(model)}`]),
    ...(reasoningEffort === null ? [] : ["-c", `model_reasoning_effort=${tomlString(reasoningEffort)}`]),
    "-C",
    cwd,
    "--skip-git-repo-check",
    "--json",
    "-o",
    outputFile,
    ...(resumeId === null ? [] : ["resume", resumeId]),
    "-",
  ];
}

// The events in the JSON output whose line contains `text`, oldest first.
function eventsWith(stdout, text) {
  const found = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes(text)) {
      continue;
    }
    try {
      found.push(JSON.parse(line));
    } catch {
      // not an event line
    }
  }
  return found;
}

// The id in the `thread.started` event of the JSON output, or null.
function startedChat(stdout) {
  const started = eventsWith(stdout, '"thread.started"').find((event) => event?.type === "thread.started" && isChatId(event.thread_id));
  return started ? started.thread_id.toLowerCase() : null;
}

// Why the run failed, as Codex says it in its events, or null. A model that
// cannot be used is told there, not on standard error.
function eventFailure(stdout) {
  const failures = eventsWith(stdout, '"error"').map((event) => (event?.type === "turn.failed" ? event.error?.message : event?.type === "error" ? event.message : null));
  return failures.findLast((message) => typeof message === "string" && message.trim() !== "")?.replace(/\s+/g, " ").trim() ?? null;
}

// The model Codex says it moved the run to, or null when it stayed where it
// was started.
function movedTo(stdout) {
  const moves = eventsWith(stdout, "model rerouted: ").map((event) => (event?.item?.type === "error" ? /^model rerouted: \S+ -> (\S+)/.exec(event.item.message)?.[1] : undefined));
  return moves.findLast(Boolean) ?? null;
}

// The first tool of another program or service that the run used, or null.
// Codex is started without any, and only when it says that it would give
// none. This finds one that it gives all the same.
function outsideTool(stdout) {
  const call = eventsWith(stdout, '"mcp_tool_call"').find((event) => event?.item?.type === "mcp_tool_call");
  if (call === undefined) {
    return null;
  }
  return [call.item.server, call.item.tool].filter((name) => typeof name === "string" && name !== "").join("/") || "unnamed";
}

// Whether the event log of a run is whole, so that what it does not show did
// not happen. Codex ends the log with the end of its turn, and ends by itself
// with a code that agrees with it. Or it ends by itself with nothing in the
// log: it names the chat before it asks the model, so it asked no model. The
// log of a run that was stopped may be cut off at any place.
function ranToItsEnd(result) {
  if (result.cancelled || result.timed_out || result.code === null) {
    return false;
  }
  const log = result.stdout.trim();
  if (log === "") {
    return result.code !== 0;
  }
  const [end] = eventsWith(log.split(/\r?\n/).at(-1), '"turn.');
  return end?.type === (result.code === 0 ? "turn.completed" : "turn.failed");
}

// A text with every chat id hidden. A whole run of hex digits and hyphens
// that holds the shape of an id somewhere is hidden, so that an id which runs
// on from other digits is not cut short by a match that starts before it.
const HEX_RUN = /[0-9a-f-]{36,}/gi;
const CHAT_ID_SHAPE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const hideChatIds = (text) => text.replace(HEX_RUN, (run) => (CHAT_ID_SHAPE.test(run) ? "<chat>" : run));

// What Codex said on failure, in one line, with chat ids removed.
function detail(result) {
  const line = (result.cancelled ? "stopped because the run was cancelled" : eventFailure(result.stdout) ?? result.stderr.trim().split(/\r?\n/)[0]) || (result.timed_out ? "stopped for taking too long" : result.signal ? `stopped by ${result.signal}` : `exit code ${result.code}`);
  return hideChatIds(line).slice(0, 300);
}

function failureReason(result) {
  if (result.cancelled) {
    return "cancelled";
  }
  if (result.timed_out) {
    return "codex_timed_out";
  }
  if (result.code === null && !result.signal) {
    return "codex_not_started";
  }
  // The desktop app holds the chat: waiting would not help.
  if (/already has an active writer/i.test(`${result.stderr}\n${result.stdout}`)) {
    return "chat_in_use";
  }
  // The chat is gone: it was deleted, or its record was lost. Codex starts
  // no new chat in this case.
  if (/no rollout found for thread id/i.test(result.stderr)) {
    return "chat_not_found";
  }
  // The user put the chat away in Codex, where it can be brought back.
  if (/session \S+ is archived\b/i.test(result.stderr)) {
    return "chat_archived";
  }
  return "codex_failed";
}

// Why a noted chat is not asked, in words.
const NOT_ASKED = {
  chat_saw_outside_tool: "a tool outside Codex's limits was used in this chat before",
  chat_unsettled: "the last run on this chat is not known to have ended, so a tool outside Codex's limits may have been used in it",
  unreadable_note: "the note of chats that must not be asked again exists but cannot be read",
};

const CANCELLED = { reason: "cancelled", detail: "stopped because the run was cancelled" };
const NOT_REGISTERED = { reason: "not_registered", detail: "no project chat is registered for this repository" };
const PROJECT_CHAT_BUSY = { result: "failed", reason: "project_chat_busy", detail: "another helper run is still using the project chat" };
const unreadableNote = (problem) => ({ reason: problem, detail: "the note of project chats exists but cannot be read, or its entry for this repository is not understood" });

// Why no model may be started in `cwd`, as { reason, detail }, or null: a tool
// outside the limits would be given to it, or that cannot be ruled out.
async function cannotStart(launch) {
  const { cancelled, items } = await outsideTools(launch);
  if (cancelled) {
    return CANCELLED;
  }
  const open = items.filter(({ ok }) => !ok).map((found) => `${found.name}: ${found.actual}${found.detail ? ` (${found.detail})` : ""}`);
  return open.length === 0 ? null : { reason: "outside_tools_not_ruled_out", detail: open.join("; ").slice(0, 300) };
}

const lockName = (kind, text) => `${kind}-${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;

// Runs `action` while holding the lock of one pull request. Everything that
// reads the note of that pull request, acts on it, and writes the outcome
// back runs under this lock, so that two runs never act on the same reading.
// Returns what `withLock` returns.
export function withPullRequestLock(repository, number, action, { home, lock = {} }) {
  return withLock(home, lockName("pr-chat", `${repository.toLowerCase()}#${number}`), action, lock);
}

// A text of a run with the id of its chat hidden, so that the event log, and
// the copy of the answer in the run log, can be kept and passed around like
// any other result. The id itself is looked for, in either case, wherever it
// stands: also where other digits of the same shape run on into it.
function hideChatId(text, chatId) {
  return chatId === null ? text : text.replace(new RegExp(chatId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "<chat>");
}

// What the record of the chat says, or { problem }.
async function chatRecord(chatId, source, evidence = false) {
  try {
    return await readChatRecord(chatId, { evidence, home: codexHome(source ?? process.env) });
  } catch {
    return { problem: "record_unreadable" };
  }
}

// The model of the run between two readings of the record of its chat, or
// null when they do not show it. The record of a resumed chat also holds the
// turns of earlier runs, and those say nothing about this one.
function modelOfRun(before, after) {
  if (before.problem || after.problem) {
    return null;
  }
  const turn = after.turns.at(-1);
  return turn === undefined || before.turns.some(({ id }) => id === turn.id) ? null : turn.model;
}

// Notes after a run whether its chat may be asked again. A chat in which a tool
// outside the limits was used holds what the tool returned, so it is never
// resumed, whether or not that run ended well. A chat that is resumed is noted
// before its run, and that note is taken back here only when the whole log of
// the run shows no such tool. So a chat is not resumed either when its last run
// was stopped, or when the end of that run could not be noted. A new chat is
// noted here, because its id is not known before. Returns true when the chat
// must not be resumed and that could not be noted.
async function noteAfterRun({ result, resumeId, chatId, outside, whole }, { home, now }) {
  if (outside !== null) {
    const chats = [...new Set([resumeId?.toLowerCase(), chatId])].filter(isChatId);
    let unnoted = false;
    for (const id of chats) {
      unnoted = !(await written(stopChat(id, { home, now }))) || unnoted;
    }
    return unnoted;
  }
  if (resumeId === null) {
    return chatId !== null && !whole && !(await written(noteAsking(chatId, { home, now })));
  }
  if (whole && (chatId === resumeId.toLowerCase() || result.stdout.trim() === "")) {
    await written(noteSettled(resumeId, { home }));
  }
  return false;
}

// One run of Codex in `cwd`. Returns { ok, chat_id, last_message,
// logged_message, mentions_chat, events } or { ok: false, chat_id, reason,
// detail, events }. `chat_id` is for the caller's note only: the chat Codex
// reported, or null. `events` is what Codex printed about the run, and
// `logged_message` the answer, both for the run log. Codex gives the id of
// the chat to the commands it runs, so an answer can name it: then
// `mentions_chat` is true, and `logged_message` has the id hidden. With `record`, a run that
// ended well also returns what the record of the chat says: `shown`, what
// the model was given as tool output ({ texts } or { problem }), and `used`,
// the model that answered ({ model, reasoning_effort }, or null when the
// record does not say so for this run). `unnoted: true` is what
// `noteAfterRun` returns.
async function runChat({ home, scope, implementer, requireIndependent = false, protectedChat, now = () => new Date(), request, read, cwd, search, model = null, reasoningEffort = null, resumeId = null, environment = {}, record = false, source, platform, run, timeoutMs = CHAT_TIMEOUT_MS }) {
  const notStarted = (reason, why) => ({ ok: false, chat_id: null, reason, detail: why, events: "" });
  const why = resumeId === null ? null : await whyNotToAsk(resumeId, { home });
  if (why !== null) {
    return notStarted(why, NOT_ASKED[why]);
  }
  const outputFile = join(cwd, `bridge-last-message-${randomUUID()}.txt`);
  const args = execArguments({ read, cwd, search, model, reasoningEffort, resumeId, outputFile, platform });
  const guard = { home, source, implementer, protectedChat, scope };
  const required = requireIndependent || (resumeId === null ? Boolean(implementer) : await requiresIndependence(guard, resumeId));
  const unverified = () => notStarted(UNVERIFIED.reason, UNVERIFIED.detail);
  let before = { turns: [] };
  let result;
  try {
    const refusal = await cannotStart({ cwd, source, platform, run });
    if (refusal !== null) {
      return notStarted(refusal.reason, refusal.detail);
    }
    if (resumeId !== null && required) {
      before = await independentRecord(guard, resumeId);
      if (!before) return unverified();
    } else if (resumeId !== null && record) {
      before = await chatRecord(resumeId, source);
    }
    if (resumeId !== null && !(await written(noteAsking(resumeId, { home, now })))) {
      return notStarted("chat_not_noted", "it could not be noted that the chat is being asked, so it was not asked");
    }
    result = await runCodex(args, { source, extra: environment, cwd, input: `${request.trimEnd()}\n\n${searchNotice(search)}\n`, timeoutMs, platform, run });
  } catch (error) {
    if (error instanceof CodexError) {
      return notStarted(error.code, error.message);
    }
    throw error;
  }
  const chatId = startedChat(result.stdout);
  if (implementer && chatId === implementer.toLowerCase()) return unverified();
  const events = hideChatId(result.stdout, chatId);
  const outside = outsideTool(result.stdout);
  const whole = ranToItsEnd(result);
  const unnoted = await noteAfterRun({ result, resumeId, chatId, outside, whole }, { home, now });
  if (resumeId !== null && chatId !== null && chatId !== resumeId.toLowerCase()) {
    // Codex answered in another chat than the one that was asked for.
    return { ok: false, chat_id: chatId, reason: "unexpected_chat", detail: "Codex did not resume the noted chat", events };
  }
  if (outside !== null) {
    // The permission settings did not hold for that tool, so the answer may
    // contain something no reviewer was meant to see.
    const detail = `Codex used a tool outside its limits: ${outside.slice(0, 200)}${unnoted ? " (this could not be noted: do not register the chat again)" : ""}`;
    return { ok: false, chat_id: chatId, unnoted, reason: "outside_tool_used", detail, events };
  }
  if (result.cancelled || result.timed_out || result.code !== 0) {
    // A run that was stopped, for taking too long or on request, failed,
    // however it ended and whatever it left behind.
    return { ok: false, chat_id: chatId, unnoted, reason: failureReason(result), detail: detail(result), events };
  }
  if (chatId === null) {
    // Without the id there is no telling which chat answered. For a resumed
    // chat, the answer counts only when Codex names the chat that was asked.
    const what = resumeId === null ? "the id of the new chat" : "which chat it resumed";
    return { ok: false, chat_id: null, reason: "no_chat_id", detail: `Codex did not report ${what}`, events };
  }
  if (!whole) {
    // What the log does not show may be a tool outside the limits.
    return { ok: false, chat_id: chatId, unnoted, reason: "no_turn_end", detail: "Codex did not report the end of its turn", events };
  }
  let lastMessage;
  try {
    lastMessage = await readFile(outputFile, "utf8");
  } catch {
    return { ok: false, chat_id: chatId, reason: "no_answer", detail: "Codex did not write its last message", events };
  }
  const loggedMessage = hideChatId(lastMessage, chatId);
  const outcome = { ok: true, chat_id: chatId, last_message: lastMessage, logged_message: loggedMessage, mentions_chat: loggedMessage !== lastMessage, events };
  // A fresh Claude-initiated exec can establish the same evidence. Never
  // bootstrap it from a legacy resume, whose previous turns are unknown.
  const track = required || resumeId === null;
  const kept = track || record ? await chatRecord(chatId, source, track) : null;
  if (track) {
    outcome.protectedChat = await keepIndependent(guard, chatId, before, kept);
    if (required && !outcome.protectedChat) {
      return notStarted("independence_changed", "cannot verify one independent turn in the chat record");
    }
  }
  if (record || implementer) {
    const ranWith = modelOfRun(before, kept);
    outcome.shown = kept.problem ? { problem: kept.problem } : { texts: kept.texts };
    const moved = movedTo(result.stdout);
    outcome.used = moved === null ? ranWith : { model: moved, reasoning_effort: ranWith?.reasoning_effort ?? null };
  }
  return outcome;
}

// Waits for a change to a note. Returns false when it could not be written.
async function written(change) {
  try {
    await change;
    return true;
  } catch {
    return false;
  }
}

// What a run that ended well gives back to the caller of a chat function.
const answered = (outcome, extra = {}) => ({ result: "ok", ...extra, last_message: outcome.last_message, logged_message: outcome.logged_message, mentions_chat: outcome.mentions_chat, events: outcome.events, ...(outcome.shown ? { shown: outcome.shown, used: outcome.used, independenceVerified: outcome.protectedChat === true } : {}) });

const failed = (outcome, extra = {}) => ({ result: "failed", reason: outcome.reason, detail: outcome.detail, events: outcome.events, ...extra });

// Why the project chat `chatId` must not be asked, or null. While a run asks
// it, the chat has the same note as one whose run was killed. Only that the
// run still keeps its lock tells that nothing is wrong with the chat.
async function whyProjectChatIsNotAsked(chatId, { home }) {
  const look = () => whyNotToAsk(chatId, { home });
  const why = await look();
  if (why !== "chat_unsettled") {
    return why;
  }
  const locked = await withLock(home, lockName("project-chat", chatId), look, { waitMs: IN_USE_WAIT_MS });
  if (!locked.busy) {
    return locked.value;
  }
  const now = await look();
  return now === "chat_unsettled" ? null : now;
}

// A path without the prefix that Windows has for long ones.
const plainPath = (path) => path.replace(/^\\\\\?\\(UNC\\)?/i, (_, share) => (share ? "\\\\" : ""));

// Which folder of Codex's own, given by its names `homes`, holds the chat in
// the file `path`: `sessions`, `archived_sessions`, or null for neither. Codex
// writes some paths with the prefix for long ones.
export function chatFolder(path, homes) {
  if (typeof path !== "string") {
    return null;
  }
  for (const home of homes) {
    const [folder, ...rest] = relative(plainPath(home), plainPath(path)).split(/[\\/]/);
    if (rest.length > 0 && ["sessions", "archived_sessions"].includes(folder)) {
      return folder;
    }
  }
  return null;
}

// Why the project chat of `repository` cannot be asked, as
// { reason, detail, revision }, or null. `revision` is the revision of the
// registration that was read, which removing it is tied to; it is left out
// when the note cannot be read. This starts no model: Codex is asked
// in `cwd` whether it still has the chat. An answer that is not understood
// does not say that it has.
export async function whyNoProjectChat({ repository, cwd, implementer, requireIndependent = false, home = bridgeHome(), source, platform, run }) {
  const { chatId, revision, problem, protectedChat } = await readProjectChatId(repository, { home });
  if (problem) {
    return unreadableNote(problem);
  }
  if (chatId === null) {
    return { ...NOT_REGISTERED, revision };
  }
  const guard = { home, source, implementer, scope: repository, protectedChat };
  if ((requireIndependent || await requiresIndependence(guard, chatId)) && !(await independentRecord(guard, chatId))) {
    return { ...UNVERIFIED, revision };
  }
  const why = await whyChatCannotBeAsked(chatId, { cwd, home, source, platform, run });
  return why === null ? null : { ...why, revision };
}

// Why the registered project chat `chatId` cannot be asked, or null. That it
// must not be asked again comes before what Codex says of it, also when Codex
// no longer has it: no new chat is started in its place. So the note is
// looked at before Codex is asked, and again after, because another run may
// write it meanwhile.
async function whyChatCannotBeAsked(chatId, { home, ...launch }) {
  const stopped = async () => {
    const why = await whyProjectChatIsNotAsked(chatId, { home });
    return why === null ? null : { reason: why, detail: NOT_ASKED[why] };
  };
  const before = await stopped();
  if (before !== null) {
    return before;
  }
  const said = await whatCodexSaysOfChat(chatId, launch);
  return said === CANCELLED ? said : ((await stopped()) ?? said);
}

// Why Codex says that the registered project chat `chatId` cannot be asked,
// or null.
async function whatCodexSaysOfChat(chatId, { cwd, source, platform, run }) {
  let asked;
  try {
    asked = await askAppServer("thread/read", { threadId: chatId, includeTurns: false }, { cwd, source, platform, run });
  } catch (error) {
    if (error instanceof CodexError) {
      return { reason: error.code, detail: error.message };
    }
    throw error;
  }
  if (asked.cancelled) {
    return CANCELLED;
  }
  const { result, error } = asked.answer ?? {};
  const said = typeof error?.message === "string" ? hideChatIds(error.message).slice(0, 300) : null;
  if (said !== null && /^thread not loaded\b/i.test(said)) {
    return { reason: "chat_not_found", detail: "Codex does not have the registered project chat" };
  }
  if (typeof result?.thread?.id !== "string" || result.thread.id.toLowerCase() !== chatId) {
    return { reason: "project_chat_not_confirmed", detail: said ?? whyNotEnded(asked) ?? "Codex did not tell whether it has the chat" };
  }
  // Codex still shows a chat that was archived, but does not resume it. Only
  // the place it keeps the chat in tells the two apart.
  const codex = codexHome(source ?? process.env);
  const folder = chatFolder(result.thread.path, [codex, await realpath(codex).catch(() => codex)]);
  if (folder === null) {
    return { reason: "project_chat_not_confirmed", detail: "Codex did not tell whether the chat is archived" };
  }
  if (folder === "archived_sessions") {
    return { reason: "chat_archived", detail: "the registered project chat is archived in Codex" };
  }
  return null;
}

// Sends one request to the project chat of `repository`. Requests for one
// repository are made one at a time, and so are those to one chat. The working
// root is a scratch folder that is removed afterwards.
//
// Without `create`, only a registered chat is asked. With it, a new chat is
// started when none is registered, or when Codex says that the registered one
// is gone, and the request is its first message. Whether one is registered is
// read once it is this run's turn, so that two runs that find none start one
// chat between them, and a run without `create`, as the report of a merge,
// waits for a run that is starting the first chat and then asks that one. The new chat is registered only when its run ended well
// and `accept` says yes to what it answered, and only while the registration
// is still what it was: one the user made or removed meanwhile is kept. A run
// waits for another one of the same repository longer than that one can take.
//
// Returns { result: "ok", project_chat, last_message, events } or
// { result: "failed", reason, detail, events, project_chat }. `project_chat`
// says which chat was asked: `resumed` (with `revision`, the revision of the
// registration that was read), `new`, or `replaced` (a new chat in
// place of one that is gone), or `none` when a new chat was to be started
// and Codex did not say that it started one. For a new chat, `registered`
// says whether it was registered. With `record: true`, an "ok" result also has `shown` and
// `used` (see runChat).
//
// With `choose`, the model is chosen once it is clear that Codex is asked:
// `choose` returns { model, reasoning_effort } or { problem }. Nothing that
// only asking Codex needs, the scratch folder included, is made before then,
// so that a run without a chat to ask ends as `not_registered` whatever else
// would fail.
export async function askProjectChat({ repository, request, search, read = [], home = bridgeHome(), now = () => new Date(), tmpRoot = tmpdir(), lock = {}, create = false, accept = async () => true, choose, ...launch }) {
  const { problem } = await readProjectChatId(repository, { home });
  if (problem) {
    return { result: "failed", ...unreadableNote(problem) };
  }
  const { longestRunMs = CHAT_TIMEOUT_MS, marginMs = PROJECT_WAIT_MARGIN_MS, ...waitOptions } = lock;
  const waiting = { waitMs: Math.max(longestRunMs, launch.timeoutMs ?? CHAT_TIMEOUT_MS) + marginMs, ...waitOptions };
  const inTurn = async () => {
    const current = await readProjectChatId(repository, { home });
    if (current.problem) {
      return { result: "failed", ...unreadableNote(current.problem) };
    }
    if (current.chatId === null && !create) {
      return { result: "failed", ...NOT_REGISTERED };
    }
    let chosen = {};
    if (choose) {
      const choice = await choose();
      if (choice.problem) {
        return { result: "failed", reason: choice.problem, detail: "the local settings file cannot be read, or holds something that is not understood" };
      }
      chosen = { model: choice.model, reasoningEffort: choice.reasoning_effort };
    }
    const scratch = await makeScratch(tmpRoot, "chat");
    try {
      return await askInTurn(current, (extra) => runChat({ ...launch, ...chosen, scope: repository, home, now, request, read, cwd: scratch.path, search, ...extra }));
    } finally {
      await scratch.remove();
    }
  };
  // What this run does in its turn, with `ask` to run Codex in it.
  const askInTurn = async (current, ask) => {
    // A new chat, registered in place of what was read: `replacing` (an id,
    // or null for none) as it stood at `revision`.
    const start = async ({ chatId: replacing, revision }, mode) => {
      const outcome = await ask({});
      if (!outcome.ok) {
        // Only a chat that Codex said it started was created.
        return failed(outcome, { project_chat: outcome.chat_id === null ? "none" : mode, registered: false });
      }
      const value = answered(outcome, { project_chat: mode });
      const registered = (await accept(value)) && (await written(writeProjectChat(repository, outcome.chat_id, { home, now, replacing, revision, protectedChat: outcome.protectedChat })));
      return { ...value, registered };
    };
    if (current.chatId === null) {
      return start(current, "new");
    }
    const resumed = await withLock(home, lockName("project-chat", current.chatId), () => ask({ resumeId: current.chatId, protectedChat: current.protectedChat }), waiting);
    if (resumed.busy) {
      return PROJECT_CHAT_BUSY;
    }
    const outcome = resumed.value;
    if (create && outcome.reason === "chat_not_found") {
      // Codex has no record of the chat, and started none in its place.
      return start(current, "replaced");
    }
    const asked = { project_chat: "resumed", revision: current.revision };
    return outcome.ok ? answered(outcome, asked) : failed(outcome, asked);
  };
  const locked = await withLock(home, lockName("project-repository", repository.toLowerCase()), inTurn, waiting);
  return locked.busy ? PROJECT_CHAT_BUSY : locked.value;
}

// Keeps a change to the note of a pull request. Returns false when it could
// not be written. It never throws: it runs after something that cannot be
// taken back (a chat was started or deleted, a report was sent), and the
// result of that must still be returned.
export async function keepInNote(repository, number, change, { home }) {
  try {
    await updatePullRequestChat(repository, number, change, { home });
    return true;
  } catch {
    return false;
  }
}

// Sends one request to the temporary chat of a pull request. The chat noted
// for this repository and number is resumed; when there is none, a new chat
// is started and its id is noted. `replace` starts a new chat even when one
// is noted, for a chat that was lost; the old one is not deleted.
// `earlierChatMayRemain` records that an older chat of this pull request may
// still exist although the note does not know it. Requests for one pull
// request are made one at a time.
// Returns { result: "ok", mode, last_message, events } or
// { result: "failed", mode, reason, detail, events }. With `record: true`,
// an "ok" result also has `shown` and `used` (see runChat).
export async function askPullRequestChat({ repository, number, home = bridgeHome(), lock = {}, ...rest }) {
  const locked = await withPullRequestLock(repository, number, () => askNotedChat({ repository, number, home, ...rest }), { home, lock });
  if (locked.busy) {
    return { result: "failed", mode: "none", reason: "chat_busy", detail: "another helper run is still using the chat of this pull request" };
  }
  return locked.value;
}

// The same, for a caller that already holds the lock of the pull request.
export async function askNotedChat({ repository, number, request, search, read = [], cwd, replace = false, earlierChatMayRemain = false, home = bridgeHome(), now = () => new Date(), ...launch }) {
  {
    const { entry, problem } = await readPullRequestChat(repository, number, { home });
    if (problem) {
      // Without a readable note the new chat's id could not be kept.
      return { result: "failed", mode: "none", reason: problem, detail: "the note of temporary chats exists but cannot be read" };
    }
    const noted = entry && isChatId(entry.chat_id) ? entry.chat_id : null;
    if (noted !== null && !replace) {
      const outcome = await runChat({ ...launch, scope: repository + '#' + number, home, now, request, read, cwd, search, resumeId: noted, protectedChat: entry.independence_required });
      if (outcome.reason === "unexpected_chat") {
        // Codex started another chat instead. It is not used, and the note
        // says that a chat the helper does not track may remain.
        await keepInNote(repository, number, (current) => ({ ...current, earlier_chat_may_remain: true }), { home });
      }
      return outcome.ok ? answered(outcome, { mode: "resumed" }) : failed(outcome, { mode: "resumed" });
    }
    const outcome = await runChat({ ...launch, scope: repository + '#' + number, home, now, request, read, cwd, search });
    if (outcome.chat_id !== null) {
      // Noted even when the run failed, so that the chat can be resumed or
      // deleted later instead of being left behind unknown. The one exception
      // is a chat that must not be resumed and could not be noted as such:
      // its id is dropped, and only that a chat may remain is noted.
      const droppedId = outcome.unnoted === true;
      const kept = await keepInNote(
        repository,
        number,
        (current) => ({
          chat_id: droppedId ? null : outcome.chat_id,
          ...(outcome.protectedChat || launch.implementer || launch.requireIndependent ? { independence_required: true } : {}),
          created_at: now().toISOString(),
          earlier_chat_may_remain: Boolean(droppedId || earlierChatMayRemain || isChatId(current?.chat_id) || current?.earlier_chat_may_remain),
        }),
        { home },
      );
      if (!kept && outcome.reason !== "outside_tool_used") {
        return { result: "failed", mode: "new", reason: "chat_not_noted", detail: "a new chat was started but its id could not be written to the note" };
      }
    }
    return outcome.ok ? answered(outcome, { mode: "new" }) : failed(outcome, { mode: "new" });
  }
}

// Whether an older chat of the pull request may remain: true when something
// says so, and null when nothing does. Never false: a chat whose run posted
// nothing and whose note was lost left no trace, so none can be ruled out.
const earlierChat = (entry) => (entry?.earlier_chat_may_remain ? true : null);

// Deletes the temporary chat noted for a pull request, and nothing else.
// Returns { result, earlier_chat_may_remain } where result is `deleted`,
// `already_deleted`, `none_noted`, or `not_deleted` with a reason.
export async function deletePullRequestChat({ repository, number, home = bridgeHome(), lock = {}, ...rest }) {
  const locked = await withPullRequestLock(repository, number, () => deleteNotedChat({ repository, number, home, ...rest }), { home, lock });
  if (locked.busy) {
    const { entry } = await readPullRequestChat(repository, number, { home });
    return { result: "not_deleted", reason: "chat_busy", detail: "another helper run is still working on this pull request", earlier_chat_may_remain: earlierChat(entry) };
  }
  return locked.value;
}

// The same, for a caller that already holds the lock of the pull request.
export async function deleteNotedChat({ repository, number, implementer, requireIndependent = false, home = bridgeHome(), now = () => new Date(), source, platform, run, timeoutMs = DELETE_TIMEOUT_MS }) {
  const { entry, problem } = await readPullRequestChat(repository, number, { home });
  const remains = earlierChat(entry);
  if (entry?.deleted_at) {
    return { result: "already_deleted", earlier_chat_may_remain: remains };
  }
  if (!entry || !isChatId(entry.chat_id)) {
    // No id was noted, so nothing is deleted. The note may have been lost,
    // and this pull request was reviewed or it would not be closed: a chat
    // may remain.
    return { result: "none_noted", ...(problem ? { reason: problem } : {}), earlier_chat_may_remain: true };
  }
  // A project chat is never deleted, whatever the note of temporary chats
  // says. When the registrations cannot be read, the answer is unknown and
  // nothing is deleted.
  const project = await isProjectChat(entry.chat_id, { home });
  if (project.registered || project.problem) {
    return { result: "not_deleted", reason: project.registered ? "is_project_chat" : project.problem, earlier_chat_may_remain: remains };
  }
  const guard = { home, source, implementer, scope: repository + "#" + number, protectedChat: entry.independence_required };
  if ((requireIndependent || await requiresIndependence(guard, entry.chat_id)) && !(await independentRecord(guard, entry.chat_id))) {
    return { result: "not_deleted", ...UNVERIFIED, earlier_chat_may_remain: remains };
  }
  let result;
  try {
    result = await runCodex(["delete", entry.chat_id, "--force"], { source, platform, run, timeoutMs });
  } catch (error) {
    if (error instanceof CodexError) {
      return { result: "not_deleted", reason: error.code, detail: error.message, earlier_chat_may_remain: remains };
    }
    throw error;
  }
  if (result.cancelled || result.timed_out || result.code !== 0) {
    // Codex gives the same answer for a chat that is gone and for one it
    // could not delete, so this is reported as not confirmed. A run that was
    // stopped, for taking too long or on request, is not confirmed either,
    // however it ended.
    const reason = result.cancelled ? "cancelled" : result.timed_out ? "codex_timed_out" : "delete_failed";
    return { result: "not_deleted", reason, detail: detail(result), earlier_chat_may_remain: remains };
  }
  const kept = await keepInNote(repository, number, (current) => ({ ...current, chat_id: null, deleted_at: now().toISOString() }), { home });
  return { result: "deleted", ...(kept ? {} : { noted: false }), earlier_chat_may_remain: remains };
}
