// `review`: sends one request to Codex and posts the answer, once.
//
// The helper decides nothing about the content of a review. It checks that
// the request was written for the versions GitHub has now, gives Codex a
// fixed place to read, and posts the answer only when the answer carries the
// right record for those same versions. Everything it compares can be read
// again from GitHub, so a run can be repeated safely after any failure.

import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askNotedChat, askProjectChat, withPullRequestLock } from "./chats.mjs";
import { removeScratch } from "./codex.mjs";
import { unreadParts } from "./diff.mjs";
import { currentRepository, GhError, postComment } from "./gh.mjs";
import { inputIntact, InputError, prepareInput } from "./input.mjs";
import { parseMarkers, parseStatusList } from "./markers.mjs";
import { readPullRequest } from "./read.mjs";
import { bridgeHome, isChatId, readProjectChat, readPullRequestChat } from "./registry.mjs";
import { KINDS, mentionsRequestId, parseRequest, requestId, requestIdLine } from "./request.mjs";
import { readSearchChoice } from "./search.mjs";
import { secretShapes } from "./secrets.mjs";
import { collectIssueKind, collectSnapshot, collectVersion } from "./snapshot.mjs";
import { answerTo, knownWorkflowIds, usedRecords } from "./status.mjs";
import { parseRepository, UsageError } from "./target.mjs";

export const REVIEW_SCHEMA = "coding-agent-bridge/review:v1";

const comparable = (text) => String(text ?? "").replace(/\r\n?/g, "\n").trimEnd();
const eventId = (restId) => `issue_comment:${restId}`;

// What the helper adds below the request: where the things to read are. The
// request itself is passed on as it was written.
function locationNote({ kind, prepared, headSha, required }) {
  const lines = [
    "（ヘルパーからの補足）このレビューのために、次の場所を用意しました。どれも読み取り専用です。書き込めるのは、現在の作業フォルダーだけです。",
    "",
    `- レビュー用チェックアウト（${headSha} の内容）: ${prepared.checkout}`,
    `- Git で履歴を調べる場合は、場所を指定して実行します: git --git-dir "${join(prepared.checkout, ".git")}" --work-tree "${prepared.checkout}" log`,
  ];
  if (kind !== "code") {
    return lines.join("\n");
  }
  const range = (parts) => (parts.length === 1 ? `${parts[0].path}（1 個）` : `${parts[0].path} から ${parts.at(-1).file} まで（${parts.length} 個）`);
  lines.push(`- コードの差分（${prepared.mergeBase} から ${headSha} まで）: ${range(prepared.full)}`);
  if (prepared.since) {
    lines.push(`- 前回レビューした版からの差分（${prepared.previousSha} から ${headSha} まで）: ${range(prepared.since)}`);
  }
  const name = required === "since" ? "前回レビューした版からの差分" : "コードの差分";
  lines.push(
    `- 判定の前に、「${name}」のファイルをすべて読んでください。1 回のコマンドで 1 つのファイルだけを、加工も省略もせずに、最初の行から最後の行まで表示します（例: Get-Content -LiteralPath "${prepared[required][0].path}"）。すべてのファイルを最後まで表示したことを実行の記録で確かめられない場合、このレビューは投稿されません。`,
  );
  return lines.join("\n");
}

// Checks the form of an answer against the request. Returns { record } or
// { problems }. What the answer says about the code is not looked at.
function checkAnswer({ text, kind, request, headSha, baseSha, known }) {
  if (String(text ?? "").trim() === "") {
    return { problems: ["empty_answer"] };
  }
  if (mentionsRequestId(text)) {
    // Only the helper writes that line.
    return { problems: ["answer_has_request_id_line"] };
  }
  const markers = parseMarkers(text);
  if (markers.length !== 1) {
    return { problems: [markers.length === 0 ? "no_record" : "multiple_records"] };
  }
  const [marker] = markers;
  if (marker.type !== KINDS[kind].record || !marker.known) {
    return { problems: ["wrong_record_type"] };
  }
  if (!marker.valid) {
    return { problems: ["malformed_record"], detail: marker.errors };
  }
  const problems = [];
  if (marker.data.head_sha !== headSha) {
    problems.push("record_for_another_head");
  }
  if (kind === "consistency" && marker.data.base_sha !== baseSha) {
    problems.push("record_for_another_base");
  }
  if (request.workflow_id === "new") {
    if (known.has(marker.data.workflow_id)) {
      problems.push("workflow_id_already_used");
    }
  } else if (marker.data.workflow_id !== request.workflow_id) {
    problems.push("record_for_another_workflow");
  }
  return problems.length > 0 ? { problems } : { record: marker.data };
}

// Keeps what Codex printed and answered, so that a run that was not posted
// can still be looked at. Returns the folder, or null when it could not be
// written; a log is never a reason to fail a run.
async function keepLog({ home, now, kind, number, id, events, answer, result }) {
  try {
    const stamp = now().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const directory = join(home, "logs", `${stamp}-${kind}-${number}-${id.slice(0, 8)}-${randomBytes(2).toString("hex")}`);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "events.jsonl"), events ?? "");
    if (typeof answer === "string") {
      await writeFile(join(directory, "last-message.md"), answer);
    }
    await writeFile(join(directory, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
    return directory;
  } catch {
    return null;
  }
}

function described(record) {
  return {
    comment: { id: record.event.id },
    workflow_id: record.data.workflow_id,
    decision: record.data.decision,
    findings: parseStatusList(record.data.finding_statuses),
  };
}

// Returns the result of the request. Throws only when GitHub cannot be read
// before Codex is started, or for a usage error.
export async function review(gh, { target, repository, kind, requestFile }, options = {}) {
  const { home = bridgeHome(), tmpRoot = tmpdir(), now = () => new Date(), lock = {}, prepare = prepareInput, fetchFrom = null, askProject = askProjectChat, ...launch } = options;
  let text;
  try {
    text = await readFile(requestFile, "utf8");
  } catch {
    throw new UsageError("the request file cannot be read");
  }
  const request = parseRequest(text);
  if (request.kind !== kind) {
    throw new UsageError(`the request file is for ${request.kind}, but --kind is ${kind}`);
  }
  let { owner, repo } = target;
  if (!owner) {
    ({ owner, repo } = repository ?? parseRepository(await currentRepository(gh)));
  }
  const fixed = { owner, repo, number: target.number };
  const name = `${owner}/${repo}`;
  if (!(await collectIssueKind(gh, fixed)).is_pull_request) {
    throw new UsageError("the target is not a pull request");
  }
  const id = requestId({ repository: name, number: target.number, ...request });
  const answer = (result, extra = {}) => ({
    schema: REVIEW_SCHEMA,
    target: { repository: name, number: target.number, head_sha: request.head_sha, ...(kind === "consistency" ? { base_sha: request.base_sha } : {}) },
    kind,
    request_id: id,
    result,
    ...extra,
  });

  // Every kind of request needs the project chat: the flow does not start
  // without one.
  const projectChat = await readProjectChat(name, { home });
  if (!projectChat.registered) {
    return answer("no_project_chat", { reason: projectChat.problem ?? "not_registered" });
  }

  const steps = async () => {
    const { snapshot, status } = await readPullRequest(gh, fixed, { projectChat, search: await readSearchChoice(name, { home }) });
    const current = { head_sha: snapshot.pr.head_sha, base_sha: snapshot.base_sha };
    if (snapshot.pr.state !== "open") {
      return answer("failed", { reason: "pull_request_not_open", current });
    }
    if (request.head_sha !== current.head_sha) {
      return answer("stale", { reason: "head_changed", stage: "before_review", current });
    }
    if (kind === "consistency" && request.base_sha !== current.base_sha) {
      return answer("stale", { reason: current.base_sha ? "base_changed" : "base_unknown", stage: "before_review", current });
    }
    const existing = answerTo(snapshot, id);
    if (existing && existing.type === KINDS[kind].record) {
      return answer("duplicate", described(existing));
    }
    // The header must say what GitHub says now. Otherwise the request was
    // written before something changed: a review arrived, or a trusted post.
    const expected = status.request[kind];
    const workflows = expected ? [expected.workflow_id, ...(expected.resumable_workflow_id ? [expected.resumable_workflow_id] : [])] : [];
    if (!workflows.includes(request.workflow_id) || request.responds_to !== status.request.responds_to) {
      const reason = expected ? "records_changed" : kind === "consistency" ? "head_not_approved" : "workflow_unclear";
      return answer("stale", { reason, stage: "before_review", current: { ...current, responds_to: status.request.responds_to, workflow_id: expected ? expected.workflow_id : null } });
    }
    const search = status.web_search;
    const source = fetchFrom ?? snapshot.pr.clone_url;
    if (typeof source !== "string" || (fetchFrom === null && !source.startsWith("https://"))) {
      return answer("failed", { reason: "no_fetch_address", web_search: search });
    }

    const root = await mkdtemp(join(tmpRoot, "bridge-review-"));
    let finished;
    let removed;
    try {
      finished = await run({ snapshot, search, source, root });
    } finally {
      removed = await removeScratch(root);
    }
    return removed ? finished : { ...finished, scratch_left_behind: true };
  };

  const run = async ({ snapshot, search, source, root }) => {
    const headSha = snapshot.pr.head_sha;
    const baseSha = snapshot.base_sha;
    if (!baseSha) {
      return answer("failed", { reason: "base_unknown", web_search: search });
    }
    // The head of the latest earlier review, for the diff "since last time".
    const earlier = usedRecords(snapshot).filter((record) => record.type === "review").map((record) => record.data.head_sha).findLast((sha) => sha !== headSha) ?? null;
    let prepared;
    try {
      prepared = await prepare({ root, source, headSha, baseSha, previousSha: kind === "code" ? earlier : null, withDiff: kind === "code" });
    } catch (error) {
      if (error instanceof InputError) {
        return answer("failed", { reason: error.code, detail: error.message, web_search: search });
      }
      throw error;
    }
    const environment = { GIT_CONFIG_GLOBAL: prepared.gitConfig };
    let asked;
    let required = null;
    let chat;
    if (kind === "code") {
      const { entry } = await readPullRequestChat(name, target.number, { home });
      const ask = (resuming, extra = {}) => {
        // A chat that already saw this pull request reads what changed since
        // then. A new chat has seen nothing and reads the whole diff.
        required = resuming && prepared.since ? "since" : "full";
        return askNotedChat({
          ...launch,
          repository: name,
          number: target.number,
          request: `${text.trimEnd()}\n\n${locationNote({ kind, prepared, headSha, required })}`,
          search: search.setting,
          read: [prepared.input],
          cwd: prepared.work,
          environment,
          home,
          now,
          ...extra,
        });
      };
      asked = await ask(Boolean(entry && isChatId(entry.chat_id)));
      chat = asked.mode;
      if (asked.result === "failed" && asked.mode === "resumed" && asked.reason === "chat_not_found") {
        // The temporary chat is gone. A request is written so that it can be
        // read without the memory of the chat, so a new chat takes it over.
        asked = await ask(false, { replace: true });
        chat = "replaced";
      }
    } else {
      asked = await askProject({
        ...launch,
        repository: name,
        request: `${text.trimEnd()}\n\n${locationNote({ kind, prepared, headSha, required })}`,
        search: search.setting,
        read: [prepared.input],
        environment,
        home,
        tmpRoot,
        lock,
      });
      chat = "project";
    }
    const about = { chat, web_search: search };
    const log = (result) => keepLog({ home, now, kind, number: target.number, id, events: asked.events, answer: asked.last_message, result });
    const done = async (result, extra = {}) => {
      const value = answer(result, { ...extra, ...about });
      return { ...value, log: await log(value) };
    };

    if (asked.result !== "ok") {
      if (asked.reason === "codex_timed_out") {
        return done("timeout", { detail: asked.detail });
      }
      if (kind === "consistency" && ["no_project_chat", "chat_not_found"].includes(asked.reason)) {
        return done("no_project_chat", { reason: asked.reason === "chat_not_found" ? "chat_not_found" : "not_registered" });
      }
      return done("failed", { reason: asked.reason, detail: asked.detail });
    }
    if (!(await inputIntact(prepared))) {
      // What Codex was given to read was changed during the run.
      return done("failed", { reason: "input_changed" });
    }
    const checked = checkAnswer({ text: asked.last_message, kind, request, headSha, baseSha, known: knownWorkflowIds(snapshot) });
    if (checked.problems) {
      return done("invalid_output", { reason: checked.problems[0], problems: checked.problems, ...(checked.detail ? { detail: checked.detail } : {}) });
    }
    if (kind === "code") {
      const unread = unreadParts(asked.events, prepared[required]);
      if (unread.length > 0) {
        return done("invalid_output", { reason: "diff_not_read", diff: { required, files: prepared[required].length, unread: unread.map((part) => part.file) } });
      }
      about.diff = { required, files: prepared[required].length };
    }
    const shapes = secretShapes(asked.last_message);
    if (shapes.length > 0) {
      return done("unsafe_output", { reason: "secret_like_text", shapes });
    }

    // The versions are read once more: an answer about a version that is no
    // longer current is not posted.
    let after;
    try {
      after = await collectVersion(gh, fixed);
    } catch (error) {
      if (error instanceof GhError) {
        return done("failed", { reason: "versions_not_confirmed", detail: error.message });
      }
      throw error;
    }
    const current = { head_sha: after.pr.head_sha, base_sha: after.base_sha };
    if (after.pr.state !== "open") {
      return done("failed", { reason: "pull_request_not_open", current });
    }
    if (current.head_sha !== headSha) {
      return done("stale", { reason: "head_changed", stage: "after_review", current });
    }
    if (kind === "consistency" && current.base_sha !== baseSha) {
      return done("stale", { reason: "base_changed", stage: "after_review", current });
    }

    const body = `${asked.last_message}${asked.last_message.endsWith("\n") ? "" : "\n"}\n${requestIdLine(id)}\n`;
    let posted;
    try {
      posted = await postComment(gh, name, target.number, body);
    } catch (error) {
      if (error instanceof GhError) {
        return done("failed", { reason: "post_failed", detail: error.message });
      }
      throw error;
    }
    const mine = { id: eventId(posted.id), url: posted.html_url ?? null };
    // Read everything back. The post counts only when it is there as it was
    // sent and is the first trusted answer to this request.
    let first;
    let stored;
    let latest;
    try {
      const again = await collectSnapshot(gh, fixed);
      first = answerTo(again, id);
      stored = again.events.find((event) => event.id === mine.id) ?? null;
      latest = { head_sha: again.pr.head_sha, base_sha: again.base_sha };
    } catch (error) {
      if (error instanceof GhError) {
        return done("failed", { reason: "post_not_verified", detail: error.message, comment: mine });
      }
      throw error;
    }
    if (first && first.event.id !== mine.id) {
      return done("duplicate", { ...described(first), superseded_comment: mine });
    }
    if (!first || !stored || comparable(stored.body) !== comparable(body)) {
      return done("failed", { reason: "post_not_verified", comment: mine });
    }
    // GitHub cannot be told to accept a comment only for one commit, so a
    // push can still arrive between the last check and the post. The
    // comment is then about an older version: it stays, and `status` does
    // not count it for the new one.
    if (latest.head_sha !== headSha) {
      return done("stale", { reason: "head_changed", stage: "after_post", current: latest, ...described(first), comment: mine });
    }
    if (kind === "consistency" && latest.base_sha !== baseSha) {
      return done("stale", { reason: "base_changed", stage: "after_post", current: latest, ...described(first), comment: mine });
    }
    return done("posted", { ...described(first), comment: mine });
  };

  const locked = await withPullRequestLock(name, target.number, steps, { home, lock });
  if (locked.busy) {
    return answer("failed", { reason: "chat_busy", detail: "another helper run is still working on this pull request" });
  }
  return locked.value;
}
