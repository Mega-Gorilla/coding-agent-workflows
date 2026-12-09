// The local note of which Codex chat is the project chat of a repository.
// `status` only reads it. Registration is a separate command (not in this
// file yet). The location and format are provisional.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export function bridgeHome(env = process.env) {
  return env.CODING_AGENT_BRIDGE_HOME || join(homedir(), ".coding-agent-bridge");
}

// Returns { registered }. A missing or unreadable note means "not registered":
// the user registers the chat again. The chat id itself is not returned.
export async function readProjectChat(repository, { home = bridgeHome() } = {}) {
  let text;
  try {
    text = await readFile(join(home, "project-chats.json"), "utf8");
  } catch {
    return { registered: false };
  }
  try {
    const entry = JSON.parse(text)?.repositories?.[repository.toLowerCase()];
    return { registered: typeof entry?.chat_id === "string" && entry.chat_id !== "" };
  } catch {
    return { registered: false, problem: "unreadable_note" };
  }
}
