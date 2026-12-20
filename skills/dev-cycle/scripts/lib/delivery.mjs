// A delivery log describes one attempt, never a verdict. Only locally
// generated identifiers enter its path. A retry gets a new file.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const digest = (body) => "sha256:" + createHash("sha256").update(body.replace(/\r\n?/g, "\n").trimEnd()).digest("hex");

function source({ id, author, created_at, body, edited }) {
  return { id, author, created_at, edited, body_hash: digest(body) };
}

// A repeated delivery has a different event ID even if its body is identical.
export const stopFingerprint = (event) => createHash("sha256").update(JSON.stringify(source(event))).digest("hex");

// This can only displace an earlier approval. It proves neither delivery
// nor the validity of the answer. Search just this request, across retries.
async function attempts(home, snapshot, kind, id) {
  const rows = [];
  if (!home || !/^[a-f0-9]{32}$/.test(id)) return rows;
  const directory = join(home, "logs", "records", id);
  for (const file of await readdir(directory).catch(() => [])) {
    if (!/^[a-f0-9]{24}\.json$/.test(file)) continue;
    try {
      const row = JSON.parse(await readFile(join(directory, file), "utf8"));
      if (row.version === 1 && row.request_id === id && row.attempt_id + ".json" === file &&
          row.repository.toLowerCase() === snapshot.repository.toLowerCase() && row.pr_number === snapshot.number &&
          row.kind === kind && ["attempted", "acknowledged", "read_back"].includes(row.stage)) rows.push(row);
    } catch {
      // An unreadable attempt does not rule out another one.
    }
  }
  return rows;
}

export async function hadAttempt(home, snapshot, kind, id, body) {
  const hash = digest(body);
  return (await attempts(home, snapshot, kind, id)).some((row) => row.body_hash === hash);
}

function lost(snapshot, row) {
  if (row.stage === "attempted" || !/^issue_comment:[1-9]\d*$/.test(row.posted_comment_id)) return false;
  const found = snapshot.events.find((event) => event.id === row.posted_comment_id);
  return !found || found.edited !== false || digest(found.body) !== row.body_hash ||
    (row.posted && (row.posted.author !== found.author || row.posted.created_at !== found.created_at));
}

export async function lostDelivery(home, snapshot, kind, id) {
  return (await attempts(home, snapshot, kind, id)).some((row) => lost(snapshot, row));
}

// Use the same parsed footer as history, including on edited posts.
// A receipt can disprove a match or a resolution, never grant approval.
export async function checkDeliveries(home, snapshot, posts) {
  const events = new Map(snapshot.events.map((event) => [event.id, event]));
  const changed = (ref) => {
    const event = events.get(ref.id);
    return !event || event.edited !== false || snapshot.permissions[event.author] !== true ||
      event.author !== ref.author || event.created_at !== ref.created_at || digest(event.body) !== ref.body_hash;
  };
  for (const post of posts) {
    const { event, kind, footer: { id } } = post;
    if (!id || !kind || post.reasons.length) continue;
    const rows = await attempts(home, snapshot, kind, id);
    // A verbatim blocked copy still stops the workflow. Its own event
    // fingerprint cannot satisfy a resumption tied to the missing original.
    const blocked = post.markers[0]?.data?.decision === "blocked";
    const earlier = rows.filter((row) => lost(snapshot, row) && Number(row.posted_comment_id.split(":")[1]) < event.rest_id);
    post.lostFirst = earlier.some((row) => !blocked || row.body_hash !== digest(event.body));
    // A re-sent answer can change user_result without replacing the
    // measurement. Bind the verification itself, not the last delivery.
    post.lostEvidence = earlier.length > 0 || rows.some((row) => row.posted_comment_id === event.id && Array.isArray(row.references_used) &&
      row.references_used.some((ref) => ["followup", "carried_followup", "verification"].includes(ref?.role) && changed(ref)));
    // A measurement's unchanged source binds both its result and tested SHA.
    const receipt = rows.find((row) => row.stage === "read_back" && row.posted_comment_id === event.id && !lost(snapshot, row));
    if (Array.isArray(receipt?.references_used)) post.measurements = receipt.references_used.filter((ref) => ref?.role === "verification");
  }
}

// Preserve the roles from the initial read. In particular the last delivery
// may be a duplicate of the earlier record on which a check stopped.
function references(snapshot, status, request) {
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
  for (const event of review.unverified_answers) add("unverified_answer", event);
  for (const { event, id, followup } of [...status.review.passed_over, ...status.consistency.passed_over]) {
    if (!followup) continue;
    add("passed_over", event, { from: id });
    add("carried_followup", followup, { review_event: event, from: id });
  }
  for (const { event, id, from } of request.carried) add("carried", event, { id_in_request: id, from });
  for (const { request_event, result_event, verified } of status.user_requests) {
    add("user_request", request_event);
    add("user_result", result_event, { request_event });
    for (const item of verified) {
      add("verification", item.result_event, { request_event, check: item.check });
    }
  }
  return used;
}

// Publish a complete JSON document at each step. After an interrupted
// replacement the previous stage is still useful, but proves nothing more.
export async function beginDelivery(home, { snapshot, status, request, id, body, now }) {
  const directory = join(home, "logs", "records", id);
  const attempt_id = randomBytes(12).toString("hex");
  const file = join(directory, attempt_id + ".json");
  const record = {
    version: 1, repository: snapshot.repository, pr_number: snapshot.number,
    kind: request.kind, request_id: id, attempt_id, attempted_at: now().toISOString(),
    head_sha: request.head_sha, workflow_id: request.workflow_id,
    ...(request.kind === "code" ? { merge_base_sha: request.merge_base_sha } : { base_sha: request.base_sha }),
    body_hash: digest(body), references_used: references(snapshot, status, request),
  };
  const info = { attempt_id, saved: false };
  const save = async (stage, extra = {}) => {
    const temporary = file + "." + randomBytes(6).toString("hex") + ".tmp";
    try {
      if (stage === "attempted") await mkdir(directory, { recursive: true });
      await writeFile(temporary, JSON.stringify({ ...record, stage, ...extra }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      await rename(temporary, file);
      info.saved = true;
    } catch {
      info.saved = false;
      await rm(temporary, { force: true }).catch(() => {});
    }
  };
  await save("attempted");
  return {
    info,
    acknowledged: (id) => save("acknowledged", { posted_comment_id: id }),
    readBack: (event) => save("read_back", { posted_comment_id: event.id, posted: source(event) }),
  };
}
