// A project chat that the stand-in Codex handled once before the test.
// Only the scratch Codex home may hold the record.
import { randomUUID } from "node:crypto";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { rememberProject } from "../../skills/dev-cycle/scripts/lib/project-history.mjs";
import { isChatId, readProjectChatId, writeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";

export async function seedProjectRecord(source, chatId) {
  if (!isChatId(chatId)) throw new Error("expected a synthetic chat id");
  await access(join(source.CODEX_HOME, "synthetic-codex-home"));
  const directory = join(source.CODEX_HOME, "sessions", "2026", "01", "01");
  await mkdir(directory, { recursive: true });
  const file = join(directory, `rollout-2026-01-01T00-00-00-${chatId}.jsonl`);
  const turn_id = randomUUID();
  const text = "Check the previous change.";
  const entry = (type, payload) => JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", type, payload });
  const records = [
    entry("session_meta", { id: chatId, source: "exec", originator: "codex_exec" }),
    entry("event_msg", { type: "task_started", turn_id }),
    entry("turn_context", { turn_id, model: "synthetic" }),
    entry("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] }),
    entry("event_msg", { type: "item_completed", turn_id, item: { type: "UserMessage", content: [{ type: "text", text }] } }),
    entry("event_msg", { type: "task_complete", turn_id }),
  ];
  await writeFile(file, `${records.join("\n")}\n`, { flag: "wx" });
  return file;
}

export async function registerProject({ home, source }, repository, chatId) {
  const file = await seedProjectRecord(source, chatId);
  await writeProjectChat(repository, chatId, { home });
  const { revision } = await readProjectChatId(repository, { home });
  if (!(await rememberProject({ home, source, repository, chatId, revision }))) {
    throw new Error("could not record the synthetic project chat");
  }
  return file;
}
