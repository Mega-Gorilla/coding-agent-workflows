import { isDeepStrictEqual as same } from 'node:util'
import { Type, type Static, type TSchema } from 'typebox'
import { Value } from 'typebox/value'
import { Id, PositiveInt, RepoId, strict, type ReviewStart } from '../contracts/index.js'
import { Fault } from '../operations/common.js'
import { ownerKey } from './plans.js'
import type { Access } from './sources.js'

// Only the resolver supplies these records. The API accepts opaque references.
const list = <T extends TSchema>(schema: T, minItems = 0) => Type.Array(schema, { minItems, maxItems: 500 })
const note = Type.String({ maxLength: 512, pattern: '^(?!.*[\\x00-\\x1f\\x7f]).*\\S.*$' })
const principal = { actor: Id, device: Id, session: Id }
const scope = { repo_id: RepoId, pr: PositiveInt }
const key = { origin_id: Id, finding_id: Id }
const waiver = strict({ ...scope, ...key, source: Id, version: Id, target_epoch: PositiveInt,
  conclusion: Type.Literal('defer') })
const reply = strict({ ...key, ...scope, ref: Id, version: Id, reason: note,
  action: Type.Union([Type.Literal('fixed'), Type.Literal('disputed'), Type.Literal('deferred')]),
  decision: Type.Optional(waiver), parts: list(strict({ id: Id, version: Id }), 1) })
const context = Type.Union([
  strict({ kind: Type.Literal('code'), fresh: Type.Literal(true), inherited: Type.Literal(false),
    merge_base: Id, head: Id, full_diff: Type.Literal(true) }),
  strict({ kind: Type.Literal('consistency'), code_review_id: Id, registered_session: Id,
    history_verified: Type.Literal(true), role: Type.Literal('project'), cleanup_basis: Id }),
])
const environment = { context, reviewer: strict(principal), model: Id, agent: Type.Literal('codex'),
  permissions: Type.Literal('read_only_isolated_tests'), independent: Type.Literal(true) }
const attempt = { ...scope, assignment_ref: Id, review_id: Id, attempt_id: Id, execution_id: Id,
  launcher: strict(principal), boot_id: Id }
const ended = strict({ ...attempt, type: Type.Literal('ended'), evidence: Id, reason: Type.Union([
  Type.Literal('launch_failed'), Type.Literal('terminated'), Type.Literal('boot_ended')]) })
export const ReviewEnd = Type.Union([
  strict({ mode: Type.Literal('cancel') }),
  strict({ mode: Type.Literal('ended'), launch_receipt: Id, termination_ref: Id, proof: ended }),
])
export type ReviewEnd = Static<typeof ReviewEnd>
const records = Type.Union([
  strict({ ...scope, ...environment, type: Type.Literal('assignment'), target_epoch: PositiveInt,
    owner: strict({ ...principal, generation: Type.Integer({ minimum: 1 }), restore_id: Id }),
    basis_receipt: Id, expected_review: Type.Union([Id, Type.Null()]), expected_plan: Id,
    launcher: strict(principal), publisher: Id, optional: list(strict({ request_id: Id, item_id: Id })),
    responses: Type.Array(reply) }),
  strict({ ...attempt, ...environment, type: Type.Literal('launch'), inputs_verified: Type.Literal(true),
    local: Type.Boolean() }),
  ended,
  strict({ ...attempt, type: Type.Literal('result'), reviewer: strict(principal), content_id: Id,
    complete: Type.Literal(true), coverage: context, checked: list(note, 1),
    tests: list(strict({ name: note, outcome: note })), unchecked: list(strict({ item: note, reason: note })),
    mandatory_complete: Type.Boolean(), verdict: Type.Union([Type.Literal('approved'), Type.Literal('changes_requested')]),
    findings: list(strict({ finding_id: Id, reason: note })), suggestions: list(note),
    checks: Type.Array(strict({ ...key, resolved: Type.Boolean(), evidence: note })) }),
])
type Record = Static<typeof records>
export type Proof<K> = Extract<Record, { type: K }>
export type Finding = Pick<Static<typeof reply>, 'origin_id' | 'finding_id'>
export const findingKey = (f: Finding) => f.origin_id + '/' + f.finding_id
const post = strict({ ...scope, review_id: Id, receipt_id: Id, target_epoch: PositiveInt, publisher: Id, content_id: Id,
  post_id: Id, version: Id })
export type Post = Static<typeof post>
export type ReviewSources = {
  records: Map<string, Record>
  replies: Map<string, Static<typeof reply>>
  decisions: Map<string, Static<typeof waiver>>
  // Confirmed replacements stay invalid even when an old observation arrives.
  changedReplies: Map<string, 'reply_changed' | 'decision_changed'>
  // Trusted observation history. A changed or removed post never becomes
  // an unchanged original simply because its last text was restored.
  posts: Map<string, { state: 'matched', original: Post, observed: Post } |
    { state: 'unattempted' | 'unknown' | 'ambiguous' | 'unavailable' | 'changed' | 'removed' }>
}

export function invalid(): never { throw new Fault(422, 'invalid_review_input') }
export function evidence(a: Access, ref: string, type: Record['type']) {
  const proof = a.reviews?.records.get(ref)
  if (!proof || proof.type !== type || !Value.Check(records, proof) ||
      proof.repo_id !== a.identity.repo_id || proof.pr !== a.pr) invalid()
  return proof
}

export function replyChange(s: ReviewSources | undefined, r: Static<typeof reply>) {
  const known = s?.changedReplies.get(r.ref)
  if (known) return known
  const decision = r.decision && s?.decisions.get(r.decision.source)
  if (decision && !same(decision, r.decision)) return 'decision_changed'
  const observed = s?.replies.get(r.ref)
  if (!observed || same(r, observed)) return
  // Only missing pieces of the same reply can be restored. A different
  // piece, version or decision requires a new explicit finding check.
  const { parts, ...content } = observed
  const { parts: original, ...expected } = r
  if (parts.length < original.length && same(content, expected)) {
    let index = 0
    for (const part of original) if (same(parts[index], part)) index++
    if (index === parts.length) return
  }
  return 'reply_changed'
}

export function replyCurrent(a: Access, r: Static<typeof reply>, epoch: number) {
  if (a.reviews?.changedReplies.has(r.ref)) return false
  if (r.repo_id !== a.identity.repo_id || r.pr !== a.pr || !same(r, a.reviews?.replies.get(r.ref))) return false
  const d = r.decision
  if (r.action !== 'deferred') return !d
  return !!d && d.repo_id === r.repo_id && d.pr === r.pr && d.target_epoch === epoch &&
    findingKey(d) === findingKey(r) && same(d, a.reviews?.decisions.get(d.source))
}

export function checkAssignment(a: Access, b: ReviewStart) {
  const p = evidence(a, b.assignment_ref, 'assignment')
  if (p.type !== 'assignment' || !same(p.owner, ownerKey(a)) || p.target_epoch !== b.target_epoch ||
      p.expected_plan !== b.expected_plan || p.basis_receipt !== b.basis_receipt ||
      p.expected_review !== b.expected_review || p.reviewer.actor === p.owner.actor ||
      p.launcher.actor === p.reviewer.actor || p.launcher.session === p.reviewer.session ||
      p.reviewer.session === p.owner.session || p.launcher.device !== p.owner.device ||
      (b.kind === 'code' ? p.context.kind !== 'code' || p.context.head !== a.snapshot.head.sha ||
        p.context.merge_base !== a.snapshot.merge_base : p.context.kind !== 'consistency' ||
        p.context.code_review_id !== b.code_review_id || p.context.cleanup_basis !== b.basis_receipt ||
        p.context.registered_session !== p.reviewer.session)) invalid()
  const ids = new Set(p.responses.map(findingKey))
  if (ids.size !== p.responses.length || p.responses.some(r =>
        !replyCurrent(a, r, p.target_epoch) ||
        new Set(r.parts.map(part => part.id)).size !== r.parts.length)) invalid()
  return p
}

export function checkLaunch(p: Proof<'launch'>, assigned: Proof<'assignment'>) {
  if (!same(p.context, assigned.context) || !same(p.reviewer, assigned.reviewer) ||
      p.model !== assigned.model || !same(p.launcher, assigned.launcher)) invalid()
}

export function checkResult(p: Proof<'result'>, assigned: Proof<'assignment'>) {
  const ids = new Set(p.checks.map(findingKey))
  const outstanding = p.findings.length > 0 || p.checks.some(f => !f.resolved)
  if (!same(p.coverage, assigned.context) || !same(p.reviewer, assigned.reviewer) ||
      ids.size !== p.checks.length || ids.size !== assigned.responses.length ||
      !assigned.responses.every(f => ids.has(findingKey(f))) ||
      new Set(p.findings.map(f => f.finding_id)).size !== p.findings.length ||
      (p.verdict === 'approved' ? outstanding || !p.mandatory_complete : !outstanding)) invalid()
}

export function publication(a: Access, id: string, receipt: string, assignment: Proof<'assignment'>,
                            result: Proof<'result'>): Post {
  const entry = a.reviews?.posts.get(id)
  if (entry?.state !== 'matched') {
    const reason = entry?.state ?? 'unavailable'
    throw new Fault(reason === 'unavailable' ? 503 : 409, 'post_' + reason)
  }
  const p = entry.observed
  if (!Value.Check(post, p) || !same(p, entry.original) || p.repo_id !== a.identity.repo_id ||
      p.pr !== a.pr || p.review_id !== id || p.receipt_id !== receipt || p.publisher !== assignment.publisher ||
      p.target_epoch !== assignment.target_epoch || p.content_id !== result.content_id) throw new Fault(409, 'post_mismatch')
  return p
}
