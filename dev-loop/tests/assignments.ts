import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { Pool, type PoolClient } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import type { Receipt, Status } from '../src/contracts/index.js'
import { assignment, type AssignmentInput, type AssignmentSource } from '../src/operations/assignments.js'
import { Fault } from '../src/operations/common.js'
import { unfinished } from '../src/operations/interruptions.js'
import { recoverExpiredGit, resync, service, syncConditions } from '../src/operations/service.js'
import { age as ageLease, claimToken, current, Fixtures, initial, item, one, repo, request, syncToken, transfer } from './fixtures.js'
import { cluster, setTime, testClock, testPool } from './postgres.js'
import { blockWriters } from './block-writers.js'
import { conditions, proposal, recovery } from './resync.js'
import { startHeartbeat } from '../src/cli/heartbeat.js'
import { implementationSession } from '../src/cli/session-heartbeat.js'
import { heartbeatSession, manualClock } from './heartbeat.js'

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
    const call = async (input: AssignmentInput, change: Partial<AssignmentSource> = {}, connection = pool) => {
      const observed = { ...input.op === 'claim' ? claimSource : source, ...change }
      if (change.agent) observed.identity = { ...observed.identity, agent: change.agent }
      const result = await assignment(connection, input, observed)
      if (input.op === 'claim' && result.status === 201) {
        const token = f.bind(pr, result.generation!, result.receipt_id!)
        const { access, stillCurrent } = await f.resolve(token, repo, pr)
        source = { ...observed, identity: access.identity, stillCurrent }
      }
      return result
    }
    const status = () => call({ ...scope, op: 'status' })
    async function basis() {
      const result = await send({ ...scope, token: f.token(pr), op: 'status' })
      assert.ok(result.status === 200 && 'basis_revision' in result.data)
      return result.data
    }
    async function measure(issue?: number) {
      const owner = { ...scope, token: f.token(pr) }
      const registration = request(issue ? [{ ...one, issue }] : undefined)
      const req = await send({ ...owner, op: 'request', body: { ...current, ...registration, command_id: randomUUID() } })
      assert.ok(req.status === 201 && 'request_id' in req.data && req.data.request_id)
      const target = { ...item, request_id: req.data.request_id, target_epoch: current.target_epoch }
      const start = await send({ ...owner, op: 'start', body: { ...current, ...target, command_id: randomUUID() } })
      assert.ok(start.status === 201 && 'measurement_id' in start.data && start.data.measurement_id)
      const evidence = { ...target, kind: 'measurement' as const, start_receipt: start.data.receipt_id,
        measurement_id: start.data.measurement_id, mode: 'ended' as const, execution_id: randomUUID(), evidence_ref: randomUUID() }
      const finish = () => send({ ...owner, op: 'result', id: evidence.measurement_id,
        body: { ...current, result: 'pass', command_id: randomUUID() } })
      return { evidence, finish }
    }
    const saved = async () => {
      const { rows: [state] } = await admin.query(`
        SELECT generation::int, next_seq,
          ARRAY(SELECT event_seq FROM receipts WHERE repo_id=$1 AND pr=$2 ORDER BY event_seq) seq,
          ARRAY(SELECT operation || ':' || status FROM receipts WHERE repo_id=$1 AND pr=$2 ORDER BY event_seq) events,
          ARRAY(SELECT target_epoch FROM targets WHERE repo_id=$1 AND pr=$2 ORDER BY target_epoch) epochs,
          ARRAY(SELECT receipt_id FROM sync_changes WHERE repo_id=$1 AND pr=$2 ORDER BY receipt_id) changes,
          (SELECT jsonb_agg(a ORDER BY generation) FROM assignments a WHERE repo_id=$1 AND pr=$2) leases
        FROM pulls WHERE repo_id=$1 AND pr=$2`, [repo, pr])
      assert.deepEqual(state.seq, Array.from({ length: state.next_seq - 1 }, (_, i) => i + 1))
      return state
    }
    const start = { identity, snapshot, sync: sync.data as Receipt }
    return { scope, send, start, get source() { return source }, command, call, status, basis,
      saved, measure, claim: command('claim', 0) }
  }

  const age = (pr: number, seconds: number, db: Pool | PoolClient = admin) => ageLease(db, pr, seconds)

  // Isolate an old holder in this shared test DB. Keep the original proof
  // from the fixture, independent of the rows the operation will compare.
  async function restored(old: Awaited<ReturnType<typeof setup>>) {
    const { generation, claim_receipt } = old.source.identity.claim!
    const { repo_id: head_repo_id, ref: head_ref } = old.source.snapshot.head
    const previous_restore_id = 'prior'
    const result = await admin.query(`
      UPDATE assignments SET restore_id=$3 WHERE repo_id=$1 AND pr=$2 AND released_at IS NULL`,
      [repo, old.scope.pr, previous_restore_id])
    assert.equal(result.rowCount, 1)
    await age(old.scope.pr, 300)
    return ({ repo_id, pr, target_epoch, restore_id }: Command) => ({
      ...old.scope, generation, sha: old.source.snapshot.head.sha, confirmed: true,
      restored: { repo_id, pr, target_epoch, restore_id,
        previous_restore_id, claim_receipt, head_repo_id, head_ref },
    })
  }

  const blocked = blockWriters(t, admin)

  function withRefusal(before: { next_seq: number, seq: number[], events: string[] }) {
    return { ...before, next_seq: before.next_seq + 1, seq: [...before.seq, before.next_seq],
      events: [...before.events, 'sync:409'] }
  }

  async function pushed(pr: number, mode: 'free' | 'expired' | 'interrupted', branch?: string, f = new Fixtures()) {
    const a = await setup(pr, branch, '3', f)
    if (mode !== 'free') assert.equal((await a.call(a.claim)).status, 201)
    const interrupts = mode === 'interrupted' ? [(await a.measure()).evidence, (await a.measure()).evidence] : []
    if (mode !== 'free') await age(pr, 300)
    const basis = await a.basis()
    const { generation } = basis
    f.state.snapshot.head.sha = 'f'.repeat(40)
    const input = mode === 'free' ? proposal(f, pr, basis)
      : recovery(f, pr, basis, { ...await transfer(admin, pr), interrupts })
    const submit = mode === 'free' ? resync : recoverExpiredGit
    const send = submit(pool, f.resolve)
    const claim = async () => {
      const { access, stillCurrent } = await f.resolve(claimToken, repo, pr)
      return a.call({ ...a.command('claim', generation), target_epoch: 2 }, { snapshot: access.snapshot, stillCurrent })
    }
    return { f, input, submit, saved: a.saved, claim, sync: () => send(input),
      rival: () => send({ ...input, body: { ...input.body, command_id: randomUUID() } }) }
  }

  await t.test('S4: serialize resyncs and claims while preserving the head lease across PRs', async () => {
    const a = await pushed(31, 'free', 'parallel')
    const [won, lost] = await blocked([a.sync, a.rival], 31)
    assert.ok(won.status === 201 && 'receipt_id' in won.data)
    assert.partialDeepStrictEqual(lost, { status: 409, data: { outcome: 'rejected', error: 'stale_source' } })
    const [claimed, stale] = await blocked<{ status: number }>([a.claim, a.rival], 31)
    assert.equal(claimed.status, 201)
    assert.deepEqual(stale, { status: 409, data: { error: 'stale_owner' } })
    const held = await a.saved()
    assert.deepEqual(held.events, ['sync:201', 'sync:201', 'sync:409', 'claim:201'])
    assert.deepEqual(held.changes, [won.data.receipt_id])

    const b = await pushed(32, 'free', 'parallel')
    const [first, replay] = await blocked([b.sync, b.sync], 32)
    assert.ok(first.status === 201 && 'receipt_id' in first.data)
    assert.deepEqual(replay, { status: 200, data: { ...first.data, duplicate: true } })
    assert.partialDeepStrictEqual(await b.claim(), { status: 409, error: 'conflict' })
    const state = await b.saved()
    assert.deepEqual(state.events, ['sync:201', 'sync:201', 'claim:409'])
    assert.deepEqual(state.changes, [first.data.receipt_id])
    assert.deepEqual(state.epochs, [1, 2])
    assert.deepEqual(await a.saved(), held)
  })

  for (const [pr, recoverFirst] of [[35, true], [37, false]] as const) await t.test(
    'C4: a shared head when ' + (recoverFirst ? 'recovery' : 'the other claim') + ' wins the lock', async () => {
    const branch = 'recovery' + pr
    const a = await pushed(pr, 'expired', branch), b = await setup(pr + 1, branch)
    const handoffs = [await transfer(admin, pr, pr + 1)]
    const take = () => b.call(b.claim, { handoffs })
    const results = await blocked<{ status: number }>(recoverFirst ? [a.sync, take] : [take, a.sync], pr)
    assert.deepEqual(results.map(r => r.status), [201, 409])
    const state = await a.saved()
    assert.equal(state.generation, a.input.body.generation)
    assert.equal(state.leases[0].released_at, handoffs[0].binding.lease_expires_at)
    if (!recoverFirst) {
      // The expired and free states display the same generation. No fallback to ordinary resync.
      assert.deepEqual(results[1], { status: 409, data: { error: 'stale_owner' } })
      assert.deepEqual(state.events, ['sync:201', 'claim:201', 'expire:201'])
      assert.deepEqual(state.epochs, [1])
      assert.deepEqual(state.changes, [])
      assert.partialDeepStrictEqual(await b.saved(), { generation: 1, events: ['sync:201', 'claim:201'] })
      return
    }
    assert.deepEqual(state.events, ['sync:201', 'claim:201', 'expire:201', 'sync:201'])
    assert.deepEqual(state.epochs, [1, 2])
    assert.partialDeepStrictEqual(await b.saved(), { generation: 0, events: ['sync:201', 'claim:409'] })
    const claims = await blocked([a.claim, () => b.call(b.command('claim', 0))])
    assert.deepEqual(claims.map(r => r.status).sort(), [201, 409])
    const leases = [...(await a.saved()).leases, ...((await b.saved()).leases ?? [])]
    assert.deepEqual(leases.filter(l => !l.released_at).map(l => l.claim_receipt),
      claims.filter(c => c.status === 201).map(c => c.receipt_id))
  })

  await t.test('D4: another PR takes the head before expiry sync, only a fresh free sync can proceed', async () => {
    const pr = 46, f = new Fixtures(), a = await setup(pr, 'competing', '3', f), b = await setup(47, 'competing')
    assert.equal((await a.call(a.claim)).status, 201)
    await age(pr, 300)
    const basis = await a.basis(), handoffs = [await transfer(admin, pr, b.scope.pr)]
    f.state.snapshot.criteria = 'changed'
    const input = conditions(f, pr, basis, await transfer(admin, pr))
    const recover = syncConditions(pool, f.resolve, 'expired_conditions')
    const [won, lost] = await blocked<{ status: number }>([
      () => b.call(b.claim, { handoffs }), () => recover(input),
    ], pr)
    assert.equal(won.status, 201)
    assert.deepEqual(lost, { status: 409, data: { error: 'stale_owner' } })
    assert.partialDeepStrictEqual(await a.saved(), { generation: 2, epochs: [1], changes: [],
      events: ['sync:201', 'claim:201', 'expire:201'] })
    const held = await b.saved()
    const fresh = conditions(f, pr, await a.basis())
    const synced = await syncConditions(pool, f.resolve, 'free_conditions')(fresh)
    assert.ok(synced.status === 201 && 'receipt_id' in synced.data)
    const { access, stillCurrent } = await f.resolve(claimToken, repo, pr)
    const claim = { ...a.command('claim', 2), target_epoch: 2 }
    assert.partialDeepStrictEqual(await a.call(claim, { snapshot: access.snapshot, stillCurrent,
      basis_receipt: synced.data.receipt_id }), { status: 409, error: 'conflict' })
    assert.deepEqual(await b.saved(), held)
  })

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

  await t.test('T3/T4: one head across PRs, distinct SHAs, exact evidence and replay of a refusal', async () => {
    const pair = [await setup(4, 'same'), await setup(5, 'same')]
    const results = await blocked(pair.map(p => () => p.call(p.claim)))
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409])
    const [old, next] = results[0].status === 201 ? pair : [pair[1], pair[0]]
    assert.partialDeepStrictEqual(await next.saved(), { generation: 0, next_seq: 3, leases: null, events: ['sync:201', 'claim:409'] })
    await age(old.scope.pr, 300)
    const before = await old.saved()
    const evidence = await transfer(admin, old.scope.pr, next.scope.pr)
    const { binding } = evidence, { target } = binding
    const denied = { ...evidence, stopped: false }
    const extra = { ...evidence, pr: next.scope.pr }
    for (const handoffs of [[], [extra], [evidence, extra], [evidence, evidence],
      [evidence, denied], [denied, evidence], [{ ...evidence, generation: 2 }],
      [{ ...evidence, sha: next.source.snapshot.head.sha }],
      ...[{ claim_receipt: randomUUID() }, { restore_id: 'other' }, { head_repo_id: '7' },
        { head_ref: 'refs/heads/elsewhere' }, { basis_receipt: randomUUID() }]
        .map(change => [{ ...evidence, binding: { ...binding, ...change } }]),
      ...[{ pr: old.scope.pr }, { generation: 1 }, { restore_id: 'other' }, { target_epoch: 2 },
        { basis_receipt: randomUUID() }, { head_repo_id: '7' }, { head_ref: 'refs/heads/elsewhere' },
        { actor: 'other' }, { agent: 'other' }, { device: 'other' }, { session: 'other' }]
        .map(change => [{ ...evidence, binding: { ...binding, target: { ...target, ...change } } }])]) {
      assert.equal((await next.call(next.command('claim', 0), { handoffs })).status, 409)
    }
    const retry = next.command('claim', 0)
    const refusal = await next.call(retry, { handoffs: [denied] })
    assert.ok(refusal.status === 409 && refusal.receipt_id)
    const refused = await next.saved()
    assert.partialDeepStrictEqual(refused, { generation: 0, leases: null })
    assert.partialDeepStrictEqual(await next.call(retry, { handoffs: [evidence] }),
      { status: 200, duplicate: true, receipt_id: refusal.receipt_id, error: refusal.error })
    assert.deepEqual(await next.saved(), refused)
    assert.deepEqual(await old.saved(), before)
    assert.equal((await next.call(next.command('claim', 0), { handoffs: [evidence] })).generation, 1)
    assert.partialDeepStrictEqual(await old.saved(), { generation: 2, next_seq: 4, events: ['sync:201', 'claim:201', 'expire:201'],
      leases: [{ release_reason: 'expired', lease_expires_at: before.leases[0].lease_expires_at }] })
    assert.ok(!(await next.saved()).events.includes('expire:201'))
    const unrelated = await setup(79)
    assert.equal((await unrelated.call(unrelated.claim, { handoffs: [evidence] })).status, 409)
    assert.equal((await next.call(next.command('release', 1))).status, 201)
    assert.equal((await next.call(next.command('claim', 2), { handoffs: [evidence] })).status, 409)
    assert.equal((await next.call(next.command('claim', 2))).generation, 3)
  })

  await t.test('T2/T3/T5: consent binds the preserved or unseen work to this handoff only', async () => {
    for (const work of ['preserved', 'unavailable'] as const) {
      const pr = work === 'preserved' ? 80 : 81
      const old = await setup(pr), next = await setup(pr + 2, 'work' + pr)
      assert.equal((await old.call(old.claim)).status, 201)
      await age(pr, 300)
      const before = await old.saved(), decision_ref = randomUUID()
      const proof = { ...await transfer(admin, pr, pr + 2), work, decision_ref,
        ...work === 'preserved' && { preservation_ref: randomUUID() } }
      const { repo_id, sha, generation, binding } = proof
      const choice = { repo_id, pr, sha, generation, binding, work, authorized: true, revoked: false,
        action: 'resume_shared' as const, ...work === 'preserved' && { preservation_ref: proof.preservation_ref } }
      const handoffDecisions = new Map([[decision_ref, choice]])
      const apply = (h = proof) => next.call(next.command('claim', 0), { handoffs: [h], handoffDecisions })
      for (const change of [{ stopped: false }, { running: true }, { reviewing: true },
        { posting: true }, { send_unknown: true }, { decision_ref: randomUUID() },
        { preservation_ref: work === 'preserved' ? undefined : randomUUID() }]) {
        assert.equal((await apply({ ...proof, ...change })).status, 409)
      }
      for (const change of [{ pr: pr + 1 }, { generation: 3 }, { sha: 'd'.repeat(40) },
        { authorized: false },
        { binding: { ...binding, target: { ...binding.target, actor: 'other' } } }]) {
        handoffDecisions.set(decision_ref, { ...choice, ...change })
        assert.equal((await apply()).status, 409)
      }
      const refused = await next.saved()
      handoffDecisions.set(decision_ref, { ...choice, revoked: true })
      assert.equal((await apply()).status, 503)
      handoffDecisions.set(decision_ref, choice)
      const [held] = await blocked([() => apply()], undefined, async () => { handoffDecisions.clear() })
      assert.equal(held.status, 503)
      assert.deepEqual(await old.saved(), before)
      assert.deepEqual(await next.saved(), refused)
      assert.equal(refused.leases, null)
      handoffDecisions.set(decision_ref, choice)
      const accepted = await apply()
      assert.equal(accepted.status, 201)
      const { rows } = await admin.query(`SELECT details FROM receipts WHERE repo_id=$1 AND pr=$2
        AND operation='expire'`, [repo, pr])
      assert.deepEqual(rows, [{ details: { generation: 2, handoff: { work, decision_ref } } }])
      const dest = await admin.query('SELECT details FROM receipts WHERE repo_id=$1 AND pr=$2', [repo, pr + 2])
      const output = JSON.stringify([dest.rows, accepted, await next.status()])
      assert.ok(!output.includes(decision_ref))
      if (proof.preservation_ref) assert.ok(!output.includes(proof.preservation_ref))
    }
  })

  await t.test('R3: restored evidence precedes generation checks and remains revocable until commit', async () => {
    const a = await setup(21)
    assert.equal((await a.call(a.claim)).status, 201)
    const claim = a.command('claim', 2)
    const proof = (await restored(a))(claim)
    for (const seconds of [1, 180]) {
      await age(21, seconds)
      const before = await a.saved()
      assert.equal((await a.call(claim, { handoffs: [proof] })).status, 503)
      assert.deepEqual(await a.saved(), before)
    }
    await age(21, 300)
    const before = await a.saved()
    const checked = proof.restored, plain = await transfer(admin, 21)
    for (const handoffs of [[], [plain], [proof, proof], [proof, plain],
      [{ ...proof, confirmed: false }], [{ ...proof, generation: 2 }], [{ ...proof, sha: 'd'.repeat(40) }],
      [{ ...proof, pr: 22 }], [{ ...proof, repo_id: '7' }],
      ...[{ claim_receipt: randomUUID() }, { previous_restore_id: 'other' }, { restore_id: 'other' },
        { target_epoch: 2 }, { repo_id: '7' }, { pr: 22 }, { head_repo_id: '4' }, { head_ref: 'refs/heads/other' }]
        .map(change => [{ ...proof, restored: { ...checked, ...change } }])]) {
      assert.equal((await a.call(claim, { handoffs })).status, 503, JSON.stringify(handoffs))
    }
    for (const revoke of ['authority', 'proof']) {
      const observed = structuredClone(proof)
      let authorized = true
      const [held] = await blocked([() => a.call(claim, { handoffs: [observed], stillCurrent: () => authorized })],
        undefined, async () => {
          if (revoke === 'authority') authorized = false
          else observed.restored.claim_receipt = randomUUID()
        })
      assert.equal(held.status, 503)
    }
    const stale = a.command('claim', 1)
    assert.equal((await a.call(stale)).status, 503)
    assert.deepEqual(await a.saved(), before)
    const denied = await a.call(stale, { handoffs: [proof] })
    assert.partialDeepStrictEqual(denied, { status: 409, error: 'stale_owner' })
    assert.ok(denied.receipt_id)
    assert.deepEqual(await a.saved(), { ...before, next_seq: 4, seq: [1, 2, 3], events: [...before.events, 'claim:409'] })
    assert.equal((await a.call(claim, { handoffs: [proof] })).status, 201)
    const after = await a.saved()
    assert.partialDeepStrictEqual(await a.call(stale),
      { status: 200, receipt_id: denied.receipt_id, duplicate: true, error: denied.error })
    assert.deepEqual(await a.saved(), after)
  })

  await t.test('R3/T2: an unfinished measurement on the old PR blocks the shared head', async () => {
    const old = await setup(22, 'running'), next = await setup(23, 'running')
    assert.equal((await old.call(old.claim)).status, 201)
    await old.measure()
    await age(22, 300)
    const running = await old.saved()
    const transferAttempt = await next.call(next.command('claim', 0), { handoffs: [await transfer(admin, 22, 23)] })
    assert.partialDeepStrictEqual(transferAttempt, { status: 409, error: 'conflict' })
    assert.deepEqual(await old.saved(), running)
    const proof = (await restored(old))(next.claim)
    const before = await old.saved()
    const result = await next.call(next.claim, { handoffs: [proof] })
    assert.partialDeepStrictEqual(result, { status: 409, error: 'conflict' })
    assert.deepEqual(await old.saved(), before)
    assert.partialDeepStrictEqual(await next.saved(),
      { generation: 0, next_seq: 4, leases: null, events: ['sync:201', 'claim:409', 'claim:409'] })
  })

  await t.test('R3: a branch move needs independent proof for both restored holders', async () => {
    const f = new Fixtures(), a = await setup(24, 'former', '3', f), b = await setup(25, 'shared')
    assert.equal((await a.call(a.claim)).status, 201)
    assert.equal((await b.call(b.claim)).status, 201)
    const scope = { ...a.scope, token: f.token(24) }
    const basis = await a.send({ ...scope, op: 'status' })
    assert.equal(basis.status, 200)
    f.state.snapshot.head.ref = b.source.snapshot.head.ref
    const body = { ...current, command_id: randomUUID(), ...f.amend(24, basis.data as Status, []) }
    assert.equal((await a.send({ ...scope, op: 'sync', body })).status, 201)
    const { access, stillCurrent } = await f.resolve(claimToken, repo, 24)
    const claim = { ...a.command('claim', 2), target_epoch: 2 }
    const first = (await restored(a))(claim), second = (await restored(b))(claim)
    const before = [await a.saved(), await b.saved()]
    for (const handoffs of [[first], [second], [first, await transfer(admin, 25, 24)]]) {
      assert.equal((await a.call(claim, { snapshot: access.snapshot, stillCurrent, handoffs })).status, 503)
      assert.deepEqual([await a.saved(), await b.saved()], before)
    }
    const result = await a.call(claim, { snapshot: access.snapshot, stillCurrent, handoffs: [first, second] })
    assert.partialDeepStrictEqual(result, { status: 201, generation: 3 })
    assert.deepEqual((await a.saved()).events, [...before[0].events, 'expire:201', 'claim:201'])
    assert.deepEqual((await b.saved()).events, [...before[1].events, 'expire:201'])
  })

  for (const [pr, samePR, recovery] of [[26, true, true], [27, false, true],
    [70, false, false], [73, true, false]] as const) await t.test(
    (recovery ? 'R4: one restored claim on ' : 'T4: one ordinary transfer on ') +
    (samePR ? 'the same PR' : 'different PRs sharing a head'), async t => {
    const head = 'race' + pr, old = await setup(pr, head)
    assert.equal((await old.call(old.claim)).status, 201)
    if (!recovery) await age(pr, 300)
    const proof = recovery ? await restored(old) : undefined
    const before = await old.saved()
    const a = samePR ? old : await setup(pr + 1, head), b = samePR ? old : await setup(pr + 2, head)
    const claim = a.command('claim', samePR ? 2 : 0), rival = b.command('claim', claim.generation)
    const first = proof ? proof(claim) : await transfer(admin, pr, claim.pr)
    const second = proof ? proof(rival) : await transfer(admin, pr, rival.pr)
    if (!second.restored) second.binding.target.agent = 'other'
    const compete = (connection = pool) => b.call(rival, { handoffs: [second], agent: 'other' }, connection)

    // The eventual loser can close the old lease on its own. Fail immediately
    // afterwards and verify both sides before using the same request in the race.
    const prior = await b.saved()
    const isolated = testPool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    const db = await isolated.connect()
    const query = db.query.bind(db)
    let closed = false
    t.mock.method(db, 'query', async (sql: string, values?: unknown[]) => {
      const result = await query(sql, values)
      if (sql.includes('UPDATE assignments SET released_at')) {
        closed = result.rowCount === 1
        throw new Error('failure immediately after expiry')
      }
      return result
    })
    db.release()
    const failed = await compete(isolated)
    assert.ok(closed)
    assert.equal(failed.status, 503)
    assert.deepEqual(await old.saved(), before)
    assert.deepEqual(await b.saved(), prior)
    const [won, lost] = await blocked([() => a.call(claim, { handoffs: [first] }), compete])
    assert.deepEqual([won.status, lost.status], [201, recovery ? 503 : 409])
    assert.ok(won.receipt_id)
    const expired = await old.saved(), after = await a.saved()
    const rejected = recovery ? [] : ['claim:409']
    assert.deepEqual(expired.events, [...before.events, 'expire:201', ...samePR ? ['claim:201', ...rejected] : []])
    assert.equal(expired.generation, samePR ? 3 : 2)
    assert.equal(expired.leases.length, samePR ? 2 : 1)
    assert.partialDeepStrictEqual(expired.leases[0], { generation: 1, restore_id: recovery ? 'prior' : current.restore_id,
      released_at: before.leases[0].lease_expires_at, release_reason: 'expired' })
    if (!samePR) {
      assert.deepEqual(after.events, ['sync:201', 'claim:201'])
      assert.equal(after.leases.length, 1)
      const loser = await b.saved()
      assert.deepEqual(loser.events, [...prior.events, ...rejected])
      assert.partialDeepStrictEqual(loser, { generation: 0, leases: null, next_seq: prior.next_seq + rejected.length })
    }
    assert.equal(after.generation, claim.generation + 1)
    assert.partialDeepStrictEqual(after.leases.at(-1), { generation: after.generation, restore_id: current.restore_id,
      claim_receipt: won.receipt_id, released_at: null })
    assert.partialDeepStrictEqual(await a.call(claim), { status: 200, duplicate: true, receipt_id: won.receipt_id })
    assert.equal((await a.call({ ...claim, generation: after.generation })).status, 409)
    assert.deepEqual(await a.saved(), after)
    assert.deepEqual(await old.saved(), expired)
  })

  await t.test('U4a: results and competing claims serialize, only the winning claim interrupts', async t => {
    const pr = 84, a = await setup(pr)
    assert.equal((await a.call(a.claim)).status, 201)
    const done = await a.measure(), pending = await a.measure()
    const both = [done.evidence, pending.evidence]
    const early = { ...await transfer(admin, pr), interrupts: both }
    const first = await blocked<{ status: number }>([done.finish,
      () => a.call(a.command('claim', 1), { handoffs: [early] })], pr)
    assert.deepEqual(first.map(r => r.status), [201, 409])
    await age(pr, 300)
    const proof = { ...await transfer(admin, pr), interrupts: [pending.evidence] }
    const claim = () => a.command('claim', 2)
    assert.equal((await a.call(claim(), { handoffs: [{ ...proof, interrupts: both }] })).status, 409)
    const before = await a.saved()
    assert.deepEqual(before.events.slice(-3), ['result:201', 'claim:409', 'claim:409'])

    // Both faults occur after the tentative interruption, expiry and new assignment.
    const isolated = testPool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    const db = await isolated.connect(), query = db.query.bind(db)
    const revoked = structuredClone(proof)
    let inserted = 0
    t.mock.method(db, 'query', async (sql: string, values?: unknown[]) => {
      const result = await query(sql, values)
      if (sql.includes('INSERT INTO assignments')) {
        if (++inserted === 1) {
          const duplicate = values!.slice()
          duplicate[2] = 4 // Distinct primary key, conflicting open PR and head.
          await query(sql, duplicate)
        } else revoked.interrupts.length = 0
      }
      return result
    })
    db.release()
    const conflict = await a.call(claim(), { handoffs: [proof] }, isolated)
    assert.partialDeepStrictEqual(conflict, { status: 409, error: 'conflict' })
    const refused = await a.saved()
    assert.deepEqual(refused.events, [...before.events, 'claim:409'])
    assert.deepEqual(refused.leases, before.leases)
    assert.equal(refused.generation, 1)
    assert.equal((await a.call(claim(), { handoffs: [revoked] }, isolated)).status, 503)
    assert.equal(inserted, 2)
    assert.deepEqual(await a.saved(), refused)

    const winner = claim(), rival = structuredClone(proof)
    rival.binding.target.agent = 'other'
    const [won, lost, late] = await blocked<Awaited<ReturnType<typeof a.call>>>([
      () => a.call(winner, { handoffs: [proof] }),
      () => a.call(claim(), { handoffs: [rival], agent: 'other' }), pending.finish,
    ], pr)
    assert.ok(won.status === 201 && won.receipt_id)
    assert.equal(lost.status, 409)
    assert.deepEqual(late, { status: 409, data: { error: 'stale_owner' } })
    assert.partialDeepStrictEqual(await a.call(winner), { status: 200, duplicate: true, receipt_id: won.receipt_id })
    const after = await a.saved()
    assert.deepEqual(after.events, [...refused.events, 'attempt_interrupt:201', 'expire:201', 'claim:201', 'claim:409'])
    assert.equal(after.generation, 3)
    assert.deepEqual((await admin.query('SELECT measurement_id FROM results WHERE repo_id=$1 AND pr=$2', [repo, pr])).rows,
      [{ measurement_id: done.evidence.measurement_id }])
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
    const change = { handoffs: [await transfer(admin, 7)] }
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
    assert.equal((await b.call(b.claim, { handoffs: [await transfer(admin, 12, 16)] })).status, 409)
    await age(12, 300)
    const proof = await transfer(admin, 12, 16)
    assert.equal(proof.sha, lastSha)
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
    const a = await setup(13), ready = { ...release }
    assert.equal((await a.call(a.claim)).status, 201)
    for (const op of ['release', 'claim'] as const) {
      if (op === 'claim') await age(13, 300)
      const proof = await transfer(admin, 13)
      const before = await a.saved()
      const [result] = await blocked([() => op === 'release'
        ? a.call(a.command('release', 1), { release: ready })
        : a.call(a.command('claim', 2), { handoffs: [proof] })], undefined, async () => {
        if (op === 'release') ready.running = true
        else proof.stopped = false
      })
      assert.equal(result.status, 503)
      assert.deepEqual(await a.saved(), before)
    }
  })

  async function linked(pr: number, issue: number) {
    const f = new Fixtures()
    await admin.query('INSERT INTO repositories VALUES ($1) ON CONFLICT DO NOTHING', [repo])
    await admin.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,$2)', [repo, pr])
    await admin.query("INSERT INTO issues VALUES ($1,$2,'v1') ON CONFLICT DO NOTHING", [repo, issue])
    await admin.query("INSERT INTO issue_pr VALUES ($1,$2,$3,'requirement','explicit')", [repo, issue, pr])
    f.state.snapshot.requirements = { [issue]: 'v1' }
    return f
  }

  await t.test('D3: a queued v1 to v3 change lacks the v2 accepted on another PR during the wait', async t => {
    async function candidate(pr: number, version: string) {
      const f = await linked(pr, 101), a = await setup(pr, undefined, '3', f)
      const basis = await a.basis()
      f.state.snapshot.requirements = { 101: version }
      const input = conditions(f, pr, basis)
      const send = syncConditions(pool, f.resolve, 'free_conditions')
      return { sync: () => send(input), saved: a.saved }
    }
    const a = await candidate(44, 'v2'), b = await candidate(45, 'v3')
    const before = await b.saved()
    t.after(async () => { await admin.query("UPDATE issues SET condition_version='v1' WHERE repo_id=$1 AND issue=101", [repo]) })
    const [won, lost] = await blocked([a.sync, b.sync], 'issue')
    assert.ok(won.status === 201 && 'receipt_id' in won.data)
    assert.partialDeepStrictEqual(lost, { status: 409, data: { outcome: 'rejected', error: 'conflict' } })
    assert.deepEqual(await b.saved(), withRefusal(before))
    assert.partialDeepStrictEqual(await a.saved(), { events: ['sync:201', 'sync:201'], changes: [won.data.receipt_id] })
    assert.deepEqual((await admin.query('SELECT condition_version FROM issues WHERE repo_id=$1 AND issue=101', [repo])).rows,
      [{ condition_version: 'v2' }])
  })

  await t.test('T5: recheck the old deadline, shared version and related issue after waiting', async () => {
    const old = await setup(75, 'handover'), next = await setup(76, 'handover', '3', await linked(76, 101))
    assert.equal((await old.call(old.claim)).status, 201)
    await age(75, 301)
    const apply = async (lock: number | 'issue', during: (db: PoolClient) => Promise<void>) => {
      const proof = await transfer(admin, 75, 76)
      const [result] = await blocked([() => next.call(next.command('claim', 0), { handoffs: [proof] })], lock, during)
      assert.equal(result.status, 409)
      assert.partialDeepStrictEqual(await old.saved(), { generation: 1, leases: [{ released_at: null }] })
      assert.partialDeepStrictEqual(await next.saved(), { generation: 0, leases: null })
      return proof
    }
    // Keep the extended deadline in the past. Only its sub-millisecond precision has changed.
    const early = await apply(75, async db => {
      await db.query(`UPDATE assignments SET last_heartbeat_at=last_heartbeat_at+interval '1 microsecond',
        lease_expires_at=lease_expires_at+interval '1 microsecond' WHERE repo_id=$1 AND pr=75`, [repo])
    })
    const changed = await apply(75, async db => {
      const receipt = randomUUID()
      await db.query(`WITH issued AS (UPDATE pulls SET next_seq=next_seq+1 WHERE repo_id=$1 AND pr=75 RETURNING next_seq-1 AS seq)
        INSERT INTO receipts (repo_id,pr,receipt_id,command_id,event_seq,actor,operation,fingerprint,target_epoch,status,details)
        SELECT $1,75,$2,$2,seq,'dev','sync','prior',2,201,'{}' FROM issued`, [repo, receipt])
      const snapshot = structuredClone(old.source.snapshot)
      snapshot.head.sha = 'e'.repeat(40)
      snapshot.source_revision = randomUUID()
      await db.query('INSERT INTO targets VALUES ($1,75,2,$2,$3)', [repo, snapshot, receipt])
      await db.query("INSERT INTO sync_changes VALUES ($1,75,$2,$3,$2,$4,'push','{}')",
        [repo, receipt, old.start.sync.receipt_id, snapshot])
    })
    assert.notEqual(changed.binding.lease_expires_at, early.binding.lease_expires_at)
    const before = await old.saved()
    assert.deepEqual(before.events, ['sync:201', 'claim:201', 'sync:201'])
    try {
      const latest = await apply('issue', async db => {
        await db.query("UPDATE issues SET condition_version='v2' WHERE repo_id=$1 AND issue=101", [repo])
      })
      assert.equal(latest.sha, 'e'.repeat(40))
      assert.deepEqual(await old.saved(), before)
      assert.deepEqual((await next.saved()).events, ['sync:201', 'claim:409', 'claim:409', 'claim:409'])
    } finally { await admin.query("UPDATE issues SET condition_version='v1' WHERE repo_id=$1 AND issue=101", [repo]) }
    assert.equal((await next.call(next.claim, { handoffs: [await transfer(admin, 75, 76)] })).status, 201)
  })

  await t.test('H5: only the latest sync is usable even when the target epoch did not advance', async () => {
    const f = await linked(8, 98)
    const a = await setup(8, 'revised', '3', f)
    const claim = await a.call(a.claim)
    assert.ok(claim.status === 201 && claim.receipt_id && claim.generation === 1)
    const token = f.token(8)
    const scope = { ...a.scope, token }
    const basis = await a.send({ ...scope, op: 'status' })
    assert.equal(basis.status, 200)
    f.state.snapshot.requirements = { 98: 'v2' }
    const command_id = randomUUID()
    const body = { ...current, command_id, ...f.amend(8, basis.data as Status, []) }
    const sync = await a.send({ ...scope, op: 'sync', body })
    assert.partialDeepStrictEqual(sync, { status: 201, data: { target_epoch: 1 } })
    assert.ok('receipt_id' in sync.data && sync.data.receipt_id)
    const synced = await a.saved()
    // The sender is launched late. Its initial binding must still be the one at claim.
    const session = heartbeatSession(pool, f, 8, {
      ...claim, token, generation: claim.generation, receipt_id: claim.receipt_id }, a.start)
    const timer = manualClock()
    const watch = startHeartbeat(session.port, 'acquired', timer.clock)
    await timer.step()
    assert.equal(watch.reason, 'sync_required')
    assert.deepEqual(await a.saved(), synced)
    session.confirm(await session.status(), sync.data.receipt_id)
    const resumed = startHeartbeat(session.port, 'resume', timer.clock)
    await t.waitFor(async () => {
      assert.deepEqual((await a.saved()).events.slice(-2), ['reconnect:201', 'heartbeat:201'])
    })
    await resumed.stop()
    const { access, stillCurrent } = await f.resolve(token, repo, 8)
    const currentSource = { snapshot: access.snapshot, stillCurrent }
    assert.partialDeepStrictEqual(await a.call(a.command('release', 1), currentSource), { status: 201, generation: 2 })
    assert.equal((await a.call({ ...a.command('claim', 2), command_id }, currentSource)).status, 409)
    assert.equal((await a.call(a.command('claim', 2), { stillCurrent })).error, 'target_changed')
    assert.partialDeepStrictEqual(await a.call(a.command('claim', 2), currentSource), { status: 409, error: 'stale_source' })
    assert.partialDeepStrictEqual(await a.call(a.command('claim', 2), { ...currentSource, basis_receipt: sync.data.receipt_id }),
      { status: 201, generation: 3 })
    assert.deepEqual((await a.saved()).events,
      ['sync:201', 'claim:201', 'sync:201', 'reconnect:201', 'heartbeat:201', 'release:201', 'claim:409', 'claim:409', 'claim:201'])
  })

  await t.test('H5: a reference-only sync between observation and renewal pins a new receipt', async () => {
    const f = new Fixtures(), a = await setup(63, 'sync-race', '3', f)
    const claim = await f.claim(pool, 63)
    const { port, status } = heartbeatSession(pool, f, 63, claim, a.start)
    const change = f.amend(63, await status(), [], undefined, { 98: 'reference' })
    const view = await port.observe(new AbortController().signal)
    const sync = await a.send({ ...a.scope, token: claim.token, op: 'sync',
      body: { ...current, command_id: randomUUID(), ...change } })
    assert.partialDeepStrictEqual(sync, { status: 201, data: { target_epoch: 1 } })
    const before = await a.saved()
    const late = await view.send({ ...a.scope, ...current, op: 'heartbeat', generation: 1, command_id: randomUUID() },
      () => true)
    assert.partialDeepStrictEqual(late, { status: 409, error: 'stale_source' })
    assert.deepEqual((await a.saved()).leases, before.leases)
    await age(63, 300)
    const proof = await transfer(admin, 63)
    const { stillCurrent } = await f.resolve(claimToken, repo, 63)
    assert.notEqual(proof.binding.basis_receipt, change.basis_receipt)
    const observed = { stillCurrent, basis_receipt: proof.binding.basis_receipt }
    for (const scope of ['old', 'target']) {
      const stale = structuredClone(proof)
      const binding = scope === 'old' ? stale.binding : stale.binding.target
      binding.basis_receipt = change.basis_receipt
      assert.equal((await a.call(a.command('claim', 2), { handoffs: [stale], ...observed })).status, 409)
    }
    assert.equal((await a.call(a.command('claim', 2), { handoffs: [proof], ...observed })).status, 201)
  })

  function revise(f: Fixtures, basis: Status, issue: number) {
    const { repo_id, pr, target_epoch } = basis
    const { request_id, expected_seq } = basis.requests[0]
    const edit = { ...item, request_id, expected_seq, definition: one.definition, version: one.version,
      conditions: 'windows offline', proposal_ref: randomUUID(), issue, condition_version: 'v2' }
    const decision_ref = f.register({ repo_id, pr, target_epoch, action: 'revise', ...edit })
    return { ...edit, decision_ref }
  }

  for (const [pr, target_epoch] of [[42, 1], [43, 2]] as const) await t.test(
    'D1: claims observing the new ' + (target_epoch === 1 ? 'item' : 'criteria') + ' before the sync commits', async () => {
    const issue = 103, f = target_epoch === 1 ? await linked(pr, issue) : new Fixtures()
    const a = await setup(pr, undefined, '3', f)
    assert.equal((await a.call(a.claim)).status, 201)
    if (target_epoch === 1) {
      const body = { ...current, ...request([{ ...one, issue, required: false }]), command_id: randomUUID() }
      assert.equal((await a.send({ ...a.scope, op: 'request', token: f.token(pr), body })).status, 201)
    }
    assert.equal((await a.call(a.command('release', 1))).status, 201)
    const basis = await a.basis(), before = await a.saved()
    if (target_epoch === 1) f.state.snapshot.requirements = { [issue]: 'v2' }
    else f.state.snapshot.criteria = 'changed'
    const edits = target_epoch === 1 ? { items: [revise(f, basis, issue)] } : undefined
    const input = conditions(f, pr, basis, undefined, undefined, edits)
    const send = syncConditions(pool, f.resolve, 'free_conditions')
    // Both callers know the incoming snapshot, generation and epoch, but cannot know the new receipt.
    const { access, stillCurrent } = await f.resolve(claimToken, repo, pr)
    assert.notEqual(access.snapshot.source_revision, basis.basis_revision)
    const observed = { stillCurrent, snapshot: access.snapshot }
    const claim = () => ({ ...a.command('claim', basis.generation), target_epoch })
    const commands = [claim(), claim()]
    const [synced, ...denied] = await blocked<Awaited<ReturnType<typeof a.call>>>([
      () => send(input), () => a.call(commands[0], { ...observed, basis_receipt: basis.basis_receipt }),
      () => a.call(commands[1], observed),
    ], pr)
    const latest = await a.basis()
    assert.partialDeepStrictEqual(latest, { owner: null, generation: 2, target_epoch })
    assert.notEqual(latest.basis_receipt, basis.basis_receipt)
    assert.partialDeepStrictEqual(synced, { status: 201, data: { receipt_id: latest.basis_receipt, target_epoch } })
    const confirmed = { ...observed, basis_receipt: latest.basis_receipt }
    for (const [i, refusal] of denied.entries()) {
      assert.ok(refusal.status === 409 && refusal.error === 'stale_source' && refusal.receipt_id)
      assert.deepEqual(await a.call(commands[i], confirmed), { ...refusal, status: 200, duplicate: true })
    }
    assert.partialDeepStrictEqual(await a.call(claim(), confirmed), { status: 201, generation: 3 })
    assert.deepEqual((await a.saved()).events, [...before.events, 'sync:201', 'claim:409', 'claim:409', 'claim:201'])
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

  async function loseCommit(t: TestContext, isolated: Pool, committed: boolean) {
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
  }

  for (const [mode, pr] of [['fresh', 10], ['restored', 30], ['expired', 74], ['interrupted', 85]] as const) await t.test(
    'R5/T4/U4a: lost COMMIT permits only receipt lookup (' + mode + ')', async t => {
    const a = await setup(pr)
    const claim = mode === 'fresh' ? a.claim : a.command('claim', 2)
    const change: Partial<AssignmentSource> = {}
    if (mode !== 'fresh') {
      assert.equal((await a.call(a.claim)).status, 201)
      if (mode === 'restored') change.handoffs = [(await restored(a))(claim)]
      else {
        const run = mode === 'interrupted' ? await a.measure() : undefined
        await age(pr, 300)
        const proof = await transfer(admin, pr)
        if (run) proof.interrupts = [run.evidence]
        change.handoffs = [proof]
      }
    }
    const before = await a.saved()
    const isolated = testPool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    for (const committed of [false, true]) {
      await loseCommit(t, isolated, committed)
      const result = await a.call(claim, change, isolated)
      const state = await a.saved()
      if (committed) {
        assert.partialDeepStrictEqual(result, { status: 200, duplicate: true, receipt_id: state.leases.at(-1).claim_receipt })
        assert.deepEqual(state.events, [...before.events, ...mode === 'interrupted' ? ['attempt_interrupt:201'] : [],
          ...mode === 'fresh' ? [] : ['expire:201'], 'claim:201'])
        assert.equal(state.generation, claim.generation + 1)
        assert.equal(state.leases.length, mode === 'fresh' ? 1 : 2)
      } else {
        assert.equal(result.status, 503)
        assert.deepEqual(state, before)
      }
    }
  })

  const recoveredEvents = ['attempt_interrupt:201', 'attempt_interrupt:201', 'expire:201', 'sync:201']
  for (const [pr, mode] of [[33, 'free'], [39, 'interrupted']] as const) await t.test(
    (mode === 'free' ? 'S5' : 'C5') + ': a lost resync COMMIT response only permits receipt lookup', async t => {
    const { f, input, saved, submit } = await pushed(pr, mode)
    const before = await saved()
    const isolated = testPool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    const send = submit(isolated, f.resolve)
    await loseCommit(t, isolated, false)
    assert.equal((await send(input)).status, 503)
    assert.deepEqual(await saved(), before)
    await loseCommit(t, isolated, true)
    const result = await send(input)
    const state = await saved()
    assert.ok(result.status === 200 && 'receipt_id' in result.data && result.data.duplicate)
    assert.deepEqual(state.changes, [result.data.receipt_id])
    assert.deepEqual(state.events, [...before.events, ...mode === 'free' ? ['sync:201'] : recoveredEvents])
    assert.equal(state.generation, input.body.generation)
    assert.deepEqual(state.epochs, [1, 2])
  })

  await t.test('C4/C5: roll back recovery through the final write, then serialize retries and replay both outcomes', async t => {
    const pr = 40, a = await pushed(pr, 'interrupted')
    const { f, input, saved } = a
    const pending = async () => (await admin.query(
      `SELECT FROM ${unfinished} WHERE repo_id=$1 AND pr=$2`, [repo, pr])).rowCount
    assert.equal(await pending(), 2)
    const before = await saved()
    const isolated = testPool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    const db = await isolated.connect(), query = db.query.bind(db)
    const send = recoverExpiredGit(isolated, f.resolve)
    const rejected = { ...input, body: { ...input.body, command_id: randomUUID() } }
    const proof = f.state.recovery!, ends = proof.interrupts
    let stage = 'interrupt', injected = false
    t.mock.method(db, 'query', async (sql: string, values?: unknown[]) => {
      const result = await query(sql, values)
      if (stage === 'interrupt' && sql.includes('INSERT INTO receipts') && values?.includes('attempt_interrupt')) {
        injected = true
        throw new Fault(409, 'conflict')
      }
      if (stage === 'expire' && sql.includes('UPDATE assignments SET released_at') ||
          stage === 'save' && sql.includes('INSERT INTO sync_changes')) {
        injected = true
        throw new Error('storage failure')
      }
      if (stage === 'revoke' && sql.startsWith('UPDATE pulls SET next_seq=next_seq+1 WHERE')) {
        injected = true
        proof.interrupts = ends.slice(1)
      }
      return result
    })
    db.release()
    const refusal = await send(rejected)
    assert.ok(injected)
    assert.partialDeepStrictEqual(refusal, { status: 409, data: { outcome: 'rejected', error: 'conflict' } })
    const prior = await saved()
    assert.deepEqual(prior, withRefusal(before))
    assert.equal(await pending(), 2)
    for (stage of ['expire', 'save', 'revoke']) {
      injected = false
      assert.equal((await send(input)).status, 503)
      assert.ok(injected, stage)
      assert.deepEqual(await saved(), prior)
      assert.equal(await pending(), 2)
    }
    // The same two attestations in a different order still identify the original proposal.
    proof.interrupts = ends.toReversed()
    const [won, replay, lost] = await blocked([a.sync, a.sync, a.rival], pr)
    assert.ok(won.status === 201 && 'receipt_id' in won.data)
    assert.deepEqual(replay, { status: 200, data: { ...won.data, duplicate: true } })
    assert.deepEqual(lost, { status: 409, data: { error: 'stale_owner' } })
    const recovered = await saved()
    assert.deepEqual(recovered.events, [...prior.events, ...recoveredEvents])
    assert.deepEqual(recovered.epochs, [1, 2])
    assert.deepEqual(recovered.changes, [won.data.receipt_id])
    assert.equal(recovered.generation, 2)
    assert.equal(recovered.leases[0].released_at, before.leases[0].lease_expires_at)
    assert.equal(await pending(), 0)
    assert.equal((await a.claim()).generation, 3)

    const held = await saved(), grant = f.launchers.get(input.token)!
    delete f.state.recovery
    f.changes.clear()
    f.resync.clear()
    const lookup = recoverExpiredGit(pool, f.resolve)
    for (const [command, original] of [[input, won], [rejected, refusal]] as const) {
      assert.deepEqual(await lookup(command), { status: 200, data: { ...original.data, duplicate: true } })
      assert.deepEqual(await lookup({ ...command, body: { ...command.body, target_epoch: 2 } }),
        { status: 409, data: { error: 'conflict' } })
      const { expires, resync_purpose } = grant
      grant.expires = 0
      assert.equal((await lookup(command)).status, 401)
      grant.expires = expires
      delete grant.resync_purpose
      assert.equal((await lookup(command)).status, 403)
      grant.resync_purpose = resync_purpose
    }
    assert.deepEqual(await saved(), held)
  })

  await t.test('D4/D5: interrupt on the old SHA, expire and revise the measured item in a single commit', async t => {
    const pr = 48, issue = 102, f = await linked(pr, issue)
    const a = await setup(pr, undefined, '3', f), b = await setup(49, undefined, '3', await linked(49, issue))
    assert.equal((await a.call(a.claim)).status, 201)
    const run = await a.measure(issue)
    await age(pr, 300)
    const basis = await a.basis(), proof = await transfer(admin, pr)
    f.state.snapshot.head.sha = 'e'.repeat(40)
    f.state.snapshot.requirements = { [issue]: 'v2' }
    const edit = revise(f, basis, issue)
    const prepare = (interrupts: typeof run.evidence[]) =>
      conditions(f, pr, basis, { ...proof, interrupts }, undefined, { items: [edit] })
    const saved = async () => {
      const { rows: [state] } = await admin.query(`
        SELECT condition_version,
          ARRAY(SELECT start_receipt FROM ${unfinished} WHERE repo_id=$1 AND pr=$2) pending,
          ARRAY(SELECT target_epoch FROM receipts WHERE repo_id=$1 AND pr=$2
            AND operation IN ('attempt_interrupt','expire') ORDER BY event_seq) closed,
          ARRAY(SELECT item_epoch FROM items WHERE repo_id=$1 AND pr=$2 ORDER BY item_epoch) items,
          ARRAY(SELECT receipt_id FROM item_revisions WHERE repo_id=$1 AND pr=$2) revisions
        FROM issues WHERE repo_id=$1 AND issue=$3`, [repo, pr, issue])
      return { ...state, here: await a.saved(), other: await b.saved() }
    }
    const before = await saved()
    assert.deepEqual(before.pending, [run.evidence.start_receipt])
    const isolated = testPool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    const send = syncConditions(isolated, f.resolve, 'expired_conditions')
    const missing = prepare([]), refusal = await send(missing)
    assert.partialDeepStrictEqual(refusal, { status: 409, data: { outcome: 'rejected', error: 'conflict' } })
    const refused = { ...before, here: withRefusal(before.here) }
    assert.deepEqual(await saved(), refused)

    const input = prepare([run.evidence])
    const db = await isolated.connect(), query = db.query.bind(db)
    let updated = false
    const failure = t.mock.method(db, 'query', async (sql: string, values?: unknown[]) => {
      const result = await query(sql, values)
      if (sql.includes('UPDATE issues SET condition_version')) {
        updated = result.rowCount === 1
        throw new Error('failure after updating the shared issue')
      }
      return result
    })
    db.release()
    assert.equal((await send(input)).status, 503)
    failure.mock.restore()
    assert.ok(updated)
    assert.deepEqual(await saved(), refused)
    await loseCommit(t, isolated, false)
    assert.equal((await send(input)).status, 503)
    assert.deepEqual(await saved(), refused)
    await loseCommit(t, isolated, true)
    const result = await send(input)
    assert.ok(result.status === 200 && 'receipt_id' in result.data && result.data.duplicate)
    const { receipt_id } = result.data
    const after = await saved(), { here, ...changes } = after
    assert.deepEqual(here.events, [...refused.here.events, 'attempt_interrupt:201', 'expire:201', 'sync:201'])
    assert.deepEqual(changes, { other: before.other, condition_version: 'v2',
      pending: [], closed: [1, 1], items: [1, 2], revisions: [receipt_id] })
    assert.partialDeepStrictEqual(here, { generation: 2, epochs: [1, 2], changes: [receipt_id],
      leases: [{ release_reason: 'expired', released_at: proof.binding.lease_expires_at }] })
    assert.deepEqual(await run.finish(), { status: 409, data: { error: 'stale_owner' } })
    const latest = await a.basis()
    assert.partialDeepStrictEqual(latest, { owner: null, basis_receipt: receipt_id, target_epoch: 2,
      requests: [{ items: [{ item_epoch: 2, state: 'unanswered', revision_receipt: receipt_id }] }] })

    // A different grant for the same principal must fail before either receipt is returned.
    const free = syncConditions(isolated, f.resolve, 'free_conditions')
    const git = recoverExpiredGit(isolated, f.resolve)
    for (const command of [input, missing]) {
      const grant = f.launchers.get(command.token)!
      grant.resync_purpose = 'free_conditions'
      assert.equal((await free(command)).status, 403)
      grant.resync_purpose = 'expired_git_sync'
      assert.equal((await git(command)).status, 403)
      delete grant.resync_purpose
      assert.equal((await resync(isolated, f.resolve)(command)).status, 403)
      grant.resync_purpose = 'expired_conditions'
      assert.equal((await send({ ...command, body: { ...command.body, basis_receipt: randomUUID() } })).status, 409)
    }
    // Both receipts remain readable after expiry, even without a live recovery proof.
    delete f.state.recovery
    assert.deepEqual(await send(missing), { status: 200, data: { ...refusal.data, duplicate: true } })
    assert.deepEqual(await send(input), result)
    assert.deepEqual(await saved(), after)
    const { access, stillCurrent } = await f.resolve(claimToken, repo, pr)
    const observed = { snapshot: access.snapshot, stillCurrent }
    const claim = () => ({ ...a.command('claim', latest.generation), target_epoch: latest.target_epoch })
    assert.partialDeepStrictEqual(await a.call(claim(), observed), { status: 409, error: 'stale_source' })
    assert.partialDeepStrictEqual(await a.call(claim(), { ...observed, basis_receipt: latest.basis_receipt }),
      { status: 201, generation: 3 })
  })

  await t.test('C: a rollback during a table or shared issue wait cancels the entire attempt', async t => {
    const clock = await testClock(pg.app)
    const base = (await clock.sample(await clock.start())) + 1_000_000n
    const at = (seconds: number) => setTime(pg.app, base + BigInt(seconds) * 1_000_000n)
    at(0)
    const a = await setup(19)
    assert.equal((await a.call(a.claim)).status, 201)
    at(5)
    const f = await linked(20, 101)
    const b = await setup(20, 'clock', '3', f)
    assert.equal((await b.call(b.claim)).status, 201)
    const before = await b.saved()
    const missing = randomUUID()
    for (const [lock, run, status] of [
      ['assignments', () => b.send({ ...b.scope, op: 'receipt', command: missing, token: f.token(20) }), 404],
      [20, () => b.call({ ...b.claim, generation: 1 }), 409],
    ] as const) {
      assert.equal((await run()).status, status)
      const [held] = await blocked<{ status: number }>([run], lock, async () => clock.hold())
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

  for (const [pr, mode] of [[34, 'free'], [41, 'expired']] as const) await t.test(
    (mode === 'free' ? 'S4' : 'C4') + ': recheck credentials, observations, clock and shared conditions after waiting', async t => {
    const f = await linked(pr, 101), clock = await testClock(pg.app)
    const { input, sync, rival, saved } = await pushed(pr, mode, 'waiting' + pr, f)
    const before = await saved()
    const who = f.launchers.get(input.token)!
    const head = f.changes.get(input.body.change_ref)!.observations[0].snapshot.head
    for (const [source, change, status] of [
      [who, { expires: 0 }, 401], [who, { write: false }, 403], [head, { sha: 'e'.repeat(40) }, 503],
    ] as const) {
      const prior = { ...source }
      const [result] = await blocked([sync], undefined, async () => { Object.assign(source, change) })
      Object.assign(source, prior)
      assert.equal(result.status, status)
      assert.deepEqual(await saved(), before)
    }
    const [held] = await blocked([sync], 'issue', async () => clock.hold())
    assert.ok(await clock.resume())
    assert.equal(held.status, 503)
    assert.deepEqual(await saved(), before)
    if (mode === 'expired') {
      const [withdrawn] = await blocked([sync], 'issue', async () => { f.state.recovery!.stopped = false })
      f.state.recovery!.stopped = true
      assert.equal(withdrawn.status, 503)
      assert.deepEqual(await saved(), before)
    }
    t.after(async () => { await admin.query("UPDATE issues SET condition_version='v1' WHERE repo_id=$1 AND issue=101", [repo]) })
    const [changed] = await blocked([sync], 'issue', async db => {
      await db.query("UPDATE issues SET condition_version='v2' WHERE repo_id=$1 AND issue=101", [repo])
    })
    assert.partialDeepStrictEqual(changed, { status: 409, data: { outcome: 'rejected', error: 'conflict' } })
    const after = await saved()
    assert.deepEqual(after, withRefusal(before))
    const [revoked] = await blocked([rival], undefined, async () => { f.resync.get(pr)!.posting = true })
    assert.equal(revoked.status, 503)
    assert.deepEqual(await saved(), after)
  })

  // Advance the shared DB clock only after all tests which need wall time.
  await t.test('T5/C2: waiting for a PR lock cannot turn a pre-expiry observation into proof', async () => {
    const clock = await testClock(pg.app), origin = await clock.sample(await clock.start())
    setTime(pg.app, origin)
    const f = new Fixtures(), old = await setup(77, 'early', '3', f), next = await setup(78, 'early')
    assert.equal((await old.call(old.claim)).status, 201)
    const proof = await transfer(admin, 77, 78), before = await old.saved()
    const early = await transfer(admin, 77)
    assert.equal(proof.expired, false)
    assert.equal(early.expired, false)
    setTime(pg.app, origin + 299_000_000n)
    assert.equal((await old.status()).state, 'unknown')
    const status = () => old.send({ ...old.scope, op: 'status', token: f.token(77) })
    const basis = await status()
    assert.ok(basis.status === 200 && 'basis_revision' in basis.data)
    f.state.snapshot.head.sha = 'f'.repeat(40)
    // Even a request anticipating the correct display generation lacks an observation after expiry.
    const input = recovery(f, 77, { ...basis.data, generation: 2 }, early)
    const [late, denied] = await blocked<{ status: number }>([
      () => next.call(next.claim, { handoffs: [proof] }), () => recoverExpiredGit(pool, f.resolve)(input),
    ], 77, async () => { setTime(pg.app, origin + 300_000_000n) })
    assert.equal(late.status, 409)
    assert.partialDeepStrictEqual(denied, { status: 409, data: { outcome: 'rejected', error: 'conflict' } })
    assert.partialDeepStrictEqual(await status(), { status: 200, data: { owner: null, generation: 2, target_epoch: 1 } })
    assert.deepEqual(await old.saved(), withRefusal(before))
    assert.partialDeepStrictEqual(await next.saved(), { generation: 0, leases: null, events: ['sync:201', 'claim:409'] })
  })

  await t.test('H1/H3: a live waiting session renews, reconnecting preserves its pending request', async () => {
    const clock = await testClock(pg.app)
    const origin = await clock.sample(await clock.start())
    const at = (s: number) => setTime(pg.app, origin + BigInt(s) * 1_000_000n)
    at(0)
    const f = new Fixtures(), a = await setup(60, 'waiting-live', '3', f)
    const claim = await f.claim(pool, 60)
    const pending = await a.send({ ...a.scope, token: claim.token, op: 'request',
      body: { ...current, ...request(), command_id: randomUUID() } })
    assert.equal(pending.status, 201)
    const control = await setup(61)
    assert.equal((await control.call(control.claim)).status, 201)
    const { port, status } = heartbeatSession(pool, f, 60, claim, a.start)
    const { requests, blockers } = await status()
    assert.equal(requests[0].items[0].state, 'unanswered')
    assert.equal(blockers[0].code, 'unanswered')
    const timer = manualClock()
    const monitor = startHeartbeat(port, 'acquired', timer.clock)
    for (let s = 30; s <= 330; s += 30) {
      if (s === 300) {
        at(299)
        assert.equal((await control.call(control.command('reconnect', 1))).status, 201)
      }
      at(s)
      await timer.step()
      if (s === 90 || s === 300) assert.equal((await control.status()).state, s === 90 ? 'unknown' : 'expired')
      if (s === 300) assert.equal((await control.call(control.command('heartbeat', 1))).status, 409)
    }
    const before = await a.saved()
    assert.equal(before.events.filter((op: string) => op === 'heartbeat:201').length, 11)
    const [lease] = before.leases
    assert.equal(lease.claim_receipt, claim.receipt_id)
    assert.equal(Date.parse(lease.lease_expires_at), Number(origin / 1000n) + 630_000)
    f.reachable = false
    for (let s = 360; s < 510; s += 30) { at(s); await timer.step() }
    assert.equal(monitor.reason, 'unavailable')
    f.reachable = true
    at(510)
    assert.partialDeepStrictEqual(await status(), { requests, blockers, generation: 1 })
    const observe = port.observe
    port.observe = async signal => {
      const view = await observe(signal)
      return { ...view, async send(input, valid) {
        if (input.op === 'heartbeat') assert.deepEqual((await a.saved()).leases, before.leases)
        return view.send(input, valid)
      } }
    }
    await timer.step()
    const after = await a.saved()
    assert.deepEqual(after.events, [...before.events, 'reconnect:201', 'heartbeat:201'])
    assert.equal(Date.parse(after.leases[0].lease_expires_at), Number(origin / 1000n) + 810_000)
    assert.partialDeepStrictEqual(await status(), { requests, blockers, generation: 1 })
    f.state.identity.write = false
    await timer.step()
    assert.equal(monitor.reason, 'observation_refused')
    f.state.identity.write = true
    await timer.step()
    assert.deepEqual(await a.saved(), after)
  })

  for (const [pr, mode, expected] of [
    [62, 'receipt wait', 503], [64, 'committed reply', 201],
    [65, 'lost reply', 503], [66, 'lost reply and expired credential', 401],
  ] as const) await t.test(
    'H6: implementation session ends during heartbeat (' + mode + ')', async t => {
    const clock = await testClock(pg.app), origin = await clock.sample(await clock.start())
    setTime(pg.app, origin)
    const f = new Fixtures(), threadId = randomUUID()
    const client = implementationSession({
      closed: new AbortController().signal, onNotification: () => () => {},
      async request(method) {
        return method === 'thread/read' ? { thread: { id: threadId, status: { type: 'idle' } } } : { status: 'unsubscribed' }
      },
    }, threadId, f.state.identity.session)
    const a = await setup(pr, 'session-end-' + pr, '3', f)
    const claim = await f.claim(pool, pr)
    const loseReply = mode === 'lost reply' || mode === 'lost reply and expired credential'
    const target = loseReply ? testPool({ ...pg.app, max: 1 }) : pool
    if (target !== pool) t.after(() => target.end())
    const { port } = heartbeatSession(target, f, pr, claim, a.start)
    const timer = manualClock()
    const sent: string[] = []
    let command: string | undefined, status: number | undefined, ended: Promise<void> | undefined
    const observe = port.observe
    port.observe = async signal => {
      const view = await observe(signal)
      return { ...view, async send(input, valid) {
        sent.push(input.op)
        if (input.op !== 'heartbeat') return view.send(input, valid)
        command = input.command_id
        if (loseReply) {
          // Arm the isolated connection only after all status reads have finished.
          const db = await target.connect(), query = db.query
          t.mock.method(db, 'query', async (...args: unknown[]) => {
            const result = await Reflect.apply(query, db, args)
            if (args[0] !== 'COMMIT') return result
            ended = client.end()
            // The write was authorized, but its receipt lookup can be refused.
            if (mode === 'lost reply and expired credential') t.mock.method(Date, 'now', () => f.state.identity.expires + 1)
            throw new Error('lost heartbeat COMMIT response')
          })
          db.release()
        }
        const reply = await view.send(input, valid)
        status = reply.status
        if (mode === 'committed reply') ended = client.end()
        return reply
      } }
    }
    await client.start(port, 'acquired', timer.clock)
    const before = await a.saved()
    setTime(pg.app, origin + 30_000_000n)
    await blocked([() => timer.step()], undefined, async () => {
      if (mode !== 'receipt wait') return
      ended = client.end()
      assert.equal(timer.scheduled, false)
    })
    assert.ok(ended)
    await ended
    assert.equal(client.stopped, true)
    assert.equal(client.reason, 'ended')
    assert.equal(status, expected)
    assert.equal(timer.scheduled, false)
    const after = await a.saved()
    if (mode === 'receipt wait') assert.deepEqual(after, before)
    else {
      assert.deepEqual(after.events, [...before.events, 'heartbeat:201'])
      assert.equal(after.generation, claim.generation)
      const [lease] = after.leases
      assert.equal(lease.claim_receipt, claim.receipt_id)
      assert.equal(Date.parse(lease.lease_expires_at) - Date.parse(before.leases[0].lease_expires_at), 30_000)
      // Only the independent test connection can verify the original command after session loss.
      const { rows } = await admin.query(`
        SELECT details FROM receipts WHERE repo_id=$1 AND pr=$2 AND command_id=$3 AND operation='heartbeat' AND status=201`,
        [repo, pr, command])
      assert.equal(rows.length, 1)
      assert.partialDeepStrictEqual(rows[0].details, { generation: claim.generation,
        last_heartbeat_at: lease.last_heartbeat_at, lease_expires_at: lease.lease_expires_at })
    }
    await timer.step()
    assert.deepEqual(sent, ['status', 'heartbeat'])
    assert.deepEqual(await a.saved(), after)
    assert.equal(client.uncertain, mode !== 'committed reply')
  })
})
