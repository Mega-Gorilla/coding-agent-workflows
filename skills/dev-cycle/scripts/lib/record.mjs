// What Codex gave to the model as the output of its tools, and which model
// took each turn, read from the record Codex keeps of a chat.
//
// The event log of `codex exec --json` holds everything a command printed.
// The model does not always get all of it: Codex shortens long output before
// handing it on, and the model's own tool call decides what is passed back.
// So the event log cannot show that the model received a text. The record of
// the chat can: it holds the items of the conversation as they were given to
// the model.
//
// The record is a file of Codex, in a form Codex does not promise to keep.
// Nothing is guessed here: when the file cannot be found or read, the caller
// is told so and must treat the text as not delivered.
//
// A chat that is resumed keeps one record for all its runs. What is returned
// here covers all of them: telling them apart is up to the caller.

import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { isChatId } from "./registry.mjs";

// The folder Codex keeps its own files in, by the rule Codex uses.
export function codexHome(env = process.env) {
  return env.CODEX_HOME || join(homedir(), ".codex");
}

// The text of one tool output. Codex stores it as plain text, or as a list
// of text items written as JSON.
function gather(value) {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(gather).join("");
  }
  if (value !== null && typeof value === "object") {
    return ["text", "output", "content"].filter((key) => key in value).map((key) => gather(value[key])).join("");
  }
  return "";
}

function outputText(output) {
  if (typeof output === "string" && /^\s*[[{]/.test(output)) {
    try {
      return gather(JSON.parse(output));
    } catch {
      // plain text that only looks like JSON
    }
  }
  return gather(output);
}

// Every tool output in the record of the chat `chatId`, and every turn, each
// oldest first. Returns { texts, turns } or { problem }: `record_not_found`,
// `record_ambiguous` (more than one file carries the id) or
// `record_unreadable`. A turn is { id, model }, and its `model` is
// { model, reasoning_effort }. What the record does not say is null.
export async function readChatRecord(chatId, { home = codexHome() } = {}) {
  if (!isChatId(chatId)) {
    throw new TypeError("a chat record is read only by the id of the chat");
  }
  const sessions = join(home, "sessions");
  const wanted = `-${chatId.toLowerCase()}.jsonl`;
  let names;
  try {
    names = await readdir(sessions, { recursive: true });
  } catch (error) {
    return { problem: error.code === "ENOENT" ? "record_not_found" : "record_unreadable" };
  }
  const files = names.filter((name) => {
    const file = basename(name).toLowerCase();
    return file.startsWith("rollout-") && file.endsWith(wanted);
  });
  if (files.length !== 1) {
    return { problem: files.length === 0 ? "record_not_found" : "record_ambiguous" };
  }
  let text;
  try {
    text = await readFile(join(sessions, files[0]), "utf8");
  } catch {
    return { problem: "record_unreadable" };
  }
  const named = (value) => (typeof value === "string" && value !== "" ? value : null);
  const texts = [];
  const turns = [];
  let parsed = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    parsed += 1;
    const payload = entry?.payload;
    if (entry?.type === "response_item" && typeof payload?.type === "string" && payload.type.endsWith("_output")) {
      texts.push(outputText(payload.output));
    }
    if (entry?.type === "turn_context") {
      const model = named(payload?.model);
      turns.push({ id: named(payload?.turn_id), model: model === null ? null : { model, reasoning_effort: named(payload.effort) } });
    }
  }
  return parsed === 0 ? { problem: "record_unreadable" } : { texts, turns };
}
