// Talking to Codex chats: the temporary chat of a pull request and the
// project chat of a repository. Every run, new or resumed, is given the same
// permission settings, a working root fixed to a scratch folder, the reduced
// environment, and an explicit web search setting. A chat is resumed or
// deleted only by the id in the local note; chats are never looked up by name
// or title. No function here returns a chat id.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexError, PERMISSION_PROFILE, permissionOptions, runCodex, tomlString } from "./codex.mjs";
import { bridgeHome, isChatId, readProjectChatId, readPullRequestChat, RegistryError, updatePullRequestChat } from "./registry.mjs";

export const SEARCH_SETTINGS = ["live", "disabled"];

const CHAT_TIMEOUT_MS = 30 * 60_000;
const DELETE_TIMEOUT_MS = 60_000;
const LOCK_WAIT_MS = 15 * 60_000;
const LOCK_POLL_MS = 2_000;
// A lock older than this is treated as left behind by a stopped run.
const LOCK_MAX_AGE_MS = 6 * 60 * 60_000;
// A lock file that stays unreadable this long was left half-written.
const LOCK_UNREADABLE_MS = 30_000;

// The line added after the request, so that what the request says about web
// search always matches the setting Codex was started with.
export function searchNotice(search) {
  return search === "live"
    ? "（ヘルパーからの補足）この依頼では、Web 検索を使えます。"
    : "（ヘルパーからの補足）この依頼では、Web 検索を使えません。";
}

// Arguments for `codex exec`, for a new chat or for resuming `resumeId`. The
// request is read from standard input. `search` has no default on purpose:
// the caller must decide, and Codex's own default is never relied on.
export function execArguments({ read = [], cwd, search, resumeId = null, outputFile, platform = process.platform }) {
  if (!SEARCH_SETTINGS.includes(search)) {
    throw new TypeError("the web search setting must be given as live or disabled");
  }
  if (resumeId !== null && !isChatId(resumeId)) {
    throw new TypeError("a chat can be resumed only by its id");
  }
  return [
    "exec",
    "--ignore-user-config",
    ...permissionOptions({ read, write: [cwd], platform }),
    "-c",
    `default_permissions=${tomlString(PERMISSION_PROFILE)}`,
    "-c",
    `web_search=${tomlString(search)}`,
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

// The id in the `thread.started` event of the JSON output, or null.
function startedChat(stdout) {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes('"thread.started"')) {
      continue;
    }
    try {
      const event = JSON.parse(line);
      if (event?.type === "thread.started" && isChatId(event.thread_id)) {
        return event.thread_id.toLowerCase();
      }
    } catch {
      // not an event line
    }
  }
  return null;
}

// The first line of what Codex said on failure, with chat ids removed.
function detail(result) {
  const line = result.stderr.trim().split(/\r?\n/)[0] || `exit code ${result.code}`;
  return line.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<chat>").slice(0, 300);
}

function failureReason(result) {
  if (result.timed_out) {
    return "codex_timed_out";
  }
  if (result.code === null) {
    return "codex_not_started";
  }
  // The desktop app holds the chat: waiting would not help.
  if (/already has an active writer/i.test(`${result.stderr}\n${result.stdout}`)) {
    return "chat_in_use";
  }
  return "codex_failed";
}

// One run of Codex in `cwd`. Returns { ok, chat_id, last_message } or
// { ok: false, chat_id, reason, detail }. `chat_id` is for the caller's note
// only.
async function runChat({ request, read, cwd, search, resumeId = null, source, platform, run, timeoutMs = CHAT_TIMEOUT_MS }) {
  const outputFile = join(cwd, `bridge-last-message-${randomUUID()}.txt`);
  const args = execArguments({ read, cwd, search, resumeId, outputFile, platform });
  let result;
  try {
    result = await runCodex(args, { source, cwd, input: `${request.trimEnd()}\n\n${searchNotice(search)}\n`, timeoutMs, platform, run });
  } catch (error) {
    if (error instanceof CodexError) {
      return { ok: false, chat_id: null, reason: error.code, detail: error.message };
    }
    throw error;
  }
  const chatId = startedChat(result.stdout);
  if (result.code !== 0) {
    return { ok: false, chat_id: chatId, reason: failureReason(result), detail: detail(result) };
  }
  if (resumeId !== null && chatId !== null && chatId !== resumeId.toLowerCase()) {
    // Codex answered in another chat than the one that was asked for.
    return { ok: false, chat_id: null, reason: "unexpected_chat", detail: "Codex did not resume the noted chat" };
  }
  if (resumeId === null && chatId === null) {
    return { ok: false, chat_id: null, reason: "no_chat_id", detail: "Codex did not report the id of the new chat" };
  }
  let lastMessage;
  try {
    lastMessage = await readFile(outputFile, "utf8");
  } catch {
    return { ok: false, chat_id: chatId, reason: "no_answer", detail: "Codex did not write its last message" };
  }
  return { ok: true, chat_id: chatId, last_message: lastMessage };
}

const failed = (outcome, extra = {}) => ({ result: "failed", reason: outcome.reason, detail: outcome.detail, ...extra });

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// Runs `action` while holding a lock file, so that two helper runs do not
// talk to the same chat at once. Waits for another run to finish, up to
// `waitMs`; returns { busy: true } when the wait ran out.
export async function withLock(home, name, action, { waitMs = LOCK_WAIT_MS, pollMs = LOCK_POLL_MS, now = Date.now } = {}) {
  const directory = join(home, "locks");
  const path = join(directory, `${name}.lock`);
  await mkdir(directory, { recursive: true });
  const deadline = now() + waitMs;
  for (;;) {
    let handle;
    try {
      handle = await open(path, "wx", 0o600);
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
      let holder = null;
      try {
        holder = JSON.parse(await readFile(path, "utf8"));
      } catch {
        // being written, or left unreadable
      }
      let stale;
      if (holder === null) {
        const written = await stat(path).then((info) => info.mtimeMs, () => null);
        stale = written !== null && Date.now() - written > LOCK_UNREADABLE_MS;
      } else {
        stale = !Number.isInteger(holder.pid) || !alive(holder.pid) || !(now() - Date.parse(holder.started_at) <= LOCK_MAX_AGE_MS);
      }
      if (stale) {
        await rm(path, { force: true });
        continue;
      }
      if (now() >= deadline) {
        return { busy: true };
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      continue;
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, started_at: new Date(now()).toISOString() }));
      await handle.close();
      return { busy: false, value: await action() };
    } finally {
      await rm(path, { force: true });
    }
  }
}

// Sends one request to the registered project chat of `repository`. Requests
// to a project chat are made one at a time. The working root is a scratch
// folder that is removed afterwards.
// Returns { result: "ok", last_message } or { result: "failed", reason, detail }.
export async function askProjectChat({ repository, request, search, read = [], home = bridgeHome(), tmpRoot = tmpdir(), lock = {}, ...launch }) {
  const chatId = await readProjectChatId(repository, { home });
  if (chatId === null) {
    return { result: "failed", reason: "no_project_chat", detail: "no project chat is registered for this repository" };
  }
  const name = `project-chat-${createHash("sha256").update(chatId).digest("hex").slice(0, 16)}`;
  const cwd = await mkdtemp(join(tmpRoot, "bridge-chat-"));
  try {
    const locked = await withLock(home, name, () => runChat({ ...launch, request, read, cwd, search, resumeId: chatId }), lock);
    if (locked.busy) {
      return { result: "failed", reason: "project_chat_busy", detail: "another helper run is still using the project chat" };
    }
    return locked.value.ok ? { result: "ok", last_message: locked.value.last_message } : failed(locked.value);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

// Sends one request to the temporary chat of a pull request. The chat noted
// for this repository and number is resumed; when there is none, a new chat
// is started and its id is noted. `replace` starts a new chat even when one
// is noted, for a chat that was lost; the old one is not deleted.
// `earlierChatMayRemain` records that an older chat of this pull request may
// still exist although the note does not know it.
// Returns { result: "ok", mode, last_message } or { result: "failed", mode, reason, detail }.
export async function askPullRequestChat({ repository, number, request, search, read = [], cwd, replace = false, earlierChatMayRemain = false, home = bridgeHome(), now = () => new Date(), ...launch }) {
  const { entry, problem } = await readPullRequestChat(repository, number, { home });
  if (problem) {
    // Without a readable note the new chat's id could not be kept.
    return { result: "failed", mode: "none", reason: problem, detail: "the note of temporary chats exists but cannot be read" };
  }
  const noted = entry && isChatId(entry.chat_id) ? entry.chat_id : null;
  if (noted !== null && !replace) {
    const outcome = await runChat({ ...launch, request, read, cwd, search, resumeId: noted });
    return outcome.ok ? { result: "ok", mode: "resumed", last_message: outcome.last_message } : failed(outcome, { mode: "resumed" });
  }
  const outcome = await runChat({ ...launch, request, read, cwd, search });
  if (outcome.chat_id !== null) {
    // Noted even when the run failed, so that the chat can be resumed or
    // deleted later instead of being left behind unknown.
    try {
      await updatePullRequestChat(
        repository,
        number,
        (current) => ({
          chat_id: outcome.chat_id,
          created_at: now().toISOString(),
          earlier_chat_may_remain: Boolean(earlierChatMayRemain || noted !== null || current?.earlier_chat_may_remain),
        }),
        { home },
      );
    } catch (error) {
      if (!(error instanceof RegistryError)) {
        throw error;
      }
      return { result: "failed", mode: "new", reason: "chat_not_noted", detail: error.message };
    }
  }
  return outcome.ok ? { result: "ok", mode: "new", last_message: outcome.last_message } : failed(outcome, { mode: "new" });
}

// Deletes the temporary chat noted for a pull request, and nothing else.
// Returns { result, earlier_chat_may_remain } where result is `deleted`,
// `already_deleted`, `none_noted`, or `not_deleted` with a reason.
export async function deletePullRequestChat({ repository, number, home = bridgeHome(), now = () => new Date(), source, platform, run, timeoutMs = DELETE_TIMEOUT_MS }) {
  const { entry, problem } = await readPullRequestChat(repository, number, { home });
  const remains = Boolean(entry?.earlier_chat_may_remain);
  if (entry?.deleted_at) {
    return { result: "already_deleted", earlier_chat_may_remain: remains };
  }
  if (!entry || !isChatId(entry.chat_id)) {
    // No id was noted, so nothing is deleted. A chat may remain.
    return { result: "none_noted", ...(problem ? { reason: problem } : {}), earlier_chat_may_remain: remains };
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
  if (result.code !== 0) {
    // Codex gives the same answer for a chat that is gone and for one it
    // could not delete, so this is reported as not confirmed.
    return { result: "not_deleted", reason: result.timed_out ? "codex_timed_out" : "delete_failed", detail: detail(result), earlier_chat_may_remain: remains };
  }
  try {
    await updatePullRequestChat(repository, number, (current) => ({ ...current, chat_id: null, deleted_at: now().toISOString() }), { home });
  } catch (error) {
    if (!(error instanceof RegistryError)) {
      throw error;
    }
    return { result: "deleted", noted: false, earlier_chat_may_remain: remains };
  }
  return { result: "deleted", earlier_chat_may_remain: remains };
}
