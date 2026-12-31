import { isDeepStrictEqual } from 'node:util'
import { Value } from 'typebox/value'
import { Type, type Static } from 'typebox'
import { Id, PositiveInt, strict, TargetSnapshot, TestSpec, type Answer, type Input } from '../contracts/index.js'
import { Fault } from '../operations/common.js'
import type { PlanSources } from './plans.js'
import type { ReviewSources } from './reviews.js'
import type { ReportSources } from './reports.js'
import type { RecoveryEvidence } from './resync.js'
import type { Identity } from './access.js'

// The source assigns a fresh revision for each observed change, even A -> B -> A.
// Reading status must not write a receipt or advance the DB's target_epoch.
export type Snapshot = TargetSnapshot

type Intent<T> = T extends Answer ? Omit<T, 'command_id' | 'generation' | 'restore_id' | 'decision_ref'> : never
type Scope = { repo_id: string, pr: number }
export type Decision = Intent<Answer> & Scope
export type Closure = { request_id: string, action: 'withdraw' | 'reissue', corrects_receipt: string, expected_seq: number }
export const Amendment = strict({
  request_id: Id, item_id: Id, item_epoch: PositiveInt, expected_seq: PositiveInt,
  ...TestSpec.properties, issue: Type.Optional(PositiveInt), condition_version: Type.Optional(TestSpec.properties.version),
  decision_ref: Id, proposal_ref: Id, corrects_receipt: Type.Optional(Id),
})
export type Amendment = Static<typeof Amendment>
export type ChangeSet = Scope & {
  claim_receipt?: string
  // Attested by the resolver for the entire proposal, never by the applicant.
  condition_review?: { ref: string, items: 'revised' | 'unchanged' }
  target_epoch: number, basis_receipt: string, expected_seq: number,
  observations: { before: string, snapshot: Snapshot }[], items: Amendment[], reason: string,
  // For issues absent during the observed path, the adapter can attest a change
  // from this version through to the final snapshot, including any unlinked interval.
  issue_before?: Record<string, string>
  links: Record<string, 'requirement' | 'reference' | null>
}
type Revision = Omit<Amendment, 'decision_ref'> & { action: 'revise' }
export type UserDecision = Decision | (Scope & (Closure | Revision) & { target_epoch: number })

export const ResyncEvidence = strict({
  open: Type.Boolean(), unshared: Type.Boolean(), running: Type.Boolean(), reviewing: Type.Boolean(),
  posting: Type.Boolean(), send_unknown: Type.Boolean(),
})

export type Access = {
  identity: Identity
  plans?: PlanSources
  reviews?: ReviewSources
  reports?: ReportSources
  planOwnerAuthorized?: boolean
  // Positive evidence for this PR, obtained by the resolver, never from the command.
  resync?: Static<typeof ResyncEvidence>
  recovery?: RecoveryEvidence
  // Populated inside the transaction, never trusted from an adapter.
  lease?: {
    state: 'active' | 'unknown' | 'expired' | 'free'
    generation: number, claim_seq: number, claim_receipt: string | null,
    actor: string | null, agent: string | null, device: string | null, session: string | null,
    restore_id: string, last_heartbeat_at: string | null, lease_expires_at: string | null,
    aligned: boolean
  }
  pr: number
  snapshot: Snapshot
  // Explicit removals confirmed for this PR and observation, never from the caller.
  removed_requirements?: readonly number[]
  checked_at: string
  changes: ReadonlyMap<string, ChangeSet>
  decisions: ReadonlyMap<string, UserDecision>
}

// Only trusted adapters resolve a credential and the named decision. No caller
// supplies an identity, the observed revision or the contents of a decision.
// stillCurrent is a synchronous local observation, never a network request
// under a database lock. A change forces a new resolution outside the transaction.
export type Observation = { access: Access, stillCurrent: () => boolean }
export type Resolve = (token: string, repo: string, pr: number) => Promise<Observation>

export function checkTarget({ snapshot, checked_at }: Pick<Access, 'snapshot' | 'checked_at'>) {
  if (!Value.Check(TargetSnapshot, snapshot) || !snapshot.head.ref.startsWith('refs/heads/') ||
      ![snapshot.head, snapshot.base].every(r => /^refs\/[^\s/]+\/[^\s/]+(?:\/[^\s/]+)*$/.test(r.ref)) ||
      !snapshot.criteria.trim() || !snapshot.decisions.trim() ||
      Object.values(snapshot.requirements).some(v => !v.trim()) ||
      typeof checked_at !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(checked_at) ||
      checked_at.length > 64 || !Number.isFinite(Date.parse(checked_at))) {
    throw new Fault(503, 'unavailable')
  }
}

export function sameBranch(a: Snapshot['head'], b: Snapshot['head']) {
  return a.repo_id === b.repo_id && a.ref === b.ref
}

export function liveOwner({ lease }: Access) {
  return !!lease && lease.aligned && (lease.state === 'active' || lease.state === 'unknown')
}

export function currentOwner(access: Access) {
  const { lease, identity: who, pr } = access
  return liveOwner(access) && lease?.actor === who.actor && lease.device === who.device &&
    lease.session === who.session && lease.agent === who.agent && lease.restore_id === who.restore_id &&
    who.claim?.pr === pr && who.claim.generation === lease.generation &&
    who.claim.claim_receipt === lease.claim_receipt && !who.bootstrap
}

export function checkOwner(access: Access, body: NonNullable<Input['body']>) {
  if (!currentOwner(access) || access.lease?.generation !== body.generation ||
      access.lease.restore_id !== body.restore_id) throw new Fault(409, 'stale_owner')
}

// The recorded decision remains part of the provenance of every answer.
// The adapter exposes only the decisions currently accessible in this PR.
export function requireSource(access: Access, epoch: number, ref: string, intent: object, recorded = true) {
  const source = access.decisions.get(ref)
  if (!isDeepStrictEqual(source, { ...intent, repo_id: access.identity.repo_id, pr: access.pr, target_epoch: epoch })) {
    throw recorded ? new Fault(503, 'unavailable') : new Fault(422, 'missing_decision')
  }
}

export type Item = {
  item_id: string, item_epoch: number, definition: string, version: string,
  conditions: string, issue: number | null, condition_version: string | null
}
export type Source = Item & {
  request_id: string, target_epoch: number, sha: string, result: string, start_receipt: string, start_seq: number
}

// Compare the immutable original spec, not the source request's current item.
// Epoch numbers on two different requests are not a shared timeline.
export function usable(source: Source | undefined, item: Item & { since?: number }, epoch: number, sha: string) {
  if (!source || source.result !== 'pass' || source.item_id !== item.item_id) return false
  if (source.target_epoch !== epoch || source.start_seq <= (item.since ?? 0)) throw new Fault(409, 'stale_source')
  return source.sha === sha && Value.Check(TestSpec, item) &&
    source.definition === item.definition && source.version === item.version &&
    source.conditions === item.conditions && source.issue === item.issue &&
    source.condition_version === item.condition_version
}
