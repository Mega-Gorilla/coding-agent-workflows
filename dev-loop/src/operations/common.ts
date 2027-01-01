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

// A pooled session survives REVOKE CONNECT and NOLOGIN. Recheck after any row lock wait.
export async function checkPreviewAccess(db: PoolClient) {
  const { rowCount } = await db.query(`
    SELECT FROM pg_catalog.pg_roles r CROSS JOIN pg_catalog.pg_database d
    WHERE r.rolname='dl_preview' AND r.rolname=session_user AND r.rolname=current_user
      AND r.rolcanlogin AND (r.rolvaliduntil IS NULL OR r.rolvaliduntil > clock_timestamp())
      AND d.datname=current_database() AND d.datallowconn
      AND has_database_privilege(r.oid, d.oid, 'CONNECT')`)
  if (rowCount !== 1) throw new Fault(503, 'unavailable')
}
