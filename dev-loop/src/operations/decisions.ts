import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import type { Answer, Receipt, Status } from '../contracts/index.js'
import { requireSource, usable, type Access, type Item, type Source } from '../rules/sources.js'
import { Fault } from './common.js'

type Closing = Status['closures'][number]
type Held = Status['declines'][number]
type Confirmed = Status['answers'][number]
type Entry = Item & {
  required: boolean, reply?: Held | Confirmed, corrects_receipt?: string,
  revisions?: Revision[], since?: number, detached?: boolean
}
type Revision = {
  request_id: string, item_id: string, item_epoch: number, prior_epoch: number, receipt_id: string,
  proposal_ref: string, decision_ref: string, corrects_receipt: string | null, expected_seq: number,
  basis_epoch: number, definition: string, version: string, conditions: string, issue: number | null,
  condition_version: string | null
}

async function revisions(db: PoolClient, repo: string, pr: number, receipt?: string) {
  const { rows } = await db.query<Revision>(`
    SELECT v.*, b.target_epoch AS basis_epoch, i.definition, i.version, i.conditions, i.issue, i.condition_version
    FROM item_revisions v JOIN items i USING(repo_id,pr,request_id,item_id,item_epoch)
    JOIN sync_changes c USING(repo_id,pr,receipt_id)
    JOIN receipts b ON (b.repo_id,b.pr,b.receipt_id)=(c.repo_id,c.pr,c.basis_receipt)
    WHERE v.repo_id=$1 AND v.pr=$2 AND ($3::text IS NULL OR v.receipt_id=$3)`, [repo, pr, receipt])
  return rows
}

function amendment(v: Revision) {
  const { request_id, item_id, prior_epoch: item_epoch, proposal_ref, corrects_receipt,
    expected_seq, definition, version, conditions, issue, condition_version } = v
  return { request_id, item_id, item_epoch, proposal_ref, expected_seq, definition, version, conditions,
    ...(issue && { issue, condition_version }), ...(corrects_receipt && { corrects_receipt }) }
}

export function checkRevision(access: Access, v: Revision) {
  requireSource(access, v.basis_epoch, v.decision_ref, { action: 'revise', ...amendment(v) })
}

export type Request = {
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
    ...(reply.answer === 'decline' && reply.proposal_ref && { proposal_ref: reply.proposal_ref }),
    ...(reply.answer === 'accept_measurement' && { measurement_receipt: reply.measurement_receipt }),
  }
}

function unavailable(): never { throw new Fault(503, 'unavailable') }

// Registrations and their explicit links determine which items are active.
// Order only validates links and advances the per-request concurrency token.
// Never select an older answer as a fallback for an inaccessible decision.
export async function decisions(db: PoolClient, access: Access, epoch: number) {
  const scope = [access.identity.repo_id, access.pr] as const
  const { rows: items } = await db.query<Entry & { request_id: string }>(`
    SELECT * FROM items WHERE repo_id=$1 AND pr=$2`, [...scope])
  const key = (id: string, item: string, version: number) => [id, item, version].join('/')
  const definitions = new Map(items.map(i => [key(i.request_id, i.item_id, i.item_epoch), i]))
  const updates = new Map<string, Revision[]>()
  for (const v of await revisions(db, ...scope)) {
    if (!updates.has(v.receipt_id)) updates.set(v.receipt_id, [])
    updates.get(v.receipt_id)!.push(v)
  }
  const { rows } = await db.query(`
    SELECT e.receipt_id, e.event_seq, e.target_epoch, e.operation,
      e.details->>'sha' AS target_sha, e.details->>'request_id' AS dest,
      e.details->>'action' AS action, e.details->'items' AS registered,
      q.request_id, q.kind, c.request_id AS predecessor, c.successor_id, c.expected_seq,
      c.decision_ref AS closing_ref, a.request_id AS answered, a.item_id, a.item_epoch,
      a.decision_ref, a.answer, a.proposal_ref, a.corrects_receipt, a.reason_code, a.measurement_receipt,
      m.start_receipt, m.request_id AS origin_request, m.sha, m.target_epoch AS measured_epoch,
      m.item_id AS measured_item, m.item_epoch AS measured_version, r.result, s.event_seq AS start_seq,
      versions.dependencies
    FROM receipts e
    LEFT JOIN requests q USING (repo_id, pr, receipt_id)
    LEFT JOIN request_closures c USING (repo_id, pr, receipt_id)
    LEFT JOIN answers a USING (repo_id, pr, receipt_id)
    LEFT JOIN results r ON (r.repo_id,r.pr,r.measurement_receipt)=(a.repo_id,a.pr,a.measurement_receipt)
    LEFT JOIN measurements m ON (m.repo_id,m.pr,m.measurement_id)=(r.repo_id,r.pr,r.measurement_id)
    LEFT JOIN receipts s ON (s.repo_id,s.pr,s.receipt_id)=(m.repo_id,m.pr,m.start_receipt)
    LEFT JOIN (
      SELECT sync_receipt, jsonb_agg(snapshot->'requirements') AS dependencies
      FROM targets WHERE repo_id=$1 AND pr=$2 GROUP BY sync_receipt
    ) versions ON versions.sync_receipt=e.receipt_id
    WHERE e.repo_id=$1 AND e.pr=$2 AND e.status=201
      AND e.operation IN ('sync', 'request', 'start', 'result', 'answer')
    ORDER BY e.event_seq`, [...scope])

  const active = new Map<string, Request>()
  const registrations = new Map<string, Request>()
  const closures: Closing[] = []
  const used = new Set<string>()
  const proofs = new Map<string, Held | Confirmed>()
  const sources = new Map<string, Source>()
  const epochs = new Map<string, number>()
  let currentEpoch = 0
  let currentSha = ''
  for (const row of rows) {
    const { receipt_id, event_seq, request_id, kind, item_id, item_epoch, answer, decision_ref } = row
    epochs.set(receipt_id, row.target_epoch)
    if (row.operation === 'sync') {
      const affected = new Set<Request>()
      for (const v of updates.get(receipt_id) ?? []) {
        const request = active.get(v.request_id)
        const old = request?.items.get(v.item_id)
        const next = definitions.get(key(v.request_id, v.item_id, v.item_epoch))
        if (!request || !old || !next || old.item_epoch !== v.prior_epoch ||
            v.expected_seq !== request.expected_seq || v.basis_epoch !== currentEpoch) unavailable()
        next.since = event_seq
        next.revisions = [...old.revisions ?? [], v]
        if (old.reply?.answer === 'decline' && !v.corrects_receipt) next.reply = old.reply
        request.items.set(v.item_id, next)
        used.add(v.decision_ref)
        affected.add(request)
      }
      if (row.target_epoch !== currentEpoch) {
        currentEpoch = row.target_epoch
        currentSha = row.target_sha
        for (const request of active.values()) {
          for (const item of request.items.values()) {
            // Re-adding a link cannot silently rebind an orphan. An explicit
            // revision in this same sync already bound the new definition.
            if (item.issue && item.since !== event_seq &&
                row.dependencies.some((deps: Record<string, string>) => !deps[item.issue!])) item.detached = true
            if (item.reply && item.reply.answer !== 'decline') {
              item.corrects_receipt = item.reply.receipt_id
              delete item.reply
            }
          }
          affected.add(request)
        }
      }
      for (const request of affected) request.expected_seq = event_seq
      continue
    }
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
      const registered: Receipt['items'] = row.registered
      if (!registered?.length || registrations.has(receipt_id) || (prior && prior.kind !== kind)) unavailable()
      const entries = new Map<string, Entry>()
      for (const i of registered) {
        const entry = definitions.get(key(request_id, i.item_id, i.item_epoch))
        if (!entry || entries.has(i.item_id)) unavailable()
        const previous = prior?.items.get(i.item_id)
        if (previous) {
          entry.detached = previous.detached
          entry.since = previous.since
          entry.revisions = previous.revisions
          if (previous.reply?.answer === 'decline') entry.reply = { ...previous.reply, request_id }
        }
        entries.set(i.item_id, entry)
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
        (row.corrects_receipt ?? undefined) !== (entry.reply?.receipt_id ?? entry.corrects_receipt)) unavailable()
    const base = {
      request_id: request.request_id, item_id, item_epoch, kind: request.kind, receipt_id, decision_ref,
      ...(row.corrects_receipt && { corrects_receipt: row.corrects_receipt }),
    }
    const reply: Held | Confirmed = answer === 'decline'
      ? { ...base, answer, reason_code: row.reason_code, origin_request: request.request_id,
          ...(row.proposal_ref && { proposal_ref: row.proposal_ref }) }
      : answer === 'accept_measurement'
        ? { ...base, answer, measurement_receipt: row.measurement_receipt, start_receipt: row.start_receipt,
            sha: row.sha, origin_request: row.origin_request }
        : { ...base, answer }
    if (answer === 'accept_measurement') {
      const spec = definitions.get(key(row.origin_request, row.measured_item, row.measured_version))
      if (!spec) unavailable()
      sources.set(receipt_id, { ...spec, start_seq: row.start_seq, start_receipt: row.start_receipt,
        sha: row.sha, result: row.result, target_epoch: row.measured_epoch })
    }
    proofs.set(receipt_id, reply)
    used.add(decision_ref)
    delete entry.corrects_receipt
    entry.reply = reply
  }
  if (epoch !== currentEpoch) unavailable()
  // Keep conflicts PR-wide, but require only the sources the operation uses.
  // A closure acts on an entire request. An item write needs just its chain.
  function checkClosure(link: Closing) {
    requireSource(access, epochs.get(link.receipt_id)!, link.decision_ref, closureIntent(link))
  }
  function checkClosures() {
    for (const closure of closures) checkClosure(closure)
  }
  function* replyChain(proof?: Held | Confirmed) {
    while (proof) {
      yield proof
      proof = proof.corrects_receipt ? proofs.get(proof.corrects_receipt) ?? unavailable() : undefined
    }
  }
  function checkReply(reply?: Held | Confirmed) {
    for (const proof of replyChain(reply)) {
      requireSource(access, epochs.get(proof.receipt_id)!, proof.decision_ref, answerIntent(proof))
    }
  }
  function amendments(receipt: string) {
    return (updates.get(receipt) ?? []).map(v => {
      checkRevision(access, v)
      return { ...amendment(v), decision_ref: v.decision_ref }
    })
  }
  function checkDefinition(item: Entry) {
    for (const v of item.revisions ?? []) {
      checkRevision(access, v)
      if (v.corrects_receipt) checkReply(proofs.get(v.corrects_receipt) ?? unavailable())
    }
  }
  function canUse(source: Source | undefined, item: Entry) {
    if (!source || !usable(source, item, epoch, currentSha)) return false
    // Check the definition in force at measurement start, even if the source
    // was later revised or withdrawn. Its unrelated answers are not needed.
    const origin = definitions.get(key(source.request_id, source.item_id, source.item_epoch))
    if (!origin) unavailable()
    if (origin !== item) checkDefinition(origin)
    return true
  }
  function checkItem(item: Entry) {
    checkDefinition(item)
    if (item.reply?.answer === 'accept_measurement' &&
        !canUse(sources.get(item.reply.receipt_id), item)) unavailable()
    checkReply(item.reply ?? (item.corrects_receipt ? proofs.get(item.corrects_receipt) ?? unavailable() : undefined))
  }
  function checkPrior(request: Request) {
    for (let prior = request.prior; prior; prior = prior.prior) checkClosure(prior.closed!)
  }
  function checkWrite(request: Request, item?: Entry) {
    checkPrior(request)
    if (item) checkItem(item)
    else for (const entry of request.items.values()) checkItem(entry)
  }
  // A plan depends on the definition and its lineage, not later test results.
  function checkVersion({ request_id, item_id, item_epoch }: Pick<Revision, 'request_id' | 'item_id' | 'item_epoch'>) {
    const request = active.get(request_id)
    const item = request?.items.get(item_id)
    if (!request || !item || item.detached || item.item_epoch !== item_epoch) return false
    checkPrior(request)
    checkDefinition(item)
    return true
  }
  return { active, registrations, closures, used, checkWrite, checkItem, checkClosure, checkClosures, checkVersion,
    canUse, replyChain, amendments }
}

export function describe(state: Awaited<ReturnType<typeof decisions>>, changed: boolean, pending: Set<number>) {
  const requests: Status['requests'] = []
  const answers: Confirmed[] = []
  const declines: Held[] = []
  const blockers: Status['blockers'] = []
  const affected = new Set(pending)
  state.checkClosures()
  if (changed) blockers.push({ code: 'target_changed', source: 'target', until: 'recheck_target' })
  for (const { request_id, kind, receipt_id, expected_seq, items } of state.active.values()) {
    const list: Status['requests'][number]['items'] = []
    for (const entry of items.values()) {
      const { item_id, item_epoch, required, reply, corrects_receipt, revisions, issue } = entry
      const held = entry.detached || issue && pending.has(issue)
      const current = (changed || held) && reply?.answer !== 'decline' ? undefined : reply
      if (current || (!changed && !held)) state.checkItem(entry)
      if (issue && held) affected.add(issue)
      const code = !current ? 'unanswered' : current.answer === 'decline' ? 'declined' : 'answered'
      list.push({ item_id, item_epoch, required, state: code,
        ...(corrects_receipt && { corrects_receipt }),
        ...(revisions && { revision_receipt: revisions.at(-1)!.receipt_id }) })
      if (current?.answer === 'decline') declines.push(current)
      else if (current) answers.push(current)
      if (required && code !== 'answered') blockers.push({ code, source: request_id + '/' + item_id,
        until: current?.answer !== 'decline' ? 'explicit_answer'
          : current.proposal_ref ? 'accept_revision_or_withdraw' : 'explicit_answer_or_withdraw' })
    }
    requests.push({ request_id, kind, receipt_id, expected_seq, items: list })
  }
  if (!changed) for (const issue of affected) {
    blockers.push({ code: 'issue_changed', source: String(issue), until: 'recheck_issue' })
  }
  return { requests, answers, declines, closures: state.closures, blockers }
}

// The change header belongs to the whole sync, but each revision has its own decision.
export async function syncRevisions(db: PoolClient, access: Access,
                                    { receipt_id, details }: { receipt_id: string, details: Partial<Receipt> }) {
  const { repo_id } = access.identity
  const { rows: [change] } = await db.query(
    'SELECT basis_receipt, change_ref FROM sync_changes WHERE repo_id=$1 AND pr=$2 AND receipt_id=$3',
    [repo_id, access.pr, receipt_id])
  if (change?.basis_receipt !== details.basis_receipt || change?.change_ref !== details.change_ref) unavailable()
  return change ? revisions(db, repo_id, access.pr, receipt_id) : []
}

// A historical receipt represents only the decision at that time. In 2A
// details omitted the kind and answer. Resolve them from that exact DB row.
export async function checkReceipt(db: PoolClient, access: Access,
                                   row: Pick<Receipt, 'operation' | 'target_epoch' | 'receipt_id'> &
                                     { details: Partial<Receipt> }) {
  const { operation, target_epoch, receipt_id, details } = row
  const key = [access.identity.repo_id, access.pr, receipt_id]
  if (operation === 'sync') {
    for (const v of await syncRevisions(db, access, row)) checkRevision(access, v)
  } else if (operation === 'answer') {
    const { rows: [proof] } = await db.query(`
      SELECT jsonb_strip_nulls(jsonb_build_object('request_id',a.request_id,'item_id',a.item_id,
        'item_epoch',a.item_epoch,'kind',q.kind,'answer',a.answer,'measurement_receipt',a.measurement_receipt,
        'corrects_receipt',a.corrects_receipt,'reason_code',a.reason_code,'proposal_ref',a.proposal_ref)) AS intent,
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
