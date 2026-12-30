import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { Answer, Finish, Input, Receipt, RequestBody, Start } from '../contracts/index.js'
import { requireSource, type Access, type Closure, type Source } from '../rules/sources.js'
import { Fault } from './common.js'
import { decisions, type Request } from './decisions.js'
import { interrupted } from './interruptions.js'

type Details = Omit<Partial<Receipt>, 'error'>
type Change = { epoch?: number, details: Details, save: () => Promise<void> }

// Decide first. Only after a receipt exists do we append the corresponding
// domain rows. SQL errors must roll back everything, including the receipt.
export async function prepare(db: PoolClient, input: Input, access: Access,
                              epoch: number, receipt: string, pending: Set<number>): Promise<Change> {
  const scope = [input.repo_id, input.pr]
  const { snapshot } = access
  if (input.op === 'sync') {
    return { details: { sha: snapshot.head.sha, checked_at: access.checked_at }, async save() {
      if (!epoch) await db.query('INSERT INTO targets VALUES ($1,$2,1,$3,$4)', [...scope, snapshot, receipt])
    } }
  }
  function requireCurrent({ issue, detached }: { issue?: number | null, detached?: boolean }) {
    if (detached || (issue && pending.has(issue))) throw new Fault(409, 'issue_changed')
  }
  if (input.op === 'request') {
    const body = input.body as RequestBody
    let prior: Request | undefined
    let closing: (Closure & { decision_ref: string }) | undefined
    const request = 'items' in body ? randomUUID() : null
    if ('corrects_receipt' in body) {
      const state = await decisions(db, access, epoch)
      const { corrects_receipt, expected_seq, decision_ref } = body
      prior = state.registrations.get(corrects_receipt)
      if (!prior || prior.closed || prior.expected_seq !== expected_seq || state.used.has(decision_ref)) {
        throw new Fault(409, 'conflict')
      }
      state.checkWrite(prior)
      if ('items' in body && (prior.kind !== body.kind || prior.items.size !== body.items.length ||
        body.items.some(i => {
          const old = prior!.items.get(i.item_id)
          return !old || old.required !== i.required ||
            old.definition !== i.definition || old.conditions !== i.conditions || old.version !== i.version ||
            old.issue !== (i.issue ?? null)
        }))) throw new Fault(409, 'conflict')
      const intent: Closure = { action: request ? 'reissue' : 'withdraw', request_id: prior.request_id,
        corrects_receipt, expected_seq }
      requireSource(access, epoch, decision_ref, intent, false)
      closing = { ...intent, decision_ref }
    }
    const details: Details = {}
    if (closing) {
      const { request_id: previous_request, ...fields } = closing
      Object.assign(details, { previous_request, ...fields })
    }
    if ('items' in body && request) {
      const { items } = body
      if (items.length !== new Set(items.map(x => x.item_id)).size) throw new Fault(409, 'conflict')
      if (items.some(i => i.issue && !snapshot.requirements[i.issue])) throw new Fault(422, 'missing_source')
      for (const item of items) requireCurrent(item)
      details.request_id = request
      details.kind = body.kind
      details.items = items.map(({ item_id }) => ({ item_id, item_epoch: prior?.items.get(item_id)?.item_epoch ?? 1 }))
    }
    return { details, async save() {
      if ('items' in body) {
        await db.query('INSERT INTO requests VALUES ($1,$2,$3,$4,$5,$6)', [...scope, request, epoch, body.kind, receipt])
        for (const item of body.items) {
          const { item_id, required, definition, version, conditions, issue } = item
          const original = prior?.items.get(item_id)
          await db.query('INSERT INTO items VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
            [...scope, request, item_id, original?.item_epoch ?? 1, required, definition, version, conditions,
             issue, original?.condition_version ?? (issue && snapshot.requirements[issue])])
        }
      }
      if (closing) {
        await db.query('INSERT INTO request_closures VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [...scope, closing.request_id, request, receipt, closing.decision_ref, closing.expected_seq])
      }
    } }
  }
  const state = await decisions(db, access, epoch)
  if (input.op === 'result') {
    const { result } = input.body as Finish
    const { rows: [start] } = await db.query(`
      SELECT m.start_receipt, m.target_epoch, m.item_epoch, m.request_id, m.item_id, m.sha, r.result
      FROM measurements m LEFT JOIN results r USING (repo_id,pr,measurement_id)
      WHERE m.repo_id=$1 AND m.pr=$2 AND m.measurement_id=$3`, [...scope, input.id])
    if (!start) throw new Fault(422, 'missing_source')
    const target = state.active.get(start.request_id)
    const item = target?.items.get(start.item_id)
    if (target?.kind !== 'test' || !item || item.item_epoch !== start.item_epoch) throw new Fault(409, 'stale_source')
    requireCurrent(item)
    state.checkWrite(target, item)
    if (start.result || await interrupted(db, input.repo_id, input.pr, start.start_receipt, 'measurement'))
      throw new Fault(409, 'conflict')
    if (start.target_epoch !== epoch || start.sha !== snapshot.head.sha) throw new Fault(409, 'stale_source')
    return { details: { ...start, measurement_id: input.id, measurement_receipt: receipt, result }, async save() {
      await db.query('INSERT INTO results VALUES ($1,$2,$3,$4,$5)', [...scope, input.id, receipt, result])
    } }
  }

  const { request_id, item_id, item_epoch } = input.body as Start
  const dest = [...scope, request_id, item_id, item_epoch]
  const target = state.active.get(request_id)
  const item = target?.items.get(item_id)
  if (!target || !item || item.item_epoch !== item_epoch) throw new Fault(409, 'stale_source')
  requireCurrent(item)
  state.checkWrite(target, item)
  const sha = snapshot.head.sha
  if (input.op === 'start') {
    if (target.kind !== 'test') throw new Fault(409, 'conflict')
    const measurement = randomUUID()
    const { definition, version, conditions } = item
    return { details: { measurement_id: measurement, request_id, item_id, item_epoch,
      sha, definition, version, conditions }, async save() {
      await db.query('INSERT INTO measurements VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [...scope, measurement, receipt, request_id, item_id, item_epoch, epoch, sha])
    } }
  }

  const { command_id, restore_id, generation, target_epoch, decision_ref, ...intent } = input.body as Answer
  if (target.kind !== intent.kind || intent.corrects_receipt !== (item.reply?.receipt_id ?? item.corrects_receipt) ||
      (item.reply?.answer === 'decline' && (item.reply.proposal_ref || 'proposal_ref' in intent)) ||
      state.used.has(decision_ref)) throw new Fault(409, 'conflict')
  const details: Details = { ...intent, decision_ref }
  if (intent.answer === 'accept_measurement') {
    if (!intent.measurement_receipt) throw new Fault(422, 'missing_source')
    const { rows: [source] } = await db.query<Source>(`
      SELECT m.start_receipt, m.sha, m.target_epoch, r.result, i.*, s.event_seq AS start_seq
      FROM results r JOIN measurements m USING (repo_id,pr,measurement_id)
        JOIN items i USING (repo_id,pr,request_id,item_id,item_epoch)
        JOIN receipts s ON (s.repo_id,s.pr,s.receipt_id)=(m.repo_id,m.pr,m.start_receipt)
      WHERE r.repo_id=$1 AND r.pr=$2 AND r.measurement_receipt=$3`, [...scope, intent.measurement_receipt])
    if (!state.canUse(source, item)) throw new Fault(422, 'missing_source')
    details.start_receipt = source.start_receipt
    details.sha = sha
  }
  requireSource(access, epoch, decision_ref, intent, false)
  return { details, async save() {
    await db.query(`INSERT INTO answers (repo_id, pr, request_id, item_id, item_epoch, receipt_id,
      measurement_receipt, decision_ref, answer, reason_code, corrects_receipt, proposal_ref)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [...dest, receipt, details.measurement_receipt, decision_ref, intent.answer, details.reason_code,
       intent.corrects_receipt, details.proposal_ref])
  } }
}
