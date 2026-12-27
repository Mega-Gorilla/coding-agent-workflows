import { isDeepStrictEqual as same } from 'node:util'
import type { PoolClient } from 'pg'
import type { Status } from '../contracts/index.js'
import { ownerKey, type Point } from '../rules/plans.js'
import type { Access, Item, Snapshot } from '../rules/sources.js'
import { Fault } from './common.js'
import { decisions } from './decisions.js'
import { planApplications, planStatus } from './plans.js'
import type { revision } from './revisions.js'

type Selection = { request_id: string, item_id: string }
type Reply = Status['answers'][number] | Status['declines'][number]
type Dependency = Selection & Item & { required: boolean, reply?: Reply }
type Answers = Awaited<ReturnType<typeof decisions>>
type Sync = { basis_receipt: string, receipt_id: string, snapshot: Snapshot, change_ref: string }

export type ReviewBasis = {
  owner: ReturnType<typeof ownerKey>, target_epoch: number, basis_receipt: string, snapshot: Snapshot,
  plan_id: string, plan_version: number, review_request_id: string, approval_receipt: string,
  applied_receipt?: string, evidence_revision: string, items: Dependency[],
  inputs: { receipt_id: string, role: string }[]
}

function unavailable(): never { throw new Fault(503, 'unavailable') }
function stale(): never { throw new Fault(409, 'stale_review_basis') }
function invalid(): never { throw new Fault(422, 'invalid_review_input') }
const key = (item: Selection) => item.request_id + '/' + item.item_id

// checkWrite verifies every decision source. Also require the same meaning
// all the way back to the original receipt, including intermediate corrections.
export function continuous(state: Answers, prior?: Reply, current?: Reply) {
  if (!prior || !current) return prior === current
  const meaning = ({ receipt_id, decision_ref, corrects_receipt, ...rest }: Reply) => rest
  for (const answer of state.replyChain(current)) {
    if (answer.receipt_id === prior.receipt_id) return same(answer, prior) || unavailable()
    if (!same(meaning(answer), meaning(prior))) return false
  }
  unavailable()
}

// A sync may involve several observations. A change in an Issue's version
// alone does not establish which items changed. Require matching, explicit
// amendments for each transition before excluding it from the review's scope.
function observations(a: Access, answers: Answers, before: Snapshot, sync: Sync, epoch: number) {
  if (same(before, sync.snapshot)) return [] // reference links or PR-local amendments
  const change = a.changes.get(sync.change_ref)
  if (!change || change.repo_id !== a.identity.repo_id || change.pr !== a.pr ||
      change.target_epoch !== epoch || change.basis_receipt !== sync.basis_receipt ||
      !same(new Set(change.items), new Set(answers.amendments(sync.receipt_id)))) unavailable()
  const changes = []
  for (const { before: revision, snapshot } of change.observations) {
    const { requirements, source_revision } = snapshot
    if (revision !== before.source_revision || !same(snapshot, { ...before, requirements, source_revision }) ||
        !same(Object.keys(requirements), Object.keys(before.requirements))) unavailable()
    const issues = Object.keys(requirements).filter(id => requirements[id] !== before.requirements[id])
    if (!issues.length || issues.some(id => !change.items.some(i =>
      i.issue === Number(id) && i.condition_version === requirements[id]))) unavailable()
    changes.push(requirements)
    before = snapshot
  }
  if (!same(before, sync.snapshot)) unavailable()
  return changes
}

export function changedInputs(first: Point, point: Point) {
  return point.target_epoch !== first.target_epoch || point.premise !== first.premise ||
    !same(new Set(point.items), new Set(first.items)) || !same(new Set(point.sources), new Set(first.sources)) ||
    !same(new Set(point.decisions), new Set(first.decisions))
}

async function checkApplications(db: PoolClient, a: Access, answers: Answers, prior: ReviewBasis, now: ReviewBasis) {
  const steps = await planApplications(db, a, now.approval_receipt,
    prior.applied_receipt ?? prior.approval_receipt, now.applied_receipt ?? now.approval_receipt)
  const syncs = new Map<string, Sync>()
  if (prior.basis_receipt !== now.basis_receipt) {
    const { rows } = await db.query<Sync>(`
      SELECT c.basis_receipt, c.receipt_id, c.snapshot, c.change_ref
      FROM sync_changes c JOIN receipts e USING(repo_id,pr,receipt_id)
      JOIN receipts b ON (b.repo_id,b.pr,b.receipt_id)=(c.repo_id,c.pr,$3)
      WHERE c.repo_id=$1 AND c.pr=$2 AND e.event_seq>b.event_seq`,
    [a.identity.repo_id, a.pr, prior.basis_receipt])
    for (const row of rows) syncs.set(row.basis_receipt, row)
  }
  let { basis_receipt, snapshot, evidence_revision } = prior
  function advance(to: string) {
    const changes = []
    while (basis_receipt !== to) {
      const sync = syncs.get(basis_receipt) ?? unavailable()
      syncs.delete(basis_receipt)
      changes.push(...observations(a, answers, snapshot, sync, prior.target_epoch))
      snapshot = sync.snapshot
      basis_receipt = sync.receipt_id
    }
    return changes
  }

  for (const step of steps) {
    const [first, ...rest] = step.interval
    if (step.plan_id !== now.plan_id || first.target_epoch !== prior.target_epoch ||
        first.evidence_revision !== evidence_revision || !same(first.requirements, snapshot.requirements)) unavailable()
    const observed = advance(step.basis_receipt)
    let requirements = first.requirements
    for (const point of rest) {
      if (changedInputs(first, point)) stale()
      if (!same(requirements, point.requirements) && !same(observed.shift(), point.requirements)) unavailable()
      requirements = point.requirements
    }
    if (observed.length || !same(requirements, snapshot.requirements)) unavailable()
    evidence_revision = step.evidence_revision
  }
  if (advance(now.basis_receipt).length || !same(snapshot, now.snapshot) ||
      evidence_revision !== now.evidence_revision) unavailable()
}

export async function reviewBasis(db: PoolClient, a: Access, current: Awaited<ReturnType<typeof revision>>,
                                  optional: Selection[], prior?: ReviewBasis, answers?: Answers,
                                  plan?: Status['plan']): Promise<ReviewBasis> {
  const state = answers ?? await decisions(db, a, current.epoch)
  state.checkClosures()
  const position = plan ?? await planStatus(db, a, current, state)
  if (position?.reason === 'plan_evidence') unavailable()
  if (!current.basis || current.changed || current.pending.size || position?.state !== 'approved' ||
      position.target_epoch !== current.epoch || !a.planOwnerAuthorized || !(a.owner.expires > Date.now())) stale()
  const { plan_id, plan_version, review_request_id, approval_receipt, applied_receipt, evidence_revision } = position
  if (!review_request_id || !approval_receipt || !evidence_revision) unavailable()
  const owner = ownerKey(a)
  if (prior && (!same(prior.owner, owner) || prior.target_epoch !== current.epoch ||
      prior.plan_id !== plan_id || prior.plan_version !== plan_version ||
      prior.review_request_id !== review_request_id || prior.approval_receipt !== approval_receipt)) stale()

  // One sync can supply both the current basis and several item revisions.
  const inputs = new Map<string, ReviewBasis['inputs'][number]>()
  function use(receipt_id: string, role: string) {
    inputs.set(receipt_id + '/' + role, { receipt_id, role })
  }
  use(current.basis.receipt_id, 'basis')
  use(plan_id, 'plan')
  use(review_request_id, 'plan_request')
  use(approval_receipt, 'approval')
  if (applied_receipt) use(applied_receipt, 'application')
  for (const c of state.closures) {
    use(c.corrects_receipt, 'request')
    use(c.receipt_id, 'closure')
  }
  // A required request created and subsequently withdrawn still interrupted
  // the original required set. Its registration survives in the closure log.
  const original = new Set(prior?.inputs.map(i => i.receipt_id))
  const previous = new Map(prior?.items.map(i => [key(i), i]))
  const requested = new Set(optional.map(key))
  if (requested.size !== optional.length) invalid()
  const items: Dependency[] = []
  for (const request of state.registrations.values()) {
    const { request_id, receipt_id, closed } = request
    for (const entry of request.items.values()) {
      const { item_id, item_epoch, required, reply, definition, version, conditions, issue, condition_version } = entry
      if (prior && required && !original.has(receipt_id)) stale()
      if (closed) continue
      if (entry.detached) stale()
      const id = key({ request_id, item_id })
      if (!requested.delete(id) && !required) continue
      const item = { request_id, item_id, item_epoch, required, definition, version, conditions, issue, condition_version }
      if (!state.checkVersion(item)) stale()
      state.checkWrite(request, entry)
      if (required && (!reply || reply.answer === 'decline')) stale()
      if (prior) {
        const { reply: recorded, ...spec } = previous.get(id) ?? stale()
        if (!same(spec, item) || !continuous(state, recorded, reply)) stale()
      }
      items.push({ ...item, ...(reply && { reply }) })
      use(receipt_id, 'request')
      for (const v of entry.revisions ?? []) use(v.receipt_id, 'revision')
      if (reply) use(reply.receipt_id, 'answer')
      if (reply?.answer === 'accept_measurement') {
        use(reply.start_receipt, 'measurement_start')
        use(reply.measurement_receipt, 'measurement_result')
      }
    }
  }
  if (prior && (requested.size || items.length !== prior.items.length)) stale()
  if (requested.size) invalid()
  const result: ReviewBasis = {
    owner, target_epoch: current.epoch, basis_receipt: current.basis.receipt_id, snapshot: a.snapshot,
    plan_id, plan_version, review_request_id, approval_receipt, ...(applied_receipt && { applied_receipt }),
    evidence_revision, items, inputs: [...inputs.values()],
  }
  if (prior) await checkApplications(db, a, state, prior, result)
  return prior ?? result
}
