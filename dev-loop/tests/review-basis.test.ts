import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { makeApi } from '../src/api/index.js'
import type { Receipt, Status } from '../src/contracts/index.js'
import { service } from '../src/operations/service.js'
import { Fixtures, answer, current, decision, item, one, repo, request, token, two } from './fixtures.js'
import { apply, assignment, completion, examplePlan } from './plan-fixtures.js'
import { cluster } from './postgres.js'
import { round } from './review-fixtures.js'

test('Review dependencies on PostgreSQL', async t => {
  const pg = await cluster()
  const admin = new Pool(pg.admin), pool = new Pool(pg.app), peer = new Pool(pg.app)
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
    async function call<T>(path: string, body?: object, code = body ? 201 : 200, credential = token) {
      const res = await api.inject({ url: '/v1/repos/' + repo + '/pulls/' + pr + '/' + path,
        method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + credential },
        payload: body && { command_id: randomUUID(), ...current, ...body } })
      assert.equal(res.statusCode, code, path + ' ' + res.body)
      return res.json<T>()
    }
    const post = call<Receipt>
    const status = (code?: number) => call<Status>('status', undefined, code)
    const sync = await post('targets/sync', { target_epoch: 0 })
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
    return { post, status, review, scope, close, measure, accept, plan, approval, trail: f.plans.trails.get(input.plan_ref)! }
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
    async function recover(path: string, body: { command_id: string }, credential = token) {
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

  for (const both of [false, true]) await t.test('B/V1 revision invalidates ' +
    (both ? 'both reviews' : 'only consistency'), async () => {
    const pr = both ? 42 : 43, issue = pr + 100
    const { post, status, scope, review, measure, accept, plan, approval, trail } = await setup(pr, issue)
    const a = await post('requests', request([{ ...one, issue }]))
    const b = await post('requests', request([{ ...one, issue, required: false }, { ...two, issue }]))
    const source = await measure(a)
    const a1 = await accept(a, source)
    await accept(b, source)
    const b2 = await accept(b, await measure(b, two.item_id), undefined, two.item_id)
    const selected = [{ request_id: b.request_id!, item_id: one.item_id }]
    await review('code', both ? selected : [])
    await review('consistency', selected)
    const before = await status()
    const change = { ...selected[0], item_epoch: 1, expected_seq: b2.event_seq, issue, condition_version: 'v2',
      proposal_ref: 'proposal', definition: one.definition, version: one.version, conditions: 'new' }
    const decision_ref = f.register({ ...scope, action: 'revise', ...change })
    f.state.snapshot.requirements = { [issue]: 'v2' }
    trail.push({ ...trail[0], evidence_revision: 'S2', requirements: { [issue]: 'v2' } })
    const edit = f.amend(pr, before, [{ ...change, decision_ref }])
    assert.equal((await status()).reviews!.code.usable, false)
    const sync = await post('targets/sync', edit)
    const pending = await status()
    assert.equal(pending.plan?.next, 'apply')
    assert.equal(pending.reviews!.code.usable, false)
    const applied = await post('plans', apply(f, pr, plan, approval, sync.receipt_id, trail))
    // A later application cannot hide the earlier Issue transition.
    trail.push({ ...trail[1], evidence_revision: 'S3' })
    await post('plans', apply(f, pr, plan, approval, sync.receipt_id, trail.slice(1), applied.receipt_id))
    const after = await status()
    assert.equal(after.target_epoch, before.target_epoch)
    assert.deepEqual(after.answers.map(r => r.receipt_id), [a1.receipt_id, b2.receipt_id])
    assert.equal(after.reviews!.code.usable, !both)
    assert.equal(after.reviews!.consistency.usable, false)
    assert.equal(after.reviews![both ? 'code' : 'consistency'].reason, 'stale_review_basis')
    const other = await service(peer, f.resolve)({ op: 'status', repo_id: repo, pr, token })
    assert.equal(other.status, 200)
    assert.deepEqual((other.data as Status).reviews, after.reviews)
    if (!both) {
      const saved = f.changes.get(edit.change_ref)!
      f.changes.delete(edit.change_ref)
      assert.partialDeepStrictEqual((await status()).reviews!.code,
        { state: 'held', usable: false, next: 'restore_evidence' })
      f.changes.set(edit.change_ref, saved)
      assert.deepEqual((await status()).reviews, after.reviews)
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

  await t.test('Continuous re-adoption preserves the original receipt. A decline or different source breaks it', async () => {
    const { post, status, scope, review, measure, accept, close } = await setup(44)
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
    const extra = await post('requests', request())
    await post('requests', close(extra, 'withdraw'))
    assert.equal((await status()).reviews!.code.usable, false)
  })
})
