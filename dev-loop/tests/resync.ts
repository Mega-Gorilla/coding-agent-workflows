import { randomUUID } from 'node:crypto'
import type { Status } from '../src/contracts/index.js'
import type { Transfer } from '../src/operations/assignments.js'
import { expiryRef, resyncRef } from '../src/rules/resync.js'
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

export function proposal(f: Fixtures, pr: number, basis: Status, trail?: Snapshot[], edits?: Partial<ChangeSet>) {
  const { input, change } = prepare(f, pr, basis, trail, edits)
  f.resync.set(pr, { open: true, unshared: false, running: false, reviewing: false, posting: false, send_unknown: false })
  input.body.change_ref = resyncRef(change, input.body.restore_id, input.body.generation)
  f.changes.set(input.body.change_ref, change)
  return input
}

export function recovery(f: Fixtures, pr: number, basis: Status, proof: Transfer,
                         trail?: Snapshot[], edits?: Partial<ChangeSet>) {
  const { input, change } = prepare(f, pr, basis, trail, edits)
  const { token, body } = input
  const { repo_id, generation, sha, expired, stopped, work, binding, interrupts = [],
    running, reviewing, posting, send_unknown } = proof
  const { target, ...source } = binding
  f.state.recovery = { repo_id, pr: proof.pr, generation, sha, expired, stopped, work, ...source,
    interrupts: [...interrupts] }
  const resync = { open: true, unshared: work !== 'clean', running, reviewing, posting, send_unknown }
  f.resync.set(pr, resync)
  f.launchers.get(token)!.resync_purpose = 'expired_git_sync'
  body.change_ref = expiryRef(change, body.restore_id, body.generation, f.state.recovery, resync)
  f.changes.set(body.change_ref, change)
  return input
}
