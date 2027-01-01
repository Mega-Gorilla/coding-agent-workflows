// Explicit Windows exercise. Run D1–D7 only from the pinned 007 build with 006.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cp, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { digest, verified } from '../src/adapters/files.js'
import * as latest from '../src/adapters/migrations.js'
import { repo } from './fixtures.js'
import { closeClock, cluster, preflight, setTime, testClock, type Cluster } from './postgres.js'
import { assign, handoff, reclaim, rejectRenewal, restoredDeadline } from './restore-assignments.js'
import { connect, diff, release, restore, snapshot, type RowValues } from './restore-db.js'
import { capture, checkFinal, publishable, recover } from './restore-files.js'
import { collect, examine } from './restore-read.js'
import { previewArchives, verifyPreviewRestore } from './restore-preview.js'
import { RestoreService, control, corrected, legacyDist, rejectApi } from './restore-service.js'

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

function counts(delta: ReturnType<typeof diff>) {
  return Object.fromEntries(Object.entries(delta)
    .map(([name, d]) => [name, [d.added.length, d.changed.length, d.removed.length]]))
}

// No writer or clock remains. Keep only the changed records, separate from both archives.
async function preserve(pg: Cluster, target: string, file: string, backup: Awaited<ReturnType<typeof capture>>,
                        { id, proof, expires }: ReturnType<typeof handoff>, accepted: Awaited<ReturnType<typeof reclaim>>) {
  const values: RowValues = { pulls: {}, assignments: {}, receipts: {} }
  const after = await snapshot(pg, values)
  assert.deepEqual(after, { ...backup.db, tables: after.tables, deployment: { restore_id: id, hold: false },
    connect: ['dl_admin', 'dl_api'] })
  const delta = diff(backup.db, after)
  assert.deepEqual(counts(delta), { pulls: [0, 1, 0], assignments: [1, 1, 0], receipts: [2, 0, 0] })
  const rows: RowValues = {}
  for (const [table, { added, changed }] of Object.entries(delta)) {
    rows[table] = {}
    for (const key of [...added, ...changed]) {
      const value = values[table][key]
      assert.equal(digest(value), after.tables[table].rows[key])
      assert.partialDeepStrictEqual(JSON.parse(value), { repo_id: repo, pr: corrected })
      rows[table][key] = value
    }
  }
  const next = (await counters(pg)).find(r => r.pr === corrected)!.next_seq
  const pull = JSON.parse(rows.pulls[delta.pulls.changed[0]])
  const closed = JSON.parse(rows.assignments[delta.assignments.changed[0]])
  const opened = JSON.parse(rows.assignments[delta.assignments.added[0]])
  const [expiry, claim] = Object.values(rows.receipts).map(value => JSON.parse(value))
    .sort((a, b) => a.event_seq - b.event_seq)
  const { previous_restore_id, claim_receipt, head_repo_id, head_ref, target_epoch } = proof.restored
  assert.partialDeepStrictEqual(pull, { generation: 5, next_seq: next })
  assert.partialDeepStrictEqual(expiry, { operation: 'expire', status: 201, actor: 'system', target_epoch,
    command_id: '@expire:3', details: { generation: 4 }, event_seq: next - 2 })
  assert.partialDeepStrictEqual(claim, { ...accepted, operation: 'claim', status: 201, target_epoch,
    details: { generation: 5 }, event_seq: next - 1 })
  assert.partialDeepStrictEqual(closed, { generation: 3, restore_id: previous_restore_id, claim_receipt,
    head_repo_id, head_ref, release_reason: 'expired', release_receipt: expiry.receipt_id,
    released_at: expires, lease_expires_at: expires })
  assert.partialDeepStrictEqual(opened, { generation: 5, restore_id: id, claim_receipt: claim.receipt_id,
    head_repo_id, head_ref, target_epoch, released_at: null, last_heartbeat_at: claim.recorded_at,
    lease_expires_at: claim.details.lease_expires_at })
  assert.deepEqual((await readdir(target)).sort(), backup.entries.map(e => e.storage_key).sort())
  for (const entry of backup.entries) await verified(target, entry, entry.run_id)
  const data = JSON.stringify({ base: backup.hash, restore_id: after.deployment.restore_id, rows })
  await writeFile(file, data, { flag: 'wx', mode: 0o600 })
  console.log('R2/R5: restored 008', { generations: [closed.generation, expiry.details.generation, opened.generation],
    events: [expiry.event_seq, claim.event_seq], changes: counts(delta) })
  return { file, hash: digest(data), id }
}

before(async () => { console.log('PostgreSQL', await preflight()) })

test('M2/M5/P5: upgrade populated 007 and 008, restore 009 and roll back in isolation', async t => {
  const load = (version: 7 | 8): Promise<Pick<typeof latest, 'migrate' | 'verifiedSql'>> =>
    import(pathToFileURL(join(legacyDist(version), 'src/adapters/migrations.js')).href)
  const previous = await load(7), assignments = await load(8)
  const [seven, eight, nine] = await Promise.all([
    previous.verifiedSql(), assignments.verifiedSql(), latest.verifiedSql(),
  ])
  assert.equal(nine.length, 9)
  assert.deepEqual(eight, nine.slice(0, 8))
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
  await rejectApi(source.app, 8, 7)
  const before = await counters(source)
  assert.deepEqual(before.map(r => r.pr), [control, corrected])
  const t0 = await capture(source, files, join(root, '007'))
  assert.equal(t0.db.tables.reports.count, 1)
  assert.ok(t0.db.tables.report_inputs.count > 0)
  assert.equal(t0.entries.length, 2)

  await assignments.migrate(source.migrator)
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
  await assignments.migrate(source.migrator)
  await rejectApi(source.app, 7, 8)
  await scenario.migrated(source.app)
  assert.deepEqual(await snapshot(source), upgraded)
  console.log('M2: 007 → 008', { next: before.map(r => r.next_seq), inputs: t0.db.tables.report_inputs.count })

  const previousClaim = await assign(source, scenario.fixtures)
  const runs = [first, await collect(source, files, 8)]
  await closeClock(source.app)
  const t1 = await capture(source, files, join(root, '008'))
  const [empty, pending] = await previewArchives(source, root, files, t1)
  const previewSeal = { end: pending.hash, deleted: [] }
  await source.stop()
  // Compare against the migrated snapshot to distinguish new work from the added generation column.
  const delta = diff(upgraded, t1.db)
  assert.deepEqual(counts(delta), {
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

  for (const archive of [empty, pending]) {
    await t.test('P5: held 009 with ' + archive.db.tables.preview_runs.count + ' preview run(s)', async () => {
      const pg = await fresh()
      await verifyPreviewRestore(pg, archive)
      await pg.stop()
    })
  }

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

  let saved: Awaited<ReturnType<typeof preserve>> | undefined
  for (const version of [8, 7] as const) {
    await t.test('M5: isolated 00' + version + ', verify hold, release and reads', async () => {
      const pg = await fresh()
      const archive = version === 8 ? t1 : t0
      const scope = { ...current, stale: version === 8 ? [] : stale }
      const seal = digest(JSON.stringify(scope))
      const permitted = new Set([control, corrected].filter(pr => version === 8 || !moved.has(pr)))
      const { held, restoreId } = await recover(archive, pg)
      const restored = version === 8 ? handoff(scenario.fixtures, restoreId, previousClaim) : undefined
      const target = await mkdtemp(join(root, 'published-'))
      const { files, excluded } = await publishable(archive, target, scope, seal)
      async function verify(phase: 'restore' | 'clock' | 'ready') {
        const pending = phase !== 'ready'
        await scenario.verify(pg.app, version, restoreId, pending, permitted)
        if (restored) {
          await rejectRenewal(pg, scenario.fixtures, restored, pending)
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
      async function resume(final = t1, file = saved?.file) {
        // Keep the final 009 records even when returning to a separate 008.
        await checkFinal(pending, previewSeal)
        await checkFinal(final, current)
        if (version === 7) {
          assert.ok(saved && file)
          const data = await readFile(file)
          assert.equal(digest(data), saved.hash, 'wrong restored 008 changes')
          const { base, restore_id } = JSON.parse(data.toString())
          assert.equal(base, final.hash)
          assert.equal(restore_id, saved.id)
        }
        await release(pg, restoreId)
      }
      if (version === 7) {
        // The rollback must still have the stopped 008 records and external evidence.
        const damaged = { ...t1, dir: join(root, 'missing-evidence') }
        const missing = join(t1.dir, runs[1].artifact.storage_key)
        await cp(t1.dir, damaged.dir, { recursive: true, filter: path => path !== missing })
        await assert.rejects(resume({ ...t1, dir: t0.dir }), /wrong or incomplete backup/)
        await assert.rejects(resume(damaged), { code: 'evidence_unavailable' })
        assert.ok(saved)
        const wrong = join(root, 'wrong-008.json')
        await assert.rejects(resume(t1, wrong), { code: 'ENOENT' })
        const contents = JSON.parse(await readFile(saved.file, 'utf8'))
        contents.rows.receipts = {}
        await writeFile(wrong, JSON.stringify(contents), { flag: 'wx' })
        await assert.rejects(resume(t1, wrong), /wrong restored 008 changes/)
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
      if (restored) {
        const accepted = await reclaim(pg, scenario.fixtures, restored)
        await scenario.reclaimed(pg.app, restoreId, accepted.receipt_id, restored.rebound)
        await closeClock(pg.app)
        saved = await preserve(pg, target, join(root, 'restored-008.json'), t1, restored, accepted)
      }
      await pg.stop()
    })
  }
})
