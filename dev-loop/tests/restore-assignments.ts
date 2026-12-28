import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { assignment, type AssignmentInput, type AssignmentSource } from '../src/operations/assignments.js'
import { claimToken, current, type Fixtures, repo } from './fixtures.js'
import { testPool, type Cluster } from './postgres.js'
import { corrected as pr } from './restore-service.js'

type Command = Exclude<AssignmentInput, { op: 'status' }>
const scope = { repo_id: repo, pr }
const status = { ...scope, op: 'status' } as const
const command = (op: Command['op'], generation: number, restore_id = current.restore_id): Command =>
  ({ ...scope, ...current, op, generation, restore_id, command_id: randomUUID() })

async function source(f: Fixtures, credential: string): Promise<AssignmentSource> {
  const { access, stillCurrent } = await f.resolve(credential, repo, pr)
  const { identity, snapshot, checked_at } = access
  return { pr, decisions: access.decisions, identity, snapshot, checked_at, stillCurrent,
    agent: identity.agent!,
    open: true, blockers: [], clockTrusted: true, handoffs: [],
    release: { shared: true, stopped: true, required_wait: false, unshared: false,
      running: false, reviewing: false, posting: false } }
}

export async function assign(pg: Cluster, f: Fixtures) {
  const pool = testPool(pg.app)
  try {
    const call = async (input: AssignmentInput) =>
      assignment(pool, input, await source(f, input.op === 'claim' ? claimToken : f.token(pr)))
    assert.partialDeepStrictEqual(await call(status), { status: 200, state: 'free', generation: 0 })
    const receipts = []
    for (const [op, before, generation] of [
      ['claim', 0, 1], ['release', 1, 2], ['claim', 2, 3], ['heartbeat', 3, 3],
    ] as const) {
      const result = await call(command(op, before))
      assert.partialDeepStrictEqual(result, { status: 201, generation, duplicate: false })
      assert.ok(result.receipt_id)
      if (op === 'claim') f.bind(pr, generation, result.receipt_id)
      receipts.push({ id: result.receipt_id, expires: result.lease_expires_at })
    }
    const { rows } = await pool.query(`
      SELECT a.generation::int, a.restore_id, a.claim_receipt, a.release_receipt, a.release_reason,
             a.released_at IS NULL AS open, p.generation::int AS current_generation
      FROM assignments a JOIN pulls p USING (repo_id, pr)
      WHERE a.repo_id=$1 AND a.pr=$2 ORDER BY a.generation`, [repo, pr])
    const [first, manual, prior, beat] = receipts
    assert.deepEqual(rows, [
      { generation: 1, restore_id: current.restore_id, claim_receipt: first.id, release_receipt: manual.id,
        release_reason: 'manual', open: false, current_generation: 3 },
      { generation: 3, restore_id: current.restore_id, claim_receipt: prior.id, release_receipt: null,
        release_reason: null, open: true, current_generation: 3 },
    ])
    // Freeze the old claim and shared branch before either backup or recovery.
    const { repo_id: head_repo_id, ref: head_ref, sha } = f.targets.get(pr)!.head
    assert.ok(beat.expires)
    return { claim_receipt: prior.id, previous_restore_id: current.restore_id, head_repo_id, head_ref, sha,
      expires: beat.expires }
  } finally { await pool.end() }
}

export function handoff(f: Fixtures, id: string, { sha, expires, ...old }: Awaited<ReturnType<typeof assign>>) {
  const claim = randomUUID(), rebound = randomUUID()
  const who = { ...f.state.identity, restore_id: id }
  f.launchers.set(claim, { ...who, bootstrap: 'claim' })
  f.launchers.set(rebound, { ...who, claim: f.claims.get(f.token(pr))! })
  const proof = { ...scope, generation: 3, sha, confirmed: true,
    restored: { ...scope, target_epoch: current.target_epoch, restore_id: id, ...old } }
  return { id, claim, rebound, proof, expires }
}

type Restored = ReturnType<typeof handoff>

export async function restoredDeadline(pg: Cluster) {
  return pg.withAdmin(async db => {
    const { rows } = await db.query<{ pr: number, deadline: string }>(`
      SELECT pr, (extract(epoch FROM lease_expires_at) * 1000000)::bigint::text AS deadline
      FROM assignments WHERE released_at IS NULL`)
    assert.deepEqual(rows.map(row => row.pr), [pr])
    return BigInt(rows[0].deadline)
  })
}

export async function rejectRenewal(pg: Cluster, f: Fixtures, { id, claim, rebound, proof }: Restored, held: boolean) {
  const pool = testPool(pg.app)
  try {
    const unavailable = { status: 503, error: 'unavailable' }
    const stale = held ? unavailable : { status: 409, error: 'stale_owner' }
    // Neither rebinding the owner to this deployment nor a bare claim is sufficient.
    for (const op of ['heartbeat', 'reconnect', 'release', 'claim'] as const) {
      const prior = await source(f, op === 'claim' ? claimToken : f.token(pr))
      const fresh = await source(f, op === 'claim' ? claim : rebound)
      assert.deepEqual(await assignment(pool, command(op, 3), prior), stale)
      assert.deepEqual(await assignment(pool, command(op, 3, id), fresh), unavailable)
    }
    const fresh = await source(f, claim)
    assert.deepEqual(await assignment(pool, command('claim', 4, id), fresh), unavailable)
    if (held) assert.deepEqual(await assignment(pool, command('claim', 4, id),
      { ...fresh, handoffs: [proof] }), unavailable)
    assert.deepEqual(await assignment(pool, status, await source(f, rebound)), unavailable)
  } finally { await pool.end() }
}

export async function reclaim(pg: Cluster, f: Fixtures, { id, claim, proof }: Restored) {
  const pool = testPool(pg.app)
  try {
    const input = command('claim', 4, id)
    const fresh = await source(f, claim)
    const result = await assignment(pool, input, { ...fresh, handoffs: [proof] })
    assert.partialDeepStrictEqual(result, { status: 201, generation: 5, duplicate: false, blockers: [] })
    assert.ok(result.receipt_id)
    assert.deepEqual(await assignment(pool, input, fresh), { ...result, status: 200, duplicate: true })
    assert.deepEqual(await assignment(pool, { ...input, generation: 5 }, fresh), { status: 409, error: 'conflict' })
    return { receipt_id: result.receipt_id, command_id: input.command_id }
  } finally { await pool.end() }
}
