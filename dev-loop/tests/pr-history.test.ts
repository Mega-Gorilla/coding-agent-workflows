import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { historyQuery, validPage, type HistoryQuery } from '../src/contracts/browse.js'
import type { Body, Input, Op, Receipt, Status } from '../src/contracts/index.js'
import { reader } from '../src/operations/browse.js'
import { atomic } from '../src/operations/common.js'
import { prHistory } from '../src/operations/pr-history.js'
import { service } from '../src/operations/service.js'
import { guarded, type ReadOptions } from '../src/rules/read.js'
import { age, answer, current, decision, Fixtures, initial, item, one, two, repo, request, syncToken, token, transfer } from './fixtures.js'
import { apply, assignment, completion, examplePlan } from './plan-fixtures.js'
import { cluster, testClock, testPool } from './postgres.js'
import { approved, report } from './report-fixtures.js'
import { round } from './review-fixtures.js'

test('H2–H4 PR history retains accepted evidence separately from present applicability', async t => {
  const pg = await cluster()
  const pool = testPool(pg.app), admin = new Pool(pg.admin)
  t.after(async () => {
    try { await pool.end(); await admin.end() }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)
  await pool.query('INSERT INTO repositories VALUES ($1)', [repo])
  await pool.query("INSERT INTO issues VALUES ($1,7,'v1'),($1,8,'v1'),($1,9,'v1')", [repo])

  async function setup(pr: number) {
    const f = new Fixtures()
    f.state.snapshot.requirements = { 7: 'v1', 8: 'v1' }
    await pool.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,$2)', [repo, pr])
    await pool.query(`INSERT INTO issue_pr VALUES ($1,7,$2,'requirement','explicit'),
      ($1,8,$2,'requirement','explicit'),($1,9,$2,'reference','explicit')`, [repo, pr])
    const perform = service(pool, f.resolve)
    const scope = { repo_id: repo, pr, target_epoch: 1 }
    async function call<T = Receipt>(op: Op, body?: Body, id?: string, who = f.token(pr), expected = body ? 201 : 200) {
      const result = await perform({ repo_id: repo, pr, token: who, op, body, id })
      assert.equal(result.status, expected, op + ' ' + JSON.stringify(result.data))
      return result.data as T
    }
    const status = () => call<Status>('status')
    const full = f.readOptions(process.env.DL_TMP!)
    async function search(query: HistoryQuery, options = full) {
      const page = await reader(pool, f.resolve, options)({ op: 'history', token, repo_id: repo, query: { pr, ...query } })
      assert.ok(validPage(page, query.limit))
      return page
    }
    const write = (op: Op, body: object, id?: string) =>
      call(op, { ...current, command_id: uuid(), ...body } as Body, id)
    async function read(partial = false) {
      const s = partial ? undefined : await status()
      const rows = await atomic(pool, async db => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
        const facts = await prHistory(db, repo, pr, s)
        return facts.map(row => ({ ...row, sources: row.sources.map(source => source.receipt_id) }))
      })
      const items = rows.map(({ sources, ...item }) => item)
      assert.ok(validPage({ total: items.length, items, next: null, as_of: new Date().toISOString() }, 100))
      assert.ok(items.every(r => r.pr === pr && !r.issues?.includes(9)))
      if (partial) assert.ok(items.every(r => r.state === 'unknown' && !r.successor_receipt && !r.successor_id && !r.sha))
      const at = (receipt: Receipt) => rows.find(r => r.receipt_id === receipt.receipt_id)!
      return { rows, at }
    }
    await call('sync', { ...initial, command_id: uuid() }, undefined, syncToken)
    await f.claim(pool, pr)
    return { call, write, status, read, search, full, f, scope }
  }

  await t.test('The destination, origin, carried decline and explicit correction remain distinct', async () => {
    const { read, write, search, f, scope, call } = await setup(42)
    const registration = request([{ ...one, issue: 7, version: 'private version', definition: 'private definition' }])
    const a = await write('request', registration), b = await write('request', registration)
    const start = await write('start', { ...item, request_id: a.request_id })
    const result = await write('result', { result: 'pass' }, start.measurement_id)
    const decline = { ...item, request_id: a.request_id!, kind: 'test', answer: 'decline',
      reason_code: 'user_declined' } as const
    const original = await write('answer', { ...decline, decision_ref: f.register({ ...scope, ...decline }) })
    async function accept(target: Receipt, corrects?: Receipt) {
      const intent = { ...decision(scope.pr, target.request_id!, result.receipt_id),
        ...(corrects && { corrects_receipt: corrects.receipt_id }) }
      return write('answer', answer(intent, f.register(intent)))
    }
    const accepted = await accept(b)
    const rejected = await call('answer', { ...current, ...decline, command_id: uuid(), decision_ref: uuid() },
      undefined, f.token(scope.pr), 409)
    const time = '2025-10-13T02:03:04.123456Z'
    await admin.query('UPDATE receipts SET recorded_at=$1 WHERE repo_id=$2 AND pr=$3 AND receipt_id=$4',
      [time, repo, scope.pr, original.receipt_id])
    const before = await read()
    assert.equal(before.at(rejected), undefined)
    assert.equal(before.rows.length, 6)
    assert.partialDeepStrictEqual(before.at(original), { recorded_at: time, state: 'declined', summary: '辞退',
      issues: [7], reason: 'user_declined', actor: 'dev' })
    assert.equal(before.at(original).checked_at, undefined)
    assert.partialDeepStrictEqual(before.at(accepted), { request_id: b.request_id, origin_request: a.request_id,
      start_receipt: start.receipt_id, measurement_receipt: result.receipt_id, state: 'answered' })
    assert.deepEqual(new Set(before.at(accepted).sources),
      new Set([a.receipt_id, b.receipt_id, start.receipt_id, result.receipt_id]))
    assert.deepEqual(new Set(before.rows.filter(r => r.run_id === start.measurement_id).map(r => r.receipt_id)),
      new Set([start.receipt_id, result.receipt_id, accepted.receipt_id]))
    assert.ok(!JSON.stringify(before.rows).includes('private'))

    const correction = { corrects_receipt: a.receipt_id, expected_seq: original.event_seq }
    const decision_ref = f.register({ ...scope, ...correction, action: 'reissue', request_id: a.request_id! })
    const c = await write('request', { ...registration, ...correction, decision_ref })
    const carried = await read()
    assert.partialDeepStrictEqual(carried.at(a), { successor_id: c.request_id, successor_receipt: c.receipt_id })
    assert.partialDeepStrictEqual(carried.at(c), { action: 'reissue', previous_request: a.request_id, state: 'declined' })
    assert.equal(carried.at(original).state, 'declined')
    const next = await accept(c, original)
    const after = await read()
    assert.partialDeepStrictEqual(after.at(original), { state: 'superseded', successor_receipt: next.receipt_id })
    assert.partialDeepStrictEqual(after.at(next), { state: 'answered', corrects_receipt: original.receipt_id })
    assert.equal(after.rows.some(r => r.state === 'declined'), false)
    assert.equal((await search({ answer: 'decline', state: 'declined' })).total, 0)
    const past = await search({ q: '辞退', from: time, to: '2025-10-13T02:03:04.123457Z' })
    assert.equal(past.total, 1)
    assert.equal(past.items[0].receipt_id, original.receipt_id)
    assert.equal(past.items[0].successor_receipt, next.receipt_id)
    assert.equal((await search({ q: 'private' })).total, 0)
    assert.deepEqual((await read(true)).at(original).sources, [a.receipt_id])
    f.state.snapshot.head.sha = 'd'.repeat(40)
    assert.equal((await read()).at(next).state, 'unanswered')
  })

  await t.test('Two revisions at the same sync retain their original Issues and edition links', async () => {
    const { read, write, status, search, f, scope } = await setup(43)
    const a = await write('request', request([{ ...one, issue: 7 }]))
    const b = await write('request', request())
    const proposal_ref = uuid()
    const decline = { ...item, request_id: a.request_id!, kind: 'test', answer: 'decline',
      reason_code: 'user_declined', proposal_ref } as const
    const original = await write('answer', { ...decline, decision_ref: f.register({ ...scope, ...decline }) })
    const before = await status()
    const edits = before.requests.map(({ request_id, expected_seq }) => {
      const edit = { ...item, request_id, expected_seq, definition: one.definition, conditions: one.conditions,
        version: '2', issue: 8, condition_version: 'v1', ...(request_id === a.request_id
          ? { proposal_ref, corrects_receipt: original.receipt_id } : { proposal_ref: uuid() }) }
      return { ...edit, decision_ref: f.register({ ...scope, ...edit, action: 'revise' }) }
    })
    f.state.checked_at = '2026-12-09T12:00:00+09:00'
    const sync = await write('sync', f.amend(scope.pr, before, edits))
    const close = { action: 'withdraw', expected_seq: sync.event_seq, corrects_receipt: a.receipt_id } as const
    const decision_ref = f.register({ ...scope, ...close, request_id: a.request_id! })
    const end = await write('request', { ...close, decision_ref })
    const { rows, at } = await read()
    assert.deepEqual(at(a).issues, [7])
    assert.equal(at(b).issues, undefined)
    assert.partialDeepStrictEqual(at(original), { issues: [7], successor_receipt: sync.receipt_id, state: 'superseded' })
    const amended = rows.filter(r => r.receipt_id === sync.receipt_id)
    assert.equal(amended.length, 2)
    assert.deepEqual(new Set(amended.map(r => r.request_id)), new Set([a.request_id, b.request_id]))
    for (const r of amended) assert.partialDeepStrictEqual(r, { kind: 'revision', checked_at: '2026-12-09T03:00:00.000Z',
      prior_epoch: 1, item_epoch: 2, issues: [8], state: r.request_id === a.request_id ? 'withdrawn' : 'unanswered' })
    assert.partialDeepStrictEqual(at(end), { issues: [8], action: 'withdraw', item_epoch: 2, state: 'withdrawn' })
    const query = { kind: 'revision', issue: 8, limit: 1 } as const
    const first = await search(query)
    assert.equal(first.total, 2)
    assert.ok(first.next)
    const second = await search({ ...query, after: first.next })
    assert.equal(second.next, null)
    assert.deepEqual(new Set([...first.items, ...second.items].map(r => r.request_id)),
      new Set([a.request_id, b.request_id]))
    const partial = f.readOptions(process.env.DL_TMP!)
    const view = await partial.resolve(token, repo)
    const grants = new Set(rows.flatMap(r => [r.receipt_id, ...r.sources]))
    const limitedSearch = () => search(query, { ...partial, resolve: async () => ({
      ...view, pr: () => grants, issue: n => n !== 7,
    }) })
    const limited = await limitedSearch()
    assert.equal(limited.total, 1)
    assert.equal(limited.items[0].request_id, b.request_id)
    assert.ok(!JSON.stringify(limited).includes(original.receipt_id))
    f.decisions.delete(edits.find(e => e.request_id === a.request_id)!.decision_ref)
    assert.deepEqual((await limitedSearch()).items, limited.items)
    f.decisions.delete(edits.find(e => e.request_id === b.request_id)!.decision_ref)
    assert.equal((await limitedSearch()).total, 0)
  })

  await t.test('Adopting a measurement requires both revisions even when they share one receipt', async () => {
    const { read, write, status, search, f, scope, full } = await setup(74)
    const a = await write('request', request()), b = await write('request', request())
    const before = await status()
    const edits = before.requests.map(({ request_id, expected_seq }) => {
      const edit = { ...item, request_id, expected_seq, definition: one.definition,
        conditions: one.conditions, version: '2', proposal_ref: uuid() }
      return { ...edit, decision_ref: f.register({ ...scope, ...edit, action: 'revise' }) }
    })
    await write('sync', f.amend(scope.pr, before, edits))
    const start = await write('start', { ...item, request_id: a.request_id, item_epoch: 2 })
    const result = await write('result', { result: 'pass' }, start.measurement_id)
    const choice = { ...decision(scope.pr, b.request_id!, result.receipt_id), item_epoch: 2 }
    await write('answer', answer(choice, f.register(choice)))
    const grants = new Set((await read(true)).rows.map(r => r.receipt_id))
    const view = await full.resolve(token, repo)
    const partial = { ...full, resolve: async () => ({ ...view, pr: () => grants }) }
    const adopted = () => search({ kind: 'answer' }, partial)
    assert.equal((await adopted()).total, 1)
    for (const { decision_ref } of edits) {
      const proof = f.decisions.get(decision_ref)!
      f.decisions.delete(decision_ref)
      assert.equal((await adopted()).total, 0)
      f.decisions.set(decision_ref, proof)
    }
  })

  await t.test('A hidden sibling does not hide an independently readable decision', async () => {
    const { write, search, f, full, scope } = await setup(70)
    const registration = await write('request', request([{ ...one, issue: 7 }, { ...two, issue: 8 }]))
    const decline = { ...item, item_id: two.item_id, request_id: registration.request_id!,
      kind: 'test', answer: 'decline', reason_code: 'user_declined' } as const
    const reply = await write('answer', { ...decline, decision_ref: f.register({ ...scope, ...decline }) })
    const view = await full.resolve(token, repo)
    view.pr = () => new Set([registration.receipt_id, reply.receipt_id])
    view.issue = n => n === 8
    const partial = { ...full, resolve: async () => view }
    const visible = await search({}, partial)
    assert.deepEqual(visible.items.map(r => [r.item_id, r.state, r.kind]),
      [['V2', 'unknown', 'answer'], ['V2', 'unknown', 'request']])
    assert.equal((await search({ issue: 7 }, partial)).total, 0)
  })

  await t.test('An approved excerpt is searchable alongside a fixed reason', async () => {
    const { write, search, f, full, scope } = await setup(71)
    const registration = await write('request', request())
    const decline = { ...item, request_id: registration.request_id!, kind: 'test', answer: 'decline',
      reason_code: 'user_declined' } as const
    const reply = await write('answer', { ...decline, decision_ref: f.register({ ...scope, ...decline }) })
    const view = await full.resolve(token, repo)
    const query = { answer: 'decline', q: '二重投稿' } as const
    assert.equal((await search(query)).total, 0)
    view.excerpt = row => row.receipt_id === reply.receipt_id ? '二重投稿を避ける' : undefined
    const visible = await search(query, { ...full, resolve: async () => view })
    assert.equal(visible.total, 1)
    assert.equal(visible.items[0].reason, 'user_declined')
    assert.equal(visible.items[0].excerpt, '二重投稿を避ける')
  })

  await t.test('Issue search does not need observations for unrelated PRs', async () => {
    const { write, f, full } = await setup(72)
    const registration = await write('request', request([{ ...one, issue: 7 }]))
    await pool.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,73)', [repo])
    const view = await full.resolve(token, repo)
    view.pr = n => n === 72 || n === 73 ? 'full' : undefined
    const browse = reader(pool, async (who, id, pr) => {
      if (pr === 73) throw new Error('unrelated PR unavailable')
      return f.resolve(who, id, pr)
    }, { ...full, resolve: async () => view })
    const result = await browse({ op: 'history', token, repo_id: repo, query: { issue: 7 } })
    assert.ok('items' in result)
    assert.deepEqual(result.items.map(r => r.receipt_id), [registration.receipt_id])
  })

  await t.test('Plan, review and report editions retain verdicts through a hold and replacement', async t => {
    const { read, write, call, status, f, scope, search, full } = await setup(44)
    await approved(f, call, status)
    const s = await status()
    const registration = report(f, s)
    const accepted = await call('report', registration)
    const initial = await read()
    const plan = initial.rows.filter(r => r.kind === 'plan')
    assert.equal(plan.length, 3)
    assert.ok(plan.every(r => r.state === 'approved' && r.plan_version === 1))
    assert.equal(plan.filter(r => r.run_kind === 'plan').length, 1)
    assert.equal(plan.find(r => r.verdict)?.actor, 'launcher')
    for (const kind of ['code', 'consistency'] as const) {
      const review = s.reviews![kind]
      const phases = initial.rows.filter(r => r.review_kind === kind)
      assert.equal(phases.length, 3)
      assert.equal(phases.find(r => r.action === 'start')!.run_id, undefined)
      const returned = phases.find(r => r.action === 'result')!
      assert.equal(returned.run_id, phases.find(r => r.action === 'launch')!.run_id)
      assert.partialDeepStrictEqual(returned, { review_id: review.review_id, run_kind: 'review', verdict: 'approved',
        actor: 'codex', state: review.state, plan_id: s.plan!.plan_id, plan_version: 1, issues: [7, 8] })
      assert.ok(initial.at(accepted).sources.includes(returned.receipt_id))
    }
    assert.partialDeepStrictEqual(initial.at(accepted), { state: 'valid', report_id: accepted.receipt_id,
      code_review_id: s.reviews!.code.review_id, consistency_review_id: s.reviews!.consistency.review_id })
    assert.doesNotMatch(JSON.stringify(initial.rows), /allowed|content_hash|launch-process|publisher|agent|proof/)
    const query = { kind: 'plan', limit: 1 } as const
    const { next: cursor } = await search(query)
    assert.ok(cursor)
    // Queue expiry on the only connection, between projection and recheck.
    const readers = testPool({ ...pg.app, max: 1 })
    t.after(() => readers.end())
    try {
      const view = await full.resolve(token, repo)
      let expired: Promise<void> | undefined
      view.excerpt = () => { expired ??= age(readers, scope.pr, 300); return undefined }
      const browse = reader(readers, f.resolve, { ...full, resolve: async () => view })
      await assert.rejects(browse({ op: 'history', token, repo_id: repo, query: { pr: scope.pr, kind: 'plan' } }),
        { code: 'unavailable' })
      assert.ok(expired)
      await expired
      assert.equal((await search({ kind: 'plan', state: 'approved' })).total, 0)
      // A stale cursor must not mask a clock hold during the second page.
      const page = { ...query, after: cursor }
      await assert.rejects(search(page), { status: 409, code: 'restart_search' })
      const clock = await testClock(pg.app)
      view.excerpt = () => { clock.hold(); return undefined }
      try {
        await assert.rejects(search(page, { ...full, resolve: async () => view }),
          { status: 503, code: 'unavailable' })
      } finally { assert.ok(await clock.resume()) }
      await assert.rejects(search(page), { status: 409, code: 'restart_search' })
    } finally { await age(admin, scope.pr, 0) }
    const checks = f.reports.checks.get(scope.pr)!
    f.reports.checks.delete(scope.pr)
    assert.equal((await read()).at(accepted).state, 'held')
    f.reports.checks.set(scope.pr, checks)
    f.reports.revoked.add(registration.report_ref)
    assert.equal((await read()).at(accepted).state, 'stale')
    const replacement = await call('report', report(f, await status()))
    const review = round(f, await status())
    const started = await call('review_start', review.start)
    await write('review_interrupt', { mode: 'cancel' }, started.receipt_id)
    const old = s.plan!
    const next = await write('plan', examplePlan(f, scope.pr, s.basis_receipt, old.plan_id, old.expected_plan))
    const after = await read()
    assert.partialDeepStrictEqual(after.at(accepted), { state: 'superseded', successor_receipt: replacement.receipt_id })
    assert.partialDeepStrictEqual(after.at(next), { state: 'registered', plan_version: 2, corrects_receipt: old.plan_id })
    assert.partialDeepStrictEqual(after.at(started), { state: 'interrupted', corrects_receipt: s.reviews!.code.review_id })
    assert.ok(after.rows.filter(r => r.plan_id === old.plan_id && r.kind === 'plan').every(r =>
      r.state === 'superseded' && r.successor_receipt === next.receipt_id))
    await read(true)
  })

  await t.test('An application cites the approved execution. A later round supersedes it on the same plan', async () => {
    const { read, write, status, f, scope, call, search } = await setup(45)
    const original = await approved(f, call, status)
    const trail = f.plans.trails.get(original.plan_ref)!
    const { plan, basis_receipt } = await status()
    const { plan_id, approval_receipt } = plan!
    trail.push({ ...trail[0], evidence_revision: 'S2', sources: [{ source: 'docs', version: '2' }] })
    const applied = await write('plan', apply(f, scope.pr, plan_id, approval_receipt!, basis_receipt, trail))
    const before = await read()
    const result = before.rows.find(r => r.receipt_id === approval_receipt)!
    assert.partialDeepStrictEqual(before.at(applied), { action: 'apply', state: 'approved', run_kind: 'plan',
      run_id: result.run_id, result_receipt: approval_receipt })
    const next = await write('plan', assignment(f, scope.pr, plan_id, applied.receipt_id, { evidence_revision: 'S2' }))
    const after = await read()
    assert.equal(after.at(next).state, 'pending')
    assert.equal(after.at(applied).state, 'superseded')
    assert.equal(after.at(applied).successor_receipt, next.receipt_id)
    assert.equal(after.rows.find(r => r.receipt_id === approval_receipt)!.successor_receipt, next.receipt_id)
    assert.equal(after.rows.find(r => r.receipt_id === approval_receipt)!.state, 'superseded')
    f.state.snapshot.head.sha = 'f'.repeat(40)
    const held = await read()
    assert.equal(held.at(next).state, 'held')
    assert.equal(held.at(applied).state, 'superseded')
    for (const [ref, record] of f.plans.records) if (record.kind === 'result') f.plans.records.delete(ref)
    const visible = await search({ kind: 'plan' })
    assert.ok(visible.items.some(r => r.receipt_id === next.receipt_id))
    assert.ok(!JSON.stringify(visible).includes(approval_receipt!))
  })

  await t.test('U5: interruptions cite the exact measurement and plan round without changing later verdicts', async () => {
    const { write, status, call, f, scope, full, search, read } = await setup(75)
    const registration = await write('request', request([{ ...one, issue: 7 }]))
    const start = await write('start', { ...item, request_id: registration.request_id })
    const plan = (await write('plan', examplePlan(f, scope.pr, (await status()).basis_receipt))).receipt_id
    const initialReview = assignment(f, scope.pr, plan)
    const first = await write('plan', initialReview)
    const retry = assignment(f, scope.pr, plan, first.receipt_id)
    const second = await write('plan', retry)
    const result = completion(f, retry.assignment_ref, second.receipt_id)
    const verdict = await call('plan', { ...result.body, command_id: uuid() } as Body, undefined, result.credential)
    const execution = uuid()
    await age(admin, scope.pr, 300)
    const q = f.plans.records.get(initialReview.assignment_ref)
    assert.ok(q?.kind === 'request' && registration.request_id && start.measurement_id)
    await f.claim(pool, scope.pr, 2, 1, [{ ...await transfer(admin, scope.pr), interrupts: [
      { kind: 'plan', start_receipt: first.receipt_id, plan_id: plan, assignment_ref: initialReview.assignment_ref,
        launcher: q.launcher, reviewer: q.reviewer, target_epoch: 1, evidence_ref: 'private-plan',
        mode: 'ended', execution_id: execution },
      { kind: 'measurement', ...item, request_id: registration.request_id, measurement_id: start.measurement_id,
        start_receipt: start.receipt_id, target_epoch: 1, evidence_ref: 'private-run', mode: 'not_started' },
    ] }])
    for (const kind of ['measurement', 'plan'] as const) {
      const query = historyQuery({ kind, state: 'interrupted', limit: '1' })
      assert.ok(query)
      const page = await search(query)
      assert.equal(page.total, 2)
      assert.ok(page.next)
      const rest = await search({ ...query, after: page.next })
      assert.equal(rest.next, null)
      assert.deepEqual(new Set([page.items[0].action, rest.items[0].action]),
        new Set(['interrupt', kind === 'measurement' ? 'start' : 'request']))
    }
    assert.equal((await search({ kind: 'measurement', state: 'running' })).total, 0)
    const stops = await search({ actor: 'system', q: '中断' })
    assert.equal(stops.total, 2)
    assert.partialDeepStrictEqual(stops.items.find(r => r.kind === 'measurement'), { ...item, issues: [7],
      request_id: registration.request_id, start_receipt: start.receipt_id, run_id: start.measurement_id })
    assert.doesNotMatch(JSON.stringify(stops), /private|@interrupt|verdict|result/)
    const run = await search({ run_kind: 'plan', run_id: execution })
    assert.equal(run.total, 1)
    assert.partialDeepStrictEqual(run.items[0], { plan_id: plan, review_request_id: first.receipt_id, action: 'interrupt' })
    const plans = await search({ kind: 'plan' })
    assert.partialDeepStrictEqual(plans.items.find(r => r.receipt_id === verdict.receipt_id),
      { review_request_id: second.receipt_id, verdict: 'approved', state: 'held' })
    const view = await full.resolve(token, repo)
    const grants = new Set((await read(true)).rows.flatMap(r => [r.receipt_id, ...r.sources]))
    const partial = { ...full, resolve: async () => ({ ...view, pr: () => grants }) }
    assert.equal((await search({ q: '中断' }, partial)).total, 2)
    grants.delete(registration.receipt_id)
    grants.delete(first.receipt_id)
    assert.equal((await search({ q: '中断' }, partial)).total, 0)
    assert.equal((await search({ run_kind: 'plan', run_id: execution }, partial)).total, 0)
  })

  await t.test('U5: losing only the terminal proof hides interruption before counting, filtering and paging', async () => {
    const { call, status, f, search, read, full } = await setup(76)
    await approved(f, call, status)
    const review = round(f, await status())
    const id = (await call('review_start', review.start)).receipt_id
    const run = review.bind(id)
    await call('review_launch', run.launch, id, run.launcher)
    const end = await call('review_interrupt', run.ended, id, run.launcher)
    const query = { kind: 'review', state: 'interrupted', limit: 1 } as const
    const first = await search(query)
    assert.equal(first.total, 3)
    assert.ok(first.next)
    const view = await full.resolve(token, repo)
    const grants = new Set((await read(true)).rows.flatMap(r => [r.receipt_id, ...r.sources]))
    grants.delete(end.receipt_id)
    async function hidden(options: ReadOptions) {
      const all = await search({ kind: 'review' }, options)
      const rows = all.items.filter(r => r.review_id === id)
      assert.deepEqual(new Set(rows.map(r => r.action)), new Set(['start', 'launch']))
      assert.ok(rows.every(r => r.state === 'unknown'))
      assert.ok(!JSON.stringify(all).includes(end.receipt_id))
      assert.equal((await search(query, options)).total, 0)
      assert.equal((await search({ q: '中断' }, options)).total, 0)
    }
    await hidden({ ...full, resolve: async () => ({ ...view, pr: () => grants }) })
    assert.ok(f.reviews.records.delete(end.termination_ref!))
    await hidden(full)
    await assert.rejects(search({ ...query, after: first.next }), { code: 'restart_search' })
  })

  await t.test('A hidden successor is inaccessible through history, status, receipt, command and replay', async t => {
    const { f, scope, full, call, status, read, search } = await setup(46)
    await approved(f, call, status)
    const initial = await status()
    const first = initial.reviews!.code
    const visible = (await read()).rows.filter(r => r.review_id === first.review_id)
    const allowed = new Set(visible.flatMap(r => [r.receipt_id, ...r.sources]))
    const partial: ReadOptions = { ...full, resolve: async (...args) =>
      ({ ...await full.resolve(...args), pr: () => new Set(allowed) }) }
    const next = round(f, initial)
    const start = await call('review_start', next.start)
    const id = start.receipt_id
    const run = next.bind(id)
    const launch = await call('review_launch', run.launch, id, run.launcher)
    const proof = f.reviews.records.get(run.result.result_ref)!
    assert.ok(proof.type === 'result')
    proof.verdict = 'changes_requested'
    proof.findings = [{ finding_id: 'F1', reason: 'private finding' }]
    const result = await call('review_result', run.result, id, run.reviewer)
    next.verify(result.receipt_id)
    const limited = await search({ kind: 'review' }, partial)
    assert.equal(limited.total, 3)
    assert.ok(limited.items.every(r => r.review_id === first.review_id && !r.successor_receipt && r.state === 'unknown'))
    for (const hidden of [id, launch.receipt_id, result.receipt_id, proof.execution_id, 'changes_requested'])
      assert.ok(!JSON.stringify(limited).includes(hidden))
    assert.equal((await search({ run_kind: 'review', run_id: proof.execution_id }, partial)).total, 0)
    const unrestricted = await search({ run_kind: 'review', run_id: proof.execution_id })
    assert.equal(unrestricted.total, 2)
    assert.ok(unrestricted.items.every(r => r.state === 'changes_requested'))
    assert.doesNotMatch(JSON.stringify(unrestricted), /private finding/)
    const denied = service(pool, guarded(f.resolve, partial))
    const normal = service(pool, guarded(f.resolve, full))
    const calls: Input[] = [
      { ...scope, token, op: 'status' },
      { ...scope, token, op: 'receipt', id: result.receipt_id },
      { ...scope, token, op: 'receipt', command: result.command_id },
      { ...scope, token: f.token(scope.pr), op: 'review_start', body: next.start },
    ]
    for (const input of calls) {
      assert.deepEqual(await denied(input), { status: 403, data: { error: 'forbidden' } })
      const control = await normal(input)
      assert.equal(control.status, 200)
      if (input.op === 'status') assert.equal((control.data as Status).reviews!.code.review_id, id)
      else if (input.op === 'receipt') assert.deepEqual(control.data, result)
      else assert.deepEqual(control.data, { ...start, duplicate: true })
    }
    allowed.delete(first.launch_receipt!)
    assert.deepEqual((await search({ kind: 'review' }, partial)).items.map(r => r.action), ['start'])
    // Both hits and misses must respect a narrower grant or time expiry.
    // Expiration alone does not change the adapter's observation.
    const now = Date.now()
    t.mock.timers.enable({ apis: ['Date'], now })
    const keys = [{ id: result.receipt_id }, { id: uuid() }, { command: result.command_id }, { command: uuid() }]
    for (const event of ['narrow', 'expire']) {
      for (const key of keys) {
        t.mock.timers.setTime(now)
        let checks = 0
        const lookup = service(pool, guarded(f.resolve, { ...full, resolve: async (...args) => {
          if (checks && event === 'narrow') return partial.resolve(...args)
          return { ...await full.resolve(...args), stillCurrent: () => {
            if (++checks === 1) return true
            if (event === 'narrow') return false
            t.mock.timers.setTime(f.state.identity.expires)
            return true
          } }
        } }))
        const response = await lookup({ ...scope, token, op: 'receipt', ...key })
        assert.deepEqual(response, event === 'narrow' ? { status: 403, data: { error: 'forbidden' } }
          : { status: 401, data: { error: 'unauthorized' } })
      }
    }
  })
})
