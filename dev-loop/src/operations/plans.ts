import { isDeepStrictEqual as same } from 'node:util'
import { Value } from 'typebox/value'
import type { PoolClient } from 'pg'
import type { Plan, Receipt, Status } from '../contracts/index.js'
import type { Access } from '../rules/sources.js'
import { decisionCurrent, matches, maxIssues, ownerKey, point, refOf, type Point, type Proof, type ProofOf } from '../rules/plans.js'
import { Fault } from './common.js'
import type { revision } from './revisions.js'

type Revision = Awaited<ReturnType<typeof revision>>
type Row = { id: string, ref: string, version: number, proof: Proof }
type Finding = { request: string, id: string, question: boolean }
type Position = NonNullable<Status['plan']>
const key = (f: Pick<Finding, 'request' | 'id'>) => f.request + '/' + f.id
function invalid(): never { throw new Fault(422, 'invalid_plan_source') }
function conflict(): never { throw new Fault(409, 'stale_plan') }
function unavailable(): never { throw new Fault(503, 'unavailable') }

async function records(db: PoolClient, a: Access, id?: string) {
  const { rows } = await db.query<Row>(`
    SELECT e.receipt_id AS id, p.plan_version AS version,
      coalesce(p.plan_ref,q.assignment_ref,r.result_ref,x.applicability_ref) AS ref,
      coalesce(p.proof,q.proof,r.proof,x.proof) AS proof
    FROM receipts e
    LEFT JOIN plans p USING (repo_id,pr,receipt_id)
    LEFT JOIN plan_requests q USING (repo_id,pr,receipt_id)
    LEFT JOIN plan_results r USING (repo_id,pr,receipt_id)
    LEFT JOIN plan_applications x USING (repo_id,pr,receipt_id)
    WHERE e.repo_id=$1 AND e.pr=$2 AND e.operation='plan' AND e.status=201
      AND ($3::text IS NULL OR e.receipt_id=$3)
    ORDER BY e.event_seq`, [a.identity.repo_id, a.pr, id])
  return rows
}

function readable(a: Access, row: Row) {
  return same(a.plans?.records.get(row.ref), row.proof)
}

export async function checkPlanReceipt(db: PoolClient, a: Access, id: string) {
  const [row] = await records(db, a, id)
  if (!row || !matches(a, row.proof) || !readable(a, row)) unavailable()
}

// Select by successful receipt order, never by availability of the source.
// The DB retains the verified outstanding set even across incomplete rounds.
function history(rows: Row[], a: Access) {
  let plan, request, result, applied
  let recorded: Point[] = []
  const open = new Map<string, Finding>()
  for (const [index, { proof: p, id, ref, version }] of rows.entries()) {
    if (!matches(a, p) || p.expected_plan !== (rows[index - 1]?.id ?? null)) unavailable()
    switch (p.kind) {
      case 'register':
        plan = { id, ref, version, p, index }
        recorded = [p.point]
        request = result = applied = undefined
        break
      case 'request':
        request = { id, ref, p }
        result = applied = undefined
        break
      case 'result':
        result = { id, p }
        for (const check of p.checks) if (check.resolved) open.delete(key(check))
        for (const issue of [...p.findings, ...p.questions]) {
          const f = { request: p.review_request_id, id: issue.id, question: 'question' in issue }
          open.set(key(f), f)
        }
        break
      case 'apply':
        applied = { id, p }
        recorded.push(...p.interval.slice(1))
        break
    }
  }
  return { plan, request, result, applied, recorded, open, cursor: rows.at(-1)?.id ?? null }
}

type History = ReturnType<typeof history>

function complete<T extends { request: string, id: string }>(open: History['open'], items: T[]) {
  return items.length === open.size && new Set(items.map(key)).size === open.size &&
    items.every(item => open.has(key(item)))
}

function checkResult(p: ProofOf<'result'>, a: Access, h: History) {
  const q = h.request
  if (!q || h.result || p.review_request_id !== q.id || p.assignment_ref !== q.ref ||
      p.launcher !== q.p.launcher || p.reviewer !== q.p.reviewer ||
      !same(q.p.owner, ownerKey(a))) conflict()
  if (p.launcher !== a.identity.actor || q.ref !== a.identity.grant?.assignment_ref ||
      p.reviewer === a.identity.session) throw new Fault(403, 'forbidden')
  const issues = [...p.findings, ...p.questions]
  if (issues.length + p.checks.filter(c => !c.resolved).length > maxIssues ||
      new Set(issues.map(i => i.id)).size !== issues.length || !complete(h.open, p.checks) ||
      (p.verdict === 'approved' && (issues.length || p.checks.some(c => !c.resolved))) ||
      (p.verdict === 'needs_user') !== Boolean(p.questions.length) ||
      (p.verdict === 'changes_requested' && !p.findings.length && p.checks.every(c => c.resolved))) invalid()
}

function answered(a: Access, p: ProofOf<'request'>) {
  return p.responses.every(r => !r.decision || (key(r) === key(r.decision) &&
    decisionCurrent(a, r.decision, p.target_epoch)))
}

async function dependencies(db: PoolClient, a: Access, current: Revision, point: Point) {
  if (point.target_epoch !== current.epoch || !same(point.requirements, a.snapshot.requirements) ||
      point.decisions.some(d => !decisionCurrent(a, d, current.epoch))) return false
  if (!point.items.length) return true
  const { rows } = await db.query(`
    SELECT request_id,item_id,max(item_epoch) AS item_epoch FROM items i
    WHERE repo_id=$1 AND pr=$2 AND NOT EXISTS (
      SELECT FROM request_closures c WHERE (c.repo_id,c.pr,c.request_id)=(i.repo_id,i.pr,i.request_id))
    GROUP BY request_id,item_id`, [a.identity.repo_id, a.pr])
  return point.items.every(item => rows.some(row => same(item, row)))
}

// The resolver supplies an ordered history, including source-only changes.
// The API verifies the whole interval, not just equal endpoints.
function path(trail: Point[], recorded: Point[]) {
  if (!same(trail.slice(0, recorded.length), recorded)) return
  if (new Set(trail.map(p => p.target_epoch + '/' + p.evidence_revision)).size !== trail.length ||
      trail.some((p, i) => i && ![0, 1].includes(p.target_epoch - trail[i - 1].target_epoch))) return
  return trail.slice(recorded.length - 1)
}

async function position(db: PoolClient, a: Access, current: Revision, rows: Row[], h: History): Promise<Position | undefined> {
  const { plan, request, result, applied } = h
  if (!plan) return
  const base = { expected_plan: h.cursor!, plan_id: plan.id, plan_version: plan.version }
  const held = (reason: string, next: string): Position => ({ ...base, state: 'held', reason, next })
  if (current.changed || current.pending.size) return held('target_changed', 'sync')
  const trail = a.plans?.trails.get(plan.ref)
  const target = trail?.at(-1)
  if (!trail || !target || !trail.every(p => Value.Check(point, p)) ||
      !rows.slice(plan.index).every(row => readable(a, row)) ||
      !await dependencies(db, a, current, target)) return held('plan_evidence', 'restore_source')
  if (request && (!a.planOwnerAuthorized || !same(request.p.owner, ownerKey(a)) || !(a.owner.expires > Date.now()))) {
    return held('assignment_changed', 'register')
  }
  // A later round cannot grant permission after a previously required answer disappears.
  if (rows.slice(plan.index).some(({ proof }) => proof.kind === 'request' && !answered(a, proof))) {
    return held('decision_missing', 'register')
  }
  const from = h.recorded.at(-1)!
  const interval = path(trail, h.recorded)
  if (!interval || interval.some(p => p.premise !== plan.p.point.premise)) return held('premise_changed', 'register')
  const state = result?.p.verdict ?? (request ? 'pending' : 'registered')
  const at = { ...base, target_epoch: from.target_epoch, evidence_revision: from.evidence_revision,
    ...(request && { review_request_id: request.id }),
    ...(result && { result_receipt: result.id, reviewer: result.p.reviewer, verdict: result.p.verdict }),
    ...(applied && { applied_receipt: applied.id }) }
  if (interval.length > 1) return { ...at, state: 'held' as const, reason: 'check_changes',
    next: state === 'approved' ? 'apply' : 'register' }
  const next = { registered: 'request', pending: 'await_result', approved: 'plan_confirmed',
    changes_requested: 'register', needs_user: 'confirm_decision' }[state]
  return { ...at, state, reason: state, next, ...(state === 'approved' && { approval_receipt: result!.id }) }
}

export async function planStatus(db: PoolClient, a: Access, current: Revision) {
  const rows = await records(db, a)
  return position(db, a, current, rows, history(rows, a))
}

export async function preparePlan(db: PoolClient, a: Access, current: Revision, body: Plan, id: string) {
  const rows = await records(db, a)
  const h = history(rows, a)
  const { plan, result, applied, cursor, open } = h
  const ref = refOf(body)
  const p = a.plans?.records.get(ref)
  const basis = current.basis?.receipt_id
  if (!basis || current.pending.size || cursor !== body.expected_plan ||
      ('basis_receipt' in body && basis !== body.basis_receipt) ||
      ('plan_id' in body && plan?.id !== body.plan_id)) conflict()
  if (!p || !matches(a, p) || p.kind !== body.action || p.target_epoch !== current.epoch ||
      p.expected_plan !== cursor) invalid()
  const params = [p.repo_id, p.pr, id, p.target_epoch, p]
  const details: Partial<Receipt> = { action: p.kind }
  function change(sql: string, ...args: unknown[]) {
    return { details, async save() { await db.query(sql, [...params, ...args]) } }
  }
  if (p.kind === 'register' && body.action === 'register') {
    if ((plan?.id ?? null) !== body.previous_plan_id) conflict()
    const trail = a.plans!.trails.get(ref)
    if (p.basis_receipt !== basis || !same(trail, [p.point]) ||
        !await dependencies(db, a, current, p.point)) invalid()
    const version = (plan?.version ?? 0) + 1
    Object.assign(details, { plan_id: id, plan_version: version, basis_receipt: basis,
      evidence_revision: p.point.evidence_revision })
    return change('INSERT INTO plans VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', version, body.previous_plan_id, basis, ref)
  }

  if (!plan || p.kind === 'register' || p.plan_id !== plan.id) invalid()
  const at = await position(db, a, current, rows, h)
  if (!at || at.reason === 'plan_evidence') unavailable()
  if (at.next === 'register' || (at.next === 'apply') !== (p.kind === 'apply')) conflict()
  const trail = a.plans!.trails.get(plan.ref)!
  if (p.evidence_revision !== trail.at(-1)!.evidence_revision) conflict()
  Object.assign(details, { plan_id: plan.id, plan_version: plan.version, evidence_revision: p.evidence_revision })
  if (p.kind === 'request') {
    if (!same(p.owner, ownerKey(a)) || p.reviewer === a.owner.actor ||
        p.reviewer === a.owner.session || p.launcher === a.owner.actor ||
        p.reviewer === p.launcher || !complete(open, p.responses) || !answered(a, p) ||
        p.responses.some(r => open.get(key(r))!.question !== Boolean(r.decision))) invalid()
    details.review_request_id = id
    return change('INSERT INTO plan_requests VALUES ($1,$2,$3,$4,$5,$6,$7)', plan.id, ref)
  }
  if (p.kind === 'result' && body.action === 'result') {
    if (body.review_request_id !== p.review_request_id) invalid()
    checkResult(p, a, h)
    Object.assign(details, { review_request_id: p.review_request_id, reviewer: p.reviewer, verdict: p.verdict })
    return change('INSERT INTO plan_results VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      plan.id, p.review_request_id, p.execution_id, ref, p.verdict)
  }
  if (p.kind !== 'apply' || body.action !== 'apply' || !result || result.p.verdict !== 'approved' ||
      result.id !== body.approval_receipt || p.approval_receipt !== result.id ||
      p.basis_receipt !== basis || p.from_receipt !== (applied?.id ?? result.id) ||
      !same(p.interval, path(trail, h.recorded))) invalid()
  Object.assign(details, { approval_receipt: result.id, basis_receipt: basis })
  return change('INSERT INTO plan_applications VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    plan.id, result.id, p.from_receipt, basis, p.evidence_revision, ref)
}
