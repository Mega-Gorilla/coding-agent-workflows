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

export async function registrationUnchanged({ home, repository, chatId, revision }) {
  const current = await readProjectChatId(repository, { home });
  return !current.problem && current.chatId === chatId && current.revision === revision;
}

// A missing or unreadable record can never create its own baseline.
// Read the conversation last so no file lookup follows it before dispatch.
export async function knownProject(options) {
  try {
    if (!(await registrationUnchanged(options))) return null;
    const saved = await readFile(file(options), "utf8");
    const { text } = await readRollout(options.chatId, { home: codexHome(options.source) });
    return text && hash(text) === saved ? text : null;
  } catch {
    return null;
  }
}

// Before the first turn_context Codex can send the environment as a user
// message. Check its paths and permissions against that context. An XML
// tag alone would let arbitrary instructions pass as environment details.
function environmentMessage(text, { cwd, permission_profile: profile }) {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const fs = profile?.file_system;
  if (!cwd || !fs?.entries || lines.length !== 7 || lines[0] !== "<environment_context>" || lines[6] !== "</environment_context>" ||
      lines[1] !== `<cwd>${cwd}</cwd>` || !/^<shell>[\w.-]+<\/shell>$/.test(lines[2]) ||
      !/^<current_date>\d{4}-\d\d-\d\d<\/current_date>$/.test(lines[3]) || !/^<timezone>[\w./+-]+<\/timezone>$/.test(lines[4])) return false;
  const entries = fs.entries.map(({ path, access }) => {
    const value = path.path ? `<path>${path.path}</path>` : `<special>:${path.value.kind}</special>`;
    return `<entry access="${access}">${value}</entry>`;
  }).join("");
  const roots = `<workspace_roots><root>${cwd}</root></workspace_roots>`;
  const permissions = `<permission_profile type="${profile.type}"><file_system type="${fs.type}">${entries}</file_system></permission_profile>`;
  return lines[5] === `<filesystem>${roots}${permissions}</filesystem>`;
}

// The one completed UserMessage and the one user input delivered to the
// model must agree with each other and with what the helper sent.
function ownTurn(text, chatId, first, input) {
  let meta = !first;
  let turn = null;
  let context = false;
  let environment;
  let shown;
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
    if (type === "turn_context" && p.turn_id === turn) {
      // Compaction can add further contexts during the turn.
      if (!context && environment !== undefined && !environmentMessage(environment, p)) return false;
      context = true;
    }
    if (type === "response_item" && p.role === "user") {
      const parts = p.content;
      if (p.type !== "message" || !Array.isArray(parts) || parts.length !== 1 ||
          parts[0].type !== "input_text" || typeof parts[0].text !== "string") return false;
      if (!context && environment === undefined) environment = parts[0].text;
      else if (context && shown === undefined) shown = parts[0].text;
      else return false;
    }
    if (type !== "event_msg") continue;
    if (p.type === "turn_aborted" || p.type === "user_message") return false;
    if (p.type === "item_completed" && p.item?.type === "UserMessage") {
      const parts = p.item.content;
      if (message || p.turn_id !== turn || !Array.isArray(parts) || parts.length !== 1 || parts[0].type !== "text" ||
          shown === undefined || shown !== parts[0].text || (input !== undefined && shown !== input)) return false;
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
    if (!checked || !(await registrationUnchanged(options))) return false;
    await mkdir(directory(options.home), { recursive: true });
    await writeFile(file(options), checked, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}
