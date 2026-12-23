// A delivery log describes one attempt, never a verdict. Only locally
// generated identifiers enter its path. A retry gets a new file.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { approvesOrResolves, parseStatusList, statedMergeBase } from "./markers.mjs";
import { KINDS } from "./request.mjs";

export const digest = (body) => "sha256:" + createHash("sha256").update(body.replace(/\r\n?/g, "\n").trimEnd()).digest("hex");

function source({ id, author, created_at, body, edited }) {
  return { id, author, created_at, edited, body_hash: digest(body) };
}

// A repeated delivery has a different event ID even if its body is identical.
export const stopFingerprint = (event) => createHash("sha256").update(JSON.stringify(source(event))).digest("hex");

const RECORD_VERSION = 2;

const attemptId = (id) => typeof id === "string" && /^[a-f0-9]{24}$/.test(id);
const sha = (id) => typeof id === "string" && /^[a-f0-9]{40}$/.test(id);
const hash = (value) => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);

// Check the saved evidence, not whether the GitHub sources are still valid.
// The checksum protects every stage. Only a completed read-back can attest a verdict.
function receiptProblem({ checked_hash, ...row }, id, file) {
  if (row.request_id !== id) return "request_id";
  if (!attemptId(row.attempt_id) || row.attempt_id + ".json" !== file) return "attempt_id";
  if (!["code", "consistency"].includes(row.kind)) return "kind";
  if (row.version !== RECORD_VERSION) return "version";
  if (!["attempted", "acknowledged", "read_back"].includes(row.stage)) return "stage";
  if (row.stage === "attempted" && row.posted_comment_id !== undefined) return "posted_comment_id";
  if (row.stage !== "attempted" && !commentNumber(row.posted_comment_id)) return "posted_comment_id";
  if (row.stage !== "read_back" && row.posted !== undefined) return "stage";
  if (row.stage !== "read_back" && row.pending !== undefined) return "pending";
  if (row.not_sent !== undefined && (row.stage !== "attempted" || row.not_sent !== true)) return "not_sent";
  if (!sha(row.head_sha) || !sha(row.kind === "code" ? row.merge_base_sha : row.base_sha)) return "target";
  if (typeof row.workflow_id !== "string" || !row.workflow_id) return "workflow_id";
  if (!Number.isFinite(Date.parse(row.attempted_at))) return "attempted_at";
  if (!hash(row.body_hash)) return "body_hash";
  if (!Array.isArray(row.references_used)) return "references_used";
  // The writer groups each question with its answer and checks. A check
  // can be unnamed (check: null), but an answer cannot stand in for one.
  let question;
  for (const ref of row.references_used) {
    if (!ref?.role || typeof ref.role !== "string" || typeof ref.id !== "string" || !ref.id) return "references_used.role";
    if (ref.missing !== true && !hash(ref.body_hash)) return "references_used.body_hash";
    const verification = ref.role === "verification";
    if (verification !== (ref.check !== undefined)) return "references_used.role";
    if (!verification && ref.role !== "user_result") {
      if (ref.request_event !== undefined) return "references_used.role";
      question = ref.role === "user_request" ? ref : undefined;
      continue;
    }
    if (!question || question.id !== ref.request_event || question.issue !== ref.issue) return ref.role + ".request_event";
    if (verification) continue;
    if (![null, "unknown", "decision", "criteria_change", "operation", "verification"].includes(ref.required_kind) ||
        (ref.issue != null && ref.required_kind === null)) return "user_result.required_kind";
  }
  if (row.stage === "read_back") {
    if (row.posted?.id !== row.posted_comment_id || row.posted.body_hash !== row.body_hash) return "posted";
    if (typeof row.pending !== "boolean") return "pending";
  }
  return checked_hash === digest(JSON.stringify(row)) ? null : "checked_hash";
}

async function attempts(home, snapshot, kind, id, otherTargets) {
  const rows = [];
  if (!home || !/^[a-f0-9]{32}$/.test(id)) return rows;
  const directory = join(home, "logs", "records", id);
  const files = await readdir(directory).catch(() => []);
  for (const file of files) {
    if (!/^[a-f0-9]{24}\.json$/.test(file)) continue;
    let row;
    try {
      row = JSON.parse(await readFile(join(directory, file), "utf8"));
    } catch {
      // Only attribute an unreadable file when another source identifies it.
    }
    // Retired receipts have no effect. Run results and latest are independent evidence.
    if (row?.version === 1) continue;
    const scoped = typeof row?.repository === "string" && Number.isInteger(row.pr_number);
    if (scoped && (row.repository.toLowerCase() !== snapshot.repository.toLowerCase() || row.pr_number !== snapshot.number)) {
      otherTargets?.add("records/" + id + "/" + file);
      continue;
    }
    const field = scoped ? receiptProblem(row, id, file) : row ? "target" : "JSON";
    if (!field) {
      if (!kind || row.kind === kind) rows.push(row);
    } else if (otherTargets) {
      rows.push({ stage: "attempted", attempt_id: file.slice(0, -5), unreadable: true, field, scoped,
        kind: scoped && ["code", "consistency"].includes(row.kind) ? row.kind : undefined });
    }
  }
  return rows;
}

export async function hadAttempt(home, snapshot, kind, id, body) {
  const hash = digest(body);
  return (await attempts(home, snapshot, kind, id)).some((row) => row.body_hash === hash);
}

export const commentNumber = (id) => typeof id === "string" ? Number(/^issue_comment:([1-9]\d*)$/.exec(id)?.[1]) : NaN;

export const confirmed = (event) => createHash("sha256").update(JSON.stringify([
  event.id, event.author, event.created_at, event.body.replace(/\r\n?/g, "\n").trimEnd(),
])).digest("hex");

// Classify a result before discarding pre-flight failures. Old posted
// results have no receipt, but must still identify the comment.
function sendEvidence({ result, reason, stage, delivery_record, comment, superseded_comment, workflow_id, decision, findings }) {
  // A missing pointer is allowed on some results. A malformed one must never count as absent.
  const hasDelivery = delivery_record !== undefined;
  if (hasDelivery && (delivery_record === null || typeof delivery_record !== "object" || Array.isArray(delivery_record))) {
    return { error: "delivery_record" };
  }
  const id = comment?.id;
  // A pre-POST observation reserves the first answer, never our own attempt.
  // Distinguish a missing ID from a normal stop with no observed answer.
  if (result === "stale" && stage === "after_review") {
    if (hasDelivery || superseded_comment !== undefined) return { error: "stage" };
    if ([comment, workflow_id, decision, findings].every((field) => field === undefined)) return null;
    if (!["head_changed", "base_changed", "base_unknown", "merge_base_changed", "merge_base_unknown", "review_basis_changed"].includes(reason)) {
      return { error: "reason" };
    }
    return commentNumber(id) ? { posted_comment_id: id } : { error: "comment.id" };
  }
  const before = stage === "before_review" || stage === "after_review";
  const uncertain = result === "failed" && (reason === "post_failed" || reason === "post_not_verified");
  if (!hasDelivery && !comment && stage !== "after_post" && result !== "posted" && result !== "duplicate" &&
      (!uncertain || (before && reason === "post_not_verified"))) return null;
  if (before) return { error: "stage" };
  if (!["posted", "duplicate", "failed", "cancelled", "stale"].includes(result)) return { error: "result" };
  if (reason !== undefined && result !== "failed" && result !== "stale") return { error: "reason" };
  if (result === "cancelled" || (result === "failed" && reason === "record_not_written")) {
    return comment || stage ? { error: "not_sent" } : { not_sent: true };
  }
  if (result === "failed" && !uncertain && reason !== "record_damaged" && reason !== "pull_request_not_open") return { error: "reason" };
  if (result === "stale" || reason === "record_damaged") {
    if (stage !== "after_post") return { error: "stage" };
  } else if (stage !== undefined) return { error: "stage" };
  if (uncertain && !comment) return { stage: "attempted" };
  if (!commentNumber(id) || reason === "post_failed") return { error: "comment.id" };
  // Both duplicate paths identify the original post. Only a race after
  // POST also has our own superseded copy to account for.
  if (result === "duplicate" && (superseded_comment || hasDelivery)) {
    if (!(commentNumber(superseded_comment?.id) > commentNumber(id))) return { error: "superseded_comment.id" };
    return { posted_comment_id: id, copy: superseded_comment.id };
  }
  return { posted_comment_id: id };
}

// The run result can outlive both the receipt and the comment. Its
// pointer identifies the original delivery, never a valid verdict.
async function findEarlierReferences(home, snapshot, errors, known) {
  const references = [];
  const logs = join(home, "logs");
  for (const name of await readdir(logs).catch(() => [])) {
    const [, kind, number, prefix] = /^\d{8}T\d{6}Z-(code|consistency)-(\d+)-([a-f0-9]{8})-[a-f0-9]{4}$/.exec(name) ?? [];
    if (Number(number) !== snapshot.number) continue;
    const file = name + "/result.json";
    let row;
    try {
      row = JSON.parse(await readFile(join(logs, file), "utf8"));
    } catch (error) {
      const ids = [...known].filter((id) => id.startsWith(prefix));
      if (error.code !== "ENOENT" && ids.length === 1) errors.push({ file, kind, request_id: ids[0], field: "JSON" });
      continue;
    }
    if (typeof row?.target?.repository !== "string") {
      if (known.has(row?.request_id)) errors.push({ file, kind, request_id: row.request_id, field: "target" });
      continue;
    }
    if (row.target.repository.toLowerCase() !== snapshot.repository.toLowerCase()) continue;
    // The directory names this PR. Require the full matching request ID
    // before attributing a different or missing result number to it.
    const validId = typeof row.request_id === "string" && /^[a-f0-9]{32}$/.test(row.request_id) && row.request_id.startsWith(prefix);
    if (row.target.number !== snapshot.number && !validId) continue;
    const evidence = sendEvidence(row);
    if (!evidence) continue;
    const { workflow_id, decision, findings, diff } = row;
    const ref = { kind, request_id: validId ? row.request_id : null, head_sha: row.target.head_sha, base_sha: row.target.base_sha,
      merge_base_sha: diff?.merge_base, attempt_id: row.delivery_record?.attempt_id, file, workflow_id, decision, findings };
    const needsAttempt = evidence.stage === "attempted" || row.delivery_record !== undefined;
    let field;
    if (row.target.number !== snapshot.number) field = "target";
    else if (row.schema !== "coding-agent-bridge/review:v1" || row.kind !== kind) field = "schema/kind";
    else if (!validId) field = "request_id";
    else if (evidence.error) field = evidence.error;
    else if (needsAttempt && !attemptId(ref.attempt_id)) field = "attempt_id";
    else if (needsAttempt && !sha(ref.head_sha)) field = "head_sha";
    else if (needsAttempt && kind === "consistency" && !sha(ref.base_sha)) field = "base_sha";
    else if (needsAttempt && kind === "code" &&
      (!sha(ref.merge_base_sha) || diff.from !== ref.merge_base_sha || diff.head !== ref.head_sha)) field = "diff";
    else if (row.delivery_record !== undefined && typeof row.delivery_record.saved !== "boolean") field = "saved";
    if (field) {
      errors.push({ file, kind, request_id: ref.request_id, attempt_id: attemptId(ref.attempt_id) ? ref.attempt_id : null, field });
      continue;
    }
    references.push({ ...ref, ...evidence });
  }
  return references;
}

// Compare both the POST acknowledgement and the run result with the
// original post. A first code request has no assigned workflow ID yet.
function matchesPost(post, ref) {
  const marker = post?.markers[0];
  if (post?.markers.length !== 1 || !marker.valid || marker.type !== KINDS[ref.kind].record || post.footer.id !== ref.request_id) return false;
  const { data } = marker;
  const first = ref.version === RECORD_VERSION && ref.kind === "code" && ref.workflow_id === "new";
  return (ref.body_hash === undefined || digest(post.body) === ref.body_hash) &&
    (ref.merge_base_sha === undefined || statedMergeBase(post.footer.body, data.head_sha) === ref.merge_base_sha) &&
    (first || ref.workflow_id === undefined || ref.workflow_id === data.workflow_id) &&
    ["head_sha", "base_sha", "decision"].every((field) => ref[field] === undefined || ref[field] === data[field]) &&
    (ref.findings === undefined || isDeepStrictEqual(ref.findings, parseStatusList(data.finding_statuses)));
}

function lost(snapshot, row) {
  if (row.stage === "attempted" || !commentNumber(row.posted_comment_id)) return false;
  const found = snapshot.events.find((event) => event.id === row.posted_comment_id);
  return !found || found.edited !== false || digest(found.body) !== row.body_hash ||
    (row.posted && (row.posted.author !== found.author || row.posted.created_at !== found.created_at));
}

// Each read, including the last one before POST, has already checked the
// receipts and run results together. An unreadable file without a kind
// can still be attributed to this exact request by its directory.
export function lostDelivery({ deliveries }, kind, id) {
  const rows = deliveries.rows.get(id) ?? [];
  return deliveries.pending.find((item) => item.kind === kind) ??
    rows.find((row) => row.unreadable || (row.kind === kind && row.stage === "attempted" && row.not_sent !== true));
}

// Before POST, displace earlier evidence with the new review's proof
// or, for a request without a review basis, a reference to its delivery.
export function latestPath(home, snapshot, kind) {
  const key = JSON.stringify([snapshot.repository.toLowerCase(), snapshot.number, kind]);
  return join(home, "logs", "latest", createHash("sha256").update(key).digest("hex"));
}

export async function latestProof(home, snapshot, kind) {
  try {
    return await readFile(latestPath(home, snapshot, kind), "utf8");
  } catch {
    return null;
  }
}

// A lost delivery can displace a verdict. An uncertain POST also prevents
// retrying on the same head, even if responds_to changed the request ID.
export async function deliveryHistory(home, snapshot, posts) {
  const pending = [];
  const missing = new Map();
  if (!home) return { missing, pending };
  const hold = (kind, id, attempt, row) => {
    if (row) {
      if (/^[a-f0-9]{40}$/.test(row.head_sha) && row.head_sha !== snapshot.pr.head_sha) return;
      // The POST response may have been lost. A complete matching post
      // settles delivery alone, never its approval or resolution.
      if (posts.some((post) => post.kind === kind && post.footer.id === id && digest(post.body) === row.body_hash)) return;
    }
    const evidence = !row || row.unreadable ? "unreadable" : "attempted";
    pending.push({ kind, request_id: id, attempt_id: attempt, reason: "post_not_verified", evidence });
    missing.set(kind, null);
  };

  // The latest review can be for another head. Even a successful review
  // there cannot settle an uncertain send when the original head returns.
  const history = new Map();
  const errors = [];
  const superseded = {};
  // A request ID is public. Only an exact post reference distinguishes
  // a former contributor's delivery from an unrelated copy of its text.
  const byId = new Map(posts.map((post) => [post.event.id, post]));
  const remember = (id, review = false) => {
    const post = byId.get(id);
    if (post?.reasons.includes("no_push_permission") ||
        (review && post?.event.edited === false && post.reasons.includes("bot"))) {
      post.referenced = true;
      if (review) post.reviewSource = true;
    }
  };
  for (const kind of ["code", "consistency"]) {
    const proof = await latestProof(home, snapshot, kind);
    const [, id, attempt] = /^([a-f0-9]{32})\/([a-f0-9]{24})$/.exec(proof) ?? [];
    const bound = /^[a-f0-9]{64}$/.test(proof);
    if (bound) for (const post of posts) {
      if (post.reasons.includes("no_push_permission") && post.event.kind === "issue_comment" && confirmed(post.event) === proof) {
        remember(post.event.id, true);
        superseded[kind] = post.event.id;
      }
    }
    if (!id && !bound && proof !== null) {
      // A new review would overwrite this malformed pointer. Preserve it for recovery.
      missing.set(kind, null);
      errors.push({ file: "latest/" + basename(latestPath(home, snapshot, kind)), kind,
        request_id: null, attempt_id: null, field: "latest" });
    }
    history.set(kind, { id, attempt });
  }
  const copies = new Map();
  // Local acknowledgements and send results reserve a request even when
  // the publishing account cannot supply a verdict.
  const sentIds = new Set();
  const rows = new Map();
  const otherTargets = new Set();
  for (const id of await readdir(join(home, "logs", "records")).catch(() => [])) {
    const saved = await attempts(home, snapshot, null, id, otherTargets);
    if (saved.length) rows.set(id, saved);
  }
  // Only a pointer to the exact file ties a different target to this PR.
  // The same attempt can be named by both latest and the run result.
  const checkTarget = (kind, request_id, attempt_id) => {
    if (!attempt_id) return;
    const file = "records/" + request_id + "/" + attempt_id + ".json";
    if (otherTargets.delete(file)) errors.push({ file, kind, request_id, attempt_id, field: "target" });
  };
  for (const [kind, { id, attempt }] of history) checkTarget(kind, id, attempt);
  const known = new Set([...history.values()].map((scan) => scan.id).filter(Boolean));
  for (const [id, group] of rows) if (group.some((row) => !row.unreadable || row.scoped)) known.add(id);
  for (const post of posts) if (post.kind && post.footer.id) known.add(post.footer.id);
  for (const ref of await findEarlierReferences(home, snapshot, errors, known)) {
    checkTarget(ref.kind, ref.request_id, ref.attempt_id);
    known.add(ref.request_id);
    const group = rows.get(ref.request_id) ?? [];
    const saved = ref.attempt_id && group.find((row) => row.attempt_id === ref.attempt_id && !row.unreadable);
    if (saved && (saved.kind !== ref.kind || saved.head_sha !== ref.head_sha ||
        saved.base_sha !== ref.base_sha || saved.merge_base_sha !== ref.merge_base_sha ||
        (saved.not_sent && !ref.not_sent) ||
        (saved.posted_comment_id && saved.posted_comment_id !== (ref.copy || ref.posted_comment_id)))) {
      errors.push({ file: "records/" + ref.request_id + "/" + ref.attempt_id + ".json", kind: ref.kind,
        request_id: ref.request_id, attempt_id: ref.attempt_id, field: "result.json mismatch" });
    }
    if (ref.not_sent) continue;
    if (ref.stage === "attempted") {
      // Prefer the actual attempt: its body can identify a visible post.
      const attempt = group.find((row) => row.attempt_id === ref.attempt_id && (!row.kind || row.kind === ref.kind));
      if (attempt) {
        if (!attempt.kind) Object.assign(attempt, ref);
        continue;
      }
      group.push(ref);
      rows.set(ref.request_id, group);
      continue;
    }
    const post = byId.get(ref.posted_comment_id);
    // An unedited comment must be the recorded answer, not just a live ID.
    // Old results without a head can reserve a request, never confirm a send.
    const matches = matchesPost(post, ref);
    if (post?.event.edited === false && !matches) {
      errors.push({ file: ref.file, kind: ref.kind, request_id: ref.request_id, attempt_id: ref.attempt_id ?? null,
        field: "comment.id" });
      continue;
    }
    sentIds.add(ref.request_id);
    remember(ref.posted_comment_id, true);
    if (ref.copy && matches && post.kind === ref.kind) copies.set(ref.copy, ref);
    // Revocation invalidates a verdict, not the identity of an unedited POST.
    // Never let the delivery-only match confer trust on the marker.
    const scan = history.get(ref.kind);
    if (!ref.copy && matches && ref.head_sha && scan.id === ref.request_id && scan.attempt === ref.attempt_id) {
      if (post.event.edited === false && (post.kind === ref.kind || post.reviewSource)) scan.delivered = true;
    }
    // Only use a bare pointer for a missing or edited post that has
    // no delivery record. It cannot stand in for a read-back.
    if (post?.event.edited === false || group.some((row) => row.posted_comment_id === ref.posted_comment_id)) continue;
    group.push(ref);
    rows.set(ref.request_id, group);
  }
  const duplicate = (row) => {
    const first = copies.get(row.posted_comment_id);
    return first && first.request_id === row.request_id && first.kind === row.kind;
  };
  // Only acknowledged deliveries have an ordering independent of local
  // clocks. A receipt cannot date an unknown send. Scan both kinds once.
  for (const [id, group] of rows) {
    for (const row of group) {
      if (row.unreadable && known.has(id)) {
        errors.push({ file: "records/" + id + "/" + row.attempt_id + ".json", kind: row.kind,
          request_id: id, attempt_id: row.attempt_id, field: row.field });
      }
      const scan = history.get(row.kind);
      if (!scan) continue;
      const post = byId.get(row.posted_comment_id);
      if (row.stage && post?.event.edited === false && !matchesPost(post, row)) {
        errors.push({ file: "records/" + id + "/" + row.attempt_id + ".json", kind: row.kind,
          request_id: id, attempt_id: row.attempt_id, field: "posted_comment_id" });
        continue;
      }
      if (commentNumber(row.posted_comment_id)) sentIds.add(id);
      remember(row.posted_comment_id, true);
      if (Array.isArray(row.references_used)) for (const ref of row.references_used) remember(ref?.id);
      if (row.stage && scan.id === id && scan.attempt === row.attempt_id) scan.indexed = row;
      if (duplicate(row)) continue;
      if (row.stage === "attempted") {
        if (row.not_sent !== true) hold(row.kind, id, row.attempt_id, row);
      } else if (commentNumber(row.posted_comment_id) > (scan.latest ? commentNumber(scan.latest.posted_comment_id) : 0)) {
        scan.latest = row;
      }
    }
  }
  for (const [kind, { id, attempt, indexed, delivered, latest }] of history) {
    if (missing.has(kind)) continue;
    // Check the newest acknowledgement even when the index is intact.
    if (id && !indexed && !delivered) hold(kind, id, attempt);
    else if (latest && lost(snapshot, latest)) missing.set(kind, latest);
    else if (indexed && !duplicate(indexed) && lost(snapshot, indexed)) missing.set(kind, indexed);
  }
  return { missing, pending, superseded, copies, rows, errors, sentIds };
}

function intact(snapshot, event, ref) {
  return event && event.edited === false && event.author_type !== "Bot" && snapshot.permissions[event.author] === true &&
    event.author === ref.author && event.created_at === ref.created_at && digest(event.body) === ref.body_hash;
}

// Use the same parsed footer as history, including on edited posts.
// A receipt can disprove a match or a resolution, never grant approval.
export async function checkDeliveries(home, snapshot, posts) {
  const deliveries = snapshot.pr.state === "open" ? await deliveryHistory(home, snapshot, posts) : undefined;
  const events = new Map(snapshot.events.map((event) => [event.id, event]));
  const changed = (ref) => !intact(snapshot, events.get(ref.id), ref);
  for (const post of posts) {
    const { event, kind, footer: { id } } = post;
    if (!kind || post.reasons.length) continue;
    const rows = deliveries?.rows ? (deliveries.rows.get(id) ?? []).filter((row) => row.kind === kind)
      : await attempts(home, snapshot, kind, id);
    // A verbatim blocked copy still stops the workflow. Its own event
    // fingerprint cannot satisfy a resumption tied to the missing original.
    const blocked = post.markers[0]?.data?.decision === "blocked";
    const earlier = rows.filter((row) => lost(snapshot, row) && commentNumber(row.posted_comment_id) < event.rest_id);
    post.lostFirst = earlier.some((row) => !blocked || row.body_hash !== digest(event.body));
    // A re-sent answer can change user_result without replacing the
    // measurement. Bind the verification itself, not the last delivery.
    post.lostEvidence = earlier.length > 0 || rows.some((row) => row.posted_comment_id === event.id && Array.isArray(row.references_used) &&
      row.references_used.some((ref) => ["followup", "carried_followup", "verification"].includes(ref?.role) && changed(ref)));
    // A measurement's unchanged source binds both its result and tested SHA.
    const receipt = rows.find((row) => row.stage === "read_back" && !row.pending &&
      row.posted_comment_id === event.id && row.head_sha === post.markers[0].data.head_sha && !lost(snapshot, row));
    // Even a verified basis cannot show which replies the reviewer used.
    if (!receipt && approvesOrResolves(post.markers[0].data)) post.lostEvidence = true;
    if (Array.isArray(receipt?.references_used)) {
      const role = kind === "code" ? "code_review" : "consistency_record";
      post.replySource = receipt.references_used.find((ref) => ref?.role === role)?.id;
      post.measurements = receipt.references_used.filter((ref) => ref?.role === "verification");
      post.replies = new Set(receipt.references_used.filter((ref) => ref?.role === "followup").map((ref) => ref.id));
    }
  }
  return deliveries;
}

// Share the same set of adopted decisions with request disambiguation.
export function* adoptedDecisions(deliveries, issue) {
  if (!deliveries?.rows) return;
  for (const group of deliveries.rows.values()) for (const row of group) {
    if (row.stage !== "read_back" || row.pending || !Array.isArray(row.references_used) ||
        deliveries.copies?.has(row.posted_comment_id)) continue;
    const refs = row.references_used;
    for (const result of refs) {
      if (result?.role !== "user_result" || result.issue !== issue) continue;
      const kind = result.required_kind;
      if (kind === null) continue;
      const request = refs.find((r) => r?.role === "user_request" && r.id === result.request_event);
      yield { request, result, kind };
    }
  }
}

export function latestReplies(replies) {
  const latest = new Map();
  // A refusal names no individual check. Require fresh answers for the
  // whole set, possibly across several replies, or an explicit withdrawal.
  let pending;
  for (const reply of replies ?? []) {
    const { answer_kind, state, checks } = reply.data;
    if (answer_kind === "verification") {
      if (state === "declined") pending = new Set(parseStatusList(checks).map(({ id }) => id));
      else if (state === "withdrawn") pending = null;
      else if (pending?.size) {
        for (const { id, status } of parseStatusList(checks)) if (status !== "not_checked") pending.delete(id);
        if (pending.size) continue;
      }
    }
    latest.set(answer_kind, reply);
  }
  return latest;
}

// A later refusal supersedes an answer of its own kind. Measurements and
// other actions cannot remove it or stand in for a decision.
export function confirmingReply(result, kind, replies) {
  const reply = kind === "unknown"
    ? replies?.findLast(({ event }) => digest(event.body) === result.body_hash)
    : latestReplies(replies).get(kind);
  if (!reply || reply.data.state === "declined") return;
  if (kind !== "verification" || reply.data.state === "withdrawn") return reply;
}

// A review cannot substitute for an adopted user decision. The request
// hash covers the workflow, ID, target and actual question, not just its ID.
export function missingDecisions({ snapshot, status }, deliveries, answers) {
  if (!deliveries?.rows) return [];
  const issue = status.target.kind === "issue" ? snapshot.number : undefined;
  const events = new Map(snapshot.events.map((e) => [e.id, e]));
  const copies = new Map();
  for (const id of answers.keys()) {
    const hash = digest(events.get(id).body);
    if (!copies.has(hash)) copies.set(hash, []);
    copies.get(hash).push(id);
  }
  const optional = new Set(status.user_requests.filter((q) => !q.required).map((q) => q.request_event));
  const confirmedAgain = (request, result, kind) => {
    if (!request) return false;
    // Never infer the target from its request ID.
    const candidates = copies.get(request.body_hash) ?? [];
    const prior = commentNumber(result.id);
    return candidates.some((id) => {
      const event = events.get(id);
      if (id === request.id) {
        if (event?.author !== request.author || event?.created_at !== request.created_at) return false;
      } else if (!(commentNumber(id) > prior)) return false;
      const since = Math.max(prior, commentNumber(id));
      const reply = confirmingReply(result, kind, answers.get(id));
      return reply && commentNumber(reply.event.id) > since;
    });
  };
  const missing = new Set();
  for (const { request, result, kind } of adoptedDecisions(deliveries, issue)) {
    // A valid original may be superseded, including by a change in
    // requirements. Recovery rules only apply after a source is lost.
    if (request && answers.has(request.id) && intact(snapshot, events.get(request.id), request) &&
        (optional.has(request.id) || intact(snapshot, events.get(result.id), result))) continue;
    if (confirmedAgain(request, result, kind)) continue;
    missing.add(result.request_event);
    missing.add(result.id);
  }
  return [...missing];
}

// Preserve the roles from the initial read. In particular the last delivery
// may be a duplicate of the earlier record on which a check stopped.
function references(snapshot, status, request, replies, replaced, conditions) {
  const events = new Map(snapshot.events.map((event) => [event.id, event]));
  const used = [];
  const add = (role, id, extra = {}) => {
    if (!id || id === "none") return;
    const event = events.get(id);
    used.push({ role, ...extra, ...(event ? source(event) : { id, missing: true }) });
  };
  add("previous_review", request.previous_review);
  add("responds_to", request.responds_to);
  add("outside_decision", request.outside_decision);
  add("code_review", status.review.latest?.event);
  add("cleanup", status.cleanup.record?.event);
  add("revision_request", status.cleanup.round_started_by);
  // A newer comment can advance responds_to without answering any finding.
  for (const event of status.later_feedback) add("later_feedback", event);
  // A push in response to a consistency finding returns to code review.
  // Keep both pairs even when the previous verdict no longer covers HEAD.
  add("consistency_record", status.consistency.record?.event);
  const consistency = request.kind === "consistency";
  add(consistency ? "code_followup" : "followup", status.followup.latest?.event);
  add(consistency ? "followup" : "consistency_followup", status.consistency.followup?.event);
  const review = consistency ? status.consistency : status.review;
  // One finding per reply is allowed. Keep every source used by this round.
  const latest = consistency ? status.consistency.followup : status.followup.latest;
  for (const id of replies) if (id !== latest?.event) add("followup", id);
  for (const event of review.unverified_answers) add("unverified_answer", event);
  // Posting will replace latest, sometimes the last reference to an
  // answer whose author lost access. Preserve it through read-back.
  if (replaced && !review.unverified_answers.includes(replaced)) add("unverified_answer", replaced);
  for (const { event, id, followup } of [...status.review.passed_over, ...status.consistency.passed_over]) {
    if (!followup) continue;
    add("passed_over", event, { from: id });
    add("carried_followup", followup, { review_event: event, from: id });
  }
  for (const { event, id, from } of request.carried) add("carried", event, { id_in_request: id, from });
  return used.concat(userReferences({ snapshot, status }), conditions?.issueReferences ?? []);
}

export function userReferences({ snapshot, status }) {
  const events = new Map(snapshot.events.map((event) => [event.id, event]));
  const used = [];
  const issue = status.target.kind === "issue" ? snapshot.number : undefined;
  for (const { request_event, result_event, verified, required, answer_kind, policy_result, withdrawn_results = [] } of status.user_requests) {
    const measured = answer_kind === "verification" && !withdrawn_results.some((r) => r.result_event === result_event);
    const required_kind = required && !measured ? answer_kind ?? "unknown" : null;
    const includeResult = result_event && (!issue || required_kind);
    if (issue && !includeResult && !policy_result && !withdrawn_results.length) continue;
    used.push({ role: "user_request", issue, ...source(events.get(request_event)) });
    if (includeResult) used.push({ role: "user_result", issue, request_event, required_kind, ...source(events.get(result_event)) });
    for (const ref of policy_result ? [policy_result, ...withdrawn_results] : withdrawn_results) {
      if (ref.result_event !== result_event) used.push({ role: "user_result", issue, request_event,
        required_kind: ref.answer_kind, ...source(events.get(ref.result_event)) });
    }
    if (issue) continue;
    for (const item of verified) {
      if (!item.result_event) continue;
      used.push({ role: "verification", request_event, check: item.check, ...source(events.get(item.result_event)) });
    }
  }
  return used;
}

// Publish a complete JSON document at each step. After an interrupted
// replacement the previous stage is still useful, but proves nothing more.
export async function beginDelivery(home, { snapshot, status, request, id, body, now, replies = [], replaced, conditions }) {
  const directory = join(home, "logs", "records", id);
  const attempt_id = randomBytes(12).toString("hex");
  const file = join(directory, attempt_id + ".json");
  const record = {
    version: RECORD_VERSION, repository: snapshot.repository, pr_number: snapshot.number,
    kind: request.kind, request_id: id, attempt_id, attempted_at: now().toISOString(),
    head_sha: request.head_sha, workflow_id: request.workflow_id,
    ...(request.kind === "code" ? { merge_base_sha: request.merge_base_sha } : { base_sha: request.base_sha }),
    body_hash: digest(body), references_used: references(snapshot, status, request, replies, replaced, conditions),
  };
  const info = { attempt_id, saved: false };
  let previous;
  const save = async (stage, extra = {}) => {
    const temporary = file + "." + randomBytes(6).toString("hex") + ".tmp";
    try {
      if (stage === "attempted") await mkdir(directory, { recursive: true });
      const row = { ...record, stage, ...extra };
      row.checked_hash = digest(JSON.stringify(row));
      // A later stage must not overwrite a damaged file found after POST.
      if (previous && await readFile(file, "utf8") !== previous) {
        info.saved = false;
        return;
      }
      const text = JSON.stringify(row, null, 2) + "\n";
      await writeFile(temporary, text, { flag: "wx", mode: 0o600 });
      await rename(temporary, file);
      previous = text;
      info.saved = true;
    } catch {
      info.saved = false;
      await rm(temporary, { force: true }).catch(() => {});
    }
  };
  const notSent = () => save("attempted", { not_sent: true });
  await save("attempted");
  if (info.saved && !request.review_basis) {
    try {
      await mkdir(join(home, "logs", "latest"), { recursive: true });
      await writeFile(latestPath(home, snapshot, request.kind), id + "/" + attempt_id, { mode: 0o600 });
    } catch {
      await notSent();
      info.saved = false;
    }
  }
  return {
    info,
    notSent,
    acknowledged: (id) => save("acknowledged", { posted_comment_id: id }),
    readBack: (event, pending = false) => save("read_back", { posted_comment_id: event.id, posted: source(event), pending }),
  };
}
