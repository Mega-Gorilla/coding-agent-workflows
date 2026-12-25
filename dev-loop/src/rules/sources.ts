import { Value } from 'typebox/value'
import { TargetSnapshot, TestSpec, type Answer, type Input } from '../contracts/index.js'
import { Fault } from '../operations/common.js'
import type { Identity } from './access.js'

// The source assigns a fresh revision for each observed change, even A -> B -> A.
// Reading status must not write a receipt or advance the DB's target_epoch.
export type Snapshot = TargetSnapshot

export type Decision = Omit<Answer, 'command_id' | 'generation' | 'restore_id' | 'decision_ref'> &
  { repo_id: string, pr: number }

export type Access = {
  identity: Identity
  owner: Pick<Identity, 'actor' | 'session' | 'device' | 'expires' | 'restore_id'> & { generation: number }
  pr: number
  snapshot: Snapshot
  checked_at: string
  decisions: ReadonlyMap<string, Decision>
}

// Only trusted adapters resolve a credential and the named decision. No caller
// supplies an identity, the observed revision or the contents of a decision.
// stillCurrent is a synchronous local observation, never a network request
// under a database lock. A change forces a new resolution outside the transaction.
export type Observation = { access: Access, stillCurrent: () => boolean }
export type Resolve = (token: string, repo: string, pr: number) => Promise<Observation>

export function checkTarget({ snapshot, checked_at }: Access) {
  if (!Value.Check(TargetSnapshot, snapshot) ||
      ![snapshot.head, snapshot.base].every(r => /^refs\/[^\s/]+\/[^\s/]+(?:\/[^\s/]+)*$/.test(r.ref)) ||
      !snapshot.criteria.trim() || !snapshot.decisions.trim() ||
      Object.values(snapshot.requirements).some(v => !v.trim()) ||
      typeof checked_at !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(checked_at) ||
      checked_at.length > 64 || !Number.isFinite(Date.parse(checked_at))) {
    throw new Fault(503, 'unavailable')
  }
}

export function currentOwner(access: Access) {
  const { owner, identity } = access
  return owner.actor === identity.actor && owner.device === identity.device &&
    owner.session === identity.session && owner.restore_id === identity.restore_id &&
    owner.expires > Date.now()
}

export function checkOwner(access: Access, body: NonNullable<Input['body']>) {
  if (!currentOwner(access) || access.owner.generation !== body.generation ||
      access.owner.restore_id !== body.restore_id) throw new Fault(409, 'stale_owner')
}

// The recorded decision remains part of the provenance of every answer.
// The adapter exposes only the decisions currently accessible in this PR.
export function requireSource(access: Access, epoch: number, answer: Partial<Answer>, recorded = true) {
  const source = answer.decision_ref && access.decisions.get(answer.decision_ref)
  if (!source || source.repo_id !== access.identity.repo_id || source.pr !== access.pr ||
      source.target_epoch !== epoch || source.request_id !== answer.request_id ||
      source.item_id !== answer.item_id || source.item_epoch !== answer.item_epoch ||
      source.measurement_receipt !== answer.measurement_receipt ||
      source.kind !== 'test' || source.answer !== 'accept_measurement') {
    throw recorded ? new Fault(503, 'unavailable') : new Fault(422, 'missing_decision')
  }
}

export type Item = {
  item_id: string, item_epoch: number, definition: string, version: string,
  conditions: string, issue: number | null, condition_version: string | null
}
export type Source = Item & {
  target_epoch: number, sha: string, result: string, start_receipt: string
}

// The PR is scoped by the query; a successful measurement can serve a later
// request, but only a matching item at the same revision and procedure.
export function usable(source: Source | undefined, item: Item, epoch: number, sha: string) {
  return source?.result === 'pass' && source.target_epoch === epoch && source.sha === sha &&
    source.item_id === item.item_id && source.item_epoch === item.item_epoch && Value.Check(TestSpec, item) &&
    source.definition === item.definition && source.version === item.version &&
    source.conditions === item.conditions && source.issue === item.issue &&
    source.condition_version === item.condition_version
}
