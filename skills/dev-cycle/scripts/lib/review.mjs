// `review`: sends one request to Codex and posts the answer, once.
//
// The helper decides nothing about the content of a review. It checks that
// the request was written for the versions GitHub has now, gives Codex a
// fixed place to read, and posts the answer only when the answer carries the
// right record for those same versions. Everything it compares can be read
// again from GitHub, so a run can be repeated safely after any failure.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askNotedChat, askProjectChat, whyNoProjectChat, withPullRequestLock } from "./chats.mjs";
import { missingParts, unreadParts } from "./diff.mjs";
import { currentRepository, GhError, postComment } from "./gh.mjs";
import { chatEvidence, checkHandoff, confirmedDecision, handoffState } from "./handoff.mjs";
import { inputIntact, InputError, prepareInput } from "./input.mjs";
import { CARRIED_LINE, parseMarkers, parseStatusList, PULL_REQUEST_RANGE, READ_RANGE, shownLines, statedMergeBase, statedValue, withoutFences } from "./markers.mjs";
import { readIssue, readPullRequest } from "./read.mjs";
import { bridgeHome, isChatId, readProjectChat, readPullRequestChat } from "./registry.mjs";
import { KINDS, mentionsRequestId, parseRequest, requestId, requestIdLine } from "./request.mjs";
import { makeScratch } from "./scratch.mjs";
import { readSearchChoice } from "./search.mjs";
import { secretShapes } from "./secrets.mjs";
import { readModelChoice, understoodModel } from "./settings.mjs";
import { ChangedWhileReadingError, collectIssueKind } from "./snapshot.mjs";
import { answerTo, hasPostedCodeReview, idsInWorkflow, knownWorkflowIds, usedRecords } from "./status.mjs";
import { parseRepository, UsageError } from "./target.mjs";

export const REVIEW_SCHEMA = "coding-agent-bridge/review:v1";

const comparable = (text) => String(text ?? "").replace(/\r\n?/g, "\n").trimEnd();
const eventId = (restId) => `issue_comment:${restId}`;

// The line below an answer that says who gave it. `used` is what the record of
// the run shows, or null: neither what the user chose nor what Codex says of
// itself takes its place.
export function reviewerLine(used) {
  if (used === null) {
    return "Reviewer: Codex (model unknown)";
  }
  const effort = used.reasoning_effort === null ? "" : `, reasoning effort: ${used.reasoning_effort}`;
  return `Reviewer: Codex (${used.model}${effort})`;
}

// Why a chat that is noted cannot be asked any more: it is gone or put away,
// or the helper must not ask it again.
const LOST_CHAT = ["chat_not_found", "chat_archived", "chat_saw_outside_tool", "chat_unsettled"];
// Why there is no project chat to ask, when the next consistency check starts
// one: none is registered, or Codex no longer has the registered one.
const STARTED_WHEN_ASKED = ["not_registered", "chat_not_found"];
// What `chat` says for each project chat that `askProjectChat` asked.
const PROJECT_CHATS = { resumed: "project", new: "project_new", replaced: "project_replaced", none: "none" };

// The revision of the registration of the project chat that a result is about,
// for removing that registration only while it is unchanged.
const revisionOf = (value) => (typeof value?.revision === "string" ? { project_chat_revision: value.revision } : {});

// The result that a project chat which cannot be asked leads to, from what
// `whyNoProjectChat` says. `will_create` is no reason to stop.
export function resultWithoutProjectChat({ reason, detail }) {
  if (STARTED_WHEN_ASKED.includes(reason)) {
    return { result: "will_create", reason };
  }
  if (LOST_CHAT.includes(reason) || reason === "independence_unverified") {
    return { result: "no_project_chat", reason };
  }
  return { result: reason === "cancelled" ? "cancelled" : "failed", reason, detail };
}

// The command that shows a UTF-8 file unchanged in both Windows PowerShell 5.1
// and PowerShell 7. With their defaults, Japanese text is garbled in the sandbox
// and lines can run together, so the file would not count as read.
export function showCommand(path) {
  return `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Content -Encoding utf8 -LiteralPath "${path}"`;
}

// What the helper adds below the request: where the things to read are. The
// request itself is passed on as it was written.
// Why the whole diff is read and not the one since the earlier review, in
// the words of the note. Nothing when there was no earlier review.
// `earlier` is the head reviewed last, and `earlierBase` the merge base that
// review names.
const WHY_FULL = {
  protected_request: ({ implementer }) => `。保護付きの依頼です。実装担当は ${implementer ? "Codex" : "Claude Code"} です。前の承認や整理の有無にかかわらず、PR 全体の差分を審査してください`,
  no_earlier_review: () => "",
  earlier_scope_unknown: () => "。前回のレビューの答えに、判定がどの PR 差分に対するものか（共通祖先）が書かれていないので、全体の差分を読みます",
  merge_base_changed: ({ earlierBase, mergeBase }) => `。前回のレビューの後に、PR 全体の差分の起点（共通祖先）が ${earlierBase} から ${mergeBase} に変わり、前回の判定が見ていない差分があるかもしれないので、全体の差分を読みます`,
  same_head: () => "。前回のレビューと同じ版なので、全体の差分を読みます",
  new_chat: () => "。このチャットは前回のレビューを見ていないので、全体の差分を読みます",
  earlier_head_not_fetched: ({ earlier }) => `。前回レビューした版（${earlier}）を取得できなかったので、前回からの差分は作っていません`,
  earlier_head_not_ancestor: ({ earlier }) => `。前回レビューした版（${earlier}）は、この HEAD の履歴にない（履歴が書き換えられた）ので、前回からの差分は作っていません`,
  earlier_head_unverified: ({ earlier }) => `。前回レビューした版（${earlier}）が、この HEAD の履歴にあるかどうかを確かめられなかったので、前回からの差分は作っていません`,
};

function locationNote({ kind, prepared, headSha, scope = null, earlier = {}, implementer = false }) {
  const lines = [
    "（ヘルパーからの補足）このレビューのために、次の場所を用意しました。どれも読み取り専用です。書き込めるのは、現在の作業フォルダーだけです。",
    "",
    `- レビュー用チェックアウト（${headSha} の内容）: ${prepared.checkout}`,
    `- Git で履歴を調べる場合は、場所を指定して実行します: git --git-dir "${join(prepared.checkout, ".git")}" --work-tree "${prepared.checkout}" log`,
  ];
  lines.push(`- ファイルを表示する場合は、文字コードを指定します（例: ${showCommand(join(prepared.checkout, "README.md"))}）。指定しないと、日本語が文字化けします。`);
  if (kind !== "code") {
    return lines.join("\n");
  }
  const range = (parts) => (parts.length === 1 ? `${parts[0].path}（1 個）` : `${parts[0].path} から ${parts.at(-1).file} まで（${parts.length} 個）`);
  lines.push(`- コードの差分（${prepared.mergeBase} から ${headSha} まで）: ${range(prepared.full)}`);
  lines.push(`- PR 全体の差分の範囲（共通祖先から HEAD まで）: ${prepared.mergeBase}..${headSha}`);
  if (prepared.since) {
    lines.push(`- 前回レビューした版からの差分（${prepared.previousSha} から ${headSha} まで）: ${range(prepared.since)}`);
  }
  const name = scope.required === "since" ? "前回レビューした版からの差分" : "コードの差分";
  lines.push(`- 判定の前に読む差分の範囲: ${scope.from}..${scope.head}（「${name}」）${scope.required === "full" ? WHY_FULL[scope.full_reason]({ ...earlier, implementer, mergeBase: prepared.mergeBase }) : ""}。`);
  lines.push(
    `- 判定の前に、「${name}」のファイルをすべて読んでください。1 回のコマンドで 1 つのファイルだけを、加工も省略もせずに、最初の行から最後の行まで表示します（例: ${showCommand(prepared[scope.required][0].path)}）。文字コードを指定しないと、読んだと確かめられないことがあります。コマンドの出力は、変えずに、すべて受け取ってください。すべてのファイルが、最初の行から最後の行まで、コマンドの出力に現れ、そのまま手元に届いたことを、実行の記録とチャットの記録で確かめます。確かめられない場合、このレビューは投稿されません。`,
  );
  if (prepared[scope.required].some((part) => part.cut)) {
    lines.push("- 1 つのファイルに収まらない長い行は、途中で分けてあります。分けた場所には、「the line above is cut here and continues on the next line」と書いた行があります。その行は、差分の内容ではありません。");
  }
  return lines.join("\n");
}

// The headings every answer has, also when there is nothing to put under
// them: what was checked, what was not, and who ran which test.
const REQUIRED_SECTIONS = ["### 確認した範囲", "### 未確認事項", "### 検証"];

// The findings a new answer has to name, as open or resolved: those still
// open in the latest record of the request's workflow, and those the request
// carries from other records under the IDs it gave them. Otherwise a review
// that looked only at part of the change could leave one out, and a later
// approval would pass over it.
function findingsToName(status, kind, request) {
  const side = kind === "code" ? { workflow: status.review.workflow_id, findings: status.review.findings } : { workflow: status.consistency.record?.workflow_id ?? null, findings: status.consistency.findings };
  const open = request.workflow_id === "new" || side.workflow !== request.workflow_id ? [] : side.findings.filter((finding) => finding.status === "open").map((finding) => finding.id);
  return [...new Set([...open, ...request.carried.map((item) => item.id)])];
}

// The findings the request carries, as "<event>/<id>", in one order.
const carriedKeys = (list) => list.map(({ event, id }) => `${event}/${id}`).sort();

export { idsInWorkflow };

// The IDs a request gives to the findings it carries, against the rule that
// keeps one finding from standing in for another. A finding of the request's
// own workflow keeps its ID: it was passed over there, or the request takes
// up a blocked workflow again. A finding of another workflow gets an ID that
// no record of the request's workflow uses, open or not. Two findings never
// share an ID within the list either; the header is refused for that.
// `expected` is what `status` says the request carries, and `used` the IDs
// of the request's workflow. Returns the entries that break the rule, as
// "<id>=<event>/<id there>".
export function carriedConflicts(carried, expected, used, workflowId) {
  const sources = new Map(expected.map((entry) => [`${entry.event}/${entry.id}`, entry]));
  return carried
    .filter(({ id, event, from }) => {
      const source = sources.get(`${event}/${from}`);
      return source.workflow_id === workflowId ? id !== from : used.has(id);
    })
    .map(({ id, event, from }) => `${id}=${event}/${from}`);
}

// Checks the form of an answer against the request. Returns { record } or
// { problems }. What the answer says about the code is not looked at.
// `mustName` are the findings it has to name (`findingsToName`).
function checkAnswer({ text, kind, request, headSha, baseSha, known, mustName = [] }) {
  if (String(text ?? "").trim() === "") {
    return { problems: ["empty_answer"] };
  }
  if (mentionsRequestId(text)) {
    // Only the helper writes that line.
    return { problems: ["answer_has_request_id_line"] };
  }
  // The helper appends its own lines after a blank line. Refuse an
  // answer that would turn those lines into part of a code example.
  if (!withoutFences(text.replace(/\r\n?/g, "\n") + "\n\nReviewer").endsWith("\nReviewer")) {
    return { problems: ["unclosed_fence"] };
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
  const named = parseStatusList(marker.data.finding_statuses);
  const notNamed = mustName.filter((id) => !named.some((item) => item.id === id));
  const detail = [];
  if (notNamed.length > 0) {
    problems.push("open_finding_not_named");
    detail.push(`open findings not named: ${notNamed.join(",")}`);
  }
  if (kind === "consistency" && marker.data.decision === "approved" && named.some((item) => item.status === "open")) {
    // A code review record says the same by its form.
    problems.push("approved_with_open_finding");
  }
  // Keep the verified source -> ID mapping in the review itself. An
  // unguarded client using the older template may still omit the line.
  const mapping = statedValue(text, CARRIED_LINE);
  const expected = request.carried.map(({ id, event, from }) => id + "=" + event + "/" + from).join(",");
  if ((mapping !== null || (request.handoff_sha && expected)) && mapping !== expected) {
    problems.push("carried_mapping_mismatch");
  }
  const lines = shownLines(text);
  const missing = REQUIRED_SECTIONS.filter((heading) => !lines.includes(heading));
  if (missing.length > 0) {
    problems.push("section_missing");
    detail.push(`sections missing: ${missing.join(", ")}`);
  }
  if (problems.length === 0) {
    return { record: marker.data };
  }
  return detail.length > 0 ? { problems, detail: detail.join("; ") } : { problems };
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

// An unguarded request has no handoff. A blocked one has a null handoff.
// Neither may stand in for the other, even though both lack a digest.
function sameHandoff(initial, requireIndependent, { status: current, evidence }) {
  if (current.handoff === null || Boolean(initial) !== Boolean(current.guarded)) return false;
  // An untrusted receipt can change the chat requirement without
  // changing the handoff, the accepted decision or its request ID.
  if (!initial) return requireIndependent === evidence.protectChats;
  return current.handoff?.sha === initial.sha;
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

  // A note of project chats that cannot be read stops every kind of request:
  // nothing could be registered in it. Without a registration the flow goes
  // on, and the first consistency check starts the project chat.
  const projectChat = await readProjectChat(name, { home });
  if (projectChat.problem) {
    return answer("no_project_chat", { reason: projectChat.problem });
  }

  // A replay cannot authorize resolutions that status rejected.
  const duplicate = (existing, { status, evidence }, stage) => {
    if (!confirmedDecision({ status, evidence }, existing.event.id, existing.guarded)) {
      return ["stale", { reason: "handoff_changed", stage }];
    }
    if (existing.data.decision === "approved") {
      const verified = kind === "code"
        ? status.request.consistency && status.review.latest?.event
        : status.consistency.valid && status.consistency.record?.event;
      if (verified !== existing.event.id) return ["stale", { reason: "handoff_changed", stage }];
    }
    return ["duplicate", described(existing)];
  };

  // Compares the request with what GitHub says now: the versions, and the
  // records the request was written from. Returns null while the request
  // still fits, or the result to give instead. It is asked twice, before
  // Codex is started and again before its answer is posted, because a push
  // or a trusted post can arrive while Codex is working.
  const mismatch = ({ snapshot, status, evidence }, stage) => {
    const current = { head_sha: snapshot.pr.head_sha, base_sha: snapshot.base_sha, ...(kind === "code" ? { merge_base_sha: snapshot.merge_base_sha ?? null } : {}) };
    if (snapshot.pr.state !== "open") {
      return ["failed", { reason: "pull_request_not_open", current }];
    }
    const found = answerTo(snapshot, id);
    const existing = found && found.type === KINDS[kind].record ? found : null;
    // Only one side posts decisions on a pull request. When another one did
    // after this request was written, whatever it says, the caller has to
    // find out who goes on, so this comes before any other reason.
    const outside = status.request.outside_decision;
    if (!existing && request.outside_decision !== outside) {
      return ["stale", { reason: "outside_decision", stage, current: { ...current, outside_decision: outside } }];
    }
    if (request.head_sha !== current.head_sha) {
      return ["stale", { reason: "head_changed", stage, current }];
    }
    if (kind === "consistency" && request.base_sha !== current.base_sha) {
      return ["stale", { reason: current.base_sha ? "base_changed" : "base_unknown", stage, current }];
    }
    // The same head with another merge base has another diff. An answer
    // about the one the request names is not about the one there is now.
    if (kind === "code" && request.merge_base_sha !== current.merge_base_sha) {
      return ["stale", { reason: current.merge_base_sha ? "merge_base_changed" : "merge_base_unknown", stage, current }];
    }
    if (existing) return duplicate(existing, { status, evidence }, stage);
    // The header must say what GitHub says now. Otherwise the request was
    // written before something changed: a review arrived, or a trusted post.
    const expected = status.request[kind];
    const workflows = expected ? [expected.workflow_id, ...(expected.resumable_workflow_id ? [expected.resumable_workflow_id] : [])] : [];
    // A request names the newest review of its kind before it too: another
    // one may have come in between, for another base.
    const previous = expected ? { previous_review: expected.previous_review } : {};
    if (!workflows.includes(request.workflow_id) || request.responds_to !== status.request.responds_to || (expected && request.previous_review !== expected.previous_review)) {
      const reason = expected ? "records_changed" : kind === "consistency" ? "head_not_approved" : "workflow_unclear";
      return ["stale", { reason, stage, current: { ...current, responds_to: status.request.responds_to, workflow_id: expected ? expected.workflow_id : null, ...previous } }];
    }
    // The findings it carries are the ones `status` names now. One left out
    // would not be asked about, and the answer could not be checked for it.
    const carried = carriedKeys(expected.carried);
    if (carriedKeys(request.carried.map(({ event, from }) => ({ event, id: from }))).join(",") !== carried.join(",")) {
      return ["stale", { reason: "carried_findings_changed", stage, current: { ...current, carried } }];
    }
    const conflicts = carriedConflicts(request.carried, expected.carried, idsInWorkflow(usedRecords(snapshot), request.workflow_id), request.workflow_id);
    if (conflicts.length > 0) {
      return ["stale", { reason: "carried_id_conflict", stage, current: { ...current, conflicts } }];
    }
    // A recorded failure with a GitHub comment ID blocks another POST
    // even if the author is not trusted or the list is still behind.
    if (evidence.pending.has(id) || evidence.unreadable.has("*") || evidence.unreadable.has(id.slice(0, 8))) {
      return ["failed", { reason: "post_not_verified", stage }];
    }
    return null;
  };

  const readLinkedIssue = (number) => readIssue(gh, { ...fixed, number });
  const steps = async () => {
    const choice = await readSearchChoice(name, { home });
    const read = () => readPullRequest(gh, fixed, { projectChat, search: choice, guarded: Boolean(launch.implementer) });
    const initial = await read();
    await checkHandoff(initial, readLinkedIssue, home);
    const { snapshot, status, evidence } = initial;
    const handoff = status.handoff;
    if (handoff === null) return answer("stale", { reason: "handoff_blocked", stage: "before_review" });
    const early = mismatch(initial, "before_review");
    if (early && early[0] !== "duplicate") return answer(...early);
    if (handoff) {
      if (request.handoff_sha !== handoff.sha) return answer("stale", { reason: "handoff_changed", stage: "before_review" });
    } else if (request.handoff_sha) {
      throw new UsageError("a request with handoff_sha requires --codex-implementer");
    }
    if (early) return answer(...early);
    const search = status.web_search;
    const source = fetchFrom ?? snapshot.pr.clone_url;
    if (typeof source !== "string" || (fetchFrom === null && !source.startsWith("https://"))) {
      return answer("failed", { reason: "no_fetch_address", web_search: search });
    }

    // Without a readable choice, Codex would run with another model than the
    // user wanted, and nobody would notice.
    const { problem, ...model } = await readModelChoice({ home });
    if (problem) {
      return answer("failed", { reason: problem, detail: "the local settings file cannot be read, or holds something that is not understood", web_search: search });
    }

    const scratch = await makeScratch(tmpRoot, "review");
    let finished;
    let removed;
    try {
      finished = await run({ snapshot, handoff, evidence, search, model, source, root: scratch.path, read, mustName: findingsToName(status, kind, request) });
    } finally {
      removed = await scratch.remove();
    }
    return removed ? finished : { ...finished, scratch_left_behind: true };
  };

  const run = async ({ snapshot, handoff, evidence, search, model, source, root, read, mustName }) => {
    const headSha = snapshot.pr.head_sha;
    const baseSha = snapshot.base_sha;
    if (!baseSha) {
      return answer("failed", { reason: "base_unknown", web_search: search });
    }
    // A code review goes to another chat, but without a project chat the
    // flow cannot end. So this is found before a review is made, not after.
    // A chat that is missing is no reason to stop: the consistency check
    // starts one.
    // The requirement follows the PR across implementers and installations.
    // Check again under the chat lock in case the registration changes.
    const requireIndependent = Boolean(handoff) || evidence.protectChats;
    const unusable = await whyNoProjectChat({ ...launch, requireIndependent, repository: name, cwd: root, home });
    if (unusable !== null) {
      const { result, ...why } = resultWithoutProjectChat(unusable);
      if (result !== "will_create") {
        return answer(result, { ...why, ...revisionOf(unusable), web_search: search });
      }
    }
    // The head the latest review was of, for the diff "since last time", and
    // the merge base that review names. When that review was of this same
    // head, nothing changed since: the whole diff is read again, not the step
    // before it. When it names another merge base, or none, the step since
    // then does not make up the whole diff there is now.
    const lastReview = usedRecords(snapshot).findLast((record) => record.type === "review") ?? null;
    const lastReviewed = lastReview?.data.head_sha ?? null;
    const earlierBase = lastReview ? statedMergeBase(lastReview.event.body, lastReviewed) : null;
    // Chat continuity alone does not prove which review the chat posted.
    const previousSha = kind === "code" && !handoff && lastReviewed !== headSha ? lastReviewed : null;
    let prepared;
    try {
      prepared = await prepare({ root, source, headSha, baseSha, mergeBase: kind === "code" ? request.merge_base_sha : null, previousSha, previousMergeBase: earlierBase, withDiff: kind === "code", run: launch.run });
    } catch (error) {
      if (error instanceof InputError) {
        return answer(error.code === "cancelled" ? "cancelled" : "failed", { reason: error.code, detail: error.message, web_search: search });
      }
      throw error;
    }
    const environment = { GIT_CONFIG_GLOBAL: prepared.gitConfig };
    const started = { model: model.model, reasoningEffort: model.reasoning_effort, record: true, requireIndependent };
    let asked;
    let chat;
    // The diff a code review is to read: { required, from, head, files }, and
    // for the whole diff, why it is not the one since the earlier review.
    let scope = null;
    const diffScope = (resuming) => {
      const required = resuming && prepared.since ? "since" : "full";
      const fullReason =
        lastReviewed === null
          ? "no_earlier_review"
          : earlierBase === null
            ? "earlier_scope_unknown"
            : earlierBase !== prepared.mergeBase
              ? "merge_base_changed"
              : lastReviewed === headSha
                ? "same_head"
                : (prepared.sinceUnavailable ?? "new_chat");
      return {
        required,
        from: required === "since" ? prepared.previousSha : prepared.mergeBase,
        head: headSha,
        merge_base: prepared.mergeBase,
        files: prepared[required].length,
        ...(required === "full" ? { full_reason: handoff ? "protected_request" : fullReason } : {}),
      };
    };

    // What is wrong with an answer, as { stop: [result, extra] }, or
    // { checked } when nothing is. `diff` says what was read of the diff. The
    // checks are made once, in this order: a new project chat is registered
    // only when its answer passes them, and that answer is the one judged.
    let judged = null;
    const judge = (value) => (judged ??= judgeAnswer(value));
    const judgeAnswer = async (value) => {
      const used = understoodModel(value.used);
      if (model.model !== null && used !== null && used.model !== model.model) {
        // The user chose a model, and another one answered.
        return { stop: ["failed", { reason: "model_not_used" }] };
      }
      if (!(await inputIntact(prepared))) {
        // What Codex was given to read was changed during the run.
        return { stop: ["failed", { reason: "input_changed" }] };
      }
      // An answer that names its own chat would show the id on GitHub. This
      // comes before the form is checked, because a fault in the form is told
      // with a piece of the answer, which must then show nothing of the kind.
      const shapes = [...secretShapes(value.last_message), ...(value.mentions_chat ? ["chat_id"] : [])];
      if (shapes.length > 0) {
        return { stop: ["unsafe_output", { reason: "secret_like_text", shapes }] };
      }
      const checked = checkAnswer({ text: value.last_message, kind, request, headSha, baseSha, known: knownWorkflowIds(snapshot), mustName });
      if (checked.problems) {
        return { stop: ["invalid_output", { reason: checked.problems[0], problems: checked.problems, ...(checked.detail ? { detail: checked.detail } : {}) }] };
      }
      let diff;
      if (kind === "code") {
        const parts = prepared[scope.required];
        const unread = unreadParts(value.events, parts);
        if (unread.length > 0) {
          return { stop: ["invalid_output", { reason: "diff_not_read", diff: { ...scope, unread: unread.map((part) => part.file) } }] };
        }
        // A command that printed a whole file does not show that the model
        // was given all of it. The record of the chat does. Without that
        // record nothing is known, and nothing is posted.
        const shown = value.shown ?? { problem: "record_not_read" };
        if (shown.problem) {
          return { stop: ["failed", { reason: "chat_record_unreadable", detail: shown.problem, diff: scope }] };
        }
        const undelivered = missingParts(shown.texts, parts);
        if (undelivered.length > 0) {
          return { stop: ["invalid_output", { reason: "diff_not_delivered", diff: { ...scope, undelivered: undelivered.map((part) => part.file) } }] };
        }
        diff = scope;
        if (statedValue(value.last_message, READ_RANGE) !== `${scope.from}..${scope.head}` || statedValue(value.last_message, PULL_REQUEST_RANGE) !== `${prepared.mergeBase}..${scope.head}`) {
          // What was read, and which whole diff the decision is for, have to
          // be on GitHub with the review: `status` counts an approval only
          // for that merge base. Only the helper knows them, and it posts the
          // answer as it is. Each range has to be on its own line, so that a
          // right range elsewhere in the answer does not stand for a wrong
          // one there.
          return { stop: ["invalid_output", { reason: "diff_range_not_stated" }], diff };
        }
      }
      return { checked, diff };
    };

    if (kind === "code") {
      const { entry } = await readPullRequestChat(name, target.number, { home });
      const noted = Boolean(entry && isChatId(entry.chat_id));
      const ask = (resuming, extra = {}) => {
        // A chat that already saw this pull request reads what changed since
        // then. A new chat has seen nothing and reads the whole diff.
        scope = diffScope(resuming);
        return askNotedChat({
          ...launch,
          ...started,
          repository: name,
          number: target.number,
          request: `${text.trimEnd()}\n\n${locationNote({ kind, prepared, headSha, scope, implementer: Boolean(launch.implementer), earlier: { earlier: lastReviewed, earlierBase } })}`,
          search: search.setting,
          read: [prepared.input],
          cwd: prepared.work,
          environment,
          home,
          now,
          ...extra,
        });
      };
      // No chat is noted, but the helper posted a review here before: the
      // note was lost, and the chat of that review may still exist.
      asked = await ask(noted, { earlierChatMayRemain: !noted && hasPostedCodeReview(snapshot) });
      chat = asked.mode;
      if (asked.result === "failed" && asked.mode === "resumed" && (LOST_CHAT.includes(asked.reason) || asked.reason === "independence_unverified")) {
        // The temporary chat is gone, or must not be asked again. A request
        // is written so that it can be read without the memory of the chat,
        // so a new chat takes it over.
        asked = await ask(false, { replace: true });
        chat = "replaced";
      }
    } else {
      asked = await askProject({
        ...launch,
        ...started,
        repository: name,
        request: `${text.trimEnd()}\n\n${locationNote({ kind, prepared, headSha })}`,
        search: search.setting,
        read: [prepared.input],
        environment,
        home,
        tmpRoot,
        lock,
        create: true,
        accept: async (value) => (await judge(value)).stop === undefined,
      });
      chat = PROJECT_CHATS[asked.project_chat] ?? "project";
    }
    const used = understoodModel(asked.used);
    const registered = typeof asked.registered === "boolean" ? { project_chat_registered: asked.registered } : {};
    const about = {
      ...(handoff ? { handoff_sha: handoff.sha } : {}),
      ...(requireIndependent || asked.independenceVerified ? { independence_verified: asked.independenceVerified === true } : {}),
      chat, ...registered, ...revisionOf(asked), web_search: search, model: { requested: model, used },
    };
    const log = (result) => keepLog({ home, now, kind, number: target.number, id, events: asked.events, answer: asked.logged_message ?? asked.last_message, result });
    const done = async (result, extra = {}) => {
      const value = answer(result, { ...extra, ...about });
      return { ...value, log: await log(value) };
    };

    if (asked.result !== "ok") {
      if (asked.reason === "codex_timed_out") {
        return done("timeout", { detail: asked.detail });
      }
      if (asked.reason === "cancelled") {
        return done("cancelled", { detail: asked.detail });
      }
      if (kind === "consistency" && (LOST_CHAT.includes(asked.reason) || asked.reason === "independence_unverified")) {
        return done("no_project_chat", { reason: asked.reason });
      }
      return done("failed", { reason: asked.reason, detail: asked.detail });
    }
    if (requireIndependent && !about.independence_verified) {
      return done("failed", { reason: "independence_unverified" });
    }
    const verdict = await judge(asked);
    if (verdict.diff) {
      about.diff = verdict.diff;
    }
    if (verdict.stop) {
      return done(...verdict.stop);
    }
    const { checked } = verdict;

    // Everything is read once more. An answer is not posted when the version
    // is no longer current, or when a trusted post arrived that the request
    // did not know about: the answer would become the newest decision
    // without having seen it.
    let late;
    try {
      // Read the original links first. A push or PR decision during those
      // requests must be caught by the final PR read, before posting. A
      // newly linked Issue has no entry here and invalidates this request.
      const refreshed = new Map();
      for (const { issue } of handoff?.issues ?? []) {
        refreshed.set(issue, await readLinkedIssue(issue));
      }
      const current = await read();
      await checkHandoff(current, (issue) => refreshed.get(issue), home);
      late = mismatch(current, "after_review");
      if (!late && !sameHandoff(handoff, requireIndependent, current)) {
        late = ["stale", { reason: "handoff_changed", stage: "after_review" }];
      }
    } catch (error) {
      if (error instanceof GhError && error.code === "cancelled") {
        return done("cancelled", { detail: error.message });
      }
      if (error instanceof GhError || error instanceof ChangedWhileReadingError) {
        return done("failed", { reason: "versions_not_confirmed", detail: error.message });
      }
      throw error;
    }
    if (late) {
      return done(...late);
    }

    const body = `${asked.last_message}${asked.last_message.endsWith("\n") ? "" : "\n"}\n${reviewerLine(used)}\n\n${requestIdLine(id, Boolean(handoff))}\n`;
    let posted;
    try {
      posted = await postComment(gh, name, target.number, body);
    } catch (error) {
      if (error instanceof GhError) {
        // A run cancelled while posting cannot tell whether the comment
        // reached GitHub, so it does not say that nothing was posted.
        return done("failed", { reason: error.code === "cancelled" ? "post_not_verified" : "post_failed", detail: error.message });
      }
      throw error;
    }
    const mine = { id: eventId(posted.id), url: posted.html_url ?? null };
    // Read everything back. The post counts only when it is there as it was
    // sent and is the first trusted answer to this request.
    let first;
    let stored;
    let latest;
    let handoffChanged;
    let overtaken;
    let outside;
    const unverifiedPost = (detail) => done("failed", {
      reason: "post_not_verified", stage: "after_post", comment: mine,
      ...(handoffChanged ? { handoff_changed: true } : {}), ...(detail ? { detail } : {}),
    });
    try {
      const again = await read();
      first = answerTo(again.snapshot, id);
      if (first && first.event.id !== mine.id) {
        // Another request finished first. Check its evidence, not ours.
        await checkHandoff(again, readLinkedIssue, home);
        const [result, details] = duplicate(first, again, "after_post");
        return done(result, { ...details, superseded_comment: mine });
      }
      // Compare the guard even when we started without one. Our own
      // receipt is not on disk yet, so only re-read the handoff inputs.
      if (handoff && again.status.guarded) again.status.handoff = await handoffState(again, readLinkedIssue);
      if (!handoff) again.evidence = await chatEvidence(again.snapshot, home);
      handoffChanged = !sameHandoff(handoff, requireIndependent, again);
      stored = again.snapshot.events.find((event) => event.id === mine.id) ?? null;
      latest = { head_sha: again.snapshot.pr.head_sha, base_sha: again.snapshot.base_sha, ...(kind === "code" ? { merge_base_sha: again.snapshot.merge_base_sha ?? null } : {}), responds_to: again.status.request.responds_to, outside_decision: again.status.request.outside_decision };
      outside = request.outside_decision !== latest.outside_decision;
      // A trusted post that the request did not know about was made before
      // this answer. `status` sees that from the records alone, and does
      // not use the answer.
      overtaken = again.status.diagnostics.some((entry) => entry.event === mine.id && entry.problem === "outdated_request");
    } catch (error) {
      if (error instanceof GhError || error instanceof ChangedWhileReadingError) {
        return unverifiedPost(error.message);
      }
      throw error;
    }
    if (!stored || comparable(stored.body) !== comparable(body)) return unverifiedPost();
    // GitHub cannot be told to accept a comment only for one commit or one
    // state of the records, so a push or a post can still arrive between
    // the last check and the post. The comment stays, and `status` does not
    // use it: a record for another version is not the decision for this
    // one, and an answer that a trusted post overtook is set aside.
    const outcome = { ...described({ event: { id: mine.id }, data: checked.record }), comment: mine };
    if (outside) {
      // Resolving the competing poster must not erase a concurrent
      // change of chat protection if their comment later disappears.
      return done("stale", { reason: "outside_decision", stage: "after_post", current: latest,
        ...(handoffChanged ? { handoff_changed: true } : {}), ...outcome });
    }
    if (handoffChanged) {
      return done("stale", { reason: "handoff_changed", stage: "after_post", ...outcome });
    }
    if (overtaken) {
      return done("stale", { reason: "records_changed", stage: "after_post", current: latest, ...outcome });
    }
    if (!first) return unverifiedPost();
    // As before posting, a version that cannot be read now is not called a
    // change.
    const moved =
      latest.head_sha !== headSha
        ? "head_changed"
        : kind === "consistency" && latest.base_sha !== baseSha
          ? latest.base_sha
            ? "base_changed"
            : "base_unknown"
          : kind === "code" && latest.merge_base_sha !== prepared.mergeBase
            ? latest.merge_base_sha
              ? "merge_base_changed"
              : "merge_base_unknown"
            : null;
    if (moved) {
      return done("stale", { reason: moved, stage: "after_post", current: latest, ...outcome });
    }
    return done("posted", outcome);
  };

  const locked = await withPullRequestLock(name, target.number, steps, { home, lock });
  if (locked.busy) {
    return answer("failed", { reason: "chat_busy", detail: "another helper run is still working on this pull request" });
  }
  return locked.value;
}
