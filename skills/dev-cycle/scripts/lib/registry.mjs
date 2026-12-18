// Local notes track the registered project chat, reports after a merge, and
// chats that must not be resumed. Legacy pull request ids are retained only
// to refuse project registration and reuse. A code review never resumes any chat.
// The last note lists chats that must not be asked again, and those
// that are being asked. Losing that one alone means that such a chat may be
// asked again. The notes live outside every working tree and are never
// committed. No command prints a chat id.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { withLock } from "./lock.mjs";

const PROJECT_NOTE = "project-chats.json";
const PULL_REQUEST_NOTE = "pr-chats.json";
const STOPPED_NOTE = "stopped-chats.json";
const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAT_ID_WITHIN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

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

// Whether a text holds something in the form of a chat id.
export function holdsChatId(text) {
  return CHAT_ID_WITHIN.test(text);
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

// Take the notes lock only once, before leaving any pending note. The final
// check runs after that write, immediately before dispatch. The project chat
// lock still covers the whole run, including the wait for the answer.
export async function startWhileRegistered(home, check, start, { resumeId = null, now = () => new Date() } = {}) {
  let noting = resumeId !== null;
  try {
    return await changeNotes(home, async () => {
      const undo = noting ? await noteAskingLocked(home, resumeId, now) : null;
      noting = false;
      let ready = false;
      try {
        ready = await check();
      } finally {
        if (!ready) await undo?.();
      }
      if (!ready) return null;
      const pending = Promise.resolve(start());
      pending.catch(() => {}); // The caller awaits it after releasing the lock.
      return { pending };
    });
  } catch (error) {
    if (noting) return { noted: false };
    throw error;
  }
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

const pullRequestKey = (repository, number) => `${repository.toLowerCase()}#${number}`;

// The entry is used only when the repository and the number stored inside it
// match the target: the key alone is not trusted.
function matchingEntry(note, repository, number) {
  const entry = note?.pull_requests?.[pullRequestKey(repository, number)];
  return entry && typeof entry === "object" && entry.repository === repository.toLowerCase() && entry.number === number ? entry : null;
}

// The registrations in a note of project chats. One that does not have the
// form this file gives it counts as a note that cannot be read: a new chat
// must never be registered over something that is not understood.
function registrations(note) {
  const repositories = note?.repositories === undefined ? {} : note.repositories;
  if (repositories === null || typeof repositories !== "object" || Array.isArray(repositories)) {
    throw new RegistryError("unreadable_note", `the note ${PROJECT_NOTE} exists but cannot be read; fix or remove it, then try again`);
  }
  return repositories;
}

// The mark of the registration of each repository. Every change of this
// helper writes a new random mark, also one that leaves the entry as it was
// (none registered, then a chat, then none again). `none` stands for a
// registration that no change of this helper wrote. A mark that does not have
// the form this file gives it counts as a note that cannot be read.
const MARK = /^[0-9a-f]{16}$/;

// A revision is what a registration is known by, so that a run can tell
// whether the registration it read is still the one there. It is taken from
// the mark and from the entry itself: whoever changes the entry changes it,
// also a version of this helper that keeps marks it does not know, and a
// hand that mends the note. A mark alone would not tell those changes, and an
// entry alone would not tell one that came back as it was. It is 16
// hexadecimal digits of a hash, from which the chat id cannot be found, so it
// may be printed; it is still not posted anywhere.
export const isRevision = (value) => typeof value === "string" && MARK.test(value);

function revisionOf(note, repositories, repository) {
  const key = repository.toLowerCase();
  // No entry is told from any entry: JSON never gives an empty text.
  const entry = Object.hasOwn(repositories, key) ? JSON.stringify(repositories[key]) : "";
  return createHash("sha256").update(`${markOf(note, repository)}\n${entry}`).digest("hex").slice(0, 16);
}

function markOf(note, repository) {
  const marks = note?.revisions === undefined ? {} : note.revisions;
  if (marks === null || typeof marks !== "object" || Array.isArray(marks)) {
    throw new RegistryError("unreadable_note", `the note ${PROJECT_NOTE} exists but cannot be read; fix or remove it, then try again`);
  }
  const key = repository.toLowerCase();
  if (!Object.hasOwn(marks, key)) {
    return "none";
  }
  if (typeof marks[key] !== "string" || !MARK.test(marks[key])) {
    throw new RegistryError("unreadable_note", `the mark of the registration of ${key} in the note ${PROJECT_NOTE} is not understood; fix or remove it, then try again`);
  }
  return marks[key];
}

// The note with the registration of `repository` set to `entry`, or removed
// for null, and a new mark for it.
function changed(note, repositories, repository, entry) {
  const key = repository.toLowerCase();
  const { [key]: _, ...others } = repositories;
  const before = markOf(note, repository);
  let mark = before;
  while (mark === before) {
    mark = randomBytes(8).toString("hex");
  }
  return { version: 1, ...note, repositories: entry === null ? others : { ...repositories, [key]: entry }, revisions: { ...(note?.revisions ?? {}), [key]: mark } };
}

// The id registered for `repository` in `repositories`, or null when there is
// no entry. An entry without an id in the form Codex prints is not taken for
// "not registered".
function registeredId(repositories, repository) {
  const key = repository.toLowerCase();
  if (!Object.hasOwn(repositories, key)) {
    return null;
  }
  const id = repositories[key]?.chat_id;
  if (!isChatId(id)) {
    throw new RegistryError("unreadable_note", `the entry of ${key} in the note ${PROJECT_NOTE} is not understood; register a chat again or remove the entry`);
  }
  return id.toLowerCase();
}

// Returns { chatId, revision } or { chatId: null, problem, revision }: the
// registered id, or null when there is none, and the revision of the
// registration. It is there also when only the entry of the repository is not
// understood, so that the user can agree to remove that entry. For starting
// Codex only; the id must not be printed.
async function projectChatEntry(repository, home) {
  const { note, problem } = await readNote(home, PROJECT_NOTE);
  if (problem) {
    return { chatId: null, problem };
  }
  const whenUnderstood = (read, extra = {}) => {
    try {
      return { value: read() };
    } catch (error) {
      if (error instanceof RegistryError) {
        return { failed: { chatId: null, problem: error.code, ...extra } };
      }
      throw error;
    }
  };
  const marked = whenUnderstood(() => {
    const repositories = registrations(note);
    return { repositories, revision: revisionOf(note, repositories, repository) };
  });
  if (marked.failed) {
    return marked.failed;
  }
  const { repositories, revision } = marked.value;
  const entry = whenUnderstood(() => registeredId(repositories, repository), { revision });
  return entry.failed ?? { chatId: entry.value, revision };
}

// Returns { registered, revision } or { registered: false, problem } (with
// `revision` when only the entry of the repository is not understood). A
// missing note, or one without an entry for the repository, means "not
// registered". `revision` is the revision of the registration, which removing
// it is tied to. The chat id itself is not returned.
export async function readProjectChat(repository, { home = bridgeHome() } = {}) {
  const { chatId, problem, revision } = await projectChatEntry(repository, home);
  if (problem) {
    return { registered: false, problem, ...(revision === undefined ? {} : { revision }) };
  }
  return { registered: chatId !== null, revision };
}

// The same, with the id of the registered project chat, or null. For starting
// Codex only; the id must not be printed.
export async function readProjectChatId(repository, { home = bridgeHome() } = {}) {
  return projectChatEntry(repository, home);
}

// Restoring an old PR note can make an existing registration unsafe, even
// when the note belongs to a different repository. Check again on resume.
async function rejectLegacyReviewChat(home, id) {
  const note = await readNoteForChange(home, PULL_REQUEST_NOTE);
  if (Object.values(note?.pull_requests ?? {}).some((entry) => typeof entry?.chat_id === "string" && entry.chat_id.toLowerCase() === id)) {
    throw new RegistryError("chat_is_temporary", "a legacy code review chat cannot be the project chat");
  }
}

// Registers `chatId` as the project chat of `repository`. Returns { changed }.
// Neither new nor legacy code-review chats may become project chats.
// Registration is also refused for any chat in which
// a tool outside the limits was used. A chat whose last run was never settled
// is accepted: registering it is how the user says to go on with it.
//
// With `replacing`, this is a registration that the helper makes by itself,
// of a chat it started. It is made only while the registration is still
// `replacing` (an id, or null for none) and has not been changed since the
// mark `revision` that was read with it, so that what the user registered or
// removed meanwhile is kept. It never settles a chat: only the user does that.
export async function writeProjectChat(repository, chatId, { home = bridgeHome(), now = () => new Date(), replacing, revision } = {}) {
  if (!isChatId(chatId)) {
    throw new RegistryError("invalid_chat_id", "the chat id must be a UUID, as Codex prints it");
  }
  if (replacing !== undefined && !isRevision(revision)) {
    throw new TypeError("a registration in place of another needs the revision of the registration it was read with");
  }
  return changeNotes(home, async () => {
    const note = await readNoteForChange(home, PROJECT_NOTE);
    const key = repository.toLowerCase();
    const repositories = registrations(note);
    const normalized = chatId.toLowerCase();
    const chats = stoppedChats(await readNoteForChange(home, STOPPED_NOTE));
    const why = whyStopped(chats, normalized);
    if (why === "chat_is_temporary") {
      throw new RegistryError(why, "a code review chat cannot be the project chat");
    }
    if (why === "chat_saw_outside_tool") {
      throw new RegistryError(why, "a tool outside Codex's limits was used in this chat, so it cannot be the project chat; register a new one");
    }
    if (replacing !== undefined) {
      if (registeredId(repositories, repository) !== (replacing === null ? null : replacing.toLowerCase()) || revisionOf(note, repositories, repository) !== revision) {
        throw new RegistryError("registration_changed", "the project chat was registered or removed meanwhile; that registration is kept");
      }
      if (why !== null) {
        throw new RegistryError(why, "the chat may not be asked again, so it is not registered");
      }
    }
    const settled = async () => {
      if (why !== null) {
        await writeStoppedChats(home, chats, normalized, null);
      }
    };
    await rejectLegacyReviewChat(home, normalized);
    if (repositories[key]?.chat_id === normalized) {
      await settled();
      return { changed: false };
    }
    const next = changed(note, repositories, repository, { chat_id: normalized, registered_at: now().toISOString(), ...(replacing === undefined ? {} : { started_by_helper: true }) });
    await settled();
    await writeNote(home, PROJECT_NOTE, next);
    return { changed: true };
  });
}

// Removes the registration of the project chat of `repository`, and nothing
// else: the chat itself stays in Codex. Returns { changed }. An entry that is
// not understood is removed too: that is how the user mends it.
//
// With `revision`, the revision that was read with the registration the user
// agreed to remove, it is removed only while it has not been changed since. A
// registration made meanwhile, in another session for example, is kept, and
// { changed: false, kept: true } is returned.
export async function removeProjectChat(repository, { home = bridgeHome(), revision } = {}) {
  if (revision !== undefined && !isRevision(revision)) {
    throw new TypeError("the revision of a registration is 16 hexadecimal digits");
  }
  return changeNotes(home, async () => {
    const note = await readNoteForChange(home, PROJECT_NOTE);
    const key = repository.toLowerCase();
    const repositories = registrations(note);
    if (revision !== undefined && revisionOf(note, repositories, repository) !== revision) {
      return { changed: false, kept: true };
    }
    if (!Object.hasOwn(repositories, key)) {
      return { changed: false };
    }
    await writeNote(home, PROJECT_NOTE, changed(note, repositories, repository, null));
    return { changed: true };
  });
}

// The entries in the note of the chats that must not be asked again. A note
// that does not have the form this file gives it counts as one that cannot be
// read.
function stoppedChats(note) {
  const chats = note === null ? {} : note.chats;
  if (chats === null || typeof chats !== "object" || Array.isArray(chats)) {
    throw new RegistryError("unreadable_note", `the note ${STOPPED_NOTE} exists but cannot be read; fix or remove it, then try again`);
  }
  return chats;
}

// Why a chat must not be asked, or null. `chat_unsettled`: a run asked it,
// and nothing says that it ran to its end without a tool outside the limits.
// Anything else in the note, also what is not understood, is taken for
// `chat_saw_outside_tool`.
function whyStopped(chats, chatId) {
  if (!Object.hasOwn(chats, chatId)) {
    return null;
  }
  const entry = chats[chatId];
  if (entry?.code_review === true) {
    return "chat_is_temporary";
  }
  return typeof entry?.asked_at === "string" && entry.stopped_at === undefined ? "chat_unsettled" : "chat_saw_outside_tool";
}

// Writes the note with another entry for `chatId`, or with none.
function writeStoppedChats(home, chats, chatId, entry) {
  const { [chatId]: _, ...others } = chats;
  return writeNote(home, STOPPED_NOTE, { version: 1, chats: entry === null ? others : { ...others, [chatId]: entry } });
}

// Replaces the entry of `chatId` with `change(why)`, where `why` is what
// `whyStopped` says. Nothing is written when that is undefined. The caller
// can undo the write only while still holding the same notes lock.
async function changeStoppedChatLocked(home, chatId, change) {
  const id = chatId.toLowerCase();
  const chats = stoppedChats(await readNoteForChange(home, STOPPED_NOTE));
  const entry = await change(whyStopped(chats, id));
  if (entry !== undefined) {
    await writeStoppedChats(home, chats, id, entry);
    return () => writeNote(home, STOPPED_NOTE, { version: 1, chats });
  }
}

async function changeStoppedChat(chatId, change, { home }) {
  await changeNotes(home, () => changeStoppedChatLocked(home, chatId, change));
}

// Why `chatId` must not be asked, or null: `chat_unsettled`,
// `chat_is_temporary`, `chat_saw_outside_tool`, or `unreadable_note`. In the last case nothing is
// known about the chat, so it must not be asked either.
export async function whyNotToAsk(chatId, { home = bridgeHome() } = {}) {
  try {
    const id = chatId.toLowerCase();
    await rejectLegacyReviewChat(home, id);
    return whyStopped(stoppedChats(await readNoteForChange(home, STOPPED_NOTE)), id);
  } catch (error) {
    if (error instanceof RegistryError) {
      return error.code;
    }
    throw error;
  }
}

// Never allow a one-use review to be registered later as a project chat.
// Keep an existing outside-tool prohibition if the run ended unsafely.
export async function noteCodeReview(chatId, { home }) {
  await changeStoppedChat(chatId, (why) => (why === "chat_saw_outside_tool" ? undefined : { code_review: true }), { home });
}

// Notes that `chatId` is being asked. This is written before the run, so that
// a run whose end cannot be noted, or that is killed, leaves a chat that is
// not asked again: what was used in it is not known. The id of a new chat is
// not known before its run, so for one that is not known to have run to its end
// it is written after it.
export async function noteAsking(chatId, { home = bridgeHome(), now = () => new Date() } = {}) {
  await changeNotes(home, () => noteAskingLocked(home, chatId, now));
}

function noteAskingLocked(home, chatId, now) {
  const change = async (why) => {
    await rejectLegacyReviewChat(home, chatId.toLowerCase());
    if (why === "chat_is_temporary") {
      throw new RegistryError(why, "a code review chat cannot be resumed");
    }
    if (why === "chat_saw_outside_tool") {
      throw new RegistryError(why, "a tool outside Codex's limits was used in this chat before");
    }
    return { asked_at: now().toISOString() };
  };
  return changeStoppedChatLocked(home, chatId, change);
}

// Notes that a run on `chatId` ran to its end without a tool outside the
// limits, so that the chat can be asked again.
export async function noteSettled(chatId, { home = bridgeHome() } = {}) {
  await changeStoppedChat(chatId, (why) => (why === "chat_unsettled" ? null : undefined), { home });
}

// Notes that `chatId` must never be asked again.
export async function stopChat(chatId, { home = bridgeHome(), now = () => new Date() } = {}) {
  await changeStoppedChat(chatId, () => ({ stopped_at: now().toISOString() }), { home });
}

// The note entry of one pull request, or null. Returns { entry, problem }.
export async function readPullRequestChat(repository, number, { home = bridgeHome() } = {}) {
  const { note, problem } = await readNote(home, PULL_REQUEST_NOTE);
  const entry = matchingEntry(note, repository, number);
  return problem ? { entry, problem } : { entry };
}

// Replaces the note entry of one pull request with `change(current)`, where
// `current` is the entry as it is at the time of the change, or null.
// Returns the new entry.
export async function updatePullRequestChat(repository, number, change, { home = bridgeHome() } = {}) {
  return changeNotes(home, async () => {
    const note = await readNoteForChange(home, PULL_REQUEST_NOTE);
    const entry = { ...change(matchingEntry(note, repository, number)), repository: repository.toLowerCase(), number };
    await writeNote(home, PULL_REQUEST_NOTE, { version: 1, ...note, pull_requests: { ...note?.pull_requests, [pullRequestKey(repository, number)]: entry } });
    return entry;
  });
}
