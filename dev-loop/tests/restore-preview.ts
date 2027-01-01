import assert from 'node:assert/strict'
import { join } from 'node:path'
import { guard, migrate, previewGuard } from '../src/adapters/migrations.js'
import { listenPreview } from '../src/api/preview.js'
import { digest } from '../src/operations/common.js'
import type { Cluster } from './postgres.js'
import { approval } from './preview-db.js'
import { diff, dump, snapshot } from './restore-db.js'
import { capture, recover } from './restore-files.js'
import { rejectApi } from './restore-service.js'

type Archive = Awaited<ReturnType<typeof capture>>

export async function previewArchives(source: Cluster, root: string, files: string, prior: Archive) {
  const isolate = () => source.withAdmin(db =>
    db.query('REVOKE CONNECT ON DATABASE postgres FROM dl_preview, dl_api, dl_migrator'))
  await assert.rejects(guard(source.app, assert.fail), /Migration required/)
  await migrate(source.migrator)
  await rejectApi(source.app, 8, 9)
  await isolate()
  const empty = await capture(source, files, join(root, '009-before'))
  assert.deepEqual(diff(prior.db, empty.db), {
    dl_migrations: { added: ['[9]'], changed: [], removed: [] },
  })
  assert.equal(empty.db.tables.preview_runs.count, 0)

  // Only the original source accepts a new run. Stop before the turn, with
  // a committed 201 and a live launcher session but no model child.
  await source.withAdmin(db => db.query('GRANT CONNECT ON DATABASE postgres TO dl_preview'))
  const input = approval()
  const sessions = () => source.withAdmin(async db => (await db.query(`
    SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename='dl_preview' ORDER BY pid`)).rows)
  const api = await listenPreview(source.preview, {
    launcher: 'restore', restoreId: 'initial', current: async () => input, bodyDigest: runId => digest({ runId }),
  })
  let runId: string
  try {
    const started = await api.start('pending')
    assert.equal(started.status, 201)
    runId = started.runId
    const connected = await sessions()
    assert.equal(connected.length, 2) // listener guard and the pooled session used by start
    await source.withAdmin(async db => {
      await db.query('ALTER ROLE dl_preview NOLOGIN')
      try { await assert.rejects(api.show(runId), { status: 503 }) }
      finally { await db.query('ALTER ROLE dl_preview LOGIN') }
    })
    assert.equal((await api.show(runId)).state, 'pending')
    await isolate()
    await assert.rejects(api.beforeTurn(runId), { status: 503 })
    await assert.rejects(api.finish(runId, { state: 'stopped', reason: 'not_sent' }), { status: 503 })
    assert.deepEqual(await sessions(), connected)
    const { rows } = await source.withAdmin(db => db.query('SELECT status FROM preview_runs WHERE run_id=$1', [runId]))
    assert.deepEqual(rows, [{ status: 'pending' }])
    await assert.rejects(previewGuard(source.preview, assert.fail), { code: '42501' })
    await assert.rejects(dump(source, join(root, 'busy.dump')), /Other connections/)
  } finally { await api.stop() }
  const pending = await capture(source, files, join(root, '009-final'))
  assert.deepEqual(diff(empty.db, pending.db), {
    preview_runs: { added: [JSON.stringify([runId])], changed: [], removed: [] },
  })
  return [empty, pending] as const
}

export async function verifyPreviewRestore(pg: Cluster, archive: Archive) {
  const { held } = await recover(archive, pg)
  await rejectApi(pg.app, 8, 9)
  const release = await guard(pg.app, assert.fail)
  await release()
  // Neither checkpoint proves whether a later turn was submitted.
  await assert.rejects(previewGuard(pg.preview, assert.fail), { code: '42501' })
  assert.deepEqual(await snapshot(pg), held)
}
