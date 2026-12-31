import { randomUUID } from 'node:crypto'
import type { Status } from '../src/contracts/index.js'
import type { Transfer } from '../src/operations/assignments.js'
import { conditionRef, expiryRef, resyncRef } from '../src/rules/resync.js'
import type { ChangeSet, Snapshot } from '../src/rules/sources.js'
import { repo, type Fixtures } from './fixtures.js'

function prepare(f: Fixtures, pr: number, basis: Status, trail?: Snapshot[], edits?: Partial<ChangeSet>) {
  const { change_ref, basis_receipt } = f.amend(pr, basis, [], trail)
  const change = f.changes.get(change_ref)!
  f.changes.delete(change_ref)
  delete change.claim_receipt
  Object.assign(change, edits)
  const { generation, target_epoch } = basis
  const { restore_id } = f.state.identity
  const token = randomUUID()
  f.launchers.set(token, { ...f.state.identity, role: 'resync', resync_pr: pr })
  const input = { op: 'sync' as const, repo_id: repo, pr, token,
    body: { command_id: randomUUID(), restore_id, generation, target_epoch, basis_receipt, change_ref: '' } }
  return { input, change }
}

function propose(f: Fixtures, prepared: ReturnType<typeof prepare>, proof?: Transfer, conditions = false) {
  const { input, change } = prepared
  const { pr, token, body } = input
  const grant = f.launchers.get(token)!
  const resync = { open: true, unshared: false, running: false, reviewing: false, posting: false, send_unknown: false }
  if (proof) {
    const { repo_id, generation, sha, expired, stopped, work, binding, interrupts = [],
      running, reviewing, posting, send_unknown } = proof
    const { target, ...source } = binding
    f.state.recovery = { repo_id, pr: proof.pr, generation, sha, expired, stopped, work, ...source,
      interrupts: [...interrupts] }
    Object.assign(resync, { unshared: work !== 'clean', running, reviewing, posting, send_unknown })
    grant.resync_purpose = 'expired_git_sync'
  }
  f.resync.set(pr, resync)
  const { restore_id, generation } = body
  if (conditions) {
    grant.resync_purpose = proof ? 'expired_conditions' : 'free_conditions'
    body.change_ref = conditionRef(change, restore_id, generation, resync, proof ? f.state.recovery : undefined)
  } else body.change_ref = proof ? expiryRef(change, restore_id, generation, f.state.recovery!, resync)
    : resyncRef(change, restore_id, generation)
  f.changes.set(body.change_ref, change)
  return input
}

export function proposal(f: Fixtures, pr: number, basis: Status, trail?: Snapshot[], edits?: Partial<ChangeSet>) {
  return propose(f, prepare(f, pr, basis, trail, edits))
}

export function recovery(f: Fixtures, pr: number, basis: Status, proof: Transfer,
                         trail?: Snapshot[], edits?: Partial<ChangeSet>) {
  return propose(f, prepare(f, pr, basis, trail, edits), proof)
}

export function conditions(f: Fixtures, pr: number, basis: Status, proof?: Transfer,
                           trail?: Snapshot[], edits?: Partial<ChangeSet>) {
  return propose(f, prepare(f, pr, basis, trail, {
    condition_review: { ref: randomUUID(), items: edits?.items?.length ? 'revised' : 'unchanged' }, ...edits,
  }), proof, true)
}
