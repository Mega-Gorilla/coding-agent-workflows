import { isDeepStrictEqual as same } from 'node:util'
import { Value } from 'typebox/value'
import type { PoolClient } from 'pg'
import type { Plan, Receipt, Status } from '../contracts/index.js'
import type { Access } from '../rules/sources.js'
import { decisionChanged, decisionCurrent, matches, maxIssues, ownerKey, point, refOf,
  type Point, type Proof, type ProofOf } from '../rules/plans.js'
import { Fault } from './common.js'
import { decisions } from './decisions.js'
import { interrupted } from './interruptions.js'
import type { revision } from './revisions.js'

type Revision = Awaited<ReturnType<typeof revision>>
type Answers = Awaited<ReturnType<typeof decisions>>
type Row = { id: string, event_seq: number, ref: string, version: number, proof: Proof, answer_points: Point[] | null }
type Finding = { request: string, id: string, question: boolean }
type Position = NonNullable<Status['plan']>
const key = (f: Pick<Finding, 'request' | 'id'>) => f.request + '/' + f.id
function invalid(): never { throw new Fault(422, 'invalid_plan_source') }
function conflict(): never { throw new Fault(409, 'stale_plan') }
function unavailable(): never { throw new Fault(503, 'unavailable') }

// Results and interruptions share execution IDs across PRs. Take the distinct
// integer locks in the same order even when two different IDs hash alike.
export async function reservePlanExecutions(db: PoolClient, ids: string[]): Promise<void> {
  if (!ids.length) return
  if (new Set(ids).size !== ids.length) throw new Fault(409, 'conflict')
  await db.query(`
    SELECT pg_advisory_xact_lock(k, -1) FROM (
      SELECT DISTINCT hashtext(id) AS k FROM unnest($1::text[]) AS input(id) ORDER BY k
    ) AS locks`, [ids])
  // A separate READ COMMITTED statement sees the winner after a lock wait.
  const used = await db.query(`
    SELECT FROM plan_results WHERE execution_id=ANY($1::text[])
    UNION ALL
    SELECT FROM receipts WHERE operation='attempt_interrupt' AND actor='system' AND status=201
      AND details->>'kind'='plan' AND command_id='@interrupt:' || (details->>'start_receipt')
      AND details->>'execution_id'=ANY($1::text[])
    LIMIT 1`, [ids])
  if (used.rowCount) throw new Fault(409, 'conflict')
}

async function records(db: PoolClient, a: Access, id?: string) {
  const { rows } = await db.query<Row>(`
    SELECT e.receipt_id AS id, e.event_seq, p.plan_version AS version,
      coalesce(p.plan_ref,q.assignment_ref,r.result_ref,x.applicability_ref) AS ref,
      coalesce(p.proof,q.proof - 'answer_points',r.proof,x.proof) AS proof,
      q.proof->'answer_points' AS answer_points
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

// A migrated proof can name the very same principal and generation as a new
// claim. Compare receipt order within this PR before using it as authority.
export function sameAssignment(a: Access, seq: number, owner: ProofOf<'request'>['owner']) {
  const claim = a.lease?.claim_seq
  const current = ownerKey(a)
  return !!current && claim !== undefined && claim > 0 && seq > claim && same(current, owner)
}

// The original scoped grant may still read its own saved receipt. For a new
// return, reject a former assignment before creating even a refusal receipt.
export async function checkPlanGrant(db: PoolClient, a: Access) {
  const { identity: i } = a
  if (i.role !== 'plan_return') return
  const grant = i.grant
  if (!grant || grant.pr !== a.pr) throw new Fault(403, 'forbidden')
  const [row] = await records(db, a, grant.review_request_id)
  if (!row || row.proof.kind !== 'request' || row.ref !== grant.assignment_ref ||
      row.proof.launcher !== i.actor) throw new Fault(403, 'forbidden')
  if (!sameAssignment(a, row.event_seq, row.proof.owner)) throw new Fault(409, 'stale_owner')
}

// Select by successful receipt order, never by availability of the source.
// The DB retains the verified outstanding set even across incomplete rounds.
function history(rows: Row[], a: Access) {
  let plan, request, result, applied
  let recorded: Point[] = []
  const needed = new Set<Row>()
  const open = new Map<string, Finding>()
  for (const [index, row] of rows.entries()) {
    const { proof: p, id, ref, version, answer_points } = row
    if (!matches(a, p) || p.expected_plan !== (rows[index - 1]?.id ?? null)) unavailable()
    switch (p.kind) {
      case 'register':
        plan = { id, ref, version, p }
        needed.clear()
        needed.add(row)
        recorded = [p.point]
        request = result = applied = undefined
        break
      case 'request':
        request = { id, ref, p, row }
        if (answer_points) {
          recorded.push(...answer_points)
          needed.add(row)
        }
        result = applied = undefined
        break
      case 'result':
        result = { id, p, row }
        if (p.findings.length || p.questions.length || p.checks.length) {
          needed.add(request!.row).add(row)
        }
        for (const check of p.checks) if (check.resolved) open.delete(key(check))
        for (const issue of [...p.findings, ...p.questions]) {
          const f = { request: p.review_request_id, id: issue.id, question: 'question' in issue }
          open.set(key(f), f)
        }
        break
      case 'apply':
        needed.add(request!.row).add(result!.row).add(row)
        applied = { id, p }
        recorded.push(...p.interval.slice(1))
        break
    }
  }
  // Superseded rounds without any contribution remain individually queryable.
  if (request) needed.add(request.row)
  if (result) needed.add(result.row)
  return { plan, request, result, applied, recorded, open, needed, cursor: rows.at(-1)?.id ?? null }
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
      !sameAssignment(a, q.row.event_seq, q.p.owner)) conflict()
  if (p.launcher !== a.identity.actor || q.ref !== a.identity.grant?.assignment_ref ||
      p.reviewer === a.identity.session) throw new Fault(403, 'forbidden')
  const issues = [...p.findings, ...p.questions]
  if (issues.length + p.checks.filter(c => !c.resolved).length > maxIssues ||
      new Set(issues.map(i => i.id)).size !== issues.length || !complete(h.open, p.checks) ||
      (p.verdict === 'approved' && (issues.length || p.checks.some(c => !c.resolved))) ||
      (p.verdict === 'needs_user') !== Boolean(p.questions.length) ||
      (p.verdict === 'changes_requested' && !p.findings.length && p.checks.every(c => c.resolved))) invalid()
}

function answerState(a: Access, p: ProofOf<'request'>) {
  for (const response of p.responses) {
    const d = response.decision
    if (!d) continue
    if (!a.plans?.decisions.has(d.source)) return 'unavailable'
    if (key(response) !== key(d) || !decisionCurrent(a, d, p.target_epoch)) return 'changed'
  }
  return 'confirmed'
}

// Observations are ordered. Answers within an observation are keyed by the
// original request and question, and every previous answer must survive intact.
function addedAnswers(prior: Point, next: Point) {
  const remaining = new Map(next.decisions.map(d => [key(d), d]))
  if (remaining.size !== next.decisions.length) return
  for (const d of prior.decisions) {
    const id = key(d)
    if (!same(remaining.get(id), d)) return
    remaining.delete(id)
  }
  return [...remaining.values()]
}

// Check every step, including changes that were later undone.
function answersOnly(interval: Point[], open: History['open']) {
  return interval.slice(1).every((next, i) => {
    const prior = interval[i]
    const added = addedAnswers(prior, next)
    return added?.length && added.every(d => open.get(key(d))?.question) &&
      same(next, { ...prior, evidence_revision: next.evidence_revision, decisions: next.decisions })
  })
}

async function dependencies(db: PoolClient, a: Access, current: Revision, point: Point, answers?: Answers) {
  if (point.target_epoch !== current.epoch || !same(point.requirements, a.snapshot.requirements) ||
      point.decisions.some(d => !decisionCurrent(a, d, current.epoch))) return false
  if (!point.items.length) return true
  const state = answers ?? await decisions(db, a, current.epoch)
  return point.items.every(state.checkVersion)
}

// The resolver supplies an ordered history, including source-only changes.
// The API verifies the whole interval, not just equal endpoints.
function path(trail: Point[], recorded: Point[]) {
  if (!same(trail.slice(0, recorded.length), recorded)) return
  if (new Set(trail.map(p => p.target_epoch + '/' + p.evidence_revision)).size !== trail.length ||
      trail.some((p, i) => i && ![0, 1].includes(p.target_epoch - trail[i - 1].target_epoch))) return
  return trail.slice(recorded.length - 1)
}

async function position(db: PoolClient, a: Access, current: Revision, h: History, answers?: Answers): Promise<Position | undefined> {
  const { plan, request, result, applied } = h
  if (!plan) return
  const base = { expected_plan: h.cursor!, plan_id: plan.id, plan_version: plan.version }
  const held = (reason: string, next: string): Position => ({ ...base, state: 'held', reason, next })
  if (current.changed || current.pending.size) return held('target_changed', 'sync')
  const assigned = request ? a.planOwnerAuthorized && sameAssignment(a, request.row.event_seq, request.p.owner)
    : !!ownerKey(a)
  if (!assigned) return held('assignment_changed', 'register')
  // Check the decisions fixed in the DB before reading their external containers.
  const from = h.recorded.at(-1)!
  if (from.decisions.some(d => decisionChanged(a, d)) || [...h.needed].some(({ proof }) =>
      proof.kind === 'request' && proof.responses.some(r => r.decision && decisionChanged(a, r.decision))))
    return held('decision_changed', 'register')
  const trail = a.plans?.trails.get(plan.ref)
  const target = trail?.at(-1)
  if (!trail || !target || !trail.every(p => Value.Check(point, p))) return held('plan_evidence', 'restore_source')
  for (const row of h.needed) {
    if (!readable(a, row)) return held('plan_evidence', 'restore_source')
    if (row.proof.kind !== 'request') continue
    const answer = answerState(a, row.proof)
    if (answer === 'unavailable') return held('plan_evidence', 'restore_source')
    if (answer === 'changed') return held('decision_changed', 'register')
  }
  if (!await dependencies(db, a, current, target, answers)) return held('plan_evidence', 'restore_source')
  if (trail.length < h.recorded.length) return held('plan_evidence', 'restore_source')
  const interval = path(trail, h.recorded)
  if (!interval || interval.some(p => p.premise !== plan.p.point.premise)) return held('premise_changed', 'register')
  const state = result?.p.verdict ?? (request ? 'pending' : 'registered')
  const at = { ...base, target_epoch: from.target_epoch, evidence_revision: from.evidence_revision,
    ...(request && { review_request_id: request.id }),
    ...(result && { result_receipt: result.id, reviewer: result.p.reviewer, verdict: result.p.verdict }),
    ...(applied && { applied_receipt: applied.id }) }
  if (interval.length > 1 && state === 'needs_user' && answersOnly(interval, h.open)) {
    return { ...at, evidence_revision: target.evidence_revision, state, reason: state, next: 'request' }
  }
  if (interval.length > 1) return { ...at, state: 'held' as const, reason: 'check_changes',
    next: state === 'approved' ? 'apply' : 'register' }
  const next = { registered: 'request', pending: 'await_result', approved: 'plan_confirmed',
    changes_requested: 'register', needs_user: 'confirm_decision' }[state]
  return { ...at, state, reason: state, next, ...(state === 'approved' && { approval_receipt: result!.id }) }
}

// Keep the accepted cursor even when verification of the plan is on hold.
export async function planContext(db: PoolClient, a: Access, current: Revision, answers: Answers) {
  const h = history(await records(db, a), a)
  return { plan: await position(db, a, current, h, answers), request: h.request?.id,
    approval: h.result?.id, point: h.recorded.at(-1),
    applications: [...h.needed].flatMap(({ id, proof }) => proof.kind === 'apply' ? [{ id, ...proof }] : []) }
}

export async function planStatus(db: PoolClient, a: Access, current: Revision, answers: Answers) {
  return (await planContext(db, a, current, answers)).plan
}

// Only for a currently approved plan. path() begins at the recorded end,
// whereas a review needs the already applied intervals after its own start.
export async function planApplications(db: PoolClient, a: Access, approval: string, from: string, to: string) {
  if (from === to) return []
  const { needed, cursor, result } = history(await records(db, a), a)
  if (cursor !== to || result?.id !== approval) unavailable()
  const steps: ProofOf<'apply'>[] = []
  for (const row of needed) {
    const p = row.proof
    if (p.kind !== 'apply' || p.from_receipt !== from) continue
    if (p.approval_receipt !== approval || p.expected_plan !== from || !readable(a, row) ||
        p.evidence_revision !== p.interval.at(-1)?.evidence_revision) unavailable()
    steps.push(p)
    from = row.id
  }
  if (from !== to) unavailable()
  return steps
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
  const params = [p.repo_id, p.pr, id, p.target_epoch]
  let proof: Proof & { answer_points?: Point[] } = p
  const details: Partial<Receipt> = { action: p.kind }
  function change(sql: string, ...args: unknown[]) {
    return { details, async save() { await db.query(sql, [...params, proof, ...args]) } }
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
  const at = await position(db, a, current, h)
  if (!at || at.reason === 'plan_evidence') unavailable()
  if (at.next === 'register' || (at.next === 'apply') !== (p.kind === 'apply')) conflict()
  const trail = a.plans!.trails.get(plan.ref)!
  if (p.evidence_revision !== trail.at(-1)!.evidence_revision) conflict()
  Object.assign(details, { plan_id: plan.id, plan_version: plan.version, evidence_revision: p.evidence_revision })
  if (p.kind === 'request') {
    const owner = ownerKey(a)
    if (!owner || !same(p.owner, owner) || p.reviewer === owner.actor ||
        p.reviewer === owner.session || p.launcher === owner.actor ||
        p.reviewer === p.launcher || !complete(open, p.responses) || answerState(a, p) !== 'confirmed' ||
        p.responses.some(r => open.get(key(r))!.question !== Boolean(r.decision))) invalid()
    const points = trail.slice(h.recorded.length)
    if (points.length) {
      const added = addedAnswers(h.recorded.at(-1)!, points.at(-1)!)
      const answers = new Map(p.responses.map(r => [key(r), r.decision]))
      if (!added?.length || added.some(d => !same(answers.get(key(d)), d))) invalid()
      // Keep the verified interval private and separate from the immutable assignment.
      proof = { ...p, answer_points: points }
    }
    details.review_request_id = id
    return change('INSERT INTO plan_requests VALUES ($1,$2,$3,$4,$5,$6,$7)', plan.id, ref)
  }
  if (p.kind === 'result' && body.action === 'result') {
    if (body.review_request_id !== p.review_request_id) invalid()
    checkResult(p, a, h)
    if (await interrupted(db, p.repo_id, p.pr, p.review_request_id, 'plan')) conflict()
    await reservePlanExecutions(db, [p.execution_id])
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
