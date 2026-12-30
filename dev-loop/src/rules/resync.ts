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

export function expiryRef(change: ChangeSet, restore_id: string, generation: number,
                          proof: RecoveryEvidence, resync: NonNullable<Access['resync']>) {
  const interrupts = proof.interrupts.toSorted((a, b) =>
    a.start_receipt < b.start_receipt ? -1 : a.start_receipt > b.start_receipt ? 1 : 0)
  return 'expiry.' + digest({ purpose: 'expired_git_sync', change, restore_id, generation,
    proof: { ...proof, interrupts }, resync })
}

export function checkResyncGrant({ identity: who, pr }: Access, input: Input, write: boolean, expired = false) {
  authenticate(who, input.repo_id)
  if (!input.body || !('change_ref' in input.body)) throw new Fault(400, 'invalid_input')
  if (who.resync_purpose !== (expired ? 'expired_git_sync' : undefined) ||
      input.body.change_ref.startsWith('expiry.') !== expired ||
      who.role !== 'resync' || who.resync_pr !== input.pr || pr !== input.pr ||
      !who.agent || who.claim || who.bootstrap || who.grant || (write && !who.write))
    throw new Fault(403, 'forbidden')
  if (who.restore_id !== input.body.restore_id) throw new Fault(409, 'stale_owner')
  return input.body
}

export function authorizeRecovery(access: Access, input: Input, write = false, completed = false) {
  const body = checkResyncGrant(access, input, write, true)
  if (!write) return
  const { lease, recovery: proof, resync } = access
  const change = access.changes.get(body.change_ref)
  if (!change || !Value.Check(recovery, proof) || !Value.Check(ResyncEvidence, resync) ||
      body.change_ref !== expiryRef(change, body.restore_id, body.generation, proof, resync))
    throw new Fault(503, 'unavailable')
  if (!lease || lease.generation !== body.generation || proof.generation + 1 !== body.generation ||
      proof.repo_id !== input.repo_id || proof.pr !== input.pr || proof.restore_id !== body.restore_id)
    throw new Fault(409, 'stale_owner')
  if (completed) {
    if (lease.state !== 'free' || lease.claim_receipt !== null) throw new Fault(503, 'unavailable')
  } else if (lease.state !== 'expired' || !lease.aligned || lease.claim_receipt !== proof.claim_receipt ||
             lease.lease_expires_at !== proof.lease_expires_at) throw new Fault(409, 'stale_owner')
}

export function authorizeResync(access: Access, input: Input, write = false) {
  const body = checkResyncGrant(access, input, write)
  if (!write) return // A saved receipt is independent of the current owner and observations.
  const { lease } = access
  if (lease?.state !== 'free' || lease.claim_receipt !== null || lease.generation !== body.generation)
    throw new Fault(409, 'stale_owner')
  const change = access.changes.get(body.change_ref)
  if (!change || body.change_ref !== resyncRef(change, body.restore_id, body.generation) ||
      !Value.Check(ResyncEvidence, access.resync)) throw new Fault(503, 'unavailable')
}
