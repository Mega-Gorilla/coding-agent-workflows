// `close`: what follows a merge. The result of the merge is reported to the
// project chat. No review chat is resumed, archived or deleted.
// Without a registered project chat the report is left out: no chat is
// started for it, and the next consistency check carries what was merged.
// Whether one is registered is read in the turn of the project chat, so that
// a report waits for a consistency check that is starting the first one, and
// then goes to it.
// Serialize with reviews and other reports. Remember both a successful
// send and a report that may already have reached the project chat.

import { readFile } from "node:fs/promises";
import { askProjectChat, keepInNote, withPullRequestLock } from "./chats.mjs";
import { api, currentRepository } from "./gh.mjs";
import { bridgeHome, readPullRequestChat } from "./registry.mjs";
import { readModelChoice } from "./settings.mjs";
import { parseRepository, UsageError } from "./target.mjs";

export const CLOSE_SCHEMA = "coding-agent-bridge/close:v1";

const REPORT_TIMEOUT_MS = 10 * 60_000;
const UNKNOWN = {
  result: "failed",
  reason: "delivery_unknown",
  delivery_unknown: true,
  detail: "the report may have arrived. Check the original conversation with the user before retrying",
};

// The caller holds the lock of the pull request.
async function report({ name, number, text, home, now, launch, ask }) {
  const { entry, problem } = await readPullRequestChat(name, number, { home });
  if (entry?.reported_at) {
    return { result: "already_sent" };
  }
  if (problem) {
    // The step could not be kept, so it would be repeated on every run.
    return { result: "failed", reason: problem, detail: "the note of reports exists but cannot be read" };
  }
  // A new registration cannot tell whether the old one got this report.
  if (entry?.report_delivery_unknown_at !== undefined) return { ...UNKNOWN };
  const skipped = { result: "skipped", reason: "not_registered" };
  // The project chat keeps to one model: moving it to another one for a
  // report could make Codex shorten what the chat remembers. The choice is
  // read once a chat is known to be registered, so that settings that cannot
  // be read fail only a report that would be sent. A report never needs web
  // search, whatever the local settings say.
  const choose = () => readModelChoice({ home });
  const outcome = await ask({ ...launch, repository: name, request: text, search: "disabled", choose, home, timeoutMs: REPORT_TIMEOUT_MS });
  if (outcome.delivery_unknown) {
    const held = await keepInNote(name, number, (current) => ({ ...current, report_delivery_unknown_at: now().toISOString() }), { home });
    return { ...UNKNOWN, reason: outcome.reason, ...(held ? {} : { hold_failed: true }) };
  }
  if (outcome.result !== "ok") {
    return outcome.reason === skipped.reason ? skipped : { result: "failed", reason: outcome.reason, detail: outcome.detail };
  }
  // When the step cannot be kept, a second run would send the report again;
  // `noted: false` says so.
  const kept = await keepInNote(name, number, (current) => ({ ...current, reported_at: now().toISOString() }), { home });
  return kept ? { result: "sent" } : { result: "sent", noted: false };
}

// Nothing is done unless GitHub says the pull request is merged.
export async function close(gh, { target, repository, reportFile }, { home = bridgeHome(), now = () => new Date(), ask = askProjectChat, lock = {}, ...launch } = {}) {
  let text;
  try {
    text = await readFile(reportFile, "utf8");
  } catch {
    throw new UsageError("the report file cannot be read");
  }
  if (text.trim() === "") {
    throw new UsageError("the report file is empty");
  }
  let { owner, repo } = target;
  if (!owner) {
    ({ owner, repo } = repository ?? parseRepository(await currentRepository(gh)));
  }
  const name = `${owner}/${repo}`;
  const pull = await api(gh, `repos/${owner}/${repo}/pulls/${target.number}`);
  const described = { repository: name, number: target.number, merged: pull.merged === true };
  if (pull.merged !== true) {
    return {
      schema: CLOSE_SCHEMA,
      target: described,
      result: "not_merged",
      report: { result: "skipped" },
      temporary_chat: { result: "skipped" },
    };
  }
  const steps = async () => {
    try {
      return await report({ name, number: target.number, text, home, now, launch: { ...launch, lock }, ask });
    } catch (error) {
      return { result: "failed", reason: "report_error", detail: String(error?.message ?? error).slice(0, 300) };
    }
  };
  const locked = await withPullRequestLock(name, target.number, steps, { home, lock });
  if (locked.busy) {
    // Another run is reviewing or closing this pull request. Nothing was
    // read or done here; running the command again later does what is left.
    const busy = { reason: "chat_busy", detail: "another helper run is still working on this pull request" };
    return {
      schema: CLOSE_SCHEMA,
      target: { ...described, merge_commit_sha: pull.merge_commit_sha ?? null },
      result: "partial",
      report: { result: "failed", ...busy },
      temporary_chat: { result: "skipped" },
    };
  }
  const reported = locked.value;
  const done = ["sent", "already_sent", "skipped"].includes(reported.result);
  return {
    schema: CLOSE_SCHEMA,
    target: { ...described, merge_commit_sha: pull.merge_commit_sha ?? null },
    result: done ? "done" : "partial",
    report: reported,
    temporary_chat: { result: "skipped" }, // Keep the v1 shape for earlier callers.
  };
}
