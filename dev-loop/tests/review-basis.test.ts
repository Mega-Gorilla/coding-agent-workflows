import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { makeApi } from '../src/api/index.js'
import type { Receipt, Status } from '../src/contracts/index.js'
import { service, syncConditions } from '../src/operations/service.js'
import { Fixtures, age, answer, current, decision, initial, item, one, repo, request, syncToken, token, transfer, two } from './fixtures.js'
import { apply, assignment, completion, examplePlan } from './plan-fixtures.js'
import { cluster, testPool } from './postgres.js'
import { report } from './report-fixtures.js'
import { conditions } from './resync.js'
import { round } from './review-fixtures.js'

test('Review dependencies on PostgreSQL', async t => {
  const pg = await cluster()
  const admin = new Pool(pg.admin), pool = testPool(pg.app), peer = testPool(pg.app)
  const f = new Fixtures()
  const api = await makeApi(service(pool, f.resolve))
  t.after(async () => {
    try { await api.close(); await Promise.all([pool.end(), admin.end(), peer.end()]) }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)

  async function setup(pr: number, issue?: number) {
    const scope = { repo_id: repo, pr, target_epoch: 1 }
    f.state.snapshot.requirements = issue ? { [issue]: 'v1' } : {}
    if (issue) {
      await admin.query('INSERT INTO repositories VALUES ($1) ON CONFLICT DO NOTHING', [repo])
      await admin.query('INSERT INTO pulls(repo_id,pr) VALUES ($1,$2)', [repo, pr])
      await admin.query("INSERT INTO issues VALUES ($1,$2,'v1')", [repo, issue])
      await admin.query("INSERT INTO issue_pr VALUES ($1,$2,$3,'requirement','explicit')", [repo, issue, pr])
    }
    async function call<T>(path: string, body?: object, code = body ? 201 : 200, credential = f.token(pr)) {
      const res = await api.inject({ url: '/v1/repos/' + repo + '/pulls/' + pr + '/' + path,
        method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + credential },
        payload: body && { command_id: randomUUID(), ...current, ...body } })
      assert.equal(res.statusCode, code, path + ' ' + res.body)
      return res.json<T>()
    }
    const post = call<Receipt>
    const status = (code?: number) => call<Status>('status', undefined, code)
    const sync = await post('targets/sync', initial, 201, syncToken)
    await f.claim(pool, pr)
    const input = examplePlan(f, pr, sync.receipt_id)
    const plan = (await post('plans', input)).receipt_id
    const q = assignment(f, pr, plan)
    const result = completion(f, q.assignment_ref, (await post('plans', q)).receipt_id)
    const approval = (await post('plans', result.body, 201, result.credential)).receipt_id
    async function review(kind: 'code' | 'consistency', optional: Parameters<typeof round>[3] = []) {
      const run = round(f, await status(), kind, optional)
      const id = (await post('reviews/start', run.start)).receipt_id
      const r = run.bind(id)
      await post('reviews/' + id + '/launch', r.launch, 201, r.launcher)
      run.verify((await post('reviews/' + id + '/result', r.result, 201, r.reviewer)).receipt_id)
      assert.equal((await status()).reviews![kind].usable, true)
      return id
    }
    async function finalize() {
      await review('consistency')
      const d1 = await post('reports', report(f, await status()))
      const before = await status()
      assert.partialDeepStrictEqual(before.report, { report_id: d1.receipt_id, state: 'valid', usable: true })
      return before
    }
    async function measure(req: Receipt, item_id = one.item_id) {
      const m = await post('measurements/start', { request_id: req.request_id, ...item, item_id })
      return (await post('measurements/' + m.measurement_id + '/result', { result: 'pass' })).receipt_id
    }
    function accept(req: Receipt, measurement: string, prior?: Receipt, item_id = one.item_id) {
      const choice = { ...decision(pr, req.request_id!, measurement), item_id,
        ...(prior && { corrects_receipt: prior.receipt_id }) }
      return post('answers', answer(choice, f.register(choice)))
    }
    function close(req: Receipt, action: 'reissue' | 'withdraw') {
      const link = { corrects_receipt: req.receipt_id, expected_seq: req.event_seq }
      const decision_ref = f.register({ ...scope, ...link, action, request_id: req.request_id! })
      return { ...link, decision_ref, ...(action === 'reissue' ? request([one, two]) : { action }) }
    }
    return { post, status, review, finalize, scope, close, measure, accept, plan, approval,
      trail: f.plans.trails.get(input.plan_ref)! }
  }

  function stale(before: Status, after: Status, code: string, source: string) {
    assert.partialDeepStrictEqual(after.report, { report_id: before.report.report_id, state: 'stale', usable: false })
    assert.ok(after.report.blockers.some(b => b.code === code && b.source === source))
    assert.ok(after.blocked.includes('report'))
  }

  await t.test('A → B → X → withdrawn still needs both the first and final decisions at each step', async () => {
    const pr = 41
    const { post, status, close } = await setup(pr)
    const a = await post('requests', request([one, two]))
    const first = close(a, 'reissue')
    await post('requests', { ...first, items: [one] }, 409)
    await post('requests', { ...first, items: [one, { ...two, required: false }] }, 409)
    const b = await post('requests', first)
    const x = await post('requests', close(b, 'reissue'))
    const last = close(x, 'withdraw')
    await post('requests', last)
    const run = round(f, await status())
    async function recover(path: string, body: { command_id: string }, credential = f.token(pr)) {
      for (const { decision_ref } of [first, last]) {
        const proof = f.decisions.get(decision_ref)!
        f.decisions.delete(decision_ref)
        await status(503)
        await post(path, body, 503, credential)
        assert.equal((await admin.query('SELECT FROM receipts WHERE repo_id=$1 AND pr=$2 AND command_id=$3',
          [repo, pr, body.command_id])).rowCount, 0)
        f.decisions.set(decision_ref, proof)
      }
      const accepted = await post(path, body, 201, credential)
      assert.deepEqual(await post(path, body, 200, credential), { ...accepted, duplicate: true })
      return accepted.receipt_id
    }
    const id = await recover('reviews/start', run.start)
    const r = run.bind(id)
    await recover('reviews/' + id + '/launch', r.launch, r.launcher)
    run.verify(await recover('reviews/' + id + '/result', r.result, r.reviewer))
    const proof = f.decisions.get(first.decision_ref)!
    f.decisions.delete(first.decision_ref)
    await status(503)
    f.decisions.set(first.decision_ref, proof)
    assert.equal((await status()).reviews!.code.usable, true)
  })

  async function shared(pr: number) {
    const issue = pr + 100
    const context = await setup(pr, issue)
    const { post, measure, accept } = context
    const a = await post('requests', request([{ ...one, issue }]))
    const b = await post('requests', request([{ ...one, issue, required: false }, { ...two, issue }]))
    const source = await measure(a)
    const a1 = await accept(a, source)
    await accept(b, source)
    const b2 = await accept(b, await measure(b, two.item_id), undefined, two.item_id)
    const selected = [{ request_id: b.request_id!, item_id: one.item_id }]
    const change = { ...selected[0], item_epoch: 1, expected_seq: b2.event_seq, issue, condition_version: 'v2',
      proposal_ref: 'proposal', definition: one.definition, version: one.version, conditions: 'new' }
    return { ...context, issue, a1, b2, selected, change }
  }

  const selections = [[42, 'both reviews'], [43, 'consistency'], [45, 'report'], [46, 'none']] as const
  for (const [pr, by] of selections) await t.test('B/V1 revision, selected by ' + by, async () => {
    const both = by === 'both reviews', reviewed = both || by === 'consistency'
    const { post, status, scope, review, plan, approval, trail, issue, a1, b2, selected, change } = await shared(pr)
    const code = await review('code', both ? selected : [])
    const consistency = await review('consistency', reviewed ? selected : [])
    const d1 = await post('reports', report(f, await status(), by === 'report' ? selected : []))
    function check(s: Status, canUseCode: boolean, canUseConsistency: boolean, state: 'held' | 'stale' | 'valid') {
      assert.partialDeepStrictEqual(s.reviews, {
        code: { review_id: code, usable: canUseCode },
        consistency: { review_id: consistency, code_review_id: code, usable: canUseConsistency },
      })
      assert.partialDeepStrictEqual(s.report, { report_id: d1.receipt_id, state, usable: state === 'valid' })
      assert.equal(s.allowed.includes('report'), canUseCode && canUseConsistency)
      assert.equal(s.blocked.includes('report'), !(canUseCode && canUseConsistency))
      if (state === 'stale') assert.deepEqual(s.report.blockers.find(b => b.code === 'item_revised'),
        { code: 'item_revised', source: sync.receipt_id, until: reviewed ? 'review_start' : 'report' })
    }
    const before = await status()
    check(before, true, true, 'valid')
    const decision_ref = f.register({ ...scope, action: 'revise', ...change })
    f.state.snapshot.requirements = { [issue]: 'v2' }
    trail.push({ ...trail[0], evidence_revision: 'S2', requirements: { [issue]: 'v2' } })
    const edit = f.amend(pr, before, [{ ...change, decision_ref }])
    check(await status(), false, false, 'held')
    const sync = await post('targets/sync', edit)
    const pending = await status()
    assert.equal(pending.plan?.next, 'apply')
    check(pending, false, false, by === 'none' ? 'held' : 'stale')
    const applied = await post('plans', apply(f, pr, plan, approval, sync.receipt_id, trail))
    check(await status(), !both, !reviewed, by === 'none' ? 'valid' : 'stale')
    // A later application cannot hide the earlier Issue transition.
    trail.push({ ...trail[1], evidence_revision: 'S3' })
    await post('plans', apply(f, pr, plan, approval, sync.receipt_id, trail.slice(1), applied.receipt_id))
    const after = await status()
    assert.equal(after.target_epoch, before.target_epoch)
    assert.deepEqual(after.answers.map(r => r.receipt_id), [a1.receipt_id, b2.receipt_id])
    check(after, !both, !reviewed, by === 'none' ? 'valid' : 'stale')
    assert.equal(after.report.next, reviewed ? 'review_start' : by === 'report' ? 'report' : 'present')
    if (reviewed) assert.equal(after.reviews![both ? 'code' : 'consistency'].reason, 'stale_review_basis')
    const other = await service(peer, f.resolve)({ op: 'status', repo_id: repo, pr, token })
    assert.equal(other.status, 200)
    assert.deepEqual((other.data as Status).reviews, after.reviews)
    assert.deepEqual((other.data as Status).report, after.report)
    if (by === 'consistency') {
      const saved = f.changes.get(edit.change_ref)!
      f.changes.delete(edit.change_ref)
      const missing = await status()
      check(missing, false, false, 'stale')
      assert.ok(missing.report.blockers.some(b => b.source === code && b.until === 'restore_evidence'))
      assert.partialDeepStrictEqual(missing.reviews!.code,
        { state: 'held', usable: false, next: 'restore_evidence' })
      f.changes.set(edit.change_ref, saved)
      const restored = await status()
      assert.deepEqual(restored.reviews, after.reviews)
      assert.deepEqual(restored.report, after.report)
      // A fresh review can start under the applied plan. Closing the old
      // execution needs its termination record, even when sync is unavailable.
      const run = round(f, after, 'consistency', selected)
      const id = (await post('reviews/start', run.start)).receipt_id
      const r = run.bind(id)
      await post('reviews/' + id + '/launch', r.launch, 201, r.launcher)
      f.state.snapshot.requirements = {}
      await status(503)
      await post('reviews/' + id + '/result', r.result, 503, r.reviewer)
      await post('reviews/' + id + '/interrupt', r.ended, 201, r.launcher)
    }
  })

  for (const [pr, mode] of [[55, 'B/V1 revision'], [56, 'decision round trip']] as const) await t.test(
    'D2: the same owner cannot reuse approvals after expiry and a ' + mode, async () => {
    const { status, scope, review, finalize, plan, issue, a1, b2, change } = await shared(pr)
    // Neither review nor the report selected B/V1. The generation alone invalidates them even on epoch 1.
    const code = await review('code')
    const before = await finalize()
    await age(admin, pr, 300)
    const basis = await status(), proof = await transfer(admin, pr)
    const roundTrip = mode === 'decision round trip'
    let input
    if (roundTrip) {
      const original = f.state.snapshot.decisions
      f.state.snapshot.decisions = 'changed'
      const middle = (await f.resolve(token, repo, pr)).access.snapshot
      f.state.snapshot.decisions = original
      const last = (await f.resolve(token, repo, pr)).access.snapshot
      input = conditions(f, pr, basis, proof, [middle, last])
    } else {
      const decision_ref = f.register({ ...scope, action: 'revise', ...change })
      f.state.snapshot.requirements = { [issue]: 'v2' }
      input = conditions(f, pr, basis, proof, undefined, { items: [{ ...change, decision_ref }] })
    }
    const sync = await syncConditions(pool, f.resolve, 'expired_conditions')(input)
    assert.equal(sync.status, 201)
    const idle = await status()
    assert.partialDeepStrictEqual(idle, { owner: null, generation: 2, target_epoch: roundTrip ? 3 : 1,
      basis_receipt: (sync.data as Receipt).receipt_id })
    await f.claim(pool, pr, idle.generation, idle.target_epoch, [], idle.basis_receipt)
    const after = await status()
    assert.partialDeepStrictEqual(after, { owner: before.owner, generation: 3,
      plan: { plan_id: plan, state: 'held', reason: 'assignment_changed', next: 'register' },
      reviews: { code: { review_id: code, usable: false, reason: 'assignment_changed' },
        consistency: { review_id: before.reviews!.consistency.review_id, usable: false, reason: 'assignment_changed' } } })
    assert.equal(after.plan?.approval_receipt, undefined)
    stale(before, after, 'owner_changed', 'owner')
    assert.deepEqual(after.answers.map(r => r.receipt_id), roundTrip ? [] : [a1.receipt_id, b2.receipt_id])
    if (roundTrip) stale(before, after, 'target_replaced', idle.basis_receipt)
    else assert.partialDeepStrictEqual(after.requests[1].items[0],
      { item_id: change.item_id, item_epoch: 2, state: 'unanswered', revision_receipt: idle.basis_receipt })
  })

  for (const [pr, by] of [[53, 'report'], [54, 'both reviews']] as const) await t.test(
    'Report waits for a declined revision of an optional measurement selected by ' + by, async () => {
    const { post, status, scope, review, measure, accept } = await setup(pr)
    const req = await post('requests', request([{ ...one, required: false }]))
    const accepted = await accept(req, await measure(req))
    const selected = [{ request_id: req.request_id!, item_id: one.item_id }]
    const reviewed = by === 'both reviews' ? selected : []
    await review('code', reviewed)
    await review('consistency', reviewed)
    const saved = await post('reports', report(f, await status(), by === 'report' ? selected : []))
    assert.equal((await status()).report.state, 'valid')
    const decline = { ...scope, ...item, request_id: req.request_id!, kind: 'test', answer: 'decline',
      reason_code: 'user_declined', corrects_receipt: accepted.receipt_id, proposal_ref: randomUUID() } as const
    const refusal = await post('answers', answer(decline, f.register(decline)))
    const after = await status()
    assert.partialDeepStrictEqual(after.report, { report_id: saved.receipt_id, state: 'held', usable: false,
      next: 'accept_revision_or_withdraw' })
    assert.deepEqual(after.report.blockers.filter(b => b.code === 'declined'),
      [{ code: 'declined', source: refusal.receipt_id, until: 'accept_revision_or_withdraw' }])
  })

  await t.test('Continuous re-adoption preserves the original receipt. A decline or different source breaks it', async () => {
    const { post, status, scope, review, finalize, measure, accept, close } = await setup(44)
    const req = await post('requests', request())
    const m = await measure(req)
    const first = await accept(req, m)
    const id = await review('code')
    const again = await accept(req, m, first)
    const last = await accept(req, m, again)
    const proof = f.decisions.get(again.decision_ref!)!
    f.decisions.delete(again.decision_ref!)
    await status(503)
    f.decisions.set(again.decision_ref!, proof)
    assert.equal((await status()).reviews!.code.usable, true)
    const inputs = await admin.query(`SELECT receipt_id FROM review_inputs
      WHERE repo_id=$1 AND pr=$2 AND review_id=$3 AND role='answer'`, [repo, scope.pr, id])
    assert.deepEqual(inputs.rows, [{ receipt_id: first.receipt_id }])
    const decline = { ...scope, ...item, request_id: req.request_id!, kind: 'test', answer: 'decline',
      reason_code: 'user_declined', corrects_receipt: last.receipt_id } as const
    const no = await post('answers', answer(decline, f.register(decline)))
    const restored = await accept(req, m, no)
    assert.equal((await status()).reviews!.code.usable, false)
    await review('code')
    const different = await accept(req, await measure(req), restored)
    await accept(req, m, different)
    assert.equal((await status()).reviews!.code.usable, false)
    await review('code')
    const before = await finalize()
    const extra = await post('requests', request())
    stale(before, await status(), 'required_added', extra.receipt_id)
    await post('requests', close(extra, 'withdraw'))
    const after = await status()
    assert.equal(after.reviews!.code.usable, false)
    stale(before, after, 'required_added', extra.receipt_id)
  })

  await t.test('Requesting another review of the same plan invalidates the report immediately', async () => {
    const { post, status, review, finalize, plan, approval } = await setup(47)
    await review('code')
    const before = await finalize()
    const q = assignment(f, before.pr, plan, approval)
    const renewed = await post('plans', q)
    stale(before, await status(), 'plan_replaced', renewed.receipt_id)
    const result = completion(f, q.assignment_ref, renewed.receipt_id)
    await post('plans', result.body, 201, result.credential)
    stale(before, await status(), 'plan_replaced', renewed.receipt_id)
  })

  await t.test('An applied change of sources survives a return to identical sources', async () => {
    const { post, status, review, finalize, trail, plan, approval } = await setup(52)
    await review('code')
    const before = await finalize()
    trail.push({ ...trail[0], evidence_revision: 'S2', sources: [{ source: 'docs', version: '2' }] })
    const change = await post('plans', apply(f, 52, plan, approval, before.basis_receipt, trail))
    stale(before, await status(), 'plan_inputs_changed', change.receipt_id)
    trail.push({ ...trail[0], evidence_revision: 'S3' })
    await post('plans', apply(f, 52, plan, approval, before.basis_receipt, trail.slice(1), change.receipt_id))
    stale(before, await status(), 'plan_inputs_changed', change.receipt_id)
  })

  await t.test('Interrupting a new code review at the same SHA cannot restore the report', async () => {
    const { post, status, review, finalize } = await setup(48)
    await review('code')
    const before = await finalize()
    const run = round(f, before)
    const id = (await post('reviews/start', run.start)).receipt_id
    stale(before, await status(), 'review_replaced', id)
    const r = run.bind(id)
    await post('reviews/' + id + '/launch', r.launch, 201, r.launcher)
    await post('reviews/' + id + '/interrupt', r.ended, 201, r.launcher)
    const after = await status()
    assert.equal(after.head.sha, before.head.sha)
    assert.partialDeepStrictEqual(after.reviews!.code, { review_id: id, state: 'interrupted', usable: false })
    stale(before, after, 'review_replaced', id)
  })

  for (const [i, field] of (['head', 'base', 'merge_base'] as const).entries()) await t.test(
    'Changing the ' + field + ' SHA invalidates the report on sync', async () => {
    const { post, status, review, finalize } = await setup(49 + i)
    await review('code')
    const before = await finalize()
    const saved = structuredClone(f.state.snapshot)
    try {
      const sha = 'd'.repeat(40)
      if (field === 'merge_base') f.state.snapshot.merge_base = sha
      else f.state.snapshot[field].sha = sha
      assert.partialDeepStrictEqual((await status()).report, { report_id: before.report.report_id, state: 'held' })
      const sync = await post('targets/sync', f.amend(before.pr, before, []))
      const after = await status()
      assert.equal(after.target_epoch, 2)
      assert.partialDeepStrictEqual(after.report, { head: before.head, base: before.base, merge_base: before.merge_base })
      stale(before, after, 'target_replaced', sync.receipt_id)

      // Linking a reference advances the sync basis without replacing the target.
      const issue = before.pr + 100
      await admin.query("INSERT INTO issues VALUES ($1,$2,'v1')", [repo, issue])
      const link = f.amend(before.pr, after, [], undefined, { [issue]: 'reference' })
      const reference = await post('targets/sync', { ...link, target_epoch: after.target_epoch })
      const linked = await status()
      assert.equal(linked.basis_receipt, reference.receipt_id)
      assert.equal(linked.target_epoch, after.target_epoch)
      stale(before, linked, 'target_replaced', sync.receipt_id)
    } finally { f.state.snapshot = saved }
  })
})
