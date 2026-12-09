// The local note of which Codex chat is the project chat of a repository.
// The note is a convenience, not a record of decisions: losing it only means
// the user registers the chat again. It lives outside every working tree and
// is never committed. No command prints a chat id.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { withLock } from "./lock.mjs";

const PROJECT_NOTE = "project-chats.json";
const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOTE_LOCK_WAIT_MS = 10_000;
const NOTE_LOCK_POLL_MS = 25;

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

// Runs one read-change-write of the notes at a time. Without this, two runs
// that change different entries at once would each write back a note without
// the other's entry.
async function changeNotes(home, change) {
  await mkdir(home, { recursive: true });
  const locked = await withLock(home, "notes", change, { waitMs: NOTE_LOCK_WAIT_MS, pollMs: NOTE_LOCK_POLL_MS });
  if (locked.busy) {
    throw new RegistryError("note_busy", "another helper run kept the notes locked; try again");
  }
  return locked.value;
}

// Writes beside the note and renames, so a stop in the middle leaves the old
// note intact. On Windows the rename can fail for a moment while another
// program has the note open, so it is tried a few times.
async function writeNote(home, name, note) {
  const temporary = join(home, `${name}.${process.pid}.tmp`);
  await writeFile(temporary, `${JSON.stringify(note, null, 2)}\n`, { mode: 0o600 });
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(temporary, join(home, name));
      return;
    } catch (error) {
      if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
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

// Registers `chatId` as the project chat of `repository`. Returns { changed }.
export async function writeProjectChat(repository, chatId, { home = bridgeHome(), now = () => new Date() } = {}) {
  if (!isChatId(chatId)) {
    throw new RegistryError("invalid_chat_id", "the chat id must be a UUID, as Codex prints it");
  }
  return changeNotes(home, async () => {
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
  });
}
