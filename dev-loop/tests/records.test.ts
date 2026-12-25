import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { makeApi } from '../src/api/index.js'
import type { Receipt, Status } from '../src/contracts/index.js'
import { service } from '../src/operations/service.js'
import { Fixtures, answer, current, decision, item, one, repo, request, token, two } from './fixtures.js'
import { cluster } from './postgres.js'

test('PR-scoped records', async t => {
  const pg = await cluster()
  const admin = new Pool(pg.admin)
  const pool = new Pool({ ...pg.app, max: 2 })
  const fixture = new Fixtures()
  const api = await makeApi(service(pool, fixture.resolve))
  t.after(async () => {
    try { await api.close(); await pool.end(); await admin.end() }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)

  function calls(pr: number) {
    async function call<T>(path: string, payload?: object, expected = payload ? 201 : 200) {
      const res = await api.inject({
        url: '/v1/repos/' + repo + '/pulls/' + pr + '/' + path,
        method: payload ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token }, payload,
      })
      assert.equal(res.statusCode, expected, path + ' ' + res.body)
      return res.json<T>()
    }
    const post = (path: string, body: object, code?: number) =>
      call<Receipt>(path, { command_id: randomUUID(), ...current, ...body }, code)
    const start = (request_id: string, item_id = 'V1') =>
      post('measurements/start', { ...item, item_id, request_id })
    const path = (start: Receipt) => 'measurements/' + start.measurement_id + '/result'
    async function measure(req: Receipt, which = 'V1', result = 'pass') {
      return post(path(await start(req.request_id!, which)), { result })
    }
    return {
      post, call, start, path, measure,
      sync: () => post('targets/sync', { target_epoch: 0 }),
      status: () => call<Status>('status'),
      accept: (req: Receipt, m: Receipt) => {
        const ref = decision(pr, req.request_id!, m.receipt_id)
        return post('answers', answer(ref, fixture.register(ref)))
      },
    }
  }

  for (const [origin, later, pr] of [['A', 'B', 11], ['B', 'A', 12]] as const) {
    await t.test('A: ' + origin + ' then ' + later + ', only V1 shared', async () => {
      const c = calls(pr)
      await c.sync()
      const first = await c.post('requests', origin === 'B' ? request([one, two]) : request())
      const m = await c.measure(first)
      assert.equal((await c.status()).answers.length, 0)
      await c.accept(first, m)
      const second = await c.post('requests', later === 'B' ? request([one, two]) : request())
      assert.equal((await c.status()).blockers.length, 2)
      await c.accept(second, m)
      const state = await c.status()
      assert.deepEqual(state.answers.map(a => a.measurement_receipt), [m.receipt_id, m.receipt_id])
      assert.ok(state.answers.every(a => a.origin_request === first.request_id))
      const b = origin === 'B' ? first : second
      assert.deepEqual(state.blockers.map(x => x.source), [b.request_id + '/V2'])
      const actual = await admin.query('SELECT count(*) FROM measurements WHERE repo_id=$1 AND pr=$2', [repo, pr])
      assert.equal(actual.rows[0].count, '1')
    })
  }

  await t.test('A/L: only requirements can supply an item condition, missing data keeps it linked', async () => {
    const c = calls(13)
    await admin.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,13)', [repo])
    await admin.query("INSERT INTO issues VALUES ($1,98,'v1'),($1,81,'v2')", [repo])
    await admin.query(`INSERT INTO issue_pr VALUES
      ($1,98,13,'requirement','explicit'),($1,81,13,'reference','explicit')`, [repo])
    fixture.state.snapshot.requirements = { 98: 'v1' }
    try {
      await c.sync()
      const origin = await c.post('requests', request([{ ...one, issue: 98 }]))
      await c.accept(origin, await c.measure(origin))
      await c.post('requests', request([{ ...one, issue: 81 }]), 422)
      await admin.query("UPDATE issues SET condition_version='v3' WHERE issue=81")
      assert.equal((await c.status()).answers.length, 1)
    } finally {
      fixture.state.snapshot.requirements = {}
    }
    await c.call('status', undefined, 503)
    await c.post('requests', request(), 503)
    try {
      fixture.state.snapshot.requirements = { 98: 'v2' }
      assert.equal((await c.post('requests', request(), 409)).error, 'target_changed')
      fixture.state.snapshot.requirements = { 98: 'v1' }
      const held = await c.status()
      assert.equal(held.answers.length, 0)
      assert.equal(held.blockers[0].code, 'target_changed')
    } finally {
      fixture.state.snapshot.requirements = {}
    }
  })

  await t.test('A: an incomplete observation cannot leave a partial sync', async () => {
    const c = calls(14)
    const original = fixture.state.snapshot
    try {
      for (const invalid of [{ merge_base: '' }, { head: { ...original.head, sha: 'bad' } },
                             { criteria: ' ' }, { base: { ...original.base, ref: 'main' } }]) {
        fixture.state.snapshot = { ...original, ...invalid }
        await c.post('targets/sync', { target_epoch: 0 }, 503)
      }
    } finally { fixture.state.snapshot = original }
    assert.equal((await admin.query('SELECT FROM pulls WHERE pr=14')).rowCount, 0)
    assert.equal((await c.sync()).event_seq, 1)
  })

  await t.test('A: observing A -> B -> A via status alone holds the old answer without writing', async () => {
    const c = calls(15)
    await c.sync()
    const origin = await c.post('requests', request())
    const accepted = await c.accept(origin, await c.measure(origin))
    const a = await c.status()
    assert.equal(a.answers.length, 1)
    const head = fixture.state.snapshot.head
    try {
      head.sha = 'e'.repeat(40)
      assert.equal((await c.status()).blockers[0].code, 'target_changed')
    } finally { head.sha = a.head.sha }
    const held = await c.status()
    assert.equal(held.answers.length, 0)
    assert.equal(held.blockers[0].code, 'target_changed')
    assert.deepEqual(await c.call('receipts/' + accepted.receipt_id), accepted)
    assert.equal((await c.post('requests', request(), 409)).event_seq, accepted.event_seq + 1)
  })

  await t.test('A: separate measurement checks from proof of user intent', async () => {
    const c = calls(21), other = calls(22)
    await c.sync()
    await other.sync()
    const origin = await c.post('requests', request([one, two]))
    const success = await c.measure(origin)
    await c.accept(origin, success)
    const foreign = await other.measure(await other.post('requests', request()))
    const v2 = await c.measure(origin, 'V2')
    const failed = await c.measure(origin, 'V1', 'fail')
    const old = await c.measure(await c.post('requests', request([{ ...one, version: '0' }])))
    const dest = await c.post('requests', request())
    const before = await c.status()
    for (const source of [undefined, 'unknown', foreign.receipt_id, v2.receipt_id,
                          failed.receipt_id, old.receipt_id, success.start_receipt]) {
      const intent = decision(21, dest.request_id!, source!)
      const result = await c.post('answers', answer(intent, fixture.register(intent)), 422)
      assert.equal(result.error, 'missing_source')
      assert.deepEqual(await c.status(), before)
    }
    const wanted = decision(21, dest.request_id!, success.receipt_id)
    const wrong = fixture.register({ ...wanted, request_id: origin.request_id! })
    for (const ref of [wrong, 'forged']) {
      const body = { ...answer(wanted, ref), command_id: randomUUID() }
      const refused = await c.post('answers', body, 422)
      assert.equal(refused.error, 'missing_decision')
      assert.deepEqual(await c.post('answers', body, 200), { ...refused, duplicate: true })
      assert.deepEqual(await c.status(), before)
    }
    const accepted = await c.accept(dest, success)
    const after = await c.status()
    assert.equal(after.answers.length, before.answers.length + 1)
    assert.ok(after.blockers.every(b => !b.source.startsWith(dest.request_id!)))
    fixture.decisions.delete(accepted.decision_ref!)
    await c.call('status', undefined, 503)
    await c.call('receipts/' + accepted.receipt_id, undefined, 503)
    await c.post('answers', { ...answer(wanted, accepted.decision_ref!), command_id: accepted.command_id }, 503)
  })

  await t.test('R: retries, competing submissions, original failure and a new execution', async () => {
    const c = calls(31)
    await c.sync()
    const body = { ...request(), command_id: randomUUID() }
    const submit = () => api.inject({ url: '/v1/repos/' + repo + '/pulls/31/requests',
      method: 'POST', headers: { authorization: 'Bearer ' + token }, payload: { ...current, ...body } })
    const both = await Promise.all([submit(), submit()])
    assert.deepEqual(both.map(r => r.statusCode).sort(), [200, 201])
    const [first, dupe] = both.map(r => r.json<Receipt>())
    assert.equal(first.receipt_id, dupe.receipt_id)
    assert.equal(first.event_seq, dupe.event_seq)
    const mismatch = await c.post('requests', { ...body, items: [two] }, 409)
    assert.equal(mismatch.error, 'conflict')
    const failed = await c.measure(first, 'V1', 'fail')
    const passed = await c.measure(first)
    assert.notEqual(passed.measurement_id, failed.measurement_id)
    const path = c.path(failed)
    await c.post(path, { result: 'pass' }, 409)
    const replay = await c.post(path, { command_id: failed.command_id, result: 'fail' }, 200)
    assert.deepEqual(replay, { ...failed, duplicate: true })
    assert.equal((await c.status()).blockers.length, 1)
  })

  await t.test('R: retry of a pre-sync refusal cannot become a new request', async () => {
    const c = calls(33)
    await c.post('targets/sync', { target_epoch: 1 }, 409)
    const body = { ...request(), command_id: randomUUID() }
    const denied = await c.post('requests', body, 409)
    assert.equal(denied.error, 'stale_source')
    assert.deepEqual(await c.call('receipts?command_id=' + body.command_id), denied)
    await c.sync()
    assert.deepEqual(await c.post('requests', body, 200), { ...denied, duplicate: true })
    assert.equal((await c.status()).blockers.length, 0)
    await c.post('requests', request())
  })

  await t.test('R: rollback after the receipt insert and recover a lost COMMIT response', async t => {
    const c = calls(32)
    await c.sync()
    const body = { ...request(), command_id: randomUUID() }
    await admin.query('ALTER TABLE items ADD CONSTRAINT injected CHECK (pr <> 32)')
    try {
      await c.post('requests', body, 503)
      for (const name of ['requests', 'receipts', 'items']) {
        const { rows: [count] } = await admin.query('SELECT count(*) AS n FROM ' + name + ' WHERE pr=32')
        assert.equal(count.n, name === 'receipts' ? '1' : '0')
      }
    } finally {
      await admin.query('ALTER TABLE items DROP CONSTRAINT injected')
    }

    const isolated = new Pool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    const db = await isolated.connect()
    const pid = (await db.query('SELECT pg_backend_pid() AS id')).rows[0].id
    const query = db.query
    let dropped = false
    t.mock.method(db, 'query', async (...args: unknown[]) => {
      const value = await Reflect.apply(query, db, args)
      if (args[0] === 'COMMIT') {
        dropped = true
        throw new Error('lost response')
      }
      return value
    })
    db.release()
    const saved = await service(isolated, fixture.resolve)({ op: 'request', repo_id: repo, pr: 32,
      token, body: { ...current, ...body } })
    assert.ok(dropped)
    assert.equal(saved.status, 200)
    assert.notEqual((await isolated.query('SELECT pg_backend_pid() AS id')).rows[0].id, pid)
    const stored = await c.call<Receipt>('receipts?command_id=' + body.command_id)
    assert.deepEqual(saved.data, { ...stored, duplicate: true })
    assert.equal(stored.event_seq, 2)
    assert.equal((await c.status()).blockers.length, 1)
  })

  await t.test('P: recheck permission and generation after an actual row-lock wait', async t => {
    const c = calls(40)
    await c.sync()
    const blocker = await admin.connect()
    try {
      for (const revoke of ['generation', 'permission']) {
        await blocker.query('BEGIN')
        await blocker.query('SELECT FROM pulls WHERE pr=40 FOR UPDATE')
        const pending = c.post('requests', request(), revoke === 'generation' ? 409 : 403)
        await t.waitFor(async () => {
          const waiters = await blocker.query('SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))')
          assert.ok(waiters.rowCount)
        })
        if (revoke === 'generation') fixture.state.owner.generation++
        else fixture.readable = false
        await blocker.query('COMMIT')
        await pending
        fixture.state.owner.generation = current.generation
        fixture.readable = true
      }
      assert.equal((await blocker.query('SELECT FROM requests WHERE pr=40')).rowCount, 0)
    } finally {
      await blocker.query('ROLLBACK')
      blocker.release()
    }
  })

  await t.test('P: ownership expiring during receipt insertion rolls back only new writes', async t => {
    const c = calls(42)
    const sync = await c.sync()
    const blocker = await admin.connect()
    const now = Date.now()
    const expires = fixture.state.owner.expires
    t.mock.timers.enable({ apis: ['Date'], now })
    try {
      fixture.state.owner.expires = now + 5000
      await blocker.query('BEGIN; LOCK TABLE receipts IN SHARE MODE')
      const denied = c.post('requests', request(), 409)
      await t.waitFor(async () => {
        assert.ok((await blocker.query(`SELECT FROM pg_stat_activity
          WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount)
      })
      t.mock.timers.tick(5000)
      await blocker.query('COMMIT')
      assert.equal((await denied).error, 'stale_owner')
      assert.equal((await admin.query('SELECT FROM requests WHERE pr=42')).rowCount, 0)
      assert.equal((await admin.query('SELECT FROM receipts WHERE pr=42')).rowCount, 1)
      const retry = await c.post('targets/sync', { target_epoch: 0, command_id: sync.command_id }, 200)
      assert.deepEqual(retry, { ...sync, duplicate: true })
    } finally {
      fixture.state.owner.expires = expires
      await blocker.query('ROLLBACK')
      blocker.release()
    }
  })

  await t.test('P: identity, live permissions, restoration and unchanged comments', async () => {
    const c = calls(41)
    const sync = await c.sync()
    const actor = fixture.state.identity
    const original = await c.status()
    fixture.comment = 'edited normally'
    assert.deepEqual(await c.status(), original)
    actor.role = 'viewer'
    await c.post('requests', request(), 403)
    actor.role = 'implementer'
    actor.device = 'pc2'
    await c.post('requests', request(), 409)
    actor.device = 'pc'
    await c.post('requests', { ...request(), generation: 6 }, 409)
    await c.post('requests', { ...request(), restore_id: 'old' }, 409)
    for (const [code, set] of [
      [403, () => { fixture.readable = false }],
      [503, () => { fixture.reachable = false }],
      [401, () => { actor.expires = 0 }],
    ] as const) {
      const expires = actor.expires
      set()
      const view = await c.call('receipts/' + sync.receipt_id, undefined, code)
      const replay = await c.post('targets/sync', { target_epoch: 0, command_id: sync.command_id }, code)
      for (const data of [view, replay]) assert.deepEqual(Object.keys(data as object), ['error'])
      fixture.readable = fixture.reachable = true
      actor.expires = expires
    }
    assert.deepEqual(await c.status(), original)
    fixture.state.snapshot.head.sha = 'e'.repeat(40)
    assert.equal((await c.post('requests', request(), 409)).error, 'target_changed')
    fixture.state.snapshot.head.sha = original.head.sha
    assert.equal((await c.status()).blockers[0].code, 'target_changed')
  })
})
