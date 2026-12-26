import { isDeepStrictEqual } from 'node:util'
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
  items: Map<string, Entry>, prior?: Request, closed?: Closing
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
export async function decisions(db: PoolClient, access: Access, epoch: number) {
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
      const current = { request_id, receipt_id, kind, expected_seq: event_seq, items: entries, prior }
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
  // Keep conflicts PR-wide, but require only the sources the operation uses.
  // A closure acts on an entire request. An item write needs just its chain.
  function checkClosure(link: Closing) {
    requireSource(access, epoch, link.decision_ref, closureIntent(link))
  }
  function checkReply(proof?: Held | Confirmed) {
    while (proof) {
      requireSource(access, epoch, proof.decision_ref, answerIntent(proof))
      proof = proof.corrects_receipt ? proofs.get(proof.corrects_receipt) ?? unavailable() : undefined
    }
  }
  function checkWrite(request: Request, item?: Entry) {
    for (let prior = request.prior; prior; prior = prior.prior) checkClosure(prior.closed!)
    if (item) checkReply(item.reply)
    else for (const entry of request.items.values()) checkReply(entry.reply)
  }
  return { active, registrations, closures, used, checkWrite, checkReply, checkClosure }
}

export function describe(state: Awaited<ReturnType<typeof decisions>>, changed: boolean) {
  const requests: Status['requests'] = []
  const answers: Confirmed[] = []
  const declines: Held[] = []
  const blockers: Status['blockers'] = []
  for (const closure of state.closures) state.checkClosure(closure)
  if (changed) blockers.push({ code: 'target_changed', source: 'target', until: 'recheck_target' })
  for (const { request_id, kind, receipt_id, expected_seq, items } of state.active.values()) {
    const list: Status['requests'][number]['items'] = []
    for (const { item_id, item_epoch, required, reply } of items.values()) {
      const current = changed ? undefined : reply
      state.checkReply(current)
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
export async function checkReceipt(db: PoolClient, access: Access,
                                   row: Pick<Receipt, 'operation' | 'target_epoch' | 'receipt_id'> &
                                     { details: Partial<Receipt> }) {
  const { operation, target_epoch, receipt_id, details } = row
  const key = [access.identity.repo_id, access.pr, receipt_id]
  if (operation === 'answer') {
    const { rows: [proof] } = await db.query(`
      SELECT jsonb_strip_nulls(jsonb_build_object('request_id',a.request_id,'item_id',a.item_id,
        'item_epoch',a.item_epoch,'kind',q.kind,'answer',a.answer,'measurement_receipt',a.measurement_receipt,
        'corrects_receipt',a.corrects_receipt,'reason_code',a.reason_code)) AS intent,
        a.decision_ref, m.start_receipt, m.sha
      FROM answers a JOIN requests q USING(repo_id,pr,request_id)
      LEFT JOIN results r USING(repo_id,pr,measurement_receipt)
      LEFT JOIN measurements m ON (m.repo_id,m.pr,m.measurement_id)=(r.repo_id,r.pr,r.measurement_id)
      WHERE a.repo_id=$1 AND a.pr=$2 AND a.receipt_id=$3`, key)
    if (!proof) unavailable()
    const expected = { ...proof.intent, decision_ref: proof.decision_ref }
    if (proof.intent.measurement_receipt) Object.assign(expected, { start_receipt: proof.start_receipt, sha: proof.sha })
    const legacy = !details.kind && !details.answer && !details.corrects_receipt
    const returned = legacy ? { kind: 'test', answer: 'accept_measurement', ...details } : details
    if (!isDeepStrictEqual(expected, returned)) unavailable()
    requireSource(access, target_epoch, proof.decision_ref, proof.intent)
  } else if (operation === 'request') {
    // Don't rely on the response projection to decide whether a closure exists.
    const { action, previous_request, corrects_receipt, expected_seq, decision_ref } = details
    const { rows: [closure] } = await db.query(`
      SELECT c.request_id, c.successor_id, c.decision_ref, c.expected_seq, q.receipt_id
      FROM request_closures c JOIN requests q USING(repo_id,pr,request_id)
      WHERE c.repo_id=$1 AND c.pr=$2 AND c.receipt_id=$3`, key)
    if (!closure && !action && !previous_request && !corrects_receipt && !decision_ref && !expected_seq) return
    if (!decision_ref || !closure || closure.request_id !== previous_request ||
        closure.receipt_id !== corrects_receipt || closure.expected_seq !== expected_seq ||
        closure.decision_ref !== decision_ref || closure.successor_id !== (details.request_id ?? null) ||
        action !== (closure.successor_id ? 'reissue' : 'withdraw')) unavailable()
    requireSource(access, target_epoch, decision_ref, { action, request_id: previous_request, corrects_receipt, expected_seq })
  }
}
