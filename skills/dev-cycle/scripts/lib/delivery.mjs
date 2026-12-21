// A delivery log describes one attempt, never a verdict. Only locally
// generated identifiers enter its path. A retry gets a new file.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { approvesOrResolves } from "./markers.mjs";

const digest = (body) => "sha256:" + createHash("sha256").update(body.replace(/\r\n?/g, "\n").trimEnd()).digest("hex");

function source({ id, author, created_at, body, edited }) {
  return { id, author, created_at, edited, body_hash: digest(body) };
}

// A repeated delivery has a different event ID even if its body is identical.
export const stopFingerprint = (event) => createHash("sha256").update(JSON.stringify(source(event))).digest("hex");

// This can only displace an earlier approval. It proves neither delivery
// nor the validity of the answer. Older unindexed logs need both kinds.
async function attempts(home, snapshot, kind, id, strict = false) {
  const rows = [];
  if (!home || !/^[a-f0-9]{32}$/.test(id)) return rows;
  const directory = join(home, "logs", "records", id);
  const files = await readdir(directory).catch(() => []);
  for (const file of files) {
    if (!/^[a-f0-9]{24}\.json$/.test(file)) continue;
    try {
      const row = JSON.parse(await readFile(join(directory, file), "utf8"));
      if (row.version === 1 && row.request_id === id && row.attempt_id + ".json" === file &&
          row.repository.toLowerCase() === snapshot.repository.toLowerCase() && row.pr_number === snapshot.number &&
          (!kind || row.kind === kind) && ["attempted", "acknowledged", "read_back"].includes(row.stage)) {
        rows.push(row);
        continue;
      }
    } catch {
      // An unreadable attempt does not rule out another one.
    }
    if (strict) rows.push({ stage: "attempted", attempt_id: file.slice(0, -5), unreadable: true });
  }
  return rows;
}

export async function hadAttempt(home, snapshot, kind, id, body) {
  const hash = digest(body);
  return (await attempts(home, snapshot, kind, id)).some((row) => row.body_hash === hash);
}

export const commentNumber = (id) => Number(/^issue_comment:([1-9]\d*)$/.exec(id)?.[1]);

export const confirmed = (event) => createHash("sha256").update(JSON.stringify([
  event.id, event.author, event.created_at, event.body.replace(/\r\n?/g, "\n").trimEnd(),
])).digest("hex");

// An older helper (or a duplicate discovered at read-back) can leave
// just a pointer in the run result. Use it only to identify a lost post,
// never to accept a verdict or to reconstruct the message.
async function findEarlierReferences(home, snapshot) {
  const references = [];
  const logs = join(home, "logs");
  for (const name of await readdir(logs).catch(() => [])) {
    const [, kind, number, prefix] = /^\d{8}T\d{6}Z-(code|consistency)-(\d+)-([a-f0-9]{8})-[a-f0-9]{4}$/.exec(name) ?? [];
    if (Number(number) !== snapshot.number) continue;
    try {
      const row = JSON.parse(await readFile(join(logs, name, "result.json"), "utf8"));
      if (row.schema !== "coding-agent-bridge/review:v1" || !(row.result === "posted" ||
          (row.result === "stale" && row.stage === "after_post") ||
          (row.result === "duplicate" && row.superseded_comment?.id) ||
          (row.result === "failed" && row.reason === "post_not_verified"))) continue;
      const id = row.comment?.id;
      const copy = row.result === "duplicate" ? row.superseded_comment.id : null;
      // An edit can remove the entire body. Match GitHub's immutable ID
      // against the log's own request and target, never the edited footer.
      if (commentNumber(id) && (!copy || commentNumber(copy) > commentNumber(id)) &&
          /^[a-f0-9]{32}$/.test(row.request_id) && row.request_id.startsWith(prefix) &&
          row.kind === kind && row.target?.number === snapshot.number &&
          row.target.repository.toLowerCase() === snapshot.repository.toLowerCase()) {
        references.push({ kind, request_id: row.request_id, posted_comment_id: id, copy });
      }
    } catch {
      // Absent or incomplete diagnostic output supplies no reference.
    }
  }
  return references;
}

function lost(snapshot, row) {
  if (row.stage === "attempted" || !commentNumber(row.posted_comment_id)) return false;
  const found = snapshot.events.find((event) => event.id === row.posted_comment_id);
  return !found || found.edited !== false || digest(found.body) !== row.body_hash ||
    (row.posted && (row.posted.author !== found.author || row.posted.created_at !== found.created_at));
}

export async function lostDelivery(home, snapshot, kind, id) {
  const rows = await attempts(home, snapshot, kind, id, true);
  // No matching answer was found. An interrupted POST may have reached
  // GitHub, even when the comment or its request ID has since disappeared.
  return rows.find((row) => row.stage === "attempted" && row.not_sent !== true) ??
    rows.find((row) => lost(snapshot, row));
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
    pending.push({ kind, request_id: id, attempt_id: attempt, reason: "post_not_verified", evidence: row ? "attempted" : "unreadable" });
    missing.set(kind, null);
  };

  // The latest review can be for another head. Even a successful review
  // there cannot settle an uncertain send when the original head returns.
  const history = new Map();
  const superseded = {};
  // A request ID is public. Only an exact post reference distinguishes
  // a former contributor's delivery from an unrelated copy of its text.
  const byId = new Map(posts.map((post) => [post.event.id, post]));
  const remember = (id, review = false) => {
    const post = byId.get(id);
    if (post?.reasons.includes("no_push_permission")) {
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
    if (!id && !bound && proof !== null) missing.set(kind, null);
    history.set(kind, { id, attempt });
  }
  const copies = new Map();
  const rows = new Map();
  for (const id of await readdir(join(home, "logs", "records")).catch(() => [])) {
    const saved = await attempts(home, snapshot, null, id);
    if (saved.length) rows.set(id, saved);
  }
  for (const ref of await findEarlierReferences(home, snapshot)) {
    const post = byId.get(ref.posted_comment_id);
    remember(ref.posted_comment_id, true);
    if (ref.copy && post?.kind === ref.kind && post.footer.id === ref.request_id) copies.set(ref.copy, ref);
    // Only use a bare pointer for a missing or edited post that has
    // no delivery record. It cannot stand in for a read-back.
    const group = rows.get(ref.request_id) ?? [];
    if (post?.event.edited === false || group.some((row) => row.posted_comment_id === ref.posted_comment_id)) continue;
    group.push(ref);
    rows.set(ref.request_id, group);
  }
  const duplicate = (row) => {
    const first = copies.get(row.posted_comment_id);
    return first?.request_id === row.request_id && first.kind === row.kind;
  };
  // Only acknowledged deliveries have an ordering independent of local
  // clocks. A receipt cannot date an unknown send. Scan both kinds once.
  for (const [id, group] of rows) {
    for (const row of group) {
      const scan = history.get(row.kind);
      if (!scan) continue;
      remember(row.posted_comment_id, true);
      if (Array.isArray(row.references_used)) for (const ref of row.references_used) remember(ref?.id);
      if (scan.id === id && scan.attempt === row.attempt_id) scan.indexed = row;
      if (duplicate(row)) continue;
      if (row.stage === "attempted") {
        if (row.not_sent !== true) hold(row.kind, id, row.attempt_id, row);
      } else if (commentNumber(row.posted_comment_id) > (scan.latest ? commentNumber(scan.latest.posted_comment_id) : 0)) {
        scan.latest = row;
      }
    }
  }
  for (const [kind, { id, attempt, indexed, latest }] of history) {
    if (missing.has(kind)) continue;
    // An older helper may have posted after the index was written.
    // Check the newest acknowledgement even when the index is intact.
    if (id && (!indexed || (indexed.stage !== "attempted" && !commentNumber(indexed.posted_comment_id)))) {
      hold(kind, id, attempt, indexed);
    } else if (latest && lost(snapshot, latest)) missing.set(kind, latest);
    else if (indexed && !duplicate(indexed) && lost(snapshot, indexed)) missing.set(kind, indexed);
  }
  return { missing, pending, superseded, copies, rows };
}

// Use the same parsed footer as history, including on edited posts.
// A receipt can disprove a match or a resolution, never grant approval.
export async function checkDeliveries(home, snapshot, posts) {
  const deliveries = snapshot.pr.state === "open" ? await deliveryHistory(home, snapshot, posts) : undefined;
  const events = new Map(snapshot.events.map((event) => [event.id, event]));
  const changed = (ref) => {
    const event = events.get(ref.id);
    return !event || event.edited !== false || snapshot.permissions[event.author] !== true ||
      event.author !== ref.author || event.created_at !== ref.created_at || digest(event.body) !== ref.body_hash;
  };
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
    const receipt = rows.find(({ checked_hash, ...row }) => row.stage === "read_back" && row.posted_comment_id === event.id &&
      row.posted?.author === event.author && row.posted.created_at === event.created_at && row.head_sha === post.markers[0].data.head_sha &&
      Array.isArray(row.references_used) && checked_hash === digest(JSON.stringify(row)) && !lost(snapshot, row));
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

// A review cannot substitute for an adopted user decision. The request
// hash covers the workflow, ID, target and actual question, not just its ID.
export function missingDecisions({ snapshot, status, deliveries }) {
  if (!deliveries?.rows) return [];
  const events = new Map(snapshot.events.map((e) => [e.id, e]));
  const answers = new Map();
  for (const item of status.user_requests) {
    if (item.result_event) answers.set(digest(events.get(item.request_event).body), item);
  }
  const missing = new Set();
  for (const group of deliveries.rows.values()) for (const row of group) {
    if (row.stage !== "read_back" || row.pending || !Array.isArray(row.references_used) ||
        deliveries.copies?.has(row.posted_comment_id)) continue;
    const refs = row.references_used;
    for (const result of refs) {
      if (result?.role !== "user_result" || result.required_kind === null) continue;
      const request = refs.find((r) => r?.role === "user_request" && r.id === result.request_event);
      if (!request?.body_hash) continue;
      // Older receipts omit the kind. A recorded measurement is not a
      // permission. Otherwise an absent pair alone cannot prove consent.
      if (!result.required_kind && refs.some((r) => r?.role === "verification" && r.request_event === request.id)) continue;
      const current = answers.get(request.body_hash);
      if (current) {
        const sameAnswer = digest(events.get(current.result_event).body) === result.body_hash;
        if (current.request_event === request.id && current.result_event === result.id && sameAnswer) continue;
        // Without the original kind, only an exact reissue is verifiable.
        const sameKind = result.required_kind && current.answer_kind === result.required_kind;
        if ((sameAnswer || sameKind) && commentNumber(current.result_event) > commentNumber(result.id) &&
            (current.request_event === request.id || commentNumber(current.request_event) > commentNumber(result.id))) continue;
      }
      missing.add(request.id);
      missing.add(result.id);
    }
  }
  return [...missing];
}

// Preserve the roles from the initial read. In particular the last delivery
// may be a duplicate of the earlier record on which a check stopped.
function references(snapshot, status, request, replies, replaced) {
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
  for (const { request_event, result_event, verified, required, answer_kind, state } of status.user_requests) {
    add("user_request", request_event);
    const measured = answer_kind === "verification" && state !== "withdrawn";
    const required_kind = required && !measured ? answer_kind ?? "unknown" : null;
    add("user_result", result_event, { request_event, required_kind });
    for (const item of verified) {
      add("verification", item.result_event, { request_event, check: item.check });
    }
  }
  return used;
}

// Publish a complete JSON document at each step. After an interrupted
// replacement the previous stage is still useful, but proves nothing more.
export async function beginDelivery(home, { snapshot, status, request, id, body, now, replies = [], replaced }) {
  const directory = join(home, "logs", "records", id);
  const attempt_id = randomBytes(12).toString("hex");
  const file = join(directory, attempt_id + ".json");
  const record = {
    version: 1, repository: snapshot.repository, pr_number: snapshot.number,
    kind: request.kind, request_id: id, attempt_id, attempted_at: now().toISOString(),
    head_sha: request.head_sha, workflow_id: request.workflow_id,
    ...(request.kind === "code" ? { merge_base_sha: request.merge_base_sha } : { base_sha: request.base_sha }),
    body_hash: digest(body), references_used: references(snapshot, status, request, replies, replaced),
  };
  const info = { attempt_id, saved: false };
  const save = async (stage, extra = {}) => {
    const temporary = file + "." + randomBytes(6).toString("hex") + ".tmp";
    try {
      if (stage === "attempted") await mkdir(directory, { recursive: true });
      const row = { ...record, stage, ...extra };
      if (stage === "read_back" && !extra.pending) row.checked_hash = digest(JSON.stringify(row));
      await writeFile(temporary, JSON.stringify(row, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      await rename(temporary, file);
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
