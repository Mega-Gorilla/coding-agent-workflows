// The local note of which Codex chat is the project chat of a repository.
// The note is a convenience, not a record of decisions: losing it only means
// the user registers the chat again. It lives outside every working tree and
// is never committed. The chat id is not printed by any command.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const NOTE = "project-chats.json";
const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class RegistryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RegistryError";
    this.code = code;
  }
}

function bridgeHome(env = process.env) {
  return env.CODING_AGENT_BRIDGE_HOME || join(homedir(), ".coding-agent-bridge");
}

export function isChatId(text) {
  return typeof text === "string" && CHAT_ID.test(text);
}

// Returns { note, problem }. `note` is null when there is no readable note.
async function readNote(home) {
  let text;
  try {
    text = await readFile(join(home, NOTE), "utf8");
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

// Returns { registered }. A missing or unreadable note means "not registered":
// the user registers the chat again. The chat id itself is not returned.
export async function readProjectChat(repository, { home = bridgeHome() } = {}) {
  const { note, problem } = await readNote(home);
  if (!note) {
    return problem ? { registered: false, problem } : { registered: false };
  }
  return { registered: isChatId(note.repositories?.[repository.toLowerCase()]?.chat_id) };
}

// Registers `chatId` as the project chat of `repository`. Returns { changed }.
// A note that exists but cannot be read is left alone: overwriting it would
// drop the entries of other repositories.
export async function writeProjectChat(repository, chatId, { home = bridgeHome(), now = () => new Date() } = {}) {
  if (!isChatId(chatId)) {
    throw new RegistryError("invalid_chat_id", "the chat id must be a UUID, as Codex prints it");
  }
  const { note, problem } = await readNote(home);
  if (problem) {
    throw new RegistryError(problem, `the note ${NOTE} exists but cannot be read; fix or remove it, then register again`);
  }
  const key = repository.toLowerCase();
  const next = { version: 1, ...note, repositories: { ...note?.repositories } };
  const normalized = chatId.toLowerCase();
  if (next.repositories[key]?.chat_id === normalized) {
    return { changed: false };
  }
  next.repositories[key] = { chat_id: normalized, registered_at: now().toISOString() };
  await mkdir(home, { recursive: true });
  // Write beside the note and rename, so a stop in the middle leaves the old
  // note intact.
  const temporary = join(home, `${NOTE}.${process.pid}.tmp`);
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, join(home, NOTE));
  return { changed: true };
}
