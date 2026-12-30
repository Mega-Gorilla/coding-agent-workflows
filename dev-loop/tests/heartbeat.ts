import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import type { HeartbeatPort, Scheduler } from '../src/cli/heartbeat.js'
import type { Receipt, Status } from '../src/contracts/index.js'
import { assignment } from '../src/operations/assignments.js'
import { Fault } from '../src/operations/common.js'
import { service } from '../src/operations/service.js'
import type { Access } from '../src/rules/sources.js'
import { Fixtures, repo } from './fixtures.js'

export function manualClock() {
  let at = 0
  let run: (() => Promise<void>) | undefined
  const clock: Scheduler = {
    now: () => at,
    every(ms, tick) {
      assert.equal(ms, 30_000)
      assert.equal(run, undefined)
      run = tick
      return () => { run = undefined }
    },
  }
  return { clock, get scheduled() { return !!run }, async step(ms = 30_000) { at += ms; await run?.() } }
}

function basis({ target_epoch, basis_revision, basis_receipt }: Status) {
  return { target_epoch, basis_revision, basis_receipt }
}

// Bind once, never follow f.token(pr) to a replacement credential. Only
// this exercise connects the local scheduler to the in-process DB operations.
export function heartbeatSession(pool: Pool, f: Fixtures, pr: number,
                                 claim: Awaited<ReturnType<Fixtures['claim']>>,
                                 start: Pick<Access, 'identity' | 'snapshot'> & { sync: Receipt }) {
  const token = claim.token
  const call = service(pool, f.resolve)
  async function status() {
    const result = await call({ repo_id: repo, pr, token, op: 'status' })
    if (result.status !== 200) throw result
    return result.data as Status
  }
  function binding({ identity, snapshot }: Pick<Access, 'identity' | 'snapshot'>) {
    const { actor, agent, device, session, restore_id, repo_id } = identity
    if (!agent || identity.role !== 'implementer' || !identity.write) throw new Fault(403, 'forbidden')
    return { actor, agent, device, session, restore_id, repo_id,
      head_repo_id: snapshot.head.repo_id, head_ref: snapshot.head.ref }
  }

  assert.equal(claim.status, 201)
  // Never bootstrap from a later status, even if the epoch hasn't advanced.
  const holder = { ...binding(start), pr, claim_receipt: claim.receipt_id, generation: claim.generation }
  let confirmed = { target_epoch: start.sync.target_epoch, basis_receipt: start.sync.receipt_id,
    basis_revision: start.snapshot.source_revision }
  const port: HeartbeatPort = {
    holder, alive: () => true, confirmed: () => confirmed,
    async observe(signal) {
      const { access, stillCurrent } = await f.resolve(token, repo, pr)
      const { identity, snapshot, checked_at } = access
      if (!identity.claim) throw new Fault(403, 'forbidden')
      const observed = { ...binding(access), ...identity.claim }
      const state = await status()
      return { holder: observed, basis: basis(state), observed_revision: snapshot.source_revision, open: true,
        send: (input, valid) => assignment(pool, input, { identity, snapshot, checked_at, agent: observed.agent,
          pr, clockTrusted: true, open: true, basis_receipt: state.basis_receipt,
          blockers: state.blockers.map(b => b.code), handoffs: [],
          stillCurrent: () => !signal.aborted && valid() && stillCurrent() }) }
    },
  }
  return { port, status, confirm(state: Status, receipt: string) {
    assert.equal(state.basis_receipt, receipt)
    assert.equal(state.generation, claim.generation)
    confirmed = basis(state)
  } }
}
