import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import type { Input, Receipt, Status } from '../src/contracts/index.js'
import { assignment } from '../src/operations/assignments.js'
import { reader } from '../src/operations/browse.js'
import { service } from '../src/operations/service.js'
import { age, claimToken, current, Fixtures, initial, item, one, repo, request, syncToken, token } from './fixtures.js'
import { assignment as planRequest, examplePlan } from './plan-fixtures.js'
import { cluster, testPool } from './postgres.js'

test('Business operations use the current PostgreSQL assignment', async t => {
  const pg = await cluster()
  const pool = testPool({ ...pg.app, statement_timeout: 10_000 }), admin = new Pool({ ...pg.admin, max: 1 })
  t.after(async () => {
    try { await Promise.all([pool.end(), admin.end()]) }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)

  function setup(pr: number) {
    const f = new Fixtures(), scope = { repo_id: repo, pr }
    const call = (input: Pick<Input, 'op' | 'body' | 'id' | 'command'>, who = f.token(pr), db = pool) =>
      service(db, f.resolve)({ ...scope, ...input, token: who })
    const sync = () => call({ op: 'sync', body: { ...initial, command_id: uuid() } }, syncToken)
    const submit = () => call({ op: 'request', body: { ...current, ...request(), command_id: uuid() } })
    async function status() {
      const result = await call({ op: 'status' })
      assert.equal(result.status, 200)
      return result.data as Status
    }
    async function start() {
      assert.equal((await sync()).status, 201)
      return f.claim(pool, pr)
    }
    async function lease(op: 'claim' | 'release' | 'heartbeat', db = pool, command_id = uuid()) {
      const claim = op === 'claim'
      const { access, stillCurrent } = await f.resolve(claim ? claimToken : f.token(pr), repo, pr)
      const { identity, snapshot, checked_at, decisions } = access
      return assignment(db, { ...scope, ...current, generation: claim ? 0 : 1, op, command_id },
        { pr, identity, snapshot, checked_at, decisions, stillCurrent, agent: identity.agent!, clockTrusted: true,
          open: true, blockers: [], handoffs: [], release: { shared: true, stopped: true, required_wait: false,
            unshared: false, running: false, reviewing: false, posting: false } })
    }
    return { f, scope, call, sync, start, submit, status, lease }
  }

  await t.test('B1: concurrent initial sync creates one target, only an explicit claim authorizes updates', async () => {
    const { call, status, sync, submit, lease, f } = setup(1)
    assert.equal((await call({ op: 'status' })).status, 404)
    const both = await Promise.all([sync(), sync()])
    assert.deepEqual(both.map(r => r.status).sort(), [201, 409])
    const first = both.find(r => r.status === 201)!.data as Receipt
    assert.partialDeepStrictEqual(await status(), { owner: null, generation: 0, target_epoch: 1, allowed: ['inspect'] })
    assert.deepEqual(await submit(), { status: 409, data: { error: 'stale_owner' } })
    assert.equal((await pool.query('SELECT FROM targets WHERE pr=1')).rowCount, 1)
    assert.equal((await pool.query('SELECT FROM receipts WHERE pr=1')).rowCount, 1)
    const claims = await Promise.all([lease('claim'), lease('claim')])
    assert.deepEqual(claims.map(r => r.status).sort(), [201, 409])
    f.bind(1, 1, claims.find(r => r.status === 201)!.receipt_id!)
    assert.equal((await submit()).status, 201)
    const replay = await call({ op: 'sync', body: { ...initial, command_id: first.command_id } }, syncToken)
    assert.deepEqual(replay, { status: 200, data: { ...first, duplicate: true } })
    assert.equal((await pool.query('SELECT FROM assignments WHERE pr=1')).rowCount, 1)

    const invalid = setup(7)
    invalid.f.state.snapshot.head.ref = 'refs/tags/v1'
    assert.equal((await invalid.sync()).status, 503)

    const drift = setup(6)
    assert.equal((await drift.sync()).status, 201)
    const basis = await drift.status()
    drift.f.state.snapshot.head.sha = 'd'.repeat(40)
    const body = { ...current, command_id: uuid(), ...drift.f.amend(6, basis, []) }
    assert.equal((await drift.call({ op: 'sync', body })).status, 409)
    assert.partialDeepStrictEqual(await drift.lease('claim'), { status: 409, error: 'target_changed' })
    const observed = await drift.status()
    assert.notEqual(observed.observed_revision, basis.basis_revision)
    assert.partialDeepStrictEqual(observed, { owner: null, basis_receipt: basis.basis_receipt,
      basis_revision: basis.basis_revision,
      generation: 0, target_epoch: 1, blockers: [{ code: 'target_changed' }] })
  })

  for (const first of ['release', 'request']) {
    await t.test('B3: mandatory request versus release, first lock held by ' + first, async () => {
      const pr = first === 'request' ? 2 : 3
      const { start, submit, lease, status } = setup(pr)
      await start()
      // Hold the first insert after the PR lock. The other transaction must
      // observe the winner, even when the adapter reports no pending work.
      const release = () => lease('release')
      const writers = first === 'request' ? [submit, release] : [release, submit]
      const pending: Promise<{ status: number }>[] = []
      await pg.withAdmin(async db => {
        await db.query('BEGIN; LOCK TABLE receipts IN SHARE MODE')
        try {
          for (const write of writers) {
            pending.push(write())
            await t.waitFor(async () => {
              const wait = await admin.query(`SELECT FROM pg_stat_activity
                WHERE usename='dl_api' AND cardinality(pg_blocking_pids(pid))>0`)
              assert.equal(wait.rowCount, pending.length)
            }, { timeout: 5000 })
          }
        } finally { await db.query('ROLLBACK') }
      })
      assert.deepEqual((await Promise.all(pending)).map(r => r.status), [201, 409])
      const state = await status()
      assert.deepEqual([state.owner, state.generation, state.requests.length],
        first === 'request' ? ['dev', 1, 1] : [null, 2, 0])
      const events = await pool.query('SELECT operation FROM receipts WHERE pr=$1 AND status=201 ORDER BY event_seq', [pr])
      assert.deepEqual(events.rows.map(r => r.operation), ['sync', 'claim', first])
    })
  }

  await t.test('B3: replacing a plan cannot confirm that its reviewer finished', async () => {
    const { start, f, status, call, lease } = setup(8)
    await start()
    const basis = (await status()).basis_receipt
    async function register(body: object) {
      const result = await call({ op: 'plan', body: { command_id: uuid(), ...body } as Input['body'] })
      assert.equal(result.status, 201)
      return (result.data as Receipt).receipt_id
    }
    const plan = await register(examplePlan(f, 8, basis))
    const round = await register(planRequest(f, 8, plan))
    await register(examplePlan(f, 8, basis, plan, round))
    assert.equal((await lease('release')).error, 'conflict')
  })

  await t.test('B4: ordinary reads recheck the lease across heartbeat commit, handoff and expiry', async t => {
    const { f, call, lease, start, status } = setup(4)
    const original = await start()
    assert.partialDeepStrictEqual(await status(), { generation: 1, owner: 'dev' })
    await age(admin, 4, 90)
    assert.partialDeepStrictEqual(await status(), { generation: 1, owner: 'dev' })
    const isolated = testPool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    const db = await isolated.connect(), query = db.query
    let before: (() => Promise<void>) | undefined, after: (() => Promise<void>) | undefined
    t.mock.method(db, 'query', async (...args: unknown[]) => {
      if (args[0] !== 'COMMIT') return Reflect.apply(query, db, args)
      await before?.()
      const result = await Reflect.apply(query, db, args)
      const run = after
      after = undefined
      await run?.()
      return result
    })
    db.release()
    let during, renewed
    before = async () => { during = await call({ op: 'status' }) }
    assert.equal((await lease('heartbeat', isolated)).status, 201)
    before = undefined
    assert.deepEqual(during, { status: 503, data: { error: 'unavailable' } })
    await age(admin, 4, 90)
    after = async () => { renewed = await lease('heartbeat') }
    assert.equal((await call({ op: 'status' }, original.token, isolated)).status, 503)
    assert.partialDeepStrictEqual(renewed, { status: 201 })
    assert.equal((await status()).owner, 'dev')

    const body = { ...current, ...request([{ ...one, required: false }]), command_id: uuid() }
    assert.equal((await call({ op: 'request', body })).status, 201)
    const options = f.readOptions(pg.root), view = await options.resolve(token, repo)
    view.excerpt = () => {
      after = async () => {
        assert.equal((await lease('release')).status, 201)
        await f.claim(pool, 4, 2)
      }
      return undefined
    }
    const browse = reader(isolated, f.resolve, { ...options, resolve: async () => view })
    const input = { op: 'history', token, repo_id: repo, query: { pr: 4 } } as const
    await assert.rejects(browse(input), { code: 'unavailable' })
    assert.equal((await status()).generation, 3)
    await age(admin, 4, 300)
    assert.partialDeepStrictEqual(await status(), { generation: 4, owner: null, allowed: ['inspect'] })
    assert.deepEqual(await call({ op: 'request', body: { ...body, command_id: uuid(), generation: 3 } }),
      { status: 409, data: { error: 'stale_owner' } })
    const page = await reader(pool, f.resolve, options)(input)
    assert.ok('items' in page)
    assert.equal(page.total, 1)
  })

  await t.test('B6: heartbeat preserves proposals, handoff invalidates them and leaves old receipts readable', async () => {
    const { start, status, lease, scope, f, call } = setup(5)
    const old = await start()
    const body = { ...current, ...request([{ ...one, required: false }]), command_id: uuid() }
    const result = await call({ op: 'request', body })
    assert.equal(result.status, 201)
    const accepted = result.data as Receipt
    async function proposal() {
      const state = await status()
      const { request_id, expected_seq, items: [{ item_epoch }] } = state.requests[0]
      const edit = { ...item, request_id, expected_seq, item_epoch, definition: one.definition,
        version: one.version, conditions: 'next-' + item_epoch, proposal_ref: uuid() }
      const decision_ref = f.register({ ...scope, target_epoch: 1, ...edit, action: 'revise' })
      return { ...current, command_id: uuid(), ...f.amend(5, state, [{ ...edit, decision_ref }]) }
    }
    const edit = await proposal(), id = uuid()
    const beat = await lease('heartbeat', pool, id)
    assert.equal(beat.status, 201)
    assert.equal((await call({ op: 'receipt', id: beat.receipt_id })).status, 404)
    assert.equal((await call({ op: 'request', body: { ...body, command_id: id } })).status, 409)
    assert.equal((await status()).accepted_seq, accepted.event_seq)
    assert.partialDeepStrictEqual(await call({ op: 'sync', body: edit }),
      { status: 201, data: { event_seq: accepted.event_seq + 2 } })
    const waiting = await proposal()
    assert.equal((await lease('release')).status, 201)
    await f.claim(pool, 5, 2)
    assert.equal((await call({ op: 'sync', body: { ...waiting, generation: 3 } })).status, 409)
    assert.equal((await call({ op: 'sync', body: { ...await proposal(), generation: 3 } })).status, 201)
    const replay = { op: 'request', body } as const
    assert.deepEqual(await call(replay, old.token), { status: 200, data: { ...accepted, duplicate: true } })
    const wrong = uuid()
    f.launchers.set(wrong, { ...(await f.resolve(old.token, repo, 5)).access.identity, agent: 'other' })
    assert.deepEqual(await call(replay, wrong), { status: 409, data: { error: 'conflict' } })
  })
})
