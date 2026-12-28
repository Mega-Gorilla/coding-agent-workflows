import { randomUUID } from 'node:crypto'
import type { Status } from '../src/contracts/index.js'
import { resyncRef } from '../src/rules/resync.js'
import type { ChangeSet, Snapshot } from '../src/rules/sources.js'
import { repo, type Fixtures } from './fixtures.js'

export function proposal(f: Fixtures, pr: number, basis: Status, trail?: Snapshot[], edits?: Partial<ChangeSet>) {
  const { change_ref, basis_receipt } = f.amend(pr, basis, [], trail)
  const change = f.changes.get(change_ref)!
  f.changes.delete(change_ref)
  delete change.claim_receipt
  Object.assign(change, edits)
  const { generation, target_epoch } = basis
  const { restore_id } = f.state.identity
  const ref = resyncRef(change, restore_id, generation)
  f.changes.set(ref, change)
  const token = randomUUID()
  f.launchers.set(token, { ...f.state.identity, role: 'resync', resync_pr: pr })
  f.resync.set(pr, { open: true, unshared: false, running: false, reviewing: false, posting: false, send_unknown: false })
  return { op: 'sync' as const, repo_id: repo, pr, token,
    body: { command_id: randomUUID(), restore_id, generation, target_epoch, basis_receipt, change_ref: ref } }
}
