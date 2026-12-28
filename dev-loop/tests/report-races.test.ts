import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool, type PoolClient } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import type { Body, Op, Receipt, Result, Status } from '../src/contracts/index.js'
import { service } from '../src/operations/service.js'
import { Fixtures, initial, repo, syncToken } from './fixtures.js'
import { cluster, testPool } from './postgres.js'
import { approved, report } from './report-fixtures.js'
import { round } from './review-fixtures.js'

test('Report registration on concurrent PostgreSQL connections', async t => {
  const pg = await cluster()
  const admin = new Pool(pg.admin), pool = testPool(pg.app)
  t.after(async () => {
    try { await Promise.all([pool.end(), admin.end()]) }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)

  async function setup(pr: number) {
    const f = new Fixtures()
    const send = service(pool, f.resolve)
    const scope = { repo_id: repo, pr, token: syncToken }
    async function call<T = Receipt>(op: Op, body?: Body, id?: string, who = scope.token) {
      const result = await send({ ...scope, op, body, id, token: who })
      assert.equal(result.status, body ? 201 : 200, op + ' ' + JSON.stringify(result.data))
      return result.data as T
    }
    const status = () => call<Status>('status')
    await call('sync', { ...initial, command_id: randomUUID() })
    scope.token = (await f.claim(pool, pr)).token
    await approved(f, call, status)
    const counts = async () => (await admin.query<{ receipts: number, reports: number, inputs: number }>(`SELECT
      (SELECT count(*)::int FROM receipts WHERE repo_id=$1 AND pr=$2 AND operation='report') AS receipts,
      (SELECT count(*)::int FROM reports WHERE repo_id=$1 AND pr=$2) AS reports,
      (SELECT count(*)::int FROM report_inputs WHERE repo_id=$1 AND pr=$2) AS inputs`, [repo, pr])).rows[0]
    return { f, scope, send, status, counts }
  }

  // Block the first insert while its transaction owns the PR row. The
  // second writer must wait on that row before we release the first.
  async function blocked(writers: (() => Promise<Result>)[], table: 'receipts' | 'report_inputs' = 'receipts',
                         change?: (db: PoolClient) => Promise<void>) {
    const db = await admin.connect()
    const pending: Promise<Result>[] = []
    try {
      await db.query('BEGIN')
      await db.query('LOCK TABLE ' + table + ' IN SHARE MODE')
      for (const write of writers) {
        pending.push(write())
        await t.waitFor(async () => {
          const waiting = await admin.query(`SELECT FROM pg_stat_activity
            WHERE usename='dl_api' AND cardinality(pg_blocking_pids(pid)) > 0`)
          assert.equal(waiting.rowCount, pending.length)
        }, { timeout: 5000 })
      }
      await change?.(db)
      await db.query('COMMIT')
      return Promise.all(pending)
    } catch (error) {
      await db.query('ROLLBACK')
      await Promise.allSettled(pending)
      throw error
    } finally { db.release() }
  }

  await t.test('A concurrent replay and two different successors of one report', async () => {
    const { f, scope, send, status, counts } = await setup(1)
    const submit = (body: Body) => () => send({ ...scope, op: 'report', body })
    const first = submit(report(f, await status()))
    const [saved, replay] = await blocked([first, first])
    assert.equal(saved.status, 201)
    assert.deepEqual(replay, { status: 200, data: { ...saved.data, duplicate: true } })
    const before = await counts()
    assert.equal(before.receipts, 1)
    assert.equal(before.reports, 1)
    assert.ok(before.inputs > 0)

    const s = await status()
    assert.equal(s.report.report_id, (saved.data as Receipt).receipt_id)
    const next = submit(report(f, s)), rival = submit(report(f, s))
    const [winner, denied] = await blocked([next, rival])
    assert.equal(winner.status, 201)
    assert.partialDeepStrictEqual(denied, { status: 409, data: { outcome: 'rejected' } })
    assert.deepEqual(await rival(), { status: 200, data: { ...denied.data, duplicate: true } })
    const after = await counts()
    assert.equal(after.receipts, 3)
    assert.equal(after.reports, 2)
    assert.ok(after.inputs > before.inputs)
    assert.partialDeepStrictEqual((await status()).report,
      { report_id: (winner.data as Receipt).receipt_id, usable: true })
  })

  for (const first of ['report', 'review_start']) await t.test(first + ' gets the PR lock first', async () => {
    const { f, scope, send, status, counts } = await setup(first === 'report' ? 2 : 3)
    const s = await status()
    const body = report(f, s), { start } = round(f, s)
    const register = () => send({ ...scope, op: 'report', body })
    const review = () => send({ ...scope, op: 'review_start', body: start })
    const reportFirst = first === 'report'
    const [a, b] = await blocked(reportFirst ? [register, review] : [review, register])
    const [registration, started] = reportFirst ? [a, b] : [b, a]
    assert.equal(started.status, 201)
    assert.equal(registration.status, reportFirst ? 201 : 409)
    const now = await status()
    assert.equal(now.reviews!.code.review_id, (started.data as Receipt).receipt_id)
    assert.partialDeepStrictEqual(now.report, reportFirst
      ? { state: 'stale', report_id: (registration.data as Receipt).receipt_id, usable: false }
      : { state: 'none', report_id: null, usable: false })
    const rows = await counts()
    assert.equal(rows.receipts, 1)
    assert.equal(rows.reports, reportFirst ? 1 : 0)
    assert.equal(rows.inputs > 0, reportFirst)
  })

  await t.test('Revocation before commit rolls back both acceptance and refusal', async () => {
    const { f, scope, send, status, counts } = await setup(4)
    const s = await status()
    const body = report(f, s)
    for (const table of ['report_inputs', 'receipts'] as const) {
      const input = table === 'report_inputs' ? body : { ...body, expected_report: randomUUID() }
      for (const change of ['write', 'restore']) {
        try {
          const [result] = await blocked([() => send({ ...scope, op: 'report', body: input })], table, async db => {
            if (change === 'restore') await db.query("UPDATE deployment SET restore_id='new'")
            else f.state.identity.write = false
          })
          assert.equal(result.status, change === 'restore' ? 409 : 403)
          assert.deepEqual(await counts(), { receipts: 0, reports: 0, inputs: 0 })
        } finally {
          f.state.identity.write = true
          await admin.query("UPDATE deployment SET restore_id='initial'")
        }
      }
    }
    assert.equal((await status()).accepted_seq, s.accepted_seq)
    const retry = await send({ ...scope, op: 'report', body })
    assert.partialDeepStrictEqual(retry, { status: 201, data: { event_seq: s.accepted_seq + 1 } })
  })

  await t.test('Lost COMMIT response recovers the one registration by lookup', async t => {
    const { f, scope, send, status, counts } = await setup(5)
    const body = report(f, await status())
    const isolated = testPool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    const db = await isolated.connect()
    const query = db.query
    t.mock.method(db, 'query', async (...args: unknown[]) => {
      const response = await Reflect.apply(query, db, args)
      if (args[0] === 'COMMIT') throw new Error('lost response')
      return response
    })
    db.release()
    const recovered = await service(isolated, f.resolve)({ ...scope, op: 'report', body })
    const lookup = await send({ ...scope, op: 'receipt', command: body.command_id })
    assert.partialDeepStrictEqual(lookup, { status: 200, data: { outcome: 'accepted', duplicate: false } })
    assert.deepEqual(recovered, { status: 200, data: { ...lookup.data, duplicate: true } })
    assert.equal((await status()).report.report_id, (lookup.data as Receipt).receipt_id)
    const rows = await counts()
    assert.equal(rows.receipts, 1)
    assert.equal(rows.reports, 1)
    assert.ok(rows.inputs > 0)
  })
})
