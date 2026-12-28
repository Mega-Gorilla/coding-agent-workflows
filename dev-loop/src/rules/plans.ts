import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { isDeepStrictEqual as same } from 'node:util'
import { Id, PositiveInt, RepoId, strict, type Input, type Plan } from '../contracts/index.js'
import { Fault } from '../operations/common.js'
import { authenticate, authorize } from './access.js'
import { checkOwner, liveOwner, type Access } from './sources.js'

// Only the resolver supplies these immutable records. A CLI reference is not
// proof of provenance, a role, a decision, or an independent execution.
const note = Type.Intersect([
  Type.String({ maxLength: 512, pattern: '^[^\\x00-\\x1f\\x7f]+$' }), Type.String({ pattern: '\\S' }),
])
export const maxIssues = 100
const list = <T extends import('typebox').TSchema>(schema: T, minItems = 0) =>
  Type.Array(schema, { minItems, maxItems: maxIssues })
const key = { request: Id, id: Id }
const scope = { repo_id: RepoId, pr: PositiveInt, target_epoch: PositiveInt }
const decision = strict({ ...scope, ...key, version: Id, source: Id, conclusion: Type.Literal('allow') })
export const point = strict({
  target_epoch: PositiveInt, evidence_revision: Id, premise: Id,
  requirements: Type.Record(Type.String({ pattern: '^[1-9][0-9]{0,9}$' }), note, { additionalProperties: false }),
  items: list(strict({ request_id: Id, item_id: Id, item_epoch: PositiveInt })),
  sources: list(strict({ source: Id, version: Id }), 1), decisions: list(decision),
})
const bind = { ...scope, expected_plan: Id, plan_id: Id, evidence_revision: Id }
const owner = strict({ actor: Id, session: Id, device: Id, generation: Type.Integer({ minimum: 1 }), restore_id: Id })
const review = { reviewer: Id, launcher: Id }
export const PlanProof = Type.Union([
  strict({ ...scope, kind: Type.Literal('register'), expected_plan: Type.Union([Id, Type.Null()]),
    basis_receipt: Id, version: Id, reason: note, summary: note, unknowns: list(note), point,
    depth: Type.Union([Type.Literal('brief'), Type.Literal('standard'), Type.Literal('detailed')]) }),
  strict({ ...bind, kind: Type.Literal('request'), ...review, owner,
    responses: list(strict({ ...key, response: note, decision: Type.Optional(decision) })) }),
  strict({ ...bind, kind: Type.Literal('result'), ...review,
    assignment_ref: Id, review_request_id: Id, execution_id: Id, model: Type.Literal('codex'),
    fresh: Type.Literal(true), read_only: Type.Literal(true), complete: Type.Literal(true),
    inputs_verified: Type.Literal(true), verdict: Type.Union([
      Type.Literal('approved'), Type.Literal('changes_requested'), Type.Literal('needs_user')]),
    reason: note, checked: list(note, 1), unchecked: list(note), suggestions: list(note),
    questions: list(strict({ id: Id, question: note })),
    findings: list(strict({ id: Id, condition: note, example: note, verify: note })),
    checks: list(strict({ ...key, resolved: Type.Boolean(), evidence: note })) }),
  strict({ ...bind, kind: Type.Literal('apply'), approval_receipt: Id, from_receipt: Id,
    basis_receipt: Id, interval: list(point, 2), reason: note }),
])
export type Proof = Static<typeof PlanProof>
export type ProofOf<K> = Extract<Proof, { kind: K }>
export type Point = Static<typeof point>
export type PlanSources = {
  records: Map<string, Proof>
  // Ordered observation history per plan reference, including the registration.
  trails: Map<string, Point[]>
  decisions: Map<string, Static<typeof decision>>
  // Confirmed changes are independent of temporary gaps in request records.
  replacedDecisions: Static<typeof decision>[]
}

export function matches(access: Access, p: Proof) {
  return Value.Check(PlanProof, p) && p.repo_id === access.identity.repo_id && p.pr === access.pr
}

export function ownerKey(a: Access) {
  if (!liveOwner(a)) return null
  const { actor, device, session, generation, restore_id } = a.lease!
  return { actor: actor!, session: session!, device: device!, generation, restore_id }
}

export function returnScope({ identity: i }: Access) {
  if (i.grant && (i.role === 'plan_return' || i.role === 'review_launcher' || i.role === 'review_return')) {
    return { actor: i.actor, device: i.device, session: i.session, restore_id: i.restore_id,
      purpose: i.role === 'plan_return' ? 'plan_result' : i.role,
      ...(i.role !== 'plan_return' && { attempt_id: i.grant.attempt_id }),
      pr: i.grant.pr, assignment_ref: i.grant.assignment_ref,
      review_request_id: i.grant.review_request_id }
  }
}

// A launcher credential never passes the general reader/writer check.
export function authorizeOperation(access: Access, input: Input, write = false) {
  const { identity: i, lease } = access
  const { body, repo_id, pr, op } = input
  const result = op === 'plan' && body && 'action' in body && body.action === 'result'
  const ended = op === 'review_interrupt' && body && 'mode' in body && body.mode === 'ended'
  const launch = op === 'review_launch' || ended
  if (i.role === 'viewer' || i.role === 'implementer') {
    authorize(i, repo_id, write)
    if (result || launch || op === 'review_result') throw new Fault(403, 'forbidden')
    if (write && body) {
      if (op === 'sync' && body.target_epoch === 0 && body.generation === 0 && !('change_ref' in body) &&
          i.bootstrap === 'sync' && !i.claim && i.agent && lease?.state === 'free' &&
          lease.generation === 0 && i.restore_id === body.restore_id) return
      checkOwner(access, body)
    }
    return
  }
  authenticate(i, repo_id)
  if (i.role === 'resync') throw new Fault(403, 'forbidden')
  const g = i.grant
  if (!g || g.pr !== pr) throw new Fault(403, 'forbidden')
  if (i.role === 'plan_return') {
    if (op !== 'receipt' && (!result || body.review_request_id !== g.review_request_id))
      throw new Fault(403, 'forbidden')
  } else if ((i.role !== 'review_launcher' && i.role !== 'review_return') || !access.planOwnerAuthorized ||
      !g.attempt_id || (op !== 'receipt' && (!body || !('attempt_id' in body) ||
      input.id !== g.review_request_id || g.attempt_id !== body.attempt_id ||
      !(i.role === 'review_launcher' ? launch : op === 'review_result')))) throw new Fault(403, 'forbidden')
  if (write && !access.planOwnerAuthorized) throw new Fault(403, 'forbidden')
  if (write && body && (!liveOwner(access) || lease?.generation !== body.generation ||
      lease.restore_id !== body.restore_id || lease.restore_id !== i.restore_id)) throw new Fault(409, 'stale_owner')
}

export function decisionChanged(access: Access, d: Static<typeof decision>) {
  const observed = access.plans?.decisions.get(d.source)
  return (observed && !same(observed, d)) || access.plans?.replacedDecisions.some(old => same(old, d))
}

export function decisionCurrent(access: Access, d: Static<typeof decision>, epoch: number) {
  return d.repo_id === access.identity.repo_id && d.pr === access.pr && d.target_epoch === epoch &&
    !!access.plans?.decisions.has(d.source) && !decisionChanged(access, d)
}

export function refOf(body: Plan) {
  switch (body.action) {
    case 'register': return body.plan_ref
    case 'request': return body.assignment_ref
    case 'result': return body.result_ref
    case 'apply': return body.applicability_ref
  }
}
