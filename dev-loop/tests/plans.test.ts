import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { makeApi } from '../src/api/index.js'
import type { Plan, Receipt, Status } from '../src/contracts/index.js'
import { service } from '../src/operations/service.js'
import { blockWriters } from './block-writers.js'
import { Fixtures, age, current, initial, one, repo, request, syncToken, token, transfer } from './fixtures.js'
import { apply, assignment, completion, examplePlan } from './plan-fixtures.js'
import { cluster, testClock, testPool } from './postgres.js'

test('Private plans on PostgreSQL', async t => {
  const pg = await cluster()
  const pool = testPool(pg.app)
  const admin = new Pool(pg.admin)
  const f = new Fixtures()
  const api = await makeApi(service(pool, f.resolve))
  t.after(async () => {
    try { await api.close(); await pool.end(); await admin.end() }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)
  const finding = { id: 'F1', condition: 'owner', example: 'old session', verify: 'two sessions' }

  async function start(pr: number) {
    const send = (body?: object, credential = f.token(pr), path = 'plans') => api.inject({
      url: '/v1/repos/' + repo + '/pulls/' + pr + '/' + path,
      method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + credential },
      payload: body && { command_id: randomUUID(), ...body },
    })
    async function call(body?: object, code = body ? 201 : 200, credential = f.token(pr), path = 'plans') {
      const res = await send(body, credential, path)
      assert.equal(res.statusCode, code, path + ' ' + res.body)
      assert.doesNotMatch(res.body, /return_scope|rejected_result/)
      return res.json<Receipt>()
    }
    const status = async () => (await send(undefined, f.token(pr), 'status')).json<Status>()
    const sync = await call(initial, 201, syncToken, 'targets/sync')
    await f.claim(pool, pr)
    const input = examplePlan(f, pr, sync.receipt_id)
    const plan = (await call(input)).receipt_id
    const first = assignment(f, pr, plan)
    const round = (await call(first)).receipt_id
    const finish = (r: ReturnType<typeof completion>, code?: number) => call(r.body, code, r.credential)
    return { send, call, status, finish, plan, round, basis: sync.receipt_id, first, input }
  }

  await t.test('A–G: only the assigned independent execution on the exact open request can return a verdict', async () => {
    const { call, status, plan, first, round, finish } = await start(11)
    const approved = completion(f, first.assignment_ref, round, { suggestions: ['optional'] })
    const unknown = { ...approved.body, result_ref: randomUUID() }
    const missing = await call(unknown, 422, approved.credential)
    assert.deepEqual(await call(undefined, 200, approved.credential, 'receipts/' + missing.receipt_id), missing)
    await call(approved.body, 403)
    f.state.identity.write = false
    try {
      await finish(approved, 403)
      const clock = await testClock(pg.app)
      clock.hold()
      await finish(approved, 403)
      assert.ok(await clock.resume())
    } finally { f.state.identity.write = true }
    await finish(completion(f, first.assignment_ref, round, {
      verdict: 'needs_user', questions: [{ id: 'Q', question: 'scope' }],
      findings: Array.from({ length: 100 }, (_, i) => ({ ...finding, id: String(i) })),
    }), 422)
    await call(undefined, 403, approved.credential, 'status')
    await call(initial, 403, approved.credential, 'targets/sync')
    await call({ ...approved.body, review_request_id: 'unknown' }, 403, approved.credential)
    for (const override of [{ target_epoch: 2 }, { generation: current.generation + 1 }]) {
      await call({ ...approved.body, ...override }, 409, approved.credential)
    }
    for (const override of [{ complete: false }, { fresh: false }, { read_only: false }, { inputs_verified: false },
      { findings: [finding] }, { plan_id: 'elsewhere' }]) {
      const bad = completion(f, first.assignment_ref, round)
      Object.assign(f.plans.records.get(bad.body.result_ref)!, override)
      await finish(bad, 422)
    }
    await finish(completion(f, first.assignment_ref, round, { reviewer: 'different' }), 409)
    const owner = f.owner(11)
    const session = (value: string) => admin.query('UPDATE assignments SET session=$1 WHERE pr=11', [value])
    await session('different')
    try { await finish(approved, 409) } finally { await session(owner.session) }
    const accepted = await finish(approved)
    const replay = await call({ ...approved.body, command_id: accepted.command_id }, 200, approved.credential)
    assert.deepEqual(replay, { ...accepted, duplicate: true })
    assert.equal((await status()).plan?.approval_receipt, accepted.receipt_id)
    await finish(approved, 409)
    await call(assignment(f, 11, plan, accepted.receipt_id, { reviewer: owner.session }), 422)
    const later = assignment(f, 11, plan, accepted.receipt_id)
    const second = (await call(later)).receipt_id
    await call({ ...approved.body, command_id: accepted.command_id }, 200, approved.credential)
    assert.equal((await status()).plan?.state, 'pending')
    const refusal = await finish(approved, 409)
    const other = completion(f, later.assignment_ref, second)
    for (const path of ['receipts/' + refusal.receipt_id, 'receipts?command_id=' + refusal.command_id]) {
      assert.deepEqual(await call(undefined, 200, approved.credential, path), refusal)
      await call(undefined, 403, other.credential, path)
      const actor = f.launchers.get(approved.credential)!
      const saved = { ...actor }
      actor.actor = 'different'
      await call(undefined, 403, approved.credential, path)
      actor.expires = 0
      await call(undefined, 401, approved.credential, path)
      Object.assign(actor, saved)
    }
    await call({ ...approved.body, command_id: refusal.command_id }, 200, approved.credential)
    const original = f.plans.records.get(approved.body.result_ref)!
    assert.ok(original.kind === 'result')
    f.plans.records.delete(approved.body.result_ref)
    await call(undefined, 503, approved.credential, 'receipts/' + refusal.receipt_id)
    await call(undefined, 503, approved.credential, 'receipts?command_id=' + refusal.command_id)
    await call({ ...approved.body, command_id: refusal.command_id }, 503, approved.credential)
    await call(undefined, 403, other.credential, 'receipts/' + refusal.receipt_id)
    f.plans.records.set(approved.body.result_ref, { ...original, reason: 'changed' })
    await call(undefined, 503, approved.credential, 'receipts/' + refusal.receipt_id)
    f.plans.records.set(approved.body.result_ref, original)
    assert.deepEqual(await call(undefined, 200, approved.credential, 'receipts/' + refusal.receipt_id), refusal)
    const reused = completion(f, later.assignment_ref, second, { execution_id: original.execution_id })
    const rejected = await finish(reused, 409)
    assert.equal(rejected.outcome, 'rejected')
    assert.deepEqual(await call(undefined, 200, reused.credential, 'receipts/' + rejected.receipt_id), rejected)
    f.plans.records.delete(reused.body.result_ref)
    await call(undefined, 503, reused.credential, 'receipts/' + rejected.receipt_id)
    await finish(other)
    f.plans.records.delete(approved.body.result_ref)
    assert.partialDeepStrictEqual((await status()).plan, { review_request_id: second, state: 'approved' })
    await call(undefined, 503, token, 'receipts/' + accepted.receipt_id)
    f.plans.records.delete(other.body.result_ref)
    assert.equal((await status()).plan?.state, 'held')
  })

  await t.test('An interrupted request rejects a fresh execution even if the owner still matches', async () => {
    const { first, round, finish } = await start(26)
    // Isolate the receipt check from the normal handoff's generation change.
    await admin.query(`
      WITH issued AS (UPDATE pulls SET next_seq=next_seq+1 WHERE repo_id=$1 AND pr=$2 RETURNING next_seq-1 AS seq)
      INSERT INTO receipts (repo_id,pr,receipt_id,command_id,event_seq,actor,operation,fingerprint,target_epoch,status,details)
      SELECT $1,$2,$3,$4,seq,'system','attempt_interrupt','fixture',1,201,$5 FROM issued`,
    [repo, 26, randomUUID(), '@interrupt:' + round, { kind: 'plan', start_receipt: round }])
    const denied = await finish(completion(f, first.assignment_ref, round), 409)
    assert.equal(denied.error, 'stale_plan')
  })

  await t.test('U4b: only one result or interruption can use an execution ID across PRs', async t => {
    async function expired(pr: number, retry = false) {
      const { call, plan, first, round } = await start(pr)
      function attempt(start_receipt: string, { assignment_ref }: typeof first) {
        const q = f.plans.records.get(assignment_ref)
        assert.ok(q?.kind === 'request')
        return { kind: 'plan', start_receipt, assignment_ref, target_epoch: q.target_epoch, plan_id: plan,
          launcher: q.launcher, reviewer: q.reviewer, evidence_ref: randomUUID() } as const
      }
      const attempts = [attempt(round, first)]
      if (retry) {
        const next = assignment(f, pr, plan, round)
        attempts.push(attempt((await call(next)).receipt_id, next))
      }
      await age(admin, pr, 300)
      const handoff = await transfer(admin, pr)
      return async (...ids: (string | null)[]) => {
        const interrupts = attempts.map((q, i) => ids[i] === null
          ? { ...q, mode: 'not_started' as const }
          : { ...q, mode: 'ended' as const, execution_id: ids[i] })
        const result = await f.tryClaim(pool, pr, 2, [{ ...handoff, interrupts }])
        return result.status
      }
    }
    const events = async (pr: number) => (await admin.query(`
      SELECT operation FROM receipts WHERE repo_id=$1 AND pr=$2 AND status=201
        AND operation IN ('claim','expire','attempt_interrupt') ORDER BY event_seq`, [repo, pr])).rows.map(r => r.operation)
    // Hold the first writer at its receipt. The others already hold different
    // parent rows and must wait for that execution before reading its history.
    const race = (writers: (() => Promise<number>)[]) => blockWriters(t, admin)(writers, undefined, async db => {
      const waiting = await db.query("SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted")
      assert.equal(waiting.rowCount, writers.length - 1)
    })
    const a = await expired(22), b = await expired(23), review = await start(24)
    const x = randomUUID(), y = randomUUID()
    const result = (execution_id: string) => completion(f, review.first.assignment_ref, review.round, { execution_id })
    const send = ({ body, credential }: ReturnType<typeof result>) => async () =>
      (await review.send(body, credential)).statusCode
    const reused = result(x)
    assert.deepEqual(await race([() => a(x), send(reused), () => b(x)]), [201, 409, 409])
    assert.deepEqual(await events(22), ['claim', 'attempt_interrupt', 'expire', 'claim'])
    assert.equal((await review.finish(reused, 409)).error, 'conflict')
    assert.equal(await b(x), 409)
    assert.deepEqual(await race([send(result(y)), () => b(y)]), [201, 409])
    assert.equal(await b(y), 409)
    assert.deepEqual(await events(23), ['claim'])
    assert.equal(await b(randomUUID()), 201)

    const both = await expired(25, true)
    const repeated = randomUUID()
    assert.equal(await both(repeated, repeated), 409)
    assert.deepEqual(await events(25), ['claim'])
    assert.equal(await both(repeated, randomUUID()), 201)
    assert.deepEqual(await events(25), ['claim', 'attempt_interrupt', 'attempt_interrupt', 'expire', 'claim'])
    const unstarted = await expired(27)
    assert.equal(await unstarted(null), 201)
    assert.deepEqual(await events(27), ['claim', 'attempt_interrupt', 'expire', 'claim'])
  })

  await t.test('A denied plan never falls back. Preserve F1 across a missing reference, new version and unfinished round', async () => {
    const pr = 12
    const { call, status, finish, basis, plan, first, round } = await start(pr)
    const approved = await finish(completion(f, first.assignment_ref, round))
    const assignment2 = assignment(f, pr, plan, approved.receipt_id)
    const second = (await call(assignment2)).receipt_id
    const bad = completion(f, assignment2.assignment_ref, second, { verdict: 'changes_requested', findings: [finding] })
    const change = await finish(bad)
    await call(assignment(f, pr, plan, change.receipt_id), 409)
    f.plans.records.delete(bad.body.result_ref)
    const held = (await status()).plan!
    assert.equal(held.state, 'held')
    assert.equal(held.approval_receipt, undefined)
    await call(undefined, 503, token, 'receipts/' + change.receipt_id)
    const updated = await call(examplePlan(f, pr, basis, held.plan_id, held.expected_plan))
    assert.equal(updated.plan_version, 2)
    const pending = { id: 'F1', request: second }
    const responses = [{ ...pending, response: 'scope fixed' }]
    let previous = updated.receipt_id
    for (let i = 0; i < 2; i++) {
      await call(assignment(f, pr, updated.receipt_id, previous), 422)
      const retry = assignment(f, pr, updated.receipt_id, previous, { responses })
      previous = (await call(retry)).receipt_id
      if (i === 0) continue
      await finish(completion(f, retry.assignment_ref, previous), 422)
      await finish(completion(f, retry.assignment_ref, previous, {
        checks: [{ ...pending, resolved: true, evidence: 'verified' }],
      }))
    }
    assert.equal((await status()).plan?.state, 'approved')
  })

  await t.test('Only the referenced item revision needs its original decision before acceptance', async () => {
    const pr = 20
    const { call, status, finish, plan, first, round } = await start(pr)
    const task = await call({ ...current, ...request() }, 201, f.token(pr), 'requests')
    const change = { request_id: task.request_id!, ...task.items![0], expected_seq: task.event_seq,
      proposal_ref: 'revise', definition: one.definition, version: one.version, conditions: 'new' }
    const choice = { repo_id: repo, pr, target_epoch: 1, action: 'revise', ...change } as const
    const ref = f.register(choice)
    const edit = f.amend(pr, await status(), [{ ...change, decision_ref: ref }])
    const basis = await call({ ...current, ...edit }, 201, f.token(pr), 'targets/sync')
    f.decisions.delete(ref)
    const prior = await finish(completion(f, first.assignment_ref, round))
    f.decisions.set(ref, choice)
    const input = examplePlan(f, pr, basis.receipt_id, plan, prior.receipt_id)
    const proof = f.plans.records.get(input.plan_ref)!
    assert.ok(proof.kind === 'register')
    proof.point.items.push({ request_id: task.request_id!, item_id: one.item_id, item_epoch: 2 })
    f.plans.trails.set(input.plan_ref, [proof.point])
    const q = assignment(f, pr, (await call(input)).receipt_id)
    const result = completion(f, q.assignment_ref, (await call(q)).receipt_id)
    f.decisions.delete(ref)
    await finish(result, 503)
    f.decisions.set(ref, choice)
    await finish(result)
  })

  await t.test('Only confirmed answers may advance evidence without revising a waiting plan', async () => {
    const pr = 13
    const { call, status, finish, plan, first, round, input } = await start(pr)
    const question = { id: 'Q1', request: round }
    const wait = await finish(completion(f, first.assignment_ref, round, {
      verdict: 'needs_user', questions: [{ id: 'Q1', question: 'confirm scope' }],
    }))
    assert.equal((await status()).plan?.state, 'needs_user')
    const decision = { ...question, repo_id: repo, pr, source: 'decision', target_epoch: 1,
      version: 'd1', conclusion: 'allow' as const }
    const retry = (evidence_revision = 'S1') => assignment(f, pr, plan, wait.receipt_id, {
      evidence_revision,
      responses: [{ ...question, response: 'retain scope', decision }],
    })
    for (const other of [{ id: 'Q2' }, { request: 'unknown' }, { version: 'd2' }, { pr: 14 }, { conclusion: 'decline' }]) {
      f.plans.decisions.set(decision.source, Object.assign({ ...decision }, other))
      await call(retry(), 422)
    }
    f.plans.decisions.set(decision.source, decision)
    const trail = f.plans.trails.get(input.plan_ref)!
    const answer = { ...trail[0], evidence_revision: 'S2', decisions: [decision] }
    trail.push({ ...answer, sources: [{ source: 'other', version: '2' }] })
    await call(retry('S2'), 409)
    trail[1] = answer
    assert.equal((await status()).plan?.next, 'request')
    await call(retry(), 409)
    const again = retry('S2')
    const next = await call(again)
    const result = completion(f, again.assignment_ref, next.receipt_id, {
      checks: [{ ...question, resolved: true, evidence: 'same terms' }],
    })
    const delivery = { ...result.body, command_id: randomUUID() }
    f.plans.decisions.delete(decision.source)
    assert.equal((await status()).plan?.next, 'restore_source')
    await call(delivery, 503, result.credential)
    await call(undefined, 404, result.credential, 'receipts?command_id=' + delivery.command_id)
    f.plans.decisions.set(decision.source, decision)
    const approved = await call(delivery, 201, result.credential)
    assert.equal((await status()).plan?.state, 'approved')
    const followup = assignment(f, pr, plan, approved.receipt_id, { evidence_revision: 'S2' })
    const reopened = await call(followup)
    await finish(completion(f, followup.assignment_ref, reopened.receipt_id))
    assert.equal((await status()).plan?.state, 'approved')
    f.plans.decisions.delete(decision.source)
    assert.equal((await status()).plan?.state, 'held')
    f.plans.decisions.set(decision.source, decision)
    const approvedAgain = await status()
    assert.equal(approvedAgain.plan?.state, 'approved')
    const retryReview = assignment(f, pr, plan, approvedAgain.plan!.expected_plan, { evidence_revision: 'S2' })
    const attempt = await call(retryReview)
    const original = f.plans.records.get(again.assignment_ref)!
    f.plans.records.delete(again.assignment_ref)
    f.plans.decisions.set(decision.source, { ...decision, version: 'd2' })
    assert.equal((await status()).plan?.next, 'register')
    f.plans.records.set(again.assignment_ref, original)
    await finish(completion(f, retryReview.assignment_ref, attempt.receipt_id), 409)
    f.plans.decisions.set(decision.source, decision)
    assert.partialDeepStrictEqual((await status()).plan, { reason: 'decision_changed', next: 'register' })
  })

  await t.test('Answer order may vary across observations, but request, question and evidence must match', async () => {
    const pr = 21
    const { call, status, finish, plan, first, round, input } = await start(pr)
    const trail = f.plans.trails.get(input.plan_ref)!
    const questions = [{ id: 'Q1', question: 'scope' }, { id: 'Q2', question: 'cost' }]
    function response(request: string, id: string) {
      const decision = { repo_id: repo, pr, target_epoch: 1, request, id,
        version: '1', source: randomUUID(), conclusion: 'allow' as const }
      f.plans.decisions.set(decision.source, decision)
      return { request, id, response: 'unchanged', decision }
    }
    const wait = await finish(completion(f, first.assignment_ref, round, {
      verdict: 'needs_user', questions: questions.slice(0, 1),
    }))
    const old = response(round, 'Q1')
    trail.push({ ...trail[0], evidence_revision: 'S2', decisions: [old.decision] })
    const next = assignment(f, pr, plan, wait.receipt_id, { evidence_revision: 'S2', responses: [old] })
    const second = (await call(next)).receipt_id
    const again = await finish(completion(f, next.assignment_ref, second, {
      verdict: 'needs_user', questions, checks: [{ request: round, id: 'Q1', resolved: true, evidence: 'checked' }],
    }))
    const q1 = response(second, 'Q1'), q2 = response(second, 'Q2')
    const retry = (answer = q2) => assignment(f, pr, plan, again.receipt_id, {
      evidence_revision: 'S4', responses: [answer, q1],
    })
    trail.push({ ...trail[0], evidence_revision: 'S3', decisions: [q2.decision, old.decision] })
    const latest = [q1.decision, q2.decision, old.decision]
    trail.push({ ...trail[0], evidence_revision: 'S4', decisions: latest })
    for (const decisions of [latest.slice(0, 2), [...latest, q1.decision],
      [q1.decision, response(second, 'Q2').decision, old.decision]]) {
      trail[3].decisions = decisions
      await call(retry(), 409)
    }
    trail[3].decisions = latest
    assert.equal((await status()).plan?.next, 'request')
    await call(retry(response(second, 'Q2')), 422)
    const accepted = retry()
    await finish(completion(f, accepted.assignment_ref, (await call(accepted)).receipt_id, {
      checks: questions.map(({ id }) => ({ request: second, id, resolved: true, evidence: 'checked' })),
    }))
    assert.equal((await status()).plan?.state, 'approved')
  })

  await t.test('Reference-only sync leaves a pending or approved review intact. Apply consecutive source changes once', async () => {
    const pr = 14
    const { call, status, finish, first, round, input, plan } = await start(pr)
    await admin.query("INSERT INTO issues VALUES ($1,98,'v1') ON CONFLICT DO NOTHING", [repo])
    async function reference(role: 'reference' | null) {
      const proof = f.amend(pr, await status(), [], undefined, { 98: role })
      return (await call({ ...current, ...proof }, 201, f.token(pr), 'targets/sync')).receipt_id
    }
    await reference('reference')
    const approved = await finish(completion(f, first.assignment_ref, round))
    const basis = await reference(null)
    const saved = (await status()).plan!
    assert.equal(saved.approval_receipt, approved.receipt_id)
    assert.equal(saved.applied_receipt, undefined)
    const trail = f.plans.trails.get(input.plan_ref)!
    const advance = (version: string, premise = 'scope-1') =>
      trail.push({ ...trail[0], evidence_revision: version, premise, sources: [{ source: 'docs', version }] })
    advance('S2')
    assert.equal((await status()).plan?.next, 'apply')
    const firstApply = apply(f, pr, plan, approved.receipt_id, basis, trail)
    const accepted = await call(firstApply)
    await call(apply(f, pr, plan, approved.receipt_id, basis, trail, accepted.receipt_id), 409)
    advance('S3')
    await call(apply(f, pr, plan, approved.receipt_id, basis, [trail[0], trail[2]], accepted.receipt_id), 422)
    const end = await call(apply(f, pr, plan, approved.receipt_id, basis, trail.slice(1), accepted.receipt_id))
    assert.equal((await status()).plan?.applied_receipt, end.receipt_id)
    advance('S4', 'new-cost')
    advance('S5')
    assert.equal((await status()).plan?.next, 'register')
    await call(apply(f, pr, plan, approved.receipt_id, basis, trail.slice(2), end.receipt_id), 409)
  })

  await t.test('A planned push needs evidence. A second review binds to the updated target', async () => {
    const pr = 15
    const { call, status, finish, first, plan, input, round } = await start(pr)
    const approved = await finish(completion(f, first.assignment_ref, round))
    const before = await status()
    f.state.snapshot.head.sha = 'f'.repeat(40)
    assert.equal((await status()).plan?.next, 'sync')
    const sync = await call({ ...current, ...f.amend(pr, before, []) }, 201, f.token(pr), 'targets/sync')
    const trail = f.plans.trails.get(input.plan_ref)!
    trail.push({ ...trail[0], target_epoch: 2 })
    const applied = await call(apply(f, pr, plan, approved.receipt_id, sync.receipt_id, trail))
    const again = assignment(f, pr, plan, applied.receipt_id, { target_epoch: 2 })
    const accepted = await call(again)
    await finish(completion(f, again.assignment_ref, accepted.receipt_id))
    const updated = (await status()).plan!
    assert.equal(updated.state, 'approved')
    assert.equal(updated.target_epoch, 2)
    assert.equal(updated.plan_version, 1)
  })

  await t.test('A new version cannot bypass the current issue scope or import another PR’s evidence', async () => {
    const pr = 17
    await admin.query("INSERT INTO issues VALUES ($1,98,'v1') ON CONFLICT DO NOTHING", [repo])
    await admin.query('INSERT INTO pulls(repo_id,pr) VALUES ($1,17),($1,18)', [repo])
    await admin.query("INSERT INTO issue_pr VALUES ($1,98,17,'requirement','explicit'),($1,98,18,'requirement','explicit')", [repo])
    f.state.snapshot.requirements = { 98: 'v1' }
    try {
      const first = await start(pr)
      const other = await start(18)
      const original = examplePlan(f, pr, first.basis, first.plan, first.round)
      await other.call({ ...original, basis_receipt: other.basis, previous_plan_id: other.plan, expected_plan: other.round }, 422)
      const proposed = f.plans.records.get(original.plan_ref)!
      assert.ok(proposed.kind === 'register')
      proposed.point.requirements = {}
      f.plans.trails.set(original.plan_ref, [proposed.point])
      await first.call(original, 422)
      assert.equal((await first.status()).plan?.expected_plan, first.round)
      assert.equal((await other.status()).plan?.expected_plan, other.round)
    } finally {
      f.state.snapshot.requirements = {}
    }
  })

  await t.test('Lost COMMIT response on a late return is recovered only as the same rejection', async t => {
    const pr = 19
    const { plan, call, first, round, status } = await start(pr)
    const late = completion(f, first.assignment_ref, round)
    const newer = await call(assignment(f, pr, plan, round))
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
    const body = { ...late.body, command_id: randomUUID() } as Plan
    const recovered = await service(isolated, f.resolve)({ op: 'plan', repo_id: repo, pr, token: late.credential, body })
    assert.equal(recovered.status, 200)
    const denied = await call(undefined, 200, late.credential, 'receipts?command_id=' + body.command_id)
    assert.equal(denied.outcome, 'rejected')
    assert.deepEqual(recovered.data, { ...denied, duplicate: true })
    assert.equal((await status()).plan?.expected_plan, newer.receipt_id)
  })

  await t.test('Only one concurrent operation wins. Recheck authorization before commit', async t => {
    const pr = 16
    const { call, send, status, finish, plan, first, round, basis } = await start(pr)
    const old = completion(f, first.assignment_ref, round)
    const again = assignment(f, pr, plan, round)
    const both = await Promise.all([send(old.body, old.credential), send(again)])
    assert.deepEqual(both.map(r => r.statusCode).sort(), [201, 409])
    const approved = both[0].statusCode === 201
    assert.equal((await status()).plan?.state, approved ? 'approved' : 'pending')
    const latest = approved ? assignment(f, pr, plan, both[0].json().receipt_id) : again
    const next = approved ? await call(latest) : both[1].json<Receipt>()
    const assign = latest.assignment_ref
    const result = completion(f, assign, next.receipt_id)
    const blocker = await admin.connect()
    try {
      for (const loss of ['restore', 'credential']) {
        await blocker.query('BEGIN')
        await blocker.query('LOCK TABLE plan_results IN SHARE MODE')
        const pending = finish(result, loss === 'restore' ? 409 : 401)
        await t.waitFor(async () => {
          assert.ok((await blocker.query('SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))')).rowCount)
        })
        if (loss === 'restore') await blocker.query("UPDATE deployment SET restore_id='new'")
        else f.launchers.delete(result.credential)
        await blocker.query('COMMIT')
        await pending
        await admin.query("UPDATE deployment SET restore_id='initial'")
      }
    } finally {
      await blocker.query('ROLLBACK')
      blocker.release()
    }
    assert.equal((await status()).plan?.expected_plan, next.receipt_id)
    const valid = completion(f, assign, next.receipt_id)
    const racing = await Promise.all([send(valid.body, valid.credential), send(valid.body, valid.credential)])
    assert.deepEqual(racing.map(r => r.statusCode).sort(), [201, 409])
    const cursor = (await status()).plan!.expected_plan
    const revisions = await Promise.all([1, 2].map(() => send(examplePlan(f, pr, basis, plan, cursor))))
    assert.deepEqual(revisions.map(r => r.statusCode).sort(), [201, 409])
    assert.equal((await status()).plan?.plan_version, 2)
  })
})
