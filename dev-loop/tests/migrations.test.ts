import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Client } from 'pg'
import { guard, migrate, verifiedSql } from '../src/adapters/migrations.js'
import { ledger, structure } from '../src/adapters/schema.js'
import { listen } from '../src/api/server.js'
import type { Receipt, Status } from '../src/contracts/index.js'
import { Fixtures, answer, current, decision, item, repo, request, token } from './fixtures.js'
import { cluster } from './postgres.js'

// Fail inside the migration transaction, before its ledger entry, without editing the bundle.
function interrupt(t: TestContext, sql: string, fault: () => string) {
  const original = Client.prototype.query
  return t.mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
    if (args[0] === sql) args[0] += '\n;' + fault()
    return Reflect.apply(original, this, args)
  }).mock
}

test('M: checked migrations and API admission on PostgreSQL', async t => {
  const pg = await cluster()
  const admin = new Client(pg.admin)
  const api = new Client(pg.app)
  t.after(async () => {
    await Promise.all([api.end(), admin.end()])
    await pg.close()
  })
  await admin.connect()
  // Keep pristine copies with the same role grants for 2A and 2B-1.
  await admin.query('CREATE DATABASE prefix2 TEMPLATE postgres')
  await admin.query('CREATE DATABASE prefix3 TEMPLATE postgres')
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

  await t.test('a statement error and a killed backend undo pending migrations and the ledger', async t => {
    let fault = 'SELECT 1 / 0'
    interrupt(t, files[1].sql, () => fault)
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
    assert.deepEqual(installed.map(row => row.version), [1, 2, 3, 4])
    await upgrade()
    assert.deepEqual(await history(), installed)
    for (const statement of [
      'CREATE TABLE forbidden (n int)', 'ALTER TABLE receipts ADD COLUMN forbidden int',
      'DELETE FROM dl_migrations', 'UPDATE dl_migrations SET version=5',
      'DELETE FROM receipts', 'TRUNCATE work_receipts', 'DELETE FROM evidence_files',
      'DELETE FROM request_closures', 'UPDATE request_closures SET expected_seq=1',
      'DELETE FROM answers', 'UPDATE answers SET answer=answer',
      'UPDATE answers SET proposal_ref=NULL',
    ]) await assert.rejects(api.query(statement), { code: '42501' })
    for (const table of ['public.sync_changes', 'public.item_revisions']) {
      const { rows } = await api.query(`
        SELECT has_table_privilege($1::text, 'SELECT') AND has_table_privilege($1::text, 'INSERT') AS append,
          has_table_privilege($1::text, 'DELETE, TRUNCATE, TRIGGER, MAINTAIN')
          OR has_any_column_privilege($1::text, 'UPDATE, REFERENCES') AS other`, [table])
      assert.deepEqual(rows, [{ append: true, other: false }], table)
    }
  })

  async function checkPrefix(t: TestContext, prefix: 2 | 3) {
    const database = 'prefix' + prefix
    const config = { ...pg.migrator, database }
    const app = { ...pg.app, database }
    const db = new Client(config)
    t.after(() => db.end())
    await db.connect()
    await db.query(ledger)
    const fixture = new Fixtures()
    for (const { version, name, sql, sha256 } of files.slice(0, prefix)) {
      await db.query(sql)
      await db.query('INSERT INTO dl_migrations(version,name,sha256) VALUES ($1,$2,$3)', [version, name, sha256])
      await assert.rejects(listen(app, fixture.resolve), /Migration required/)
    }

    // Generate a real request, measurement and user decision through the API.
    // Isolate the two cases on separate PRs in the source database.
    const pr = prefix
    async function open(database: string) {
      const server = await listen({ ...pg.app, database }, fixture.resolve)
      t.after(server.stop)
      async function call<T = Receipt>(path: string, body?: object, code = body ? 201 : 200) {
        const response = await fetch(server.address + '/v1/repos/' + repo + '/pulls/' + pr + '/' + path, {
          method: body ? 'POST' : 'GET', body: JSON.stringify(body),
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        })
        assert.equal(response.status, code, path)
        return await response.json() as T
      }
      return { call, stop: server.stop }
    }
    const source = await open(pg.app.database)
    await source.call('targets/sync', { ...current, command_id: 'sync', target_epoch: 0 })
    const { request_id } = await source.call('requests', { ...current, command_id: 'request', ...request() })
    const start = await source.call('measurements/start', { ...current, command_id: 'start', request_id, ...item })
    const result = await source.call('measurements/' + start.measurement_id + '/result',
      { ...current, command_id: 'result', result: 'pass' })
    const decline = { ...item, request_id: request_id!, kind: 'test',
      answer: 'decline', reason_code: 'user_declined' } as const
    const intent = prefix === 2 ? decision(pr, request_id!, result.receipt_id)
      : { ...decline, repo_id: repo, pr, target_epoch: 1 }
    const body = { command_id: 'answer', ...answer(intent, fixture.register(intent)) }
    const accepted = await source.call('answers', body)
    const asLegacy = ({ kind, answer, ...stored }: Partial<Receipt>) => stored
    await source.stop()
    for (const name of ['repositories', 'pulls', 'receipts', 'targets', 'requests', 'items',
                        'measurements', 'results', 'answers']) {
      const { rows } = name === 'repositories' ? await admin.query('SELECT * FROM repositories')
        : await admin.query('SELECT * FROM ' + name + ' WHERE pr=$1', [pr])
      if (name === 'receipts') for (const row of rows) {
        if (row.operation === 'sync') row.details = { sha: row.details.sha, checked_at: row.details.checked_at }
        else if (prefix === 2) row.details = asLegacy(row.details)
      }
      await db.query(`INSERT INTO ${name} SELECT * FROM json_populate_recordset(NULL::${name},$1)`,
        [JSON.stringify(rows)])
    }
    const snapshot = async () => ({
      schema: await structure(db),
      history: (await db.query('SELECT * FROM dl_migrations ORDER BY version')).rows,
      receipts: (await db.query('SELECT * FROM receipts ORDER BY event_seq')).rows,
      answers: (await db.query('SELECT * FROM answers')).rows,
    })
    const before = await snapshot()
    assert.equal(before.answers.length, 1)
    for (const file of files.slice(prefix)) {
      const fault = interrupt(t, file.sql, () => 'SELECT 1 / 0')
      await assert.rejects(migrate(config), { code: '22012' })
      fault.restore()
      assert.deepEqual(await snapshot(), before)
      await assert.rejects(listen(app, fixture.resolve), /Migration required/)
    }

    await migrate(config)
    const after = await snapshot()
    assert.deepEqual(after.history.map(row => row.version), [1, 2, 3, 4])
    assert.deepEqual(after.history.slice(0, prefix), before.history)
    assert.deepEqual(after.receipts, before.receipts)
    assert.deepEqual(after.answers, [{ ...before.answers[0], proposal_ref: null,
      ...(prefix === 2 && { answer: 'accept_measurement', reason_code: null, corrects_receipt: null }) }])
    const upgraded = await open(app.database)
    const legacy = prefix === 2 ? asLegacy(accepted) : accepted
    assert.deepEqual(await upgraded.call('receipts/' + accepted.receipt_id), legacy)
    assert.deepEqual(await upgraded.call('answers', body, 200), { ...legacy, duplicate: true })
    const state = await upgraded.call<Status>('status')
    assert.deepEqual(state.answers, prefix === 2 ? [{ ...item, request_id, origin_request: request_id, kind: 'test',
      receipt_id: accepted.receipt_id, answer: 'accept_measurement', decision_ref: accepted.decision_ref,
      measurement_receipt: result.receipt_id, start_receipt: start.receipt_id, sha: start.sha }] : [])
    assert.deepEqual(state.declines, prefix === 3 ? [{ ...decline, origin_request: request_id,
      receipt_id: accepted.receipt_id, decision_ref: accepted.decision_ref }] : [])
    assert.deepEqual(state.blockers, prefix === 3 ? [{ source: request_id + '/V1',
      code: 'declined', until: 'explicit_answer_or_withdraw' }] : [])
    fixture.decisions.delete(accepted.decision_ref!)
    await upgraded.call('receipts/' + accepted.receipt_id, undefined, 503)
    await upgraded.call('answers', body, 503)
    await upgraded.call('status', undefined, 503)
    assert.deepEqual(await snapshot(), after)
  }
  await t.test('003 and 004 rollback and retry preserve 2A answers', t => checkPrefix(t, 2))
  await t.test('004 rollback and retry preserve 2B-1 declines', t => checkPrefix(t, 3))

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
    await admin.query("INSERT INTO dl_migrations VALUES (5, '005-future.sql', 'unknown')")
    await reject(/history mismatch/)
    await admin.query("DELETE FROM dl_migrations WHERE version=5; UPDATE dl_migrations SET sha256='fork' WHERE version=1")
    await reject(/history mismatch/)
    await admin.query('UPDATE dl_migrations SET sha256=$1 WHERE version=1', [files[0].sha256])
    await admin.query('UPDATE dl_migrations SET version=7 WHERE version=1')
    await reject(/history mismatch/)
    await admin.query('UPDATE dl_migrations SET version=1 WHERE version=7')
    await admin.query('ALTER TABLE evidence_files DROP CONSTRAINT evidence_files_pkey')
    await reject(/Schema mismatch/)
  })
})
