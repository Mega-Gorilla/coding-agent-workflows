import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { Identity } from '../rules/access.js'

export class Fault extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

export class CommitUnknown extends Error {}

export function digest(value: object) {
  const ordered = JSON.stringify(value,
    (_, v) => v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
  return createHash('sha256').update(ordered).digest('hex')
}

// Never return a connection of uncertain state to the pool. Recovery must
// query the receipt, not rerun the callback on a different connection.
export async function atomic<T>(pool: Pool, work: (db: PoolClient) => Promise<T>, beforeCommit?: () => void): Promise<T> {
  const db = await pool.connect()
  let discard = false
  const failed = () => { discard = true }
  db.on('error', failed)
  try {
    await db.query('BEGIN')
    const result = await work(db)
    beforeCommit?.()
    try {
      await db.query('COMMIT')
    } catch (cause) {
      discard = true
      throw new CommitUnknown('commit response lost', { cause })
    }
    return result
  } catch (error) {
    if (!discard) {
      try { await db.query('ROLLBACK') } catch { discard = true }
    }
    throw error
  } finally {
    db.off('error', failed)
    db.release(discard)
  }
}

export async function checkRestore(db: PoolClient, identity: Pick<Identity, 'restore_id'>) {
  const { rows: [deployment] } = await db.query('SELECT restore_id, hold FROM deployment WHERE singleton')
  if (!deployment || deployment.hold) throw new Fault(503, 'unavailable')
  if (identity.restore_id !== deployment.restore_id) throw new Fault(409, 'stale_owner')
}
