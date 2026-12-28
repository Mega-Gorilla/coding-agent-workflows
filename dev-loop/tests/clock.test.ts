import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Client } from 'pg'
import { openClock } from '../src/adapters/clock.js'
import { migrate } from '../src/adapters/migrations.js'
import { service } from '../src/operations/service.js'
import { current, Fixtures, initial, repo, request, syncToken } from './fixtures.js'
import { closeClock, cluster, setTime, testClock, testPool } from './postgres.js'

const origin = 2_000_000_000_123_456n
const unavailable = { status: 503, code: 'unavailable' }

test('Shared PostgreSQL assignment clock', async t => {
  const pg = await cluster()
  const pool = testPool({ ...pg.app, max: 1 })
  t.after(async () => {
    try { if (!pool.ended) await pool.end() }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)

  await t.test('B: recovery requires trust, the known high water mark and a new attempt', async t => {
    let trusted = false, at = origin
    const options = { trusted: () => trusted, now: () => at }
    const clock = await openClock(pg.app, options)
    t.after(() => clock.close())
    const changes: (string | undefined)[] = []
    const unsubscribe = clock.onChange(epoch => changes.push(epoch))
    assert.deepEqual(changes, [undefined])
    await assert.rejects(testClock(pg.app), unavailable)
    await closeClock(pg.app) // The failed opening must not remain registered.
    await assert.rejects(clock.start(), unavailable)
    trusted = true
    await assert.rejects(clock.start(), unavailable)
    // A failed deadline query cannot establish that no leases are open.
    await pg.withAdmin(async db => {
      await db.query('REVOKE SELECT ON assignments FROM dl_api')
      try { assert.equal(await clock.resume(), false) }
      finally { await db.query('GRANT SELECT ON assignments TO dl_api') }
    })
    assert.equal(await clock.resume(), true)
    const first = await clock.start()
    assert.equal(changes.at(-1), first)
    at += 1n
    assert.deepEqual(await Promise.all([clock.sample(first), clock.sample(first)]), [at, at])
    trusted = false
    await assert.rejects(clock.sample(first), unavailable)
    assert.equal(changes.at(-1), undefined)
    assert.equal(await clock.resume(), false)
    trusted = true
    at -= 1n
    assert.equal(await clock.resume(), false)
    at += 1n
    await assert.rejects(clock.start(), unavailable)
    const pending = clock.resume()
    clock.hold()
    assert.equal(await pending, false)
    assert.equal(await clock.resume(), true)
    const second = await clock.start()
    assert.notEqual(second, first)
    assert.equal(changes.at(-1), second)
    await assert.rejects(clock.sample(first), unavailable)
    assert.equal(await clock.sample(second), at)
    unsubscribe()
    const joined: (string | undefined)[] = []
    clock.onChange(epoch => joined.push(epoch))
    assert.deepEqual(joined, [second])
    clock.hold()
    assert.deepEqual(joined, [second, undefined])
    assert.equal(changes.at(-1), second)
  })

  await t.test('D: losing the session requires draining old writers and passing the latest deadline', async t => {
    setTime(pg.app, origin)
    const prior = await testClock(pg.app)
    const f = new Fixtures(), send = service(pool, f.resolve)
    const status = (pr: number) => send({ op: 'status', repo_id: repo, pr, token: f.token(pr) })
    for (const pr of [1, 2]) {
      const sync = await send({ op: 'sync', repo_id: repo, pr, token: syncToken,
        body: { ...initial, command_id: randomUUID() } })
      assert.equal(sync.status, 201)
      await f.claim(pool, pr)
    }
    prior.hold()
    assert.equal(await prior.resume(), true) // With a known bound, live leases survive.
    assert.partialDeepStrictEqual(await status(1), { status: 200, data: { generation: 1, owner: 'dev' } })
    const epoch = await prior.start()
    const clock = await pg.withAdmin(async db => {
      // An already authorized extension is still invisible to the replacement session.
      await db.query('BEGIN; SELECT pg_advisory_xact_lock_shared(984203)')
      try {
        const changed = await db.query(`
          UPDATE assignments SET last_heartbeat_at=last_heartbeat_at+interval '5 seconds',
            lease_expires_at=lease_expires_at+interval '5 seconds' WHERE pr=2 AND released_at IS NULL`)
        assert.equal(changed.rowCount, 1)
        const killed = await db.query(`
          SELECT pg_terminate_backend(pid, 5000) AS killed FROM pg_stat_activity
          WHERE application_name='dev-loop-clock'`)
        assert.deepEqual(killed.rows, [{ killed: true }])
        await t.waitFor(() => assert.equal(prior.current(epoch), false), { timeout: 5000 })
        assert.equal(await prior.resume(), false)
        await closeClock(pg.app)
        setTime(pg.app, origin + 300_000_001n)
        const next = await testClock(pg.app)
        await assert.rejects(next.start(), unavailable)
        assert.equal(await next.resume(), false)
        await db.query('COMMIT')
        return next
      } catch (error) {
        await db.query('ROLLBACK')
        throw error
      }
    })
    assert.equal(await clock.resume(), false)
    const deadline = origin + 305_000_000n
    setTime(pg.app, deadline)
    assert.equal(await clock.resume(), false)
    assert.equal((await status(1)).status, 503)
    setTime(pg.app, deadline + 1n)
    assert.equal(await clock.resume(), true)
    setTime(pg.app, origin + 299_000_000n)
    assert.equal((await status(2)).status, 503)
    setTime(pg.app, deadline)
    assert.equal(await clock.resume(), false)
    setTime(pg.app, deadline + 1n)
    assert.equal(await clock.resume(), true)
    await assert.rejects(clock.sample(epoch), unavailable)
    for (const pr of [1, 2]) {
      assert.partialDeepStrictEqual(await status(pr), { status: 200, data: { generation: 2, owner: null } })
      const result = await send({ op: 'request', repo_id: repo, pr, token: f.token(pr),
        body: { ...current, ...request(), command_id: randomUUID() } })
      assert.deepEqual(result, { status: 409, data: { error: 'stale_owner' } })
    }
  })

  await t.test('a clock close failure still stops PostgreSQL', async t => {
    await pool.end()
    const clock = await testClock(pg.app)
    const close = clock.close
    const failure = new Error('clock close failed')
    t.mock.method(clock, 'close', async () => { await close(); throw failure })
    await assert.rejects(pg.stop(), (error: unknown) => error === failure)
    const probe = new Client(pg.app)
    t.after(() => probe.end())
    await assert.rejects(probe.connect(), { code: 'ECONNREFUSED' })
  })
})
