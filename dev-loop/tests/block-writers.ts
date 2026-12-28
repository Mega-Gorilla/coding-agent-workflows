import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import type { Pool, PoolClient } from 'pg'
import { repo } from './fixtures.js'

// Observe from a second connection, outside the transaction holding the lock.
export function blockWriters(t: TestContext, admin: Pool, applications?: string[]) {
  return async function blocked<T>(writers: (() => Promise<T>)[], pr?: number | 'issue' | 'assignments',
                                   during?: (db: PoolClient) => Promise<void>) {
    const db = await admin.connect()
    const pending: Promise<T>[] = []
    try {
      await db.query('BEGIN')
      if (pr === 'issue') await db.query('SELECT FROM issues WHERE issue=101 FOR UPDATE')
      else if (pr === 'assignments') await db.query('LOCK TABLE assignments IN ACCESS EXCLUSIVE MODE')
      else if (pr) await db.query('SELECT FROM pulls WHERE repo_id=$1 AND pr=$2 FOR UPDATE', [repo, pr])
      else await db.query('LOCK TABLE receipts IN SHARE MODE')
      for (const write of writers) {
        const result = write()
        pending.push(result)
        // A failed writer may settle before the observer's timeout.
        void result.catch(() => {})
        await t.waitFor(async () => {
          const waiting = await admin.query(`SELECT application_name FROM pg_stat_activity
            WHERE datname=current_database() AND usename='dl_api' AND cardinality(pg_blocking_pids(pid)) > 0`)
          assert.equal(waiting.rowCount, pending.length)
          if (applications) assert.deepEqual(waiting.rows.map(r => r.application_name).sort(),
            applications.slice(0, pending.length).sort())
        }, { timeout: 5000 })
      }
      await during?.(db)
      await db.query('COMMIT')
      return Promise.all(pending)
    } catch (error) {
      await db.query('ROLLBACK')
      await Promise.allSettled(pending)
      throw error
    } finally { db.release() }
  }
}
