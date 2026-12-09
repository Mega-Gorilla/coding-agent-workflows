// Local notes of which Codex chat belongs to what: the project chat of a
// repository, and the temporary chat of a pull request. The notes are a
// convenience, not a record of decisions: losing them only means the user
// registers the project chat again and the next review starts a new temporary
// chat. They live outside every working tree and are never committed. No
// command prints a chat id.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const PROJECT_NOTE = "project-chats.json";
const PULL_REQUEST_NOTE = "pr-chats.json";
const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class RegistryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RegistryError";
    this.code = code;
  }
}

export function bridgeHome(env = process.env) {
  return env.CODING_AGENT_BRIDGE_HOME || join(homedir(), ".coding-agent-bridge");
}

export function isChatId(text) {
  return typeof text === "string" && CHAT_ID.test(text);
}

// Returns { note, problem }. `note` is null when there is no readable note.
async function readNote(home, name) {
  let text;
  try {
    text = await readFile(join(home, name), "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? { note: null } : { note: null, problem: "unreadable_note" };
  }
  try {
    const note = JSON.parse(text);
    if (note === null || typeof note !== "object" || Array.isArray(note)) {
      return { note: null, problem: "unreadable_note" };
    }
    return { note };
  } catch {
    return { note: null, problem: "unreadable_note" };
  }
}

// Reads a note for a change. A note that exists but cannot be read is left
// alone: overwriting it would drop the entries of other repositories.
async function readNoteForChange(home, name) {
  const { note, problem } = await readNote(home, name);
  if (problem) {
    throw new RegistryError(problem, `the note ${name} exists but cannot be read; fix or remove it, then try again`);
  }
  return note;
}

// Writes beside the note and renames, so a stop in the middle leaves the old
// note intact.
async function writeNote(home, name, note) {
  await mkdir(home, { recursive: true });
  const temporary = join(home, `${name}.${process.pid}.tmp`);
  await writeFile(temporary, `${JSON.stringify(note, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, join(home, name));
}

// Returns { registered }. A missing or unreadable note means "not registered":
// the user registers the chat again. The chat id itself is not returned.
export async function readProjectChat(repository, { home = bridgeHome() } = {}) {
  const { note, problem } = await readNote(home, PROJECT_NOTE);
  if (!note) {
    return problem ? { registered: false, problem } : { registered: false };
  }
  return { registered: isChatId(note.repositories?.[repository.toLowerCase()]?.chat_id) };
}

// The id of the registered project chat, or null. For starting Codex only;
// the result must not be printed.
export async function readProjectChatId(repository, { home = bridgeHome() } = {}) {
  const { note } = await readNote(home, PROJECT_NOTE);
  const id = note?.repositories?.[repository.toLowerCase()]?.chat_id;
  return isChatId(id) ? id : null;
}

// Registers `chatId` as the project chat of `repository`. Returns { changed }.
export async function writeProjectChat(repository, chatId, { home = bridgeHome(), now = () => new Date() } = {}) {
  if (!isChatId(chatId)) {
    throw new RegistryError("invalid_chat_id", "the chat id must be a UUID, as Codex prints it");
  }
  const note = await readNoteForChange(home, PROJECT_NOTE);
  const key = repository.toLowerCase();
  const next = { version: 1, ...note, repositories: { ...note?.repositories } };
  const normalized = chatId.toLowerCase();
  if (next.repositories[key]?.chat_id === normalized) {
    return { changed: false };
  }
  next.repositories[key] = { chat_id: normalized, registered_at: now().toISOString() };
  await writeNote(home, PROJECT_NOTE, next);
  return { changed: true };
}

const pullRequestKey = (repository, number) => `${repository.toLowerCase()}#${number}`;

// The note entry of one pull request, or null. The entry is used only when
// the repository and the number stored inside it match the target: the key
// alone is not trusted. Returns { entry, problem }.
export async function readPullRequestChat(repository, number, { home = bridgeHome() } = {}) {
  const { note, problem } = await readNote(home, PULL_REQUEST_NOTE);
  const entry = note?.pull_requests?.[pullRequestKey(repository, number)];
  if (!entry || typeof entry !== "object" || entry.repository !== repository.toLowerCase() || entry.number !== number) {
    return problem ? { entry: null, problem } : { entry: null };
  }
  return { entry };
}

// Replaces the note entry of one pull request with `change(current)`, where
// `current` is the present entry or null. Returns the new entry.
export async function updatePullRequestChat(repository, number, change, { home = bridgeHome() } = {}) {
  const note = await readNoteForChange(home, PULL_REQUEST_NOTE);
  const key = pullRequestKey(repository, number);
  const stored = note?.pull_requests?.[key];
  const current = stored && typeof stored === "object" && stored.repository === repository.toLowerCase() && stored.number === number ? stored : null;
  const entry = { ...change(current), repository: repository.toLowerCase(), number };
  await writeNote(home, PULL_REQUEST_NOTE, { version: 1, ...note, pull_requests: { ...note?.pull_requests, [key]: entry } });
  return entry;
}
