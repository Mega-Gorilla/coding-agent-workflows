// `close`: what follows a merge. The result of the merge is reported to the
// project chat, and the temporary chat noted for the pull request is deleted.
// Without a registered project chat the report is left out: no chat is
// started for it, and the next consistency check carries what was merged.
// Whether one is registered is read in the turn of the project chat, so that
// a report waits for a consistency check that is starting the first one, and
// then goes to it.
// The two steps are reported separately. A step that is done is kept in the
// local note, so running the command again does only what is left. Both
// steps run under the lock of the pull request: a second run that starts
// meanwhile waits, and then finds in the note what the first one did.

import { readFile } from "node:fs/promises";
import { askProjectChat, deleteNotedChat, keepInNote, withPullRequestLock } from "./chats.mjs";
import { api, currentRepository } from "./gh.mjs";
import { bridgeHome, readPullRequestChat } from "./registry.mjs";
import { collectDiscussion } from "./snapshot.mjs";
import { chatEvidence } from "./handoff.mjs";
import { readModelChoice } from "./settings.mjs";
import { parseRepository, UsageError } from "./target.mjs";

export const CLOSE_SCHEMA = "coding-agent-bridge/close:v1";

const REPORT_TIMEOUT_MS = 10 * 60_000;

// The caller holds the lock of the pull request.
async function report({ name, number, text, home, now, launch, ask }) {
  const { entry, problem } = await readPullRequestChat(name, number, { home });
  if (entry?.reported_at) {
    return { result: "already_sent" };
  }
  if (problem) {
    // The step could not be kept, so it would be repeated on every run.
    return { result: "failed", reason: problem, detail: "the note of temporary chats exists but cannot be read" };
  }
  const skipped = { result: "skipped", reason: "not_registered" };
  // The project chat keeps to one model: moving it to another one for a
  // report could make Codex shorten what the chat remembers. The choice is
  // read once a chat is known to be registered, so that settings that cannot
  // be read fail only a report that would be sent. A report never needs web
  // search, whatever the local settings say.
  const choose = () => readModelChoice({ home });
  const outcome = await ask({ ...launch, repository: name, request: text, search: "disabled", choose, home, timeoutMs: REPORT_TIMEOUT_MS });
  if (outcome.result !== "ok") {
    return outcome.reason === skipped.reason ? skipped : { result: "failed", reason: outcome.reason, detail: outcome.detail };
  }
  // When the step cannot be kept, a second run would send the report again;
  // `noted: false` says so. The deletion still follows.
  const kept = await keepInNote(name, number, (current) => ({ ...current, reported_at: now().toISOString() }), { home });
  return kept ? { result: "sent" } : { result: "sent", noted: false };
}

// Returns the result of the two steps. Nothing is done unless GitHub says the
// pull request is merged.
export async function close(gh, { target, repository, reportFile }, { home = bridgeHome(), now = () => new Date(), ask = askProjectChat, remove = deleteNotedChat, lock = {}, ...launch } = {}) {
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
    // Another installation may have only pre-handoff registrations. Read
    // the PR under its lock before either step, including on a retry.
    // Even when the implementer already requires independent chats, an
    // unstable discussion must postpone both operations.
    const discussion = await collectDiscussion(gh, name, target.number);
    const requireIndependent = Boolean(launch.implementer) || (await chatEvidence(discussion, home)).protectChats;
    const guardedLaunch = { ...launch, requireIndependent };
    // A failed report does not stop the deletion: the next request to the
    // project chat carries the merged pull requests anyway.
    let reported;
    try {
      reported = await report({ name, number: target.number, text, home, now, launch: { ...guardedLaunch, lock }, ask });
    } catch (error) {
      reported = { result: "failed", reason: "report_error", detail: String(error?.message ?? error).slice(0, 300) };
    }
    return { reported, removed: await remove({ ...guardedLaunch, repository: name, number: target.number, home, now }) };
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
      temporary_chat: { result: "not_deleted", ...busy },
    };
  }
  const { reported, removed } = locked.value;
  const done = ["sent", "already_sent", "skipped"].includes(reported.result) && ["deleted", "already_deleted", "none_noted"].includes(removed.result);
  return {
    schema: CLOSE_SCHEMA,
    target: { ...described, merge_commit_sha: pull.merge_commit_sha ?? null },
    result: done ? "done" : "partial",
    report: reported,
    temporary_chat: removed,
  };
}
