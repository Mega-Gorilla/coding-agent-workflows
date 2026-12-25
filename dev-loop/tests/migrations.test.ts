import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Client } from 'pg'
import { guard, migrate, verifiedSql } from '../src/adapters/migrations.js'
import { listen } from '../src/api/server.js'
import { Fixtures } from './fixtures.js'
import { cluster } from './postgres.js'

test('M: checked migrations and API admission on PostgreSQL', async t => {
  const pg = await cluster()
  const admin = new Client(pg.admin)
  const api = new Client(pg.app)
  t.after(async () => {
    await Promise.all([api.end(), admin.end()])
    await pg.close()
  })
  await admin.connect()
  await api.connect()
  const start = () => listen(pg.app, new Fixtures().resolve)
  const upgrade = () => migrate(pg.migrator)
  const empty = async () => assert.equal((await admin.query(
    "SELECT FROM pg_class WHERE relnamespace='public'::regnamespace")).rowCount, 0)
  const history = async () => (await admin.query('SELECT * FROM dl_migrations ORDER BY version')).rows
  const files = await verifiedSql()

  await t.test('the bundle, fresh database and installation target must be known', async t => {
    const dir = await mkdtemp(join(process.env.DL_TMP!, 'sql-'))
    t.after(() => rm(dir, { recursive: true }))
    const folder = pathToFileURL(dir + '/')
    for (const { name, sql } of files) await writeFile(new URL(name, folder), sql)
    await verifiedSql(folder)
    await writeFile(new URL(files[0].name, folder), files[0].sql + ' ')
    await assert.rejects(verifiedSql(folder), /differ from manifest/)
    await assert.rejects(start(), /Migration required/)
    await assert.rejects(migrate(pg.admin), /version or role/)
    await assert.rejects(guard(pg.migrator, assert.fail), /version or role/)
    await empty()
    await admin.query('CREATE TABLE unrelated (n int)')
    await assert.rejects(upgrade(), /not empty/)
    await admin.query('DROP TABLE unrelated')
    await empty()
  })

  await t.test('a statement error and a killed backend undo both migrations and the ledger', async t => {
    // Inject faults at the driver boundary after the second DDL, keeping the bundle intact.
    const original = Client.prototype.query
    let fault = 'SELECT 1 / 0'
    t.mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
      if (args[0] === files[1].sql) args[0] += '\n;' + fault
      return Reflect.apply(original, this, args)
    })
    await assert.rejects(upgrade(), { code: '22012' })
    await empty()

    await admin.query('SELECT pg_advisory_lock(711)')
    fault = 'SELECT pg_advisory_xact_lock(711)'
    const interrupted = assert.rejects(upgrade(), { code: '57P01' })
    try {
      const pid = await t.waitFor(async () => {
        const { rows } = await admin.query(`
          SELECT pid FROM pg_locks WHERE locktype='advisory' AND objid=711 AND NOT granted`)
        assert.equal(rows.length, 1)
        return rows[0].pid
      })
      await assert.rejects(upgrade(), /lock unavailable/)
      await assert.rejects(start(), /lock unavailable/)
      await admin.query('SELECT pg_terminate_backend($1, 5000)', [pid])
      await interrupted
    } finally {
      await admin.query('SELECT pg_advisory_unlock(711)')
    }
    await empty()
  })

  await t.test('retry starts clean, replay changes nothing, application privileges are limited', async () => {
    await upgrade()
    const installed = await history()
    assert.deepEqual(installed.map(row => row.version), [1, 2])
    await upgrade()
    assert.deepEqual(await history(), installed)
    for (const statement of [
      'CREATE TABLE forbidden (n int)', 'ALTER TABLE receipts ADD COLUMN forbidden int',
      'DELETE FROM dl_migrations', 'UPDATE dl_migrations SET version=3',
      'DELETE FROM receipts', 'TRUNCATE work_receipts', 'DELETE FROM evidence_files',
    ]) await assert.rejects(api.query(statement), { code: '42501' })
  })

  await t.test('a verified prefix can migrate, but cannot start the API', async () => {
    await admin.query(`
      DROP TABLE evidence_files, work_receipts, work_runs, work_items;
      DELETE FROM dl_migrations WHERE version=2`)
    const [first] = await history()
    await assert.rejects(start(), /Migration required/)
    await upgrade()
    assert.deepEqual((await history())[0], first)
  })

  await t.test('neither a pending listener nor a running one permits migration', async t => {
    const release = await guard(pg.app, assert.fail)
    try { await assert.rejects(upgrade(), /lock unavailable/) } finally { await release() }
    const server = await listen({ ...pg.app, application_name: 'gate-test' }, new Fixtures().resolve)
    try {
      await assert.rejects(upgrade(), /lock unavailable/)
      assert.equal((await fetch(server.address)).status, 404)
      const killed = await admin.query(`
        SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE application_name='gate-test'`)
      assert.equal(killed.rowCount, 1)
      await t.waitFor(() => assert.rejects(fetch(server.address), /fetch failed/))
    } finally {
      await server.stop()
    }
    await upgrade()
  })

  await t.test('unknown, divergent or skipped history and missing constraints stop both paths', async () => {
    const reject = async (pattern: RegExp) => {
      await assert.rejects(start(), pattern)
      await assert.rejects(upgrade(), pattern)
    }
    await admin.query("INSERT INTO dl_migrations VALUES (3, '003-future.sql', 'unknown')")
    await reject(/history mismatch/)
    await admin.query("DELETE FROM dl_migrations WHERE version=3; UPDATE dl_migrations SET sha256='fork' WHERE version=1")
    await reject(/history mismatch/)
    await admin.query('UPDATE dl_migrations SET sha256=$1 WHERE version=1', [files[0].sha256])
    await admin.query('UPDATE dl_migrations SET version=7 WHERE version=1')
    await reject(/history mismatch/)
    await admin.query('UPDATE dl_migrations SET version=1 WHERE version=7')
    await admin.query('ALTER TABLE evidence_files DROP CONSTRAINT evidence_files_pkey')
    await reject(/Schema mismatch/)
  })
})
