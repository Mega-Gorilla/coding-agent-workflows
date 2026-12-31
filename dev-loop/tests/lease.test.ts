import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { Value } from 'typebox/value'
import { migrate } from '../src/adapters/migrations.js'
import { Sync, type Input, type Receipt, type Status } from '../src/contracts/index.js'
import { assignment } from '../src/operations/assignments.js'
import { reader } from '../src/operations/browse.js'
import { digest } from '../src/operations/common.js'
import { History } from '../src/operations/history.js'
import { recoverExpiredGit, resync, service, syncConditions } from '../src/operations/service.js'
import type { Decision } from '../src/rules/sources.js'
import { age, answer, claimToken, current, Fixtures, initial, item, one, repo, request, syncToken, token, transfer, two } from './fixtures.js'
import { assignment as planRequest, examplePlan } from './plan-fixtures.js'
import { cluster, testPool } from './postgres.js'
import { approved, report } from './report-fixtures.js'
import { conditions, proposal, recovery } from './resync.js'
import { round } from './review-fixtures.js'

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
    const run = resync(pool, f.resolve)
    const recover = recoverExpiredGit(pool, f.resolve)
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
    async function register(body: object) {
      const result = await call({ op: 'plan', body: { command_id: uuid(), ...body } as Input['body'] })
      assert.equal(result.status, 201)
      return (result.data as Receipt).receipt_id
    }
    async function lease(op: 'claim' | 'release' | 'heartbeat', db = pool, command_id = uuid(), basis?: Status) {
      const claim = op === 'claim'
      const { access, stillCurrent } = await f.resolve(claim ? claimToken : f.token(pr), repo, pr)
      const { identity, snapshot, checked_at, decisions } = access
      return assignment(db, { ...scope, ...current, generation: basis?.generation ?? (claim ? 0 : 1),
        target_epoch: basis?.target_epoch ?? 1, op, command_id },
        { pr, identity, snapshot, checked_at, decisions, stillCurrent, agent: identity.agent!, clockTrusted: true,
          open: true, blockers: [], handoffs: [], release: { shared: true, stopped: true, required_wait: false,
            unshared: false, running: false, reviewing: false, posting: false } })
    }
    async function saved() {
      const { rows: [row] } = await pool.query(`
        SELECT generation::int,next_seq,
          (SELECT count(*)::int FROM receipts WHERE pr=$1) AS receipts,
          (SELECT count(*)::int FROM targets WHERE pr=$1) AS targets,
          (SELECT count(*)::int FROM sync_changes WHERE pr=$1) AS changes,
          (SELECT jsonb_agg(a ORDER BY generation) FROM assignments a WHERE pr=$1) AS leases
        FROM pulls WHERE pr=$1`, [pr])
      return row
    }
    async function conflict(input: ReturnType<typeof proposal>, send = run) {
      const before = await saved()
      const result = await send(input)
      assert.partialDeepStrictEqual(result, { status: 409, data: { operation: 'sync', error: 'conflict',
        outcome: 'rejected', duplicate: false, event_seq: before.next_seq } })
      assert.deepEqual(await send(input), { status: 200, data: { ...result.data, duplicate: true } })
      assert.deepEqual(await saved(), { ...before, next_seq: before.next_seq + 1, receipts: before.receipts + 1 })
    }
    async function recoverAndClaim(input: ReturnType<typeof recovery>, target_epoch = 2,
                                   stop?: { operation: 'attempt_interrupt' | 'review_interrupt', start_receipt: string }) {
      const before = await saved()
      assert.equal(before.generation, 1)
      const result = await recover(input)
      const seq = before.next_seq + (stop ? 1 : 0)
      assert.partialDeepStrictEqual(result, { status: 201, data: { operation: 'sync', outcome: 'accepted',
        target_epoch, event_seq: seq + 1, duplicate: false } })
      const { rows } = await pool.query(`
        SELECT event_seq,actor,operation,command_id,target_epoch FROM receipts
        WHERE pr=$1 AND event_seq>=$2 ORDER BY event_seq`, [pr, before.next_seq])
      assert.deepEqual(rows, [
        ...stop ? [{ event_seq: seq - 1, actor: 'system', operation: stop.operation,
          command_id: '@interrupt:' + stop.start_receipt, target_epoch: 1 }] : [],
        { event_seq: seq, actor: 'system', operation: 'expire', command_id: '@expire:1', target_epoch: 1 },
        { event_seq: seq + 1, actor: 'dev', operation: 'sync', command_id: input.body.command_id, target_epoch },
      ])
      assert.partialDeepStrictEqual(await saved(), { generation: 2, next_seq: seq + 2, targets: target_epoch, changes: 1,
        leases: [{ release_reason: 'expired', released_at: before.leases[0].lease_expires_at }] })
      const next = await status()
      assert.deepEqual(next.allowed, ['inspect'])
      assert.partialDeepStrictEqual(next, { owner: null, generation: 2, target_epoch,
        basis_receipt: (result.data as Receipt).receipt_id, basis_revision: next.observed_revision, accepted_seq: seq + 1 })
      await f.claim(pool, pr, next.generation, next.target_epoch)
      assert.partialDeepStrictEqual(await status(), { owner: 'dev', generation: 3, target_epoch })
      return result
    }
    return { f, scope, call, sync, start, submit, status, lease, run, saved, conflict, register, recover, recoverAndClaim }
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

  await t.test('S1: resync advances the target, then a fresh claim can acquire it', async () => {
    for (const [pr, side] of [[501, 'head'], [502, 'head'], [503, 'base'], [504, null]] as const) {
      const { f, call, sync, lease, status, run, saved } = setup(pr)
      const first = await sync()
      assert.equal(first.status, 201)
      const previous = pr === 502 ? await f.claim(pool, pr) : undefined
      if (previous) assert.equal((await lease('release')).status, 201)
      const basis = await status()
      const generation = previous ? 2 : 0
      assert.partialDeepStrictEqual(basis, { generation, owner: null, target_epoch: 1, accepted_seq: 1 })
      if (!side) {
        await f.claim(pool, pr)
        assert.partialDeepStrictEqual(await status(), { owner: 'dev', target_epoch: 1, generation: 1 })
        continue
      }

      f.state.snapshot[side].sha = 'd'.repeat(40)
      const input = proposal(f, pr, basis)
      assert.equal(Value.Check(Sync, input.body), generation > 0)
      const before = await saved()
      for (const who of [token, syncToken, claimToken, ...(previous ? [previous.token] : [])]) {
        assert.deepEqual(await call(input, who), { status: 409, data: { error: 'stale_owner' } })
        assert.deepEqual(await run({ ...input, token: who }), { status: 403, data: { error: 'forbidden' } })
      }
      assert.deepEqual(await call(input, input.token), { status: 403, data: { error: 'forbidden' } })
      const again = { ...initial, command_id: (first.data as Receipt).command_id }
      assert.deepEqual(await call({ op: 'sync', body: again }, syncToken),
        { status: 200, data: { ...first.data, duplicate: true } })
      assert.deepEqual(await saved(), before)

      const id = uuid(), claim = () => lease('claim', pool, id, basis)
      const denied = await claim()
      assert.partialDeepStrictEqual(denied, { status: 409, error: 'target_changed', duplicate: false })
      assert.ok(denied.receipt_id)
      const accepted = await run(input)
      assert.partialDeepStrictEqual(accepted, { status: 201, data: { target_epoch: 2, operation: 'sync',
        event_seq: before.next_seq + 1, outcome: 'accepted', duplicate: false } })
      assert.deepEqual(await claim(), { ...denied, status: 200, duplicate: true })
      const next = await status()
      assert.partialDeepStrictEqual(next, { owner: null, generation, target_epoch: 2, allowed: ['inspect'],
        basis_receipt: (accepted.data as Receipt).receipt_id, basis_revision: next.observed_revision,
        accepted_seq: before.next_seq + 1, [side]: { sha: 'd'.repeat(40) } })
      assert.deepEqual(await saved(), { ...before, receipts: before.receipts + 2, next_seq: before.next_seq + 2,
        targets: 2, changes: 1 })
      await f.claim(pool, pr, next.generation, next.target_epoch)
      assert.partialDeepStrictEqual(await status(), { owner: 'dev', generation: generation + 1, target_epoch: 2 })
      assert.deepEqual(await run(input), { status: 200, data: { ...accepted.data, duplicate: true } })
    }
  })

  await t.test('C1: only a Git transition allows expiry and sync before a separate claim', async () => {
    for (const [pr, side] of [[521, 'head'], [522, 'base'], [523, 'merge_base'], [524, null]] as const) {
      const { f, start, status, run, recover, recoverAndClaim, conflict } = setup(pr)
      await start()
      await age(admin, pr, 300)
      const basis = await status(), proof = await transfer(admin, pr)
      assert.partialDeepStrictEqual(basis, { generation: 2, owner: null, target_epoch: 1, allowed: ['inspect'] })
      if (!side) {
        await conflict(recovery(f, pr, basis, proof), recover)
        await f.claim(pool, pr, 2, 1, [proof])
        assert.partialDeepStrictEqual(await status(), { owner: 'dev', generation: 3, target_epoch: 1 })
        continue
      }
      if (side === 'merge_base') f.state.snapshot.merge_base = 'd'.repeat(40)
      else f.state.snapshot[side].sha = 'd'.repeat(40)
      assert.partialDeepStrictEqual(await f.tryClaim(pool, pr, 2, [proof]), { status: 409, error: 'target_changed' })
      assert.deepEqual(await run(proposal(f, pr, basis)), { status: 409, data: { error: 'stale_owner' } })
      if (side === 'head') await conflict(conditions(f, pr, basis, proof), syncConditions(pool, f.resolve, 'expired_conditions'))
      await recoverAndClaim(recovery(f, pr, basis, proof))
    }
  })

  await t.test('S5: resync is PR-specific and cannot write history, acquire or disclose a revoked receipt', async () => {
    const pr = 519
    const { f, sync, status, saved, run, conflict } = setup(pr)
    await sync()
    const basis = await status()
    f.state.snapshot.merge_base = 'f'.repeat(40)
    const input = proposal(f, pr, basis)
    const who = f.launchers.get(input.token)!
    const before = await saved()
    assert.equal((await run({ ...input, pr: pr + 1 })).status, 403)
    assert.equal((await run({ ...input, body: { ...input.body, target_epoch: 0 } })).status, 400)
    assert.equal((await run({ ...input, op: 'request' })).status, 400)
    const history = new History(pool, pg.root)
    await assert.rejects(history.record(who, { repo_id: repo, issue: 98 }, uuid(),
      { op: 'start', condition_version: 'v1' }), { code: 'forbidden' })
    await assert.rejects(reader(pool, f.resolve, f.readOptions(pg.root))({
      op: 'history', repo_id: repo, query: { pr }, token: input.token,
    }), { code: 'forbidden' })
    const { access, stillCurrent } = await f.resolve(input.token, repo, pr)
    assert.equal((await assignment(pool, { ...initial, repo_id: repo, pr, op: 'claim', command_id: uuid(), target_epoch: 1 },
      { ...access, agent: who.agent!, clockTrusted: true, stillCurrent, handoffs: [], blockers: [], open: true })).status, 403)
    f.resync.delete(pr)
    assert.equal((await run(input)).status, 503)
    assert.deepEqual(await saved(), before)
    const blocked = proposal(f, pr, basis)
    f.resync.get(pr)!.unshared = true
    await conflict(blocked)
    const uncertain = proposal(f, pr, basis)
    f.resync.get(pr)!.send_unknown = true
    await conflict(uncertain)
    f.resync.get(pr)!.send_unknown = false
    const accepted = await run(input)
    assert.equal(accepted.status, 201)
    const after = await saved()
    assert.equal((await run({ ...input, body: { ...input.body, generation: 2 } })).status, 409)
    f.readable = false
    assert.equal((await run(input)).status, 403)
    f.readable = true
    who.expires = 0
    assert.equal((await run(input)).status, 401)
    assert.deepEqual(await saved(), after)
  })

  await t.test('S5: scoped resync cannot replay an identical command under a legacy fingerprint', async () => {
    const pr = 520
    const { f, sync, run, status, saved } = setup(pr)
    await sync()
    const basis = await status()
    f.state.snapshot.head.sha = 'e'.repeat(40)
    const input = proposal(f, pr, basis)
    assert.equal((await run(input)).status, 201)
    const { actor, session, device } = f.state.identity
    const fingerprint = digest({ repo_id: repo, pr, op: input.op, body: input.body, actor, session, device })
    const updated = await admin.query(`UPDATE receipts SET fingerprint=$1, details=details-'fingerprint_version'
      WHERE pr=$2 AND command_id=$3`, [fingerprint, pr, input.body.command_id])
    assert.equal(updated.rowCount, 1)
    const before = await saved()
    assert.deepEqual(await run(input), { status: 409, data: { error: 'conflict' } })
    assert.deepEqual(await saved(), before)
  })

  for (const expired of [false, true]) await t.test(
    (expired ? 'C1/C3: expired' : 'S2: released') + ' A to B to A keeps both targets, declines and open items', async () => {
    const pr = expired ? 525 : 505
    const { f, scope, start, call, status, lease, conflict, run, recover, recoverAndClaim } = setup(pr)
    await start()
    const items = ['yes', 'no', 'open'].map(item_id => ({ ...one, item_id, required: false }))
    const registration = await call({ op: 'request', body: { ...current, command_id: uuid(), kind: 'decision', items } })
    assert.ok(registration.status === 201 && 'request_id' in registration.data && registration.data.request_id)
    const request_id = registration.data.request_id
    for (const reply of [{ item_id: 'yes', answer: 'acknowledge' },
      { item_id: 'no', answer: 'decline', reason_code: 'user_declined' }] as const) {
      const intent = { request_id, item_epoch: 1, kind: 'decision', ...reply } as const
      const decision_ref = f.register({ ...scope, target_epoch: 1, ...intent })
      const body = { ...current, command_id: uuid(), ...intent, decision_ref }
      assert.equal((await call({ op: 'answer', body })).status, 201)
    }
    if (expired) await age(admin, pr, 300)
    else assert.equal((await lease('release')).status, 201)
    const basis = await status()
    assert.deepEqual(basis.answers.map(a => a.item_id), ['yes'])
    assert.deepEqual(basis.declines.map(a => a.item_id), ['no'])
    const observe = async () => (await f.resolve(token, repo, pr)).access.snapshot
    f.state.snapshot.head.sha = 'd'.repeat(40)
    const middle = await observe()
    f.state.snapshot.head.sha = basis.head.sha
    const last = await observe()
    const result = expired
      ? await recoverAndClaim(recovery(f, pr, basis, await transfer(admin, pr), [middle, last]), 3)
      : await run(proposal(f, pr, basis, [middle, last]))
    assert.partialDeepStrictEqual(result, { status: 201, data: { target_epoch: 3 } })
    const targets = await pool.query('SELECT snapshot FROM targets WHERE pr=$1 AND sync_receipt=$2 ORDER BY target_epoch',
      [pr, (result.data as Receipt).receipt_id])
    assert.deepEqual(targets.rows, [{ snapshot: middle }, { snapshot: last }])
    const next = await status()
    assert.deepEqual(next.answers, [])
    assert.deepEqual(next.declines, basis.declines)
    assert.deepEqual(next.requests[0].items.map(i => i.state), ['unanswered', 'declined', 'unanswered'])
    assert.equal(next.requests[0].items[0].corrects_receipt, basis.answers[0].receipt_id)
    if (expired) await age(admin, pr, 300)
    const idle = expired ? await status() : next
    const snapshot = { ...last, source_revision: uuid() }
    f.targets.set(pr, snapshot)
    const edits = { observations: [{ before: idle.basis_revision, snapshot }] }
    if (expired) await conflict(recovery(f, pr, idle, await transfer(admin, pr), undefined, edits), recover)
    else await conflict(proposal(f, pr, idle, undefined, edits))
  })

  await t.test('S2/C2: every observation must preserve the source, destination and business conditions', async () => {
    for (const [pr, change, expired] of [[506, 'head'], [507, 'base'], [508, 'decisions'], [509, 'criteria'],
      [510, 'requirements'], [511, 'repo'], [526, 'head', true], [527, 'decisions', true], [528, 'criteria', true]] as const) {
      const { f, sync, start, status, conflict, recover } = setup(pr)
      const snapshot = f.state.snapshot
      if (change === 'requirements') {
        await pool.query('INSERT INTO repositories VALUES ($1) ON CONFLICT DO NOTHING', [repo])
        await pool.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,$2)', [repo, pr])
        await pool.query("INSERT INTO issues VALUES ($1,98,'v1')", [repo])
        await pool.query("INSERT INTO issue_pr VALUES ($1,98,$2,'requirement','explicit')", [repo, pr])
        snapshot.requirements = { 98: 'v1' }
      }
      if (expired) {
        await start()
        await age(admin, pr, 300)
      } else assert.equal((await sync()).status, 201)
      const basis = await status(), original = structuredClone(snapshot)
      snapshot.head.sha = 'd'.repeat(40)
      if (change === 'requirements') snapshot.requirements[98] = 'v2'
      else if (change === 'head' || change === 'base') snapshot[change].ref += '-other'
      else if (change === 'repo') snapshot.head.repo_id = '4'
      else snapshot[change] += '-other'
      const trail = [(await f.resolve(token, repo, pr)).access.snapshot]
      const reject = async (steps: typeof trail) => expired
        ? conflict(recovery(f, pr, basis, await transfer(admin, pr), steps), recover)
        : conflict(proposal(f, pr, basis, steps))
      if (change === 'requirements' || change === 'decisions') {
        // A clean final snapshot cannot hide a temporary change. Omitting it also leaves a gap.
        f.state.snapshot = original
        original.head.sha = 'e'.repeat(40)
        trail.push((await f.resolve(token, repo, pr)).access.snapshot)
        if (change === 'requirements' || expired) await reject(trail.slice(1))
      }
      await reject(trail)
      assert.partialDeepStrictEqual(await status(), { accepted_seq: 1, target_epoch: 1, basis_receipt: basis.basis_receipt })
    }
  })

  await t.test('S2: a new SHA cannot carry item edits, links, prior conditions or an old claim', async () => {
    const pr = 512
    const { f, scope, start, call, status, lease, conflict } = setup(pr)
    const owner = await start()
    await pool.query("INSERT INTO issues VALUES ($1,99,'v1')", [repo])
    const body = { ...current, ...request([{ ...one, required: false }]), command_id: uuid() }
    assert.equal((await call({ op: 'request', body })).status, 201)
    assert.equal((await lease('release')).status, 201)
    const basis = await status()
    f.state.snapshot.head.sha = 'd'.repeat(40)
    const { request_id, expected_seq } = basis.requests[0]
    const edit = { ...item, request_id, expected_seq, definition: one.definition, version: '2',
      conditions: 'other', proposal_ref: uuid() }
    const decision_ref = f.register({ ...scope, target_epoch: 1, ...edit, action: 'revise' })
    for (const delta of [{ items: [{ ...edit, decision_ref }] }, { links: { 99: 'reference' as const } },
      { issue_before: { 99: 'v1' } }, { claim_receipt: owner.receipt_id }]) {
      await conflict(proposal(f, pr, basis, undefined, delta))
    }
  })

  await t.test('D2/D5: revising a declined proposal preserves an ordinary refusal and rechecks both decisions', async () => {
    const pr = 580
    const { f, scope, start, status, call, conflict, saved } = setup(pr)
    const send = syncConditions(pool, f.resolve, 'expired_conditions')
    await start()
    const requestBody = { ...current, command_id: uuid(), ...request([one, two]) }
    const { request_id } = (await call({ op: 'request', body: requestBody })).data as Receipt
    assert.ok(request_id)
    const proposal_ref = uuid()
    for (const { item_id } of [one, two]) {
      const intent: Decision = { ...scope, target_epoch: 1, request_id, item_id, item_epoch: 1, kind: 'test',
        answer: 'decline', reason_code: 'user_declined', ...(item_id === one.item_id && { proposal_ref }) }
      const body: Input['body'] = { ...answer(intent, f.register(intent)), command_id: uuid() }
      assert.equal((await call({ op: 'answer', body })).status, 201)
    }
    await age(admin, pr, 300)
    const basis = await status(), proof = await transfer(admin, pr)
    const [proposalDecline, ordinary] = basis.declines
    const items = [one, two].map(({ item_id, definition, version }) => {
      const edit = { request_id, item_id, item_epoch: 1, expected_seq: basis.requests[0].expected_seq,
        definition, version, conditions: 'offline', ...(item_id === one.item_id
          ? { proposal_ref, corrects_receipt: proposalDecline.receipt_id } : { proposal_ref: uuid() }) }
      return { ...edit, decision_ref: f.register({ ...scope, target_epoch: 1, action: 'revise', ...edit }) }
    })
    const revise = (changes = items) => conditions(f, pr, basis, proof, undefined, { items: changes })
    await conflict(revise([{ ...items[0], proposal_ref: uuid() }]), send)
    await conflict(revise([{ ...items[1], corrects_receipt: ordinary.receipt_id }]), send)
    const missing = revise([items[0], { ...items[1], decision_ref: uuid() }])
    const denied = await send(missing)
    assert.partialDeepStrictEqual(denied, { status: 422, data: { outcome: 'rejected', error: 'missing_decision' } })
    assert.deepEqual(await status(), basis)
    const input = revise(), accepted = await send(input)
    assert.equal(accepted.status, 201)
    const next = await status()
    assert.deepEqual(next.declines, [ordinary])
    assert.deepEqual(next.requests[0].items.map(i => [i.item_epoch, i.state]), [[2, 'unanswered'], [2, 'declined']])
    assert.deepEqual(next.blockers.map(b => b.until), ['explicit_answer', 'explicit_answer_or_withdraw'])
    const before = await saved()
    for (const { decision_ref } of items) {
      const source = f.decisions.get(decision_ref)!
      f.decisions.delete(decision_ref)
      assert.deepEqual(await send(input), { status: 503, data: { error: 'unavailable' } })
      f.decisions.set(decision_ref, source)
    }
    assert.deepEqual(await send(input), { status: 200, data: { ...accepted.data, duplicate: true } })
    assert.deepEqual(await send(missing), { status: 200, data: { ...denied.data, duplicate: true } })
    assert.deepEqual(await saved(), before)
    assert.equal((await pool.query('SELECT FROM item_revisions WHERE pr=$1', [pr])).rowCount, 2)
  })

  await t.test('S3/C2: only an aligned expiry qualifies for recovery, never for ordinary resync', async () => {
    for (const [pr, state] of [[513, 'active'], [514, 'unknown'], [515, 'expired'], [516, 'moved']] as const) {
      const { f, start, call, status, run, recover, saved } = setup(pr)
      await start()
      if (state === 'moved') {
        const basis = await status()
        f.state.snapshot.head.ref += '-moved'
        const body = { ...current, command_id: uuid(), ...f.amend(pr, basis, []) }
        assert.equal((await call({ op: 'sync', body })).status, 201)
      }
      if (state === 'unknown' || state === 'expired') await age(admin, pr, state === 'expired' ? 300 : 90)
      const basis = await status()
      assert.equal(basis.owner, state === 'expired' || state === 'moved' ? null : 'dev')
      assert.equal(basis.generation, state === 'expired' ? 2 : 1)
      f.state.snapshot.head.sha = 'd'.repeat(40)
      const before = await saved()
      assert.equal(before.leases[0].released_at, null)
      const pending = proposal(f, pr, basis)
      assert.deepEqual(await run(pending), { status: 409, data: { error: 'stale_owner' } })
      assert.deepEqual(await saved(), before)
      if (state === 'moved') await age(admin, pr, 300)
      const input = recovery(f, pr, await status(), await transfer(admin, pr))
      if (state === 'expired') {
        await admin.query("UPDATE assignments SET restore_id='prior' WHERE pr=$1", [pr])
        const restored = await saved()
        assert.deepEqual(await run(pending), { status: 503, data: { error: 'unavailable' } })
        assert.deepEqual(await recover(input), { status: 503, data: { error: 'unavailable' } })
        assert.deepEqual(await saved(), restored)
      } else {
        const held = await saved()
        assert.deepEqual(await recover(input), { status: 409, data: { error: 'stale_owner' } })
        assert.deepEqual(await saved(), held)
      }
    }
  })

  await t.test('C2: recovery requires its own grant and stopped, clean work for this exact expiry', async () => {
    const pr = 529
    const { f, start, status, run, recover, saved, conflict } = setup(pr)
    const old = await start()
    await age(admin, pr, 301)
    const prior = await transfer(admin, pr)
    // A renewed deadline that differs only below JavaScript Date precision is a different expiry.
    await admin.query(`UPDATE assignments SET last_heartbeat_at=last_heartbeat_at+interval '1 microsecond',
      lease_expires_at=lease_expires_at+interval '1 microsecond' WHERE pr=$1`, [pr])
    const basis = await status(), proof = await transfer(admin, pr)
    f.state.snapshot.head.sha = 'd'.repeat(40)
    const before = await saved(), ordinary = proposal(f, pr, basis), input = recovery(f, pr, basis, proof)
    for (const token of [old.token, ordinary.token]) assert.equal((await recover({ ...input, token })).status, 403)
    assert.equal((await run({ ...ordinary, token: input.token })).status, 403)
    assert.equal((await run({ ...input, token: ordinary.token })).status, 403)
    assert.equal((await recover({ ...ordinary, token: input.token })).status, 403)
    assert.equal((await recover({ ...input, pr: pr + 1 })).status, 403)
    f.state.recovery!.sha = 'e'.repeat(40)
    assert.equal((await recover(input)).status, 503)
    delete f.state.recovery
    assert.equal((await recover(input)).status, 503)
    for (const stale of [prior, { ...proof, pr: pr + 1 }, { ...proof, generation: proof.generation + 1 },
      { ...proof, binding: { ...proof.binding, claim_receipt: uuid() } }])
      assert.deepEqual(await recover(recovery(f, pr, basis, stale)), { status: 409, data: { error: 'stale_owner' } })
    assert.deepEqual(await saved(), before)
    for (const work of ['preserved', 'unavailable'] as const)
      await conflict(recovery(f, pr, basis, { ...proof, work }), recover)
    await conflict(recovery(f, pr, basis, { ...proof, stopped: false }), recover)
  })

  await t.test('S3: unfinished measurements and plan reviews on older targets each block resync', async () => {
    for (const [pr, pending] of [[517, 'measurement'], [518, 'plan']] as const) {
      const { f, start, submit, call, register, status, conflict } = setup(pr)
      await start()
      if (pending === 'measurement') {
        const result = await submit()
        assert.ok(result.status === 201 && 'request_id' in result.data && result.data.request_id)
        const body = { ...current, ...item, request_id: result.data.request_id, command_id: uuid() }
        assert.equal((await call({ op: 'start', body })).status, 201)
      } else {
        const plan = await register(examplePlan(f, pr, (await status()).basis_receipt))
        await register(planRequest(f, pr, plan))
      }
      const first = await status()
      f.state.snapshot.head.sha = 'd'.repeat(40)
      const body = { ...current, command_id: uuid(), ...f.amend(pr, first, []) }
      assert.equal((await call({ op: 'sync', body })).status, 201)
      // Model a migrated PR with no assignment and work still running on epoch 1.
      await admin.query('DELETE FROM assignments WHERE repo_id=$1 AND pr=$2', [repo, pr])
      await admin.query('UPDATE pulls SET generation=0 WHERE repo_id=$1 AND pr=$2', [repo, pr])
      const basis = await status()
      assert.partialDeepStrictEqual(basis, { owner: null, generation: 0, target_epoch: 2 })
      f.state.snapshot.head.sha = 'e'.repeat(40)
      await conflict(proposal(f, pr, basis))
      assert.partialDeepStrictEqual(await status(), { accepted_seq: basis.accepted_seq, basis_receipt: basis.basis_receipt })
    }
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

  async function measurements(pr: number) {
    const context = setup(pr)
    const { start, submit, call } = context
    const old = await start()
    const { request_id } = (await submit()).data as Receipt
    assert.ok(request_id)
    const question = { ...item, request_id }
    async function begin(generation: number) {
      const r = await call({ op: 'start', body: { ...current, ...question, generation, command_id: uuid() } })
      assert.equal(r.status, 201)
      const { receipt_id, measurement_id } = r.data as Receipt
      assert.ok(measurement_id)
      return { kind: 'measurement', ...question, start_receipt: receipt_id, measurement_id,
        evidence_ref: uuid(), target_epoch: 1 } as const
    }
    const finish = (id: string, generation: number, who?: string, target_epoch = 1) => call({ op: 'result', id,
      body: { ...current, generation, target_epoch, command_id: uuid(), result: 'pass' } }, who)
    return { ...context, old, begin, finish }
  }

  await t.test('U1–3: match every unfinished measurement, keep the question open and fence late results', async () => {
    const pr = 560
    const { f, call, old, begin, finish, status } = await measurements(pr)
    const a = { ...await begin(1), mode: 'ended' as const, execution_id: uuid() }
    const b = { ...await begin(1), mode: 'not_started' as const }
    await age(admin, pr, 300)
    const proof = await transfer(admin, pr)
    const claim = (interrupts: (typeof a | typeof b)[], id?: string) =>
      f.tryClaim(pool, pr, 2, [{ ...proof, interrupts }], id)
    for (const invalid of [[], [a], [a, a], [a, b, b], [a, { ...b, measurement_id: a.measurement_id }]])
      assert.equal((await claim(invalid)).status, 409)
    assert.equal((await finish(a.measurement_id, 1)).status, 409)
    const cmd = uuid(), accepted = await claim([b, a], cmd)
    assert.equal(accepted.status, 201)
    assert.ok(accepted.receipt_id)
    assert.partialDeepStrictEqual(await claim([b, a], cmd), { status: 200, receipt_id: accepted.receipt_id })
    f.bind(pr, 3, accepted.receipt_id)
    const { rows } = await pool.query(`SELECT receipt_id,details->>'start_receipt' AS start FROM receipts
      WHERE pr=$1 AND operation='attempt_interrupt' ORDER BY event_seq`, [pr])
    assert.deepEqual(rows.map(r => r.start), [a.start_receipt, b.start_receipt])
    assert.equal((await call({ op: 'receipt', id: rows[0].receipt_id })).status, 404)
    assert.equal((await finish(a.measurement_id, 1, old.token)).status, 409)
    assert.equal((await finish(b.measurement_id, 3)).status, 409)
    assert.equal((await status()).requests[0].items[0].state, 'unanswered')
    assert.equal((await finish((await begin(3)).measurement_id, 3)).status, 201)
  })

  await t.test('C3: only complete evidence against the old SHA can interrupt a measurement', async () => {
    const pr = 561
    const { f, old, begin, finish, status, recover, conflict, recoverAndClaim } = await measurements(pr)
    const end = { ...await begin(1), mode: 'ended' as const, execution_id: uuid() }
    await age(admin, pr, 300)
    const basis = await status(), proof = await transfer(admin, pr)
    f.state.snapshot.head.sha = 'd'.repeat(40)
    await conflict(recovery(f, pr, basis, proof), recover)
    const complete = { ...proof, interrupts: [end] }
    await conflict(recovery(f, pr, basis, { ...complete, sha: f.state.snapshot.head.sha }), recover)
    await recoverAndClaim(recovery(f, pr, basis, complete), 2,
      { operation: 'attempt_interrupt', start_receipt: end.start_receipt })
    assert.equal((await finish(end.measurement_id, 1, old.token)).status, 409)
    assert.equal((await finish(end.measurement_id, 3, undefined, 2)).status, 409)
    const next = await status()
    assert.deepEqual(next.answers, [])
    assert.partialDeepStrictEqual(next.requests, [{ request_id: end.request_id,
      items: [{ ...item, required: true, state: 'unanswered' }] }])
    assert.deepEqual(next.blockers.map(b => b.code), ['unanswered'])
  })

  await t.test('C3: a permitted review ends on the old target, leaving findings open and approvals unusable', async () => {
    const pr = 562
    const { f, call, start, status, recoverAndClaim } = setup(pr)
    await start()
    const write: Parameters<typeof approved>[1] = async (op, body, id, who) => {
      const result = await call({ op, body, id }, who)
      assert.equal(result.status, 201, op + ' ' + JSON.stringify(result.data))
      return result.data as Receipt
    }
    await approved(f, write, status)
    const report_id = (await write('report', report(f, await status()))).receipt_id
    assert.equal((await status()).report.usable, true)
    async function launch() {
      const review = round(f, await status(), 'consistency')
      const id = (await write('review_start', review.start)).receipt_id
      const r = review.bind(id)
      const launch_receipt = (await write('review_launch', r.launch, id, r.launcher)).receipt_id
      return { id, r, launch_receipt, verify: review.verify }
    }
    const prior = await launch()
    const verdict = f.reviews.records.get(prior.r.result.result_ref)
    assert.ok(verdict?.type === 'result')
    verdict.verdict = 'changes_requested'
    verdict.findings = [{ finding_id: 'F1', reason: 'scope' }]
    prior.verify((await write('review_result', prior.r.result, prior.id, prior.r.reviewer)).receipt_id)
    const { id, r, launch_receipt } = await launch()
    const { termination_ref } = r.ended
    const proof = f.reviews.records.get(termination_ref)
    assert.ok(proof?.type === 'ended')
    const end = { mode: 'ended', launch_receipt, termination_ref, proof } as const
    const attempt = { kind: 'consistency', start_receipt: id, target_epoch: 1, evidence_ref: uuid(), end } as const
    await age(admin, pr, 300)
    const basis = await status(), observed = { ...await transfer(admin, pr), interrupts: [attempt] }
    f.state.snapshot.base.sha = 'd'.repeat(40)
    const result = await recoverAndClaim(recovery(f, pr, basis, observed), 2,
      { operation: 'review_interrupt', start_receipt: id })
    const next = await status()
    assert.partialDeepStrictEqual(next, { plan: { state: 'held', next: 'register' },
      reviews: { code: { verdict: 'approved', usable: false },
        consistency: { review_id: id, state: 'interrupted', reason: 'ended', usable: false,
          findings: [{ origin_id: prior.id, finding_id: 'F1' }] } },
      report: { report_id, usable: false, blockers: [
        { code: 'target_replaced', source: (result.data as Receipt).receipt_id },
      ] } })
    assert.ok(next.blocked.includes('merge') && next.blocked.includes('review_start'))
    assert.equal((await call({ op: 'review_result', id, body: r.result }, r.reviewer)).status, 403)
  })

  await t.test('B3: replacing a plan cannot confirm that its reviewer finished', async () => {
    const { start, f, status, register, lease } = setup(8)
    await start()
    const basis = (await status()).basis_receipt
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
    await f.claim(pool, 5, 2, 1, [], (await status()).basis_receipt)
    assert.equal((await call({ op: 'sync', body: { ...waiting, generation: 3 } })).status, 409)
    assert.equal((await call({ op: 'sync', body: { ...await proposal(), generation: 3 } })).status, 201)
    const replay = { op: 'request', body } as const
    assert.deepEqual(await call(replay, old.token), { status: 200, data: { ...accepted, duplicate: true } })
    const wrong = uuid()
    f.launchers.set(wrong, { ...(await f.resolve(old.token, repo, 5)).access.identity, agent: 'other' })
    assert.deepEqual(await call(replay, wrong), { status: 409, data: { error: 'conflict' } })
  })
})
