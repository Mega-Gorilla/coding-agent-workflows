// Only ask a chat this helper started for the project and whose history
// still ends with the last turn the helper checked. A registration tells us
// where to look. It cannot establish that the chat was never used for work.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { codexHome, readRollout } from "./record.mjs";
import { readProjectChatId } from "./registry.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const directory = (home) => join(home, "logs", "project-history");
const file = ({ home, repository, chatId, revision }) =>
  join(directory(home), hash(JSON.stringify(["project", repository.toLowerCase(), chatId, revision])));

async function unchanged({ home, repository, chatId, revision }) {
  const current = await readProjectChatId(repository, { home });
  return current.chatId === chatId && current.revision === revision;
}

// A missing or unreadable record can never create its own baseline.
export async function knownProject(options) {
  try {
    const { text } = await readRollout(options.chatId, { home: codexHome(options.source) });
    if (!text || hash(text) !== await readFile(file(options), "utf8") || !(await unchanged(options))) return null;
    return text;
  } catch {
    return null;
  }
}

// Exactly one new, completed turn containing the input the helper sent.
// There can be more than one turn_context after compaction. Environment
// and Skill messages are not user input events.
function ownTurn(text, chatId, first, input) {
  let meta = !first;
  let turn = null;
  let context = false;
  let message = false;
  let ended = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const { type, payload: p } = JSON.parse(line);
    if (!p || !type) return false;
    if (type === "session_meta") {
      if (meta || p.id !== chatId || p.source !== "exec" || p.originator !== "codex_exec" ||
          p.forked_from_id || p.parent_thread_id || p.attached_to_thread_id || p.forkedFromId || p.parentThreadId || p.attachedToThreadId) return false;
      meta = true;
      continue;
    }
    if (!meta) return false;
    if (type === "event_msg" && p.type === "thread_settings_applied") continue;
    if (type === "event_msg" && p.type === "task_started") {
      if (turn || typeof p.turn_id !== "string" || !p.turn_id) return false;
      turn = p.turn_id;
      continue;
    }
    if (!turn || ended || (p.turn_id && p.turn_id !== turn) || (p.thread_id && p.thread_id !== chatId)) return false;
    if (type === "turn_context" && p.turn_id === turn) context = true;
    if (type !== "event_msg") continue;
    if (p.type === "turn_aborted" || p.type === "user_message") return false;
    if (p.type === "item_completed" && p.item?.type === "UserMessage") {
      const parts = p.item.content;
      if (message || p.turn_id !== turn || parts?.length !== 1 || parts[0].type !== "text" ||
          typeof parts[0].text !== "string" || (input !== undefined && parts[0].text !== input)) return false;
      message = true;
    }
    if (p.type === "task_complete") ended = p.turn_id === turn;
  }
  return context && message && ended;
}

export async function completedProjectTurn({ chatId, source }, previous, input) {
  try {
    const { text } = await readRollout(chatId, { home: codexHome(source) });
    if (!text?.startsWith(previous) || !ownTurn(text.slice(previous.length), chatId, !previous, input)) return null;
    return hash(text);
  } catch {
    return null;
  }
}

// Only the hash is kept. Losing or interrupting this write stops the next
// use of the chat. The current registration and conversation remain intact.
export async function rememberProject(options, digest) {
  try {
    const checked = digest ?? await completedProjectTurn(options, "");
    if (!checked || !(await unchanged(options))) return false;
    await mkdir(directory(options.home), { recursive: true });
    await writeFile(file(options), checked, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}
