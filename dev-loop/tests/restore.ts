// Explicit Windows exercise. Run D1–D7 only from the pinned 007 build with 006.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { before, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { digest } from '../src/adapters/files.js'
import * as latest from '../src/adapters/migrations.js'
import { repo } from './fixtures.js'
import { closeClock, cluster, preflight, setTime, testClock, type Cluster } from './postgres.js'
import { assign, rejectRenewal, restoredDeadline } from './restore-assignments.js'
import { connect, diff, release, restore, snapshot } from './restore-db.js'
import { capture, checkFinal, publishable, recover } from './restore-files.js'
import { collect, examine } from './restore-read.js'
import { RestoreService, control, corrected, rejectApi } from './restore-service.js'

async function counters(pg: Cluster) {
  return pg.withAdmin(async db => {
    const { rows } = await db.query(`
      SELECT p.repo_id, p.pr, p.next_seq, max(r.event_seq) AS last, count(r.receipt_id)::int AS total
      FROM pulls p LEFT JOIN receipts r USING (repo_id, pr)
      GROUP BY p.repo_id, p.pr ORDER BY p.repo_id, p.pr`)
    for (const row of rows) {
      assert.equal(row.next_seq, row.last + 1)
      assert.equal(row.last, row.total)
    }
    return rows
  })
}

before(async () => { console.log('PostgreSQL', await preflight()) })

test('M2/M5: migrate a populated 007, recover 008 and roll back in isolation', async t => {
  const old = process.env.DL_OLD_DIST
  assert.ok(old && isAbsolute(old), 'Set DL_OLD_DIST to the separate 007 build at fdf983a')
  const previous: typeof latest = await import(pathToFileURL(join(old, 'src/adapters/migrations.js')).href)
  const [seven, eight] = await Promise.all([previous.verifiedSql(), latest.verifiedSql()])
  assert.equal(eight.length, 8)
  assert.deepEqual(seven, eight.slice(0, 7))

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
  const first = await collect(source, files, 7)
  await rejectApi(source.app, 8)
  const before = await counters(source)
  assert.deepEqual(before.map(r => r.pr), [control, corrected])
  const t0 = await capture(source, files, join(root, '007'))
  assert.equal(t0.db.tables.reports.count, 1)
  assert.ok(t0.db.tables.report_inputs.count > 0)
  assert.equal(t0.entries.length, 2)

  await latest.migrate(source.migrator)
  const upgraded = await snapshot(source)
  // Compare every primary key and full row, including every old ledger timestamp.
  // Only pulls acquires a new field. Compare its old columns independently.
  assert.deepEqual(diff(t0.db, upgraded), {
    dl_migrations: { added: ['[8]'], changed: [], removed: [] },
    pulls: { added: [], changed: Object.keys(t0.db.tables.pulls.rows), removed: [] },
  })
  assert.deepEqual(upgraded.deployment, t0.db.deployment)
  assert.deepEqual(upgraded.connect, t0.db.connect)
  assert.deepEqual(upgraded.migrations.slice(0, 7), t0.db.migrations)
  assert.equal(upgraded.tables.assignments.count, 0)
  assert.equal(await source.withAdmin(async db =>
    (await db.query('SELECT FROM pulls WHERE generation IS DISTINCT FROM 0')).rowCount), 0)
  assert.deepEqual(await counters(source), before)
  await latest.migrate(source.migrator)
  await rejectApi(source.app, 7)
  await scenario.migrated(source.app)
  assert.deepEqual(await snapshot(source), upgraded)
  console.log('M2: 007 → 008', { next: before.map(r => r.next_seq), inputs: t0.db.tables.report_inputs.count })

  await assign(source, scenario.fixtures)
  const runs = [first, await collect(source, files, 8)]
  await closeClock(source.app)
  const t1 = await capture(source, files, join(root, '008'))
  await source.stop()
  // Compare against the migrated snapshot to distinguish new work from the added generation column.
  const delta = diff(upgraded, t1.db)
  assert.deepEqual(Object.fromEntries(Object.entries(delta)
    .map(([name, d]) => [name, [d.added.length, d.changed.length, d.removed.length]])), {
    assignments: [2, 0, 0], receipts: [4, 0, 0], pulls: [0, 1, 0],
    work_items: [1, 0, 0], work_runs: [1, 0, 0], work_receipts: [3, 0, 0], evidence_files: [2, 0, 0],
  })
  const changed = (keys: string[]) => new Set(keys.map(k => JSON.parse(k))
    .filter(([r]) => r === repo).map(([, n]) => n as number))
  const moved = changed(delta.pulls.changed)
  assert.deepEqual(moved, new Set([corrected]))
  assert.deepEqual(changed(delta.receipts.added), moved)
  const stale = [...changed(delta.work_receipts.added)]
  assert.deepEqual(stale, [first.log.issue])
  const current = { end: t1.hash, at: Date.now(), deleted: [], revoked: [], pending: 0 }
  console.log('M5: stopped 007/008', [t0, t1].map(a =>
    ({ receipts: a.db.tables.receipts.count, assignments: a.db.tables.assignments?.count ?? 0, files: a.entries.length })))

  await t.test('M5: failed restore leaves only the administrator connected', async () => {
    const broken = await fresh()
    const file = join(root, 'truncated.dump')
    const bytes = await readFile(join(t1.dir, 'db.dump'))
    await writeFile(file, bytes.subarray(0, Math.floor(bytes.length / 2)), { flag: 'wx' })
    await assert.rejects(restore(broken, file, randomUUID()), /pg_restore/)
    await broken.withAdmin(async db => {
      assert.deepEqual(await connect(db), ['dl_admin'])
      assert.equal((await db.query("SELECT to_regclass('public.deployment') AS restored")).rows[0].restored, null)
    })
    await broken.stop()
  })

  for (const version of [8, 7] as const) {
    await t.test('M5: isolated 00' + version + ', verify hold, release and reads', async () => {
      const pg = await fresh()
      const archive = version === 8 ? t1 : t0
      const scope = { ...current, stale: version === 8 ? [] : stale }
      const seal = digest(JSON.stringify(scope))
      const permitted = new Set([control, corrected].filter(pr => version === 8 || !moved.has(pr)))
      const { held, restoreId } = await recover(archive, pg)
      const target = await mkdtemp(join(root, 'published-'))
      const { files, excluded } = await publishable(archive, target, scope, seal)
      async function verify(phase: 'restore' | 'clock' | 'ready') {
        const pending = phase !== 'ready'
        await scenario.verify(pg.app, version, restoreId, pending, permitted)
        if (version === 8) {
          await rejectRenewal(pg, scenario.fixtures, restoreId, pending)
          if (phase !== 'clock') await examine(pg, target, runs, restoreId, files, pending)
        }
        const deployment = { restore_id: restoreId, hold: phase === 'restore' }
        assert.deepEqual(await snapshot(pg), { ...held, deployment })
      }
      const deadline = version === 8 ? await restoredDeadline(pg) : undefined
      if (deadline !== undefined) {
        assert.equal(files.size, 4)
        assert.equal(excluded.size, 0)
        // Even a trusted time past the last lease cannot release a held deployment.
        setTime(pg.app, deadline + 1n)
        const clock = await testClock(pg.app)
        assert.equal(await clock.resume(), false)
      } else {
        assert.deepEqual(permitted, new Set([control]))
        assert.equal(files.size, 0)
        assert.deepEqual([...excluded.values()], ['changed', 'changed'])
      }
      await verify('restore')
      async function resume(final = t1) {
        await checkFinal(final, current)
        await release(pg, restoreId)
      }
      if (version === 7) {
        // The rollback must still have the stopped 008 records and external evidence.
        const damaged = { ...t1, dir: join(root, 'missing-evidence') }
        const missing = join(t1.dir, runs[1].artifact.storage_key)
        await cp(t1.dir, damaged.dir, { recursive: true, filter: path => path !== missing })
        await assert.rejects(resume({ ...t1, dir: t0.dir }), /wrong or incomplete backup/)
        await assert.rejects(resume(damaged), { code: 'evidence_unavailable' })
        assert.deepEqual(await snapshot(pg), held)
        await checkFinal(t0, { ...current, end: t0.hash })
      }
      await resume()
      if (deadline !== undefined) {
        // PR 602's unreleased lease keeps even PR 601 unavailable at the exact deadline.
        const clock = await testClock(pg.app)
        setTime(pg.app, deadline)
        assert.equal(await clock.resume(), false)
        await verify('clock')
        setTime(pg.app, deadline + 1n)
        assert.equal(await clock.resume(), true)
      }
      await verify('ready')
      await pg.stop()
    })
  }
})
