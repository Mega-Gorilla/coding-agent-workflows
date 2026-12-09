// `close`: what follows a merge. The result of the merge is reported to the
// project chat, and the temporary chat noted for the pull request is deleted.
// The two steps are reported separately. A step that is done is kept in the
// local note, so running the command again does only what is left.

import { readFile } from "node:fs/promises";
import { askProjectChat, deletePullRequestChat, keepInNote } from "./chats.mjs";
import { api, currentRepository } from "./gh.mjs";
import { bridgeHome, readPullRequestChat } from "./registry.mjs";
import { parseRepository, UsageError } from "./target.mjs";

export const CLOSE_SCHEMA = "coding-agent-bridge/close:v1";

const REPORT_TIMEOUT_MS = 10 * 60_000;

async function report({ name, number, text, home, now, launch, ask }) {
  const { entry, problem } = await readPullRequestChat(name, number, { home });
  if (entry?.reported_at) {
    return { result: "already_sent" };
  }
  if (problem) {
    // The step could not be kept, so it would be repeated on every run.
    return { result: "failed", reason: problem, detail: "the note of temporary chats exists but cannot be read" };
  }
  // A report never needs web search, whatever the local settings say.
  const outcome = await ask({ ...launch, repository: name, request: text, search: "disabled", home, timeoutMs: REPORT_TIMEOUT_MS });
  if (outcome.result !== "ok") {
    return { result: "failed", reason: outcome.reason, detail: outcome.detail };
  }
  // When the step cannot be kept, a second run would send the report again;
  // `noted: false` says so. The deletion still follows.
  const kept = await keepInNote(name, number, (current) => ({ ...current, reported_at: now().toISOString() }), { home });
  return kept ? { result: "sent" } : { result: "sent", noted: false };
}

// Returns the result of the two steps. Nothing is done unless GitHub says the
// pull request is merged.
export async function close(gh, { target, repository, reportFile }, { home = bridgeHome(), now = () => new Date(), ask = askProjectChat, remove = deletePullRequestChat, ...launch } = {}) {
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
  // A failed report does not stop the deletion: the next request to the
  // project chat carries the merged pull requests anyway.
  let reported;
  try {
    reported = await report({ name, number: target.number, text, home, now, launch, ask });
  } catch (error) {
    reported = { result: "failed", reason: "report_error", detail: String(error?.message ?? error).slice(0, 300) };
  }
  const removed = await remove({ ...launch, repository: name, number: target.number, home, now });
  const done = ["sent", "already_sent"].includes(reported.result) && ["deleted", "already_deleted", "none_noted"].includes(removed.result);
  return {
    schema: CLOSE_SCHEMA,
    target: { ...described, merge_commit_sha: pull.merge_commit_sha ?? null },
    result: done ? "done" : "partial",
    report: reported,
    temporary_chat: removed,
  };
}
