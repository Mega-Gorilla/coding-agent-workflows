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

async function source(f: Fixtures, op: AssignmentInput['op'], restore_id = current.restore_id): Promise<AssignmentSource> {
  const { access, stillCurrent } = await f.resolve(op === 'claim' ? claimToken : f.token(pr), repo, pr)
  const { identity, snapshot, checked_at } = access
  return { pr, decisions: access.decisions, identity: { ...identity, restore_id }, snapshot, checked_at, stillCurrent,
    agent: identity.agent!,
    open: true, blockers: [], clockTrusted: true, handoffs: [],
    release: { shared: true, stopped: true, required_wait: false, unshared: false,
      running: false, reviewing: false, posting: false } }
}

export async function assign(pg: Cluster, f: Fixtures) {
  const pool = testPool(pg.app)
  try {
    const call = async (input: AssignmentInput) => assignment(pool, input, await source(f, input.op))
    assert.partialDeepStrictEqual(await call(status), { status: 200, state: 'free', generation: 0 })
    const receipts = []
    for (const [op, before, generation] of [
      ['claim', 0, 1], ['release', 1, 2], ['claim', 2, 3], ['heartbeat', 3, 3],
    ] as const) {
      const result = await call(command(op, before))
      assert.partialDeepStrictEqual(result, { status: 201, generation, duplicate: false })
      assert.ok(result.receipt_id)
      if (op === 'claim') f.bind(pr, generation, result.receipt_id)
      receipts.push(result.receipt_id)
    }
    const { rows } = await pool.query(`
      SELECT a.generation::int, a.restore_id, a.claim_receipt, a.release_receipt, a.release_reason,
             a.released_at IS NULL AS open, p.generation::int AS current_generation
      FROM assignments a JOIN pulls p USING (repo_id, pr)
      WHERE a.repo_id=$1 AND a.pr=$2 ORDER BY a.generation`, [repo, pr])
    assert.deepEqual(rows, [
      { generation: 1, restore_id: current.restore_id, claim_receipt: receipts[0], release_receipt: receipts[1],
        release_reason: 'manual', open: false, current_generation: 3 },
      { generation: 3, restore_id: current.restore_id, claim_receipt: receipts[2], release_receipt: null,
        release_reason: null, open: true, current_generation: 3 },
    ])
  } finally { await pool.end() }
}

export async function restoredDeadline(pg: Cluster) {
  return pg.withAdmin(async db => {
    const { rows } = await db.query<{ pr: number, deadline: string }>(`
      SELECT pr, (extract(epoch FROM lease_expires_at) * 1000000)::bigint::text AS deadline
      FROM assignments WHERE released_at IS NULL`)
    assert.deepEqual(rows.map(row => row.pr), [pr])
    return BigInt(rows[0].deadline)
  })
}

export async function rejectRenewal(pg: Cluster, f: Fixtures, id: string, held: boolean) {
  const pool = testPool(pg.app)
  try {
    const unavailable = { status: 503, error: 'unavailable' }
    const stale = held ? unavailable : { status: 409, error: 'stale_owner' }
    // Only the deployment ID changes. A new identity cannot adopt, terminate or reclaim the old row.
    for (const op of ['heartbeat', 'reconnect', 'release', 'claim'] as const) {
      assert.deepEqual(await assignment(pool, command(op, 3), await source(f, op)), stale)
      assert.deepEqual(await assignment(pool, command(op, 3, id), await source(f, op, id)), unavailable)
    }
    assert.deepEqual(await assignment(pool, status, await source(f, 'status', id)), unavailable)
  } finally { await pool.end() }
}
