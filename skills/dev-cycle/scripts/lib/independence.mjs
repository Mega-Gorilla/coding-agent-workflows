// A local continuity check, not a source of verdicts. A fresh exec starts
// without inherited context. Keep only the digest of its record. Every
// subsequent helper turn must extend exactly the record we last saw.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isChatId } from "./registry.mjs";
import { codexHome, readChatRecord } from "./record.mjs";

export const UNVERIFIED = { reason: "independence_unverified", detail: "cannot confirm an independent helper chat for this role" };
const hash = (value) => createHash("sha256").update(value).digest("hex");
const note = (home, scope) => join(home, "review-chats", hash(scope.toLowerCase()));
const digest = (id, text) => hash(id.toLowerCase()) + "\n" + hash(text);

// Local rollout metadata on the supported CLI identifies a plain exec.
// Absence of a parent alone cannot distinguish it from an interactive chat.
function fromExec(meta, id) {
  return meta?.id === id && meta.source === "exec" &&
    !meta.forked_from_id && !meta.parent_thread_id && !meta.attached_to_thread_id &&
    !meta.forkedFromId && !meta.parentThreadId && !meta.attachedToThreadId;
}

// Never open the implementation conversation. A missing note (including
// pre-upgrade registrations) cannot establish a review-only history.
export async function independentRecord({ home, source, implementer, scope }, id) {
  if (!isChatId(implementer) || id.toLowerCase() === implementer.toLowerCase()) return null;
  try {
    const saved = await readFile(note(home, scope), "utf8");
    if (!saved.startsWith(hash(id.toLowerCase()) + "\n")) return null;
    const record = await readChatRecord(id, { home: codexHome(source ?? process.env), evidence: true });
    return record.raw && fromExec(record.meta, id) && saved === digest(id, record.raw) ? record : null;
  } catch {
    return null;
  }
}

export async function keepIndependent({ home, scope, implementer }, id, before, after) {
  if (!isChatId(implementer) || id.toLowerCase() === implementer.toLowerCase() || !after.raw ||
      !after.raw.startsWith(before.raw ?? "") || !fromExec(after.meta, id)) return false;
  const turns = new Set(after.turns.map((turn) => turn.id));
  const previous = new Set(before.turns.map((turn) => turn.id));
  if (turns.has(null) || turns.size !== previous.size + 1 || previous.has(after.turns.at(-1).id)) return false;
  try {
    await mkdir(join(home, "review-chats"), { recursive: true });
    await writeFile(note(home, scope), digest(id, after.raw), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}
