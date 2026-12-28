import { Type } from 'typebox'
import { Value } from 'typebox/value'
import { Id, PositiveInt, RepoId, strict, type Input } from '../contracts/index.js'
import { digest, Fault } from '../operations/common.js'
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

export function checkResyncGrant({ identity: who, pr }: Access, input: Input, write: boolean) {
  authenticate(who, input.repo_id)
  if (who.role !== 'resync' || who.resync_pr !== input.pr || pr !== input.pr ||
      !who.agent || who.claim || who.bootstrap || who.grant || (write && !who.write))
    throw new Fault(403, 'forbidden')
  if (who.restore_id !== input.body!.restore_id) throw new Fault(409, 'stale_owner')
}

export function authorizeResync(access: Access, input: Input, write = false) {
  checkResyncGrant(access, input, write)
  if (!write) return // A saved receipt is independent of the current owner and observations.
  const { lease } = access
  const body = input.body!
  if (lease?.state !== 'free' || lease.claim_receipt !== null || lease.generation !== body.generation)
    throw new Fault(409, 'stale_owner')
  if (!('change_ref' in body)) throw new Fault(400, 'invalid_input')
  const change = access.changes.get(body.change_ref)
  if (!change || body.change_ref !== resyncRef(change, body.restore_id, body.generation) ||
      !Value.Check(ResyncEvidence, access.resync)) throw new Fault(503, 'unavailable')
}
