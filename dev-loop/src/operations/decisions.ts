import type { PoolClient } from 'pg'
import type { Answer, Receipt, Status } from '../contracts/index.js'
import { requireSource, type Access, type Item } from '../rules/sources.js'
import { Fault } from './common.js'

type Closing = Status['closures'][number]
type Held = Status['declines'][number]
type Confirmed = Status['answers'][number]
type Entry = Item & { required: boolean, reply?: Held | Confirmed }
type Request = {
  request_id: string, receipt_id: string, kind: Answer['kind'], expected_seq: number,
  items: Map<string, Entry>, closed?: Closing
}

function closureIntent({ action, request_id, corrects_receipt, expected_seq }: Closing) {
  return { action, request_id, corrects_receipt, expected_seq }
}

// Only facts the user decided belong in a proof. Measurement metadata is
// added by the server, not the user. A carried decline retains its original I.
function answerIntent(reply: Held | Confirmed) {
  return {
    request_id: reply.answer === 'decline' ? reply.origin_request : reply.request_id,
    item_id: reply.item_id, item_epoch: reply.item_epoch, kind: reply.kind, answer: reply.answer,
    ...(reply.corrects_receipt && { corrects_receipt: reply.corrects_receipt }),
    ...(reply.answer === 'decline' && { reason_code: reply.reason_code }),
    ...(reply.answer === 'accept_measurement' && { measurement_receipt: reply.measurement_receipt }),
  }
}

function unavailable(): never { throw new Fault(503, 'unavailable') }

// Registrations and their explicit links determine which items are active.
// Order only validates links and advances the per-request concurrency token.
// Never select an older answer as a fallback for an inaccessible decision.
export async function decisions(db: PoolClient, access: Access, epoch: number, changed = false) {
  const scope = [access.identity.repo_id, access.pr, epoch]
  const { rows: items } = await db.query<Entry & { request_id: string }>(`
    SELECT i.* FROM items i JOIN requests q USING (repo_id, pr, request_id)
    WHERE i.repo_id=$1 AND i.pr=$2 AND q.target_epoch=$3 ORDER BY i.item_id`, scope)
  const definitions = new Map<string, Map<string, Entry>>()
  for (const item of items) {
    if (!definitions.has(item.request_id)) definitions.set(item.request_id, new Map())
    definitions.get(item.request_id)!.set(item.item_id, item)
  }
  const { rows } = await db.query(`
    SELECT e.receipt_id, e.event_seq, e.operation, e.details->>'request_id' AS dest,
      e.details->>'action' AS action, e.details->'items' AS registered,
      q.request_id, q.kind, c.request_id AS predecessor, c.successor_id, c.expected_seq,
      c.decision_ref AS closing_ref, a.request_id AS answered, a.item_id, a.item_epoch,
      a.decision_ref, a.answer, a.corrects_receipt, a.reason_code, a.measurement_receipt,
      m.start_receipt, m.request_id AS origin_request, m.sha
    FROM receipts e
    LEFT JOIN requests q USING (repo_id, pr, receipt_id)
    LEFT JOIN request_closures c USING (repo_id, pr, receipt_id)
    LEFT JOIN answers a USING (repo_id, pr, receipt_id)
    LEFT JOIN results r ON (r.repo_id,r.pr,r.measurement_receipt)=(a.repo_id,a.pr,a.measurement_receipt)
    LEFT JOIN measurements m ON (m.repo_id,m.pr,m.measurement_id)=(r.repo_id,r.pr,r.measurement_id)
    WHERE e.repo_id=$1 AND e.pr=$2 AND e.target_epoch=$3 AND e.status=201 AND e.operation <> 'sync'
    ORDER BY e.event_seq`, scope)

  const active = new Map<string, Request>()
  const registrations = new Map<string, Request>()
  const closures: Closing[] = []
  const used = new Set<string>()
  const proofs = new Map<string, Held | Confirmed>()
  for (const row of rows) {
    const { receipt_id, event_seq, request_id, kind, item_id, item_epoch, answer, decision_ref } = row
    if (row.operation === 'request') {
      const action = row.predecessor ? (request_id ? 'reissue' : 'withdraw') : null
      if (action !== row.action || request_id !== row.dest) unavailable()
      let prior: Request | undefined
      if (row.predecessor) {
        prior = active.get(row.predecessor)
        if (!prior || prior.expected_seq !== row.expected_seq || row.successor_id !== request_id) unavailable()
        const closure: Closing = {
          request_id: prior.request_id, receipt_id, decision_ref: row.closing_ref,
          corrects_receipt: prior.receipt_id, expected_seq: prior.expected_seq,
          action: request_id ? 'reissue' : 'withdraw', ...(request_id && { successor_id: request_id }),
        }
        requireSource(access, epoch, closure.decision_ref, closureIntent(closure))
        used.add(closure.decision_ref)
        prior.closed = closure
        active.delete(prior.request_id)
        closures.push(closure)
        if (!request_id) continue
      }
      const entries = definitions.get(request_id)
      if (!entries || registrations.has(receipt_id) || (prior && prior.kind !== kind)) unavailable()
      const registered: Receipt['items'] = row.registered
      if (!registered || registered.length !== entries.size ||
          registered.some(i => entries.get(i.item_id)?.item_epoch !== i.item_epoch)) unavailable()
      for (const entry of entries.values()) {
        const previous = prior?.items.get(entry.item_id)?.reply
        if (previous?.answer === 'decline') entry.reply = { ...previous, request_id }
      }
      const current = { request_id, receipt_id, kind, expected_seq: event_seq, items: entries }
      active.set(request_id, current)
      registrations.set(receipt_id, current)
      continue
    }
    const request = active.get(row.dest)
    if (!request) unavailable()
    request.expected_seq = event_seq
    if (row.operation !== 'answer') continue
    const entry = request.items.get(item_id)
    if (!entry || row.answered !== request.request_id || item_epoch !== entry.item_epoch ||
        (row.corrects_receipt ?? undefined) !== entry.reply?.receipt_id) unavailable()
    const base = {
      request_id: request.request_id, item_id, item_epoch, kind: request.kind, receipt_id, decision_ref,
      ...(row.corrects_receipt && { corrects_receipt: row.corrects_receipt }),
    }
    const reply: Held | Confirmed = answer === 'decline'
      ? { ...base, answer, reason_code: row.reason_code, origin_request: request.request_id }
      : answer === 'accept_measurement'
        ? { ...base, answer, measurement_receipt: row.measurement_receipt, start_receipt: row.start_receipt,
            sha: row.sha, origin_request: row.origin_request }
        : { ...base, answer }
    proofs.set(receipt_id, reply)
    used.add(decision_ref)
    entry.reply = reply
  }
  // Only the current decision and its explicit predecessors affect progress.
  // A positive answer left behind by a reissue is only a historical receipt.
  for (const request of active.values()) {
    for (const item of request.items.values()) {
      if (changed) {
        // A changed target reports a hold, never the previous answers.
        item.reply = undefined
        continue
      }
      let proof = item.reply
      while (proof) {
        requireSource(access, epoch, proof.decision_ref, answerIntent(proof))
        proof = proof.corrects_receipt ? proofs.get(proof.corrects_receipt) ?? unavailable() : undefined
      }
    }
  }
  return { active, registrations, closures, used, changed }
}

export function describe(state: Awaited<ReturnType<typeof decisions>>) {
  const requests: Status['requests'] = []
  const answers: Confirmed[] = []
  const declines: Held[] = []
  const blockers: Status['blockers'] = []
  if (state.changed) blockers.push({ code: 'target_changed', source: 'target', until: 'recheck_target' })
  for (const { request_id, kind, receipt_id, expected_seq, items } of state.active.values()) {
    const list: Status['requests'][number]['items'] = []
    for (const { item_id, item_epoch, required, reply: current } of items.values()) {
      const code = !current ? 'unanswered' : current.answer === 'decline' ? 'declined' : 'answered'
      list.push({ item_id, item_epoch, required, state: code })
      if (current?.answer === 'decline') declines.push(current)
      else if (current) answers.push(current)
      if (required && code !== 'answered') blockers.push({ code, source: request_id + '/' + item_id,
        until: code === 'declined' ? 'explicit_answer_or_withdraw' : 'explicit_answer' })
    }
    requests.push({ request_id, kind, receipt_id, expected_seq, items: list })
  }
  return { requests, answers, declines, closures: state.closures, blockers }
}

// A historical receipt represents only the decision at that time. In 2A
// details omitted the kind and answer. Resolve them from that exact DB row.
export async function checkReceipt(db: PoolClient, access: Access, receipt: Receipt) {
  const { operation, decision_ref, target_epoch, receipt_id } = receipt
  if (receipt.outcome !== 'accepted') return
  if (operation === 'answer') {
    const { rows: [proof] } = await db.query(`
      SELECT jsonb_strip_nulls(jsonb_build_object('request_id',a.request_id,'item_id',item_id,
        'item_epoch',item_epoch,'kind',q.kind,'answer',answer,'measurement_receipt',measurement_receipt,
        'corrects_receipt',corrects_receipt,'reason_code',reason_code)) AS intent, a.decision_ref
      FROM answers a JOIN requests q USING(repo_id,pr,request_id)
      WHERE a.repo_id=$1 AND a.pr=$2 AND a.receipt_id=$3`, [access.identity.repo_id,access.pr,receipt_id])
    if (!proof || proof.decision_ref !== decision_ref) unavailable()
    requireSource(access, target_epoch, proof.decision_ref, proof.intent)
  } else if (operation === 'request' && receipt.action) {
    const { action, previous_request, corrects_receipt, expected_seq } = receipt
    const { rows: [closure] } = await db.query(`
      SELECT c.request_id, c.successor_id, c.decision_ref, c.expected_seq, q.receipt_id
      FROM request_closures c JOIN requests q USING(repo_id,pr,request_id)
      WHERE c.repo_id=$1 AND c.pr=$2 AND c.receipt_id=$3`, [access.identity.repo_id,access.pr,receipt_id])
    if (!decision_ref || !closure || closure.request_id !== previous_request ||
        closure.receipt_id !== corrects_receipt || closure.expected_seq !== expected_seq ||
        closure.decision_ref !== decision_ref || closure.successor_id !== (receipt.request_id ?? null)) unavailable()
    requireSource(access, target_epoch, decision_ref, { action, request_id: previous_request, corrects_receipt, expected_seq })
  }
}
