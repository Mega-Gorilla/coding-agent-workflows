import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool, type PoolClient } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import type { Status } from '../src/contracts/index.js'
import { assignment, type AssignmentInput, type AssignmentSource } from '../src/operations/assignments.js'
import { service } from '../src/operations/service.js'
import { claimToken, current, Fixtures, initial, repo, request, syncToken } from './fixtures.js'
import { cluster, setTime, testClock, testPool } from './postgres.js'

type Command = Exclude<AssignmentInput, { op: 'status' }>
const release = { shared: true, stopped: true, required_wait: false, unshared: false,
  running: false, reviewing: false, posting: false }

// Run explicitly against the same migration bundle as the API.
test('Assignment of a PR and its source branch', async t => {
  const pg = await cluster()
  const admin = new Pool(pg.admin), pool = testPool({ ...pg.app, statement_timeout: 5000 })
  t.after(async () => {
    try { await Promise.all([pool.end(), admin.end()]) }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)
  for (const sql of ['UPDATE assignments SET actor=actor', 'UPDATE assignments SET head_ref=head_ref',
    'DELETE FROM assignments', 'ALTER TABLE assignments ADD COLUMN extra text', 'UPDATE deployment SET hold=true']) {
    await assert.rejects(pool.query(sql), { code: '42501' })
  }

  async function setup(pr: number, branch = 'work' + pr, fork = '3', f = new Fixtures()) {
    const scope = { repo_id: repo, pr }
    f.state.snapshot.head = { repo_id: fork, ref: 'refs/heads/' + branch, sha: pr.toString(16).padStart(40, '0') }
    f.state.snapshot.base.ref = 'refs/heads/base' + pr
    const send = service(pool, f.resolve)
    const sync = await send({ ...scope, token: syncToken, op: 'sync', body: { ...initial, command_id: randomUUID() } })
    assert.equal(sync.status, 201)
    const { access, stillCurrent } = await f.resolve(claimToken, repo, pr)
    const { identity, snapshot, checked_at } = access
    const claimSource: AssignmentSource = { identity, snapshot, checked_at, pr, stillCurrent,
      agent: identity.agent!, clockTrusted: true, open: true, blockers: ['optional_wait'], handoffs: [], release }
    let source = claimSource
    const command = (op: Command['op'], generation: number): Command =>
      ({ ...scope, ...current, generation, op, command_id: randomUUID() })
    const call = async (input: AssignmentInput, change: Partial<AssignmentSource> = {}) => {
      const observed = { ...input.op === 'claim' ? claimSource : source, ...change }
      if (change.agent) observed.identity = { ...observed.identity, agent: change.agent }
      const result = await assignment(pool, input, observed)
      if (input.op === 'claim' && result.status === 201) {
        const token = f.bind(pr, result.generation!, result.receipt_id!)
        const { access, stillCurrent } = await f.resolve(token, repo, pr)
        source = { ...observed, identity: access.identity, stillCurrent }
      }
      return result
    }
    const status = () => call({ ...scope, op: 'status' })
    const handoff = (generation: number) => ({ ...scope, generation, sha: snapshot.head.sha, confirmed: true })
    const saved = async () => (await admin.query(`
      SELECT generation::int, next_seq,
        ARRAY(SELECT operation || ':' || status FROM receipts WHERE repo_id=$1 AND pr=$2 ORDER BY event_seq) events,
        (SELECT jsonb_agg(a ORDER BY generation) FROM assignments a WHERE repo_id=$1 AND pr=$2) leases
      FROM pulls WHERE repo_id=$1 AND pr=$2`, [repo, pr])).rows[0]
    return { scope, send, get source() { return source }, command, call, status, handoff, saved, claim: command('claim', 0) }
  }

  // Move just the synthetic heartbeat. Both instants use the same PostgreSQL timestamp, including microseconds.
  async function age(pr: number, seconds: number, db: Pool | PoolClient = admin) {
    const result = await db.query(`
      WITH beat AS (SELECT clock_timestamp() - $3 * interval '1 second' AS at)
      UPDATE assignments SET last_heartbeat_at=at, lease_expires_at=at+interval '300 seconds'
      FROM beat WHERE repo_id=$1 AND pr=$2 AND released_at IS NULL`, [repo, pr, seconds])
    assert.equal(result.rowCount, 1)
  }

  // Hold the first receipt insert or one PR row until each independent writer is actually blocked.
  async function blocked(writers: (() => ReturnType<typeof assignment>)[], pr?: number | 'issue' | 'assignments',
                         during?: (db: PoolClient) => Promise<void>) {
    const db = await admin.connect()
    const pending: ReturnType<typeof assignment>[] = []
    try {
      await db.query('BEGIN')
      if (pr === 'issue') await db.query('SELECT FROM issues WHERE issue=101 FOR UPDATE')
      else if (pr === 'assignments') await db.query('LOCK TABLE assignments IN ACCESS EXCLUSIVE MODE')
      else if (pr) await db.query('SELECT FROM pulls WHERE repo_id=$1 AND pr=$2 FOR UPDATE', [repo, pr])
      else await db.query('LOCK TABLE receipts IN SHARE MODE')
      for (const write of writers) {
        pending.push(write())
        await t.waitFor(async () => {
          const waiting = await admin.query(`SELECT FROM pg_stat_activity
            WHERE usename='dl_api' AND cardinality(pg_blocking_pids(pid)) > 0`)
          assert.equal(waiting.rowCount, pending.length)
        }, { timeout: 5000 })
      }
      await during?.(db)
      await db.query('COMMIT')
      return Promise.all(pending)
    } catch (error) {
      await db.query('ROLLBACK')
      await Promise.allSettled(pending)
      throw error
    } finally { db.release() }
  }

  await t.test('Same PR serializes claims, independent forks and case-sensitive branches still progress', async () => {
    const a = await setup(1, 'Feature'), fork = await setup(2, 'Feature', '4'), other = await setup(3, 'feature')
    const rival = a.command('claim', 0)
    const [won, lost] = await blocked([() => a.call(a.claim), () => a.call(rival, { agent: 'other' })], 1, async () => {
      assert.equal((await fork.call(fork.claim)).status, 201)
      assert.equal((await other.call(other.claim)).status, 201)
    })
    assert.deepEqual([won.status, lost.status], [201, 409])
    assert.partialDeepStrictEqual(await a.saved(), { generation: 1, next_seq: 4,
      events: ['sync:201', 'claim:201', 'claim:409'], leases: [{ claim_receipt: won.receipt_id, head_ref: 'refs/heads/Feature' }] })
    assert.equal((await a.call(a.command('release', 1))).status, 201)
    assert.partialDeepStrictEqual(await a.call(rival, { agent: 'other' }),
      { status: 200, receipt_id: lost.receipt_id, duplicate: true, error: lost.error })
    assert.partialDeepStrictEqual(await a.saved(), { generation: 2, next_seq: 5, leases: [{ release_reason: 'manual' }] })
    assert.equal((await a.call(a.command('claim', 2))).generation, 3)
  })

  await t.test('One head across PRs, base refs and SHAs, then takeover with evidence from the old PR', async () => {
    const pair = [await setup(4, 'same'), await setup(5, 'same')]
    const results = await blocked(pair.map(p => () => p.call(p.claim)))
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409])
    const [old, next] = results[0].status === 201 ? pair : [pair[1], pair[0]]
    assert.partialDeepStrictEqual(await next.saved(), { generation: 0, next_seq: 3, leases: null, events: ['sync:201', 'claim:409'] })
    await age(old.scope.pr, 300)
    const before = await old.saved()
    const evidence = old.handoff(1)
    for (const handoffs of [[], [next.handoff(1)], [{ ...evidence, confirmed: false }],
      [{ ...evidence, generation: 2 }], [{ ...evidence, sha: next.source.snapshot.head.sha }]]) {
      assert.equal((await next.call(next.command('claim', 0), { handoffs })).status, 409)
    }
    assert.deepEqual(await old.saved(), before)
    assert.equal((await next.call(next.command('claim', 0), { handoffs: [evidence] })).generation, 1)
    assert.partialDeepStrictEqual(await old.saved(), { generation: 2, next_seq: 4, events: ['sync:201', 'claim:201', 'expire:201'],
      leases: [{ release_reason: 'expired', lease_expires_at: before.leases[0].lease_expires_at }] })
    assert.ok(!(await next.saved()).events.includes('expire:201'))
  })

  await t.test('PostgreSQL precision at 90 and 300 seconds, reconnect and one fresh heartbeat', async () => {
    const { rows } = await pool.query(`
      WITH origin AS (SELECT clock_timestamp() AS at)
      SELECT assignment_state(at, at+interval '300 seconds', at+us*interval '1 microsecond') AS state
      FROM origin CROSS JOIN unnest(ARRAY[89999999,90000000,299999999,300000000]) us ORDER BY us`)
    assert.deepEqual(rows.map(r => r.state), ['active', 'unknown', 'unknown', 'expired'])
    const a = await setup(6)
    const initial = await a.call(a.claim)
    assert.equal(initial.status, 201)
    const [lease] = (await a.saved()).leases
    assert.equal(Date.parse(lease.lease_expires_at) - Date.parse(lease.last_heartbeat_at), 300000)
    await age(6, 240)
    const before = await a.saved()
    assert.partialDeepStrictEqual(await a.status(), { state: 'unknown', generation: 1, owner: 'dev', blockers: ['optional_wait'] })
    assert.deepEqual(await a.saved(), before)
    assert.equal((await a.call(a.command('claim', 1), { agent: 'other' })).status, 409)
    assert.equal((await a.call(a.command('reconnect', 1))).generation, 1)
    const beat = a.command('heartbeat', 1)
    for (const field of ['actor', 'session', 'device']) {
      assert.equal((await a.call(a.command('heartbeat', 1), { identity: { ...a.source.identity, [field]: 'other' } })).status, 409)
    }
    assert.equal((await a.call(a.command('reconnect', 1), { agent: 'other' })).status, 409)
    for (const key of Object.keys(release) as (keyof typeof release)[]) {
      assert.equal((await a.call(a.command('release', 1), { release: { ...release, [key]: !release[key] } })).status, 409)
    }
    assert.equal((await a.call(a.command('release', 1), { release: undefined })).status, 409)
    assert.deepEqual((await a.saved()).leases, before.leases)
    const accepted = await a.call(beat)
    assert.equal(accepted.status, 201)
    const after = await a.saved()
    assert.equal(after.generation, 1)
    assert.ok(Date.parse(after.leases[0].lease_expires_at) > Date.parse(before.leases[0].lease_expires_at))
    assert.partialDeepStrictEqual(await a.call(beat), { status: 200, duplicate: true, receipt_id: accepted.receipt_id })
    for (const changed of [{ ...beat, generation: 2 }, { ...beat, op: 'release' as const }, { ...beat, target_epoch: 2 }]) {
      assert.equal((await a.call(changed)).status, 409)
    }
    assert.equal((await a.call(beat, { agent: 'other' })).status, 409)
    assert.deepEqual(await a.saved(), after)
  })

  await t.test('Expiry while waiting, rollback of an unrelated unique violation and a single 7 → 8 → 9', async () => {
    const a = await setup(7)
    await admin.query('UPDATE pulls SET generation=6 WHERE repo_id=$1 AND pr=7', [repo])
    assert.equal((await a.call(a.command('claim', 6))).generation, 7)
    const [late] = await blocked([() => a.call(a.command('heartbeat', 7))], 7, db => age(7, 300, db))
    assert.equal(late.status, 409)
    const expired = await a.saved()
    assert.partialDeepStrictEqual(await a.status(), { state: 'expired', generation: 8, owner: null })
    assert.deepEqual(await a.saved(), expired)
    for (const op of ['reconnect', 'release', 'claim'] as const) {
      assert.equal((await a.call(a.command(op, 7))).status, 409)
    }
    const change = { handoffs: [a.handoff(7)] }
    const claim = a.command('claim', 8)
    const before = await a.saved()
    assert.equal((await a.call({ ...claim, command_id: '@expire:7' }, change)).status, 400)
    await admin.query('CREATE UNIQUE INDEX force_failure ON assignments (actor) WHERE pr=7')
    try {
      assert.equal((await a.call(claim, change)).status, 503)
      assert.deepEqual(await a.saved(), before)
    } finally { await admin.query('DROP INDEX force_failure') }
    const results = await blocked([() => a.call(claim, change), () => a.call(a.command('claim', 8), change)])
    assert.deepEqual(results.map(r => r.status), [201, 409])
    const after = await a.saved()
    assert.partialDeepStrictEqual(after, { generation: 9, next_seq: before.next_seq + 3,
      leases: [{ generation: 7, released_at: expired.leases[0].lease_expires_at, release_reason: 'expired' },
        { generation: 9, released_at: null }] })
    assert.deepEqual(after.events, [...before.events, 'expire:201', 'claim:201', 'claim:409'])
    const { rows } = await pool.query(`
      SELECT command_id,details->'generation' AS generation FROM assignments a
      JOIN receipts r ON (a.repo_id,a.pr,a.release_receipt)=(r.repo_id,r.pr,r.receipt_id)
      WHERE a.repo_id=$1 AND a.pr=7 AND a.generation=7 AND r.operation='expire'`, [repo])
    assert.deepEqual(rows, [{ command_id: '@expire:7', generation: 8 }])
    assert.equal((await a.call(a.command('heartbeat', 7))).status, 409)
    assert.deepEqual((await a.saved()).leases, after.leases)
  })

  await t.test('A heartbeat blocked on its receipt cannot resurrect an expired generation', async () => {
    const a = await setup(11)
    assert.equal((await a.call(a.claim)).status, 201)
    await age(11, 299)
    const before = await a.saved()
    const [late] = await blocked([() => a.call(a.command('heartbeat', 1))], undefined, async () => {
      await t.waitFor(async () => assert.equal((await a.status()).state, 'expired'), { interval: 100, timeout: 3000 })
    })
    assert.equal(late.status, 409)
    assert.partialDeepStrictEqual(await a.saved(), { leases: before.leases, events: [...before.events, 'heartbeat:409'] })
  })

  await t.test('Status cannot declare expiry while the heartbeat commit is outstanding', async t => {
    const a = await setup(14), other = await setup(15)
    assert.equal((await a.call(a.claim)).status, 201)
    const isolated = testPool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    const db = await isolated.connect()
    const query = db.query
    let during, unrelated
    t.mock.method(db, 'query', async (...args: unknown[]) => {
      if (args[0] === 'COMMIT') {
        await admin.query('SELECT pg_sleep(1.1)')
        during = await a.status()
        unrelated = await other.status()
      }
      return Reflect.apply(query, db, args)
    })
    db.release()
    await age(14, 299)
    const beat = await assignment(isolated, a.command('heartbeat', 1), a.source)
    assert.equal(beat.status, 201)
    assert.deepEqual(during, { status: 503, error: 'unavailable' })
    assert.partialDeepStrictEqual(unrelated, { state: 'free' })
    assert.partialDeepStrictEqual(await a.status(), { state: 'active', generation: 1 })
  })

  await t.test('A branch move cannot include another push or a criteria change', async () => {
    for (const pr of [17, 18]) {
      const f = new Fixtures(), a = await setup(pr, 'work' + pr, '3', f)
      assert.equal((await a.call(a.claim)).status, 201)
      const scope = { ...a.scope, token: f.token(pr) }
      const basis = await a.send({ ...scope, op: 'status' })
      assert.equal(basis.status, 200)
      const trail = []
      if (pr === 17) {
        f.state.snapshot.head.sha = 'd'.repeat(40)
        trail.push((await f.resolve(scope.token, repo, pr)).access.snapshot)
      } else f.state.snapshot.criteria = 'changed'
      f.state.snapshot.head.ref += '-moved'
      trail.push((await f.resolve(scope.token, repo, pr)).access.snapshot)
      const body = { ...current, command_id: randomUUID(), ...f.amend(pr, basis.data as Status, [], trail) }
      assert.equal((await a.send({ ...scope, op: 'sync', body })).status, 409)
      assert.deepEqual((await pool.query('SELECT target_epoch FROM targets WHERE pr=$1', [pr])).rows, [{ target_epoch: 1 }])
      assert.equal((await pool.query('SELECT FROM sync_changes WHERE pr=$1', [pr])).rowCount, 0)
      assert.deepEqual((await a.saved()).events.filter((e: string) => e.endsWith(':201')), ['sync:201', 'claim:201'])
    }
  })

  await t.test('A new head does not inherit the assignment or permanently block the previous branch', async () => {
    const f = new Fixtures(), a = await setup(12, 'before', '3', f)
    assert.equal((await a.call(a.claim)).status, 201)
    const token = f.token(12)
    const basis = await a.send({ ...a.scope, token, op: 'status' })
    assert.equal(basis.status, 200)
    const lastSha = 'd'.repeat(40)
    f.state.snapshot.head.sha = lastSha
    const push = { ...current, command_id: randomUUID(), ...f.amend(12, basis.data as Status, []) }
    assert.equal((await a.send({ ...a.scope, token, op: 'sync', body: push })).status, 201)
    const latest = await a.send({ ...a.scope, token, op: 'status' })
    assert.partialDeepStrictEqual(latest, { status: 200, data: {
      target_epoch: 2, head: { sha: lastSha }, owner: f.state.identity.actor } })
    f.state.snapshot.head = { ...f.state.snapshot.head, ref: 'refs/heads/after', sha: 'e'.repeat(40) }
    const moving = await a.send({ ...a.scope, token, op: 'status' })
    assert.partialDeepStrictEqual(moving, { status: 200, data: {
      head: { ref: 'refs/heads/after' }, owner: null, allowed: ['inspect', 'sync'] } })
    const body = { ...current, target_epoch: 2, command_id: randomUUID(), ...f.amend(12, latest.data as Status, []) }
    assert.partialDeepStrictEqual(await a.send({ ...a.scope, token, op: 'sync', body }),
      { status: 201, data: { target_epoch: 3 } })
    const moved = await a.send({ ...a.scope, token, op: 'status' })
    assert.partialDeepStrictEqual(moved, { status: 200, data: { owner: null, allowed: ['inspect'] } })
    const { access, stillCurrent } = await f.resolve(token, repo, 12)
    const state = await a.call({ ...a.scope, op: 'status' }, { snapshot: access.snapshot, stillCurrent })
    assert.deepEqual(state, { status: 409, error: 'target_changed' })
    const prior = await a.saved()
    assert.equal((await a.call({ ...a.command('heartbeat', 1), target_epoch: 3 },
      { snapshot: access.snapshot, stillCurrent })).status, 409)
    assert.equal((await a.send({ ...a.scope, token, op: 'request',
      body: { ...current, ...request(), target_epoch: 3, command_id: randomUUID() } })).status, 409)
    assert.deepEqual((await a.saved()).leases, prior.leases)
    assert.deepEqual((await a.saved()).events.filter((e: string) => e.endsWith(':201')), prior.events)
    assert.equal((await pool.query('SELECT FROM requests WHERE pr=12')).rowCount, 0)
    const b = await setup(16, 'before')
    const proof = { ...a.handoff(1), sha: lastSha }
    assert.equal((await b.call(b.claim, { handoffs: [proof] })).status, 409)
    await age(12, 300)
    const expired = await a.call({ ...a.scope, op: 'status' }, { snapshot: access.snapshot, stillCurrent })
    assert.partialDeepStrictEqual(expired, { state: 'expired', owner: null, generation: 2 })
    for (const sha of [a.source.snapshot.head.sha, access.snapshot.head.sha]) {
      assert.equal((await b.call(b.command('claim', 0), { handoffs: [{ ...proof, sha }] })).status, 409)
    }
    assert.equal((await b.call(b.command('claim', 0), { handoffs: [proof] })).status, 201)
    const { rows } = await pool.query("SELECT target_epoch FROM receipts WHERE repo_id=$1 AND pr=12 AND operation='expire'", [repo])
    assert.deepEqual(rows, [{ target_epoch: 2 }])
    assert.partialDeepStrictEqual(await a.saved(), { generation: 2, leases: [{ release_reason: 'expired' }] })
    assert.partialDeepStrictEqual(await b.status(), { generation: 1, state: 'active' })
  })

  await t.test('Recheck release and handoff evidence after the receipt wait', async () => {
    const a = await setup(13), ready = { ...release }, proof = a.handoff(1)
    assert.equal((await a.call(a.claim)).status, 201)
    for (const op of ['release', 'claim'] as const) {
      if (op === 'claim') await age(13, 300)
      const before = await a.saved()
      const [result] = await blocked([() => op === 'release'
        ? a.call(a.command('release', 1), { release: ready })
        : a.call(a.command('claim', 2), { handoffs: [proof] })], undefined, async () => {
        if (op === 'release') ready.running = true
        else proof.confirmed = false
      })
      assert.equal(result.status, 503)
      assert.deepEqual(await a.saved(), before)
    }
  })

  await t.test('Only the latest sync is usable even when the target epoch did not advance', async () => {
    const f = new Fixtures()
    await admin.query('INSERT INTO repositories VALUES ($1) ON CONFLICT DO NOTHING', [repo])
    await admin.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,8)', [repo])
    await admin.query("INSERT INTO issues VALUES ($1,98,'v1')", [repo])
    await admin.query("INSERT INTO issue_pr VALUES ($1,98,8,'requirement','explicit')", [repo])
    f.state.snapshot.requirements = { 98: 'v1' }
    const a = await setup(8, 'revised', '3', f)
    assert.equal((await a.call(a.claim)).status, 201)
    const token = f.token(8)
    const scope = { ...a.scope, token }
    const basis = await a.send({ ...scope, op: 'status' })
    assert.equal(basis.status, 200)
    f.state.snapshot.requirements = { 98: 'v2' }
    const command_id = randomUUID()
    const body = { ...current, command_id, ...f.amend(8, basis.data as Status, []) }
    assert.partialDeepStrictEqual(await a.send({ ...scope, op: 'sync', body }), { status: 201, data: { target_epoch: 1 } })
    const { access, stillCurrent } = await f.resolve(token, repo, 8)
    const currentSource = { snapshot: access.snapshot, stillCurrent }
    assert.partialDeepStrictEqual(await a.call(a.command('release', 1), currentSource), { status: 201, generation: 2 })
    assert.equal((await a.call({ ...a.command('claim', 2), command_id }, currentSource)).status, 409)
    assert.equal((await a.call(a.command('claim', 2), { stillCurrent })).error, 'target_changed')
    assert.partialDeepStrictEqual(await a.call(a.command('claim', 2), currentSource), { status: 201, generation: 3 })
    assert.deepEqual((await a.saved()).events,
      ['sync:201', 'claim:201', 'sync:201', 'release:201', 'claim:409', 'claim:201'])
  })

  await t.test('No receipt for unreadable inputs or a revocation while the insert waits', async () => {
    const a = await setup(9)
    const { identity } = a.source
    const before = await a.saved()
    const cases: [Partial<AssignmentSource>, number][] = [
      [{ identity: { ...identity, expires: 0 } }, 401], [{ identity: { ...identity, write: false } }, 403],
      [{ identity: { ...identity, restore_id: 'old' } }, 409], [{ clockTrusted: false }, 503],
      [{ stillCurrent: () => false }, 503],
    ]
    for (const [change, status] of cases) {
      const result = await a.call(a.claim, change)
      assert.equal(result.status, status)
      assert.equal(result.receipt_id, undefined)
    }
    assert.equal((await a.call({ ...a.claim, pr: 99 }, { pr: 99 })).status, 503)
    assert.equal((await admin.query('SELECT FROM pulls WHERE pr=99')).rowCount, 0)
    let valid = true
    const [invalidated] = await blocked([() => a.call(a.claim, { stillCurrent: () => valid })],
      undefined, async () => { valid = false })
    assert.equal(invalidated.status, 503)
    try {
      const [held] = await blocked([() => a.call(a.claim)], undefined, async db => {
        await db.query('UPDATE deployment SET hold=true')
      })
      assert.equal(held.status, 503)
      assert.deepEqual(await a.saved(), before)
      await admin.query('UPDATE deployment SET hold=false')
      assert.equal((await a.call(a.command('claim', 0), { open: false })).status, 409)
      assert.equal((await a.call(a.claim)).status, 201)
      const saved = await a.saved()
      await admin.query("UPDATE deployment SET restore_id='next'")
      assert.equal((await a.call(a.claim)).status, 409)
      const restored = { identity: { ...identity, restore_id: 'next' } }
      assert.equal((await a.call({ ...a.command('reconnect', 1), restore_id: 'next' }, restored)).status, 503)
      assert.deepEqual(await a.saved(), saved)
    } finally { await admin.query("UPDATE deployment SET hold=false,restore_id='initial'") }
  })

  await t.test('A lost COMMIT response only permits lookup, including when no receipt exists', async t => {
    const a = await setup(10)
    const isolated = testPool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    for (const committed of [false, true]) {
      const db = await isolated.connect()
      const query = db.query
      t.mock.method(db, 'query', async (...args: unknown[]) => {
        if (args[0] !== 'COMMIT') return Reflect.apply(query, db, args)
        if (committed) {
          await Reflect.apply(query, db, args)
          // Deliver the failure after the original commit deadline, without sleeping.
          const now = process.hrtime.bigint
          t.mock.method(process.hrtime, 'bigint', () => now() + 301_000_000_000n)
        }
        throw new Error('lost response')
      })
      db.release()
      const result = await assignment(isolated, a.claim, a.source)
      const state = await a.saved()
      if (committed) {
        assert.partialDeepStrictEqual(result, { status: 200, duplicate: true, receipt_id: state.leases[0].claim_receipt })
        assert.deepEqual(state.events, ['sync:201', 'claim:201'])
      } else {
        assert.equal(result.status, 503)
        assert.deepEqual(state.events, ['sync:201'])
      }
    }
  })
  await t.test('C: a rollback during a table or shared issue wait cancels the entire attempt', async t => {
    const clock = await testClock(pg.app)
    const base = (await clock.sample(await clock.start())) + 1_000_000n
    const at = (seconds: number) => setTime(pg.app, base + BigInt(seconds) * 1_000_000n)
    at(0)
    const a = await setup(19)
    assert.equal((await a.call(a.claim)).status, 201)
    at(5)
    const f = new Fixtures()
    await admin.query('INSERT INTO pulls (repo_id, pr) VALUES ($1,20)', [repo])
    await admin.query("INSERT INTO issues VALUES ($1,101,'v1')", [repo])
    await admin.query("INSERT INTO issue_pr VALUES ($1,101,20,'requirement','explicit')", [repo])
    f.state.snapshot.requirements = { 101: 'v1' }
    const b = await setup(20, 'clock', '3', f)
    assert.equal((await b.call(b.claim)).status, 201)
    const before = await b.saved()
    const missing = randomUUID()
    for (const [lock, run, status] of [
      ['assignments', () => b.send({ ...b.scope, op: 'receipt', command: missing, token: f.token(20) }), 404],
      [20, () => b.call({ ...b.claim, generation: 1 }), 409],
    ] as const) {
      assert.equal((await run()).status, status)
      const [held] = await blocked([run], lock, async () => clock.hold())
      assert.equal(held.status, 503)
      assert.ok(await clock.resume())
      assert.equal((await run()).status, status)
    }
    at(298)
    const [late] = await blocked([() => b.call(b.command('heartbeat', 1))], undefined, async () => {
      at(300)
      assert.equal((await a.status()).state, 'expired')
      at(299)
    })
    assert.equal(late.status, 503)
    at(301)
    for (const input of [b.claim, b.command('release', 1), b.command('reconnect', 1)])
      assert.equal((await b.call(input)).status, 503)
    assert.equal(await clock.resume(), true)
    assert.equal((await b.call(b.claim)).status, 200)
    const [waiting] = await blocked([() => b.call(b.command('release', 1))], 'issue', async () => {
      clock.hold()
      assert.equal(await clock.resume(), false)
    })
    assert.equal(waiting.status, 503)
    assert.equal(await clock.resume(), true)

    // The release proof is withdrawn while the final sample is in flight.
    const proof = { ...release }
    const sample = clock.sample
    let calls = 0
    t.mock.method(clock, 'sample', async (epoch: string) => {
      const value = await sample(epoch)
      if (++calls === 3) proof.stopped = false
      return value
    })
    assert.equal((await b.call(b.command('release', 1), { release: proof })).status, 503)
    assert.equal(proof.stopped, false)
    calls = 0
    const current = () => {
      if (calls === 3) clock.hold()
      return true
    }
    assert.equal((await b.call(b.command('heartbeat', 1), { stillCurrent: current })).status, 503)
    assert.ok(await clock.resume())
    assert.deepEqual(await b.saved(), before)
    assert.equal((await b.call(b.command('heartbeat', 1))).status, 201)
  })
})
