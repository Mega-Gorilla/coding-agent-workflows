// Explicit Windows exercise, outside the normal *.test.js suite. See design/deployment.md.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFile, cp, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { before, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { digest } from '../src/adapters/files.js'
import * as latest from '../src/adapters/migrations.js'
import { cluster, preflight, type Cluster } from './postgres.js'
import { diff, release, restore, snapshot } from './restore-db.js'
import { capture, checkFinal, publishable, recover } from './restore-files.js'
import { measure } from './restore-measure.js'
import { repo } from './fixtures.js'
import { changes, collect, examine, laterIssue, proofLoss } from './restore-read.js'
import { RestoreService, control, corrected, legacy } from './restore-service.js'

type Release = typeof latest

async function compatible(pg: Cluster, version: Release) {
  const stop = await version.guard(pg.app, () => assert.fail('Lost migration lock'))
  await stop()
}

before(async () => { console.log('PostgreSQL', await preflight()) })

test('D1–D6: quiesce, recover 007, roll back to an isolated 006 and reconcile access', async t => {
  const old = process.env.DL_OLD_DIST
  assert.ok(old && isAbsolute(old), 'Set DL_OLD_DIST to the separate #127 build')
  const previous: Release = await import(pathToFileURL(join(old, 'src/adapters/migrations.js')).href)
  const [six, seven] = await Promise.all([previous.verifiedSql(), latest.verifiedSql()])
  assert.equal(seven.length, 7)
  assert.deepEqual(six, seven.slice(0, 6))

  await using cleanup = new AsyncDisposableStack()
  async function fresh() {
    const pg = await cluster()
    cleanup.defer(pg.close)
    return pg
  }
  const source = await fresh()
  const root = await mkdtemp(join(source.root, 'restore-'))
  cleanup.defer(async () => {
    assert.equal(await realpath(root), root)
    await rm(root, { recursive: true, maxRetries: 5 })
  })
  const files = await mkdtemp(join(root, 'files-'))
  const scenario = new RestoreService()
  await previous.migrate(source.migrator)
  await scenario.seed(source.app)
  const rollback = new RestoreService(legacy)
  await rollback.seed(source.app, scenario)
  const expired = await collect(source, files, true)
  // A short-lived log and its longer-lived required evidence share a receipt.
  await source.withAdmin(db => db.query(
    "UPDATE evidence_files SET expires_at=clock_timestamp()+interval '1 hour' WHERE file_id=$1", [expired.log.file_id]))
  const late = await collect(source, files, true, laterIssue)
  const t0 = await capture(source, files, join(root, 'T0'))
  expired.log = t0.entries.find(e => e.file_id === expired.log.file_id)!
  await latest.migrate(source.migrator)
  await latest.migrate(source.migrator)
  assert.deepEqual((await snapshot(source)).migrations.slice(0, 6), t0.db.migrations)
  await scenario.upgrade(source.app)
  const deleted = await collect(source, files)
  const revoked = await collect(source, files)
  const readable = await collect(source, files)
  const runs = [expired, deleted, revoked, readable]
  const t1 = await capture(source, files, join(root, 'T1'))
  await scenario.correct(source.app)
  const current = await changes(source, files, deleted, expired, revoked)
  // The missing log must not silently turn into a complete backup.
  const partial = join(root, 'partial')
  await assert.rejects(capture(source, files, partial), { code: 'evidence_unavailable' })
  await assert.rejects(readFile(join(partial, 'complete.json')), { code: 'ENOENT' })
  const t2 = await capture(source, files, join(root, 'T2'), new Set(current.deleted))
  // Retain the final checkpoint, including the changed decisions, independently of both archives.
  current.end = t2.hash
  const changesSince = [t0, t1].map(a => diff(a.db, t2.db))
  // Check every changed table. T1 adds a report and three research results.
  // T2 adds a correction and a run for a different Issue. No row is removed.
  const counts = (delta: ReturnType<typeof diff>) => Object.fromEntries(Object.entries(delta)
    .map(([k, v]) => [k, [v.added.length, v.changed.length, v.removed.length]]))
  const upgrade = diff(t0.db, t1.db)
  assert.ok(upgrade.report_inputs.added.length > 0)
  assert.deepEqual(counts(upgrade), {
    dl_migrations: [1, 0, 0], reports: [1, 0, 0], report_inputs: [upgrade.report_inputs.added.length, 0, 0],
    receipts: [1, 0, 0], pulls: [0, 1, 0], work_items: [3, 0, 0], work_runs: [3, 0, 0],
    work_receipts: [9, 0, 0], evidence_files: [6, 0, 0],
  })
  assert.deepEqual(counts(changesSince[1]), {
    answers: [1, 0, 0], receipts: [1, 0, 0], pulls: [0, 1, 0],
    work_items: [1, 0, 0], work_runs: [1, 0, 0], work_receipts: [3, 0, 0], evidence_files: [2, 0, 0],
  })
  const cut = join(root, 'cut.json')
  const record = JSON.stringify({ current, changesSince })
  const seal = digest(record)
  await writeFile(cut, record, { flag: 'wx' })
  await source.stop()
  async function resume(pg: Cluster, id: string, checkpoint = t2) {
    const bytes = await readFile(cut)
    assert.equal(digest(bytes), seal)
    await checkFinal(checkpoint, JSON.parse(bytes.toString()).current)
    await release(pg, id)
  }
  console.log('D1 tables and receipt counts at T0/T1/T2', [t0, t1, t2].map(a =>
    [Object.keys(a.db.tables).length + 1, a.db.tables.receipts.count, a.db.tables.work_receipts.count]))

  await t.test('D2: a truncated dump cannot make the restore target accessible', async () => {
    const broken = await fresh()
    const file = join(root, 'truncated.dump')
    const bytes = await readFile(join(t1.dir, 'db.dump'))
    await writeFile(file, bytes.subarray(0, Math.floor(bytes.length / 2)), { flag: 'wx' })
    await assert.rejects(restore(broken, file, randomUUID()), /pg_restore/)
    await broken.withAdmin(async db => {
      const { rows } = await db.query(`SELECT to_regclass('public.deployment') AS restored,
        has_database_privilege('dl_api', current_database(), 'CONNECT') AS access`)
      assert.deepEqual(rows, [{ restored: null, access: false }])
    })
    await broken.stop()
  })

  for (const version of [7, 6] as const) {
    const archive = version === 7 ? t1 : t0
    const compatibleVersion = version === 7 ? latest : previous
    await t.test('D3: replay and new request succeed on original 00' + version, async () => {
      const pg = await fresh()
      const baseline = new RestoreService()
      await previous.migrate(pg.migrator)
      await baseline.seed(pg.app)
      if (version === 7) {
        await latest.migrate(pg.migrator)
        await baseline.upgrade(pg.app)
      }
      await baseline.positive(pg.app, version)
      await pg.stop()
    })
    await t.test('D3–D6: isolate 00' + version + ', validate, restart and permit only verified reads', async () => {
      const pg = await fresh()
      const target = await mkdtemp(join(root, 'published-'))
      await assert.rejects(recover({ ...archive, dir: partial }, pg), { code: 'ENOENT' })
      await assert.rejects(recover({ ...archive, dir: t2.dir }, pg), /wrong or incomplete/)
      const { held, restoreId } = await recover(archive, pg)
      await compatible(pg, compatibleVersion)
      await assert.rejects(compatible(pg, version === 7 ? previous : latest),
        version === 7 ? /Migration history mismatch/ : /Migration required/)
      const latestRecord = await readFile(cut)
      assert.equal(digest(latestRecord), seal)
      const observed = JSON.parse(latestRecord.toString())
      assert.equal(observed.current.end, t2.hash)
      const delta = diff(held, t2.db)
      assert.deepEqual(delta, observed.changesSince[version === 7 ? 1 : 0])
      const updated = (keys: string[]) => keys.map(k => JSON.parse(k)).filter(([r]) => r === repo).map(([, n]) => n)
      const moved = updated(delta.pulls.changed)
      const requested = version === 7 ? [control, corrected] : [legacy, control, corrected]
      const permitted = new Set(requested.filter(pr => !moved.includes(pr)))
      assert.deepEqual(permitted, new Set([version === 7 ? control : legacy]))
      const changedIssues = new Set(updated(delta.work_receipts.added))
      assert.ok(changedIssues.has(laterIssue))
      const scope = { ...observed.current, stale: [...changedIssues] }
      const stamp = digest(JSON.stringify(scope))
      const api = version === 7 ? scenario : rollback
      await api.verify(pg.app, version, restoreId, true, permitted)
      for (const unknown of [undefined, { ...scope, end: archive.hash }, { ...scope, deleted: [] }])
        await assert.rejects(publishable(archive, target, unknown, stamp), /current scope/)
      const pending = { ...current, pending: 1 }
      await assert.rejects(publishable(archive, target, pending, digest(JSON.stringify(pending))), /current scope/)
      await assert.rejects(release(pg, randomUUID()), /held deployment/)
      const { files, excluded } = await publishable(archive, target, scope, stamp)
      if (version === 7) {
        assert.equal(excluded.get(expired.log.file_id), 'expired')
        assert.ok(files.has(expired.artifact.file_id))
        assert.equal(excluded.get(deleted.log.file_id), 'deleted')
        assert.ok(files.has(deleted.artifact.file_id))
        assert.equal(excluded.get(revoked.log.file_id), 'revoked')
        assert.equal(excluded.get(revoked.artifact.file_id), 'revoked')
        assert.equal(excluded.get(late.log.file_id), 'changed')
        assert.equal(files.size, 4)
        await examine(t, pg, target, runs, restoreId, files, current.revoked, true)
      } else assert.equal(files.size, 0)
      if (version === 7) {
        const damaged = { ...t2, dir: join(root, 'damaged-T2') }
        await cp(t2.dir, damaged.dir, { recursive: true })
        const file = join(damaged.dir, 'db.dump')
        await writeFile(file, Buffer.alloc(0))
        await assert.rejects(resume(pg, restoreId, damaged), /wrong database archive/)
        await copyFile(join(t2.dir, 'db.dump'), file)
        const extra = t2.entries.find(e => e.required && !t1.entries.some(old => old.file_id === e.file_id))
        assert.ok(extra)
        await unlink(join(damaged.dir, extra.storage_key))
        await assert.rejects(resume(pg, restoreId, damaged), { code: 'evidence_unavailable' })
      }
      assert.deepEqual(await snapshot(pg), held)
      console.log('00' + version, 'scope', { permittedPR: [...permitted], excludedPR: moved, files: files.size,
        exclusions: [...excluded.values()] })
      await resume(pg, restoreId)
      await assert.rejects(release(pg, restoreId), /held deployment/)
      await api.verify(pg.app, version, restoreId, false, permitted)
      if (version === 7) {
        const read = () => examine(t, pg, target, runs, restoreId, files, current.revoked, false)
        assert.deepEqual(await read(), await read())
      }
      assert.deepEqual(await snapshot(pg), { ...held, deployment: { restore_id: restoreId, hold: false } })
      await pg.stop()
      if (version === 7) {
        const twin = await fresh()
        const rootCopy = await mkdtemp(join(root, 'isolated-'))
        const trial = await recover(archive, twin)
        assert.notEqual(trial.restoreId, restoreId)
        await publishable(archive, rootCopy, scope, stamp)
        await resume(twin, trial.restoreId)
        await scenario.partialAccess(twin.app, trial.restoreId)
        await proofLoss(twin, rootCopy, trial.restoreId, deleted, readable)
        await twin.stop()
      }
    })
  }
})

test('D7: compare A, B and C on separate PostgreSQL clusters', async () => {
  await measure()
})
