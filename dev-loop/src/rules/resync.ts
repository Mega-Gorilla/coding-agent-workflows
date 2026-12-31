import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { Id, PositiveInt, RepoId, strict, type Input } from '../contracts/index.js'
import { digest, Fault } from '../operations/common.js'
import { Interruption } from '../operations/interruptions.js'
import { authenticate } from './access.js'
import { ResyncEvidence, type Access, type ChangeSet } from './sources.js'

// Internal only. The public Sync schema still reserves generation zero for initialization.
export const Resync = strict({
  repo_id: RepoId, pr: PositiveInt, token: Type.String({ minLength: 1 }), op: Type.Literal('sync'),
  body: strict({ command_id: Id, restore_id: Id, generation: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    target_epoch: PositiveInt, basis_receipt: Id, change_ref: Id }),
})

export function resyncRef(change: ChangeSet, restore_id: string, generation: number) {
  return digest({ change, restore_id, generation })
}

// Supplied by the trusted observer after expiry. No applicant, consent or new owner.
const recovery = strict({
  repo_id: RepoId, pr: PositiveInt, generation: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  head_repo_id: RepoId, head_ref: Type.String(), sha: Type.String(), restore_id: Id,
  claim_receipt: Id, basis_receipt: Id, lease_expires_at: Type.String(),
  expired: Type.Boolean(), stopped: Type.Boolean(),
  work: Type.Union([Type.Literal('clean'), Type.Literal('preserved'), Type.Literal('unavailable')]),
  interrupts: Type.Array(Interruption),
})
export type RecoveryEvidence = Static<typeof recovery>

export type ConditionMode = 'free_conditions' | 'expired_conditions'
export type SyncMode = 'free_git' | 'expired_git_sync' | ConditionMode
const prefixes = { free_conditions: 'cond.free.', expired_conditions: 'cond.expired.', expired_git_sync: 'expiry.' }

export function isConditionMode(mode?: SyncMode): mode is ConditionMode {
  return mode === 'free_conditions' || mode === 'expired_conditions'
}

function orderedProof(proof: RecoveryEvidence) {
  const interrupts = proof.interrupts.toSorted((a, b) =>
    a.start_receipt < b.start_receipt ? -1 : a.start_receipt > b.start_receipt ? 1 : 0)
  return { ...proof, interrupts }
}

export function expiryRef(change: ChangeSet, restore_id: string, generation: number,
                          proof: RecoveryEvidence, resync: NonNullable<Access['resync']>) {
  return prefixes.expired_git_sync + digest({ purpose: 'expired_git_sync', change, restore_id, generation,
    proof: orderedProof(proof), resync })
}

export function isConditionRef(ref: string) {
  return ref.startsWith(prefixes.free_conditions) || ref.startsWith(prefixes.expired_conditions)
}

export function conditionRef(change: ChangeSet, restore_id: string, generation: number,
                             resync: NonNullable<Access['resync']>, proof?: RecoveryEvidence) {
  const purpose = proof ? 'expired_conditions' : 'free_conditions'
  return prefixes[purpose] + digest({ purpose, change, restore_id, generation, resync,
    ...(proof && { proof: orderedProof(proof) }) })
}

export function checkResyncGrant({ identity: who, pr }: Access, input: Input, write: boolean, mode: SyncMode) {
  authenticate(who, input.repo_id)
  if (!input.body || !('change_ref' in input.body)) throw new Fault(400, 'invalid_input')
  const ref = input.body.change_ref
  const matches = mode === 'free_git' ? !ref.startsWith(prefixes.expired_git_sync) && !isConditionRef(ref)
    : ref.startsWith(prefixes[mode])
  if (!matches || who.resync_purpose !== (mode === 'free_git' ? undefined : mode) ||
      who.role !== 'resync' || who.resync_pr !== input.pr || pr !== input.pr ||
      !who.agent || who.claim || who.bootstrap || who.grant || (write && !who.write))
    throw new Fault(403, 'forbidden')
  if (who.restore_id !== input.body.restore_id) throw new Fault(409, 'stale_owner')
  return input.body
}

const impact = strict({ ref: Id, items: Type.Union([Type.Literal('revised'), Type.Literal('unchanged')]) })

export function isRecovery(mode?: SyncMode) {
  return mode === 'expired_git_sync' || mode === 'expired_conditions'
}

export function authorizeResync(access: Access, input: Input, mode: SyncMode, write = false, completed = false) {
  const body = checkResyncGrant(access, input, write, mode)
  if (!write) return // Replays do not depend on current ownership or a fresh change proposal.
  const { lease, resync } = access
  const { change_ref, restore_id, generation } = body
  const recovering = isRecovery(mode)
  const proof = recovering ? access.recovery : undefined
  if (!recovering && (lease?.state !== 'free' || lease.claim_receipt !== null || lease.generation !== generation))
    throw new Fault(409, 'stale_owner')
  const change = access.changes.get(change_ref)
  if (!change || !Value.Check(ResyncEvidence, resync) || (recovering && !Value.Check(recovery, proof)))
    throw new Fault(503, 'unavailable')
  const conditions = isConditionMode(mode)
  if (conditions && (!Value.Check(impact, change.condition_review) ||
      change.condition_review.items !== (change.items.length ? 'revised' : 'unchanged')))
    throw new Fault(503, 'unavailable')
  const ref = conditions ? conditionRef(change, restore_id, generation, resync, proof)
    : proof ? expiryRef(change, restore_id, generation, proof, resync) : resyncRef(change, restore_id, generation)
  if (change_ref !== ref) throw new Fault(503, 'unavailable')
  if (!proof) return
  if (!lease || lease.generation !== generation || proof.generation + 1 !== generation ||
      proof.repo_id !== input.repo_id || proof.pr !== input.pr || proof.restore_id !== restore_id)
    throw new Fault(409, 'stale_owner')
  if (completed) {
    if (lease.state !== 'free' || lease.claim_receipt !== null) throw new Fault(503, 'unavailable')
  } else if (lease.state !== 'expired' || !lease.aligned || lease.claim_receipt !== proof.claim_receipt ||
             lease.lease_expires_at !== proof.lease_expires_at) throw new Fault(409, 'stale_owner')
}
