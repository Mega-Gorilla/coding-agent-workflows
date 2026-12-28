import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { makeApi } from '../src/api/index.js'
import type { Receipt, Status } from '../src/contracts/index.js'
import { service } from '../src/operations/service.js'
import { Fixtures, answer, current, decision, initial, item, one, repo, request, syncToken, two } from './fixtures.js'
import { apply, assignment, completion, examplePlan } from './plan-fixtures.js'
import { cluster, testPool } from './postgres.js'
import { report } from './report-fixtures.js'
import { round } from './review-fixtures.js'

type Route = 'pr' | 'linked' | 'issue'
type Legacy = 'none' | 'answered' | 'declined' | 'withdrawn'
const label = (state: Legacy) => state === 'none' ? 'no v1 input' : `v1 ${state} to A rejected without receipt`
const target = (request: Receipt) => ({ request_id: request.request_id!, item_id: 'F2', item_epoch: 1 })
const unanswered = (request: Receipt) => ({
  source: request.request_id + '/F2', code: 'unanswered', until: 'explicit_answer',
})

test('F252 and F253: explicit answers, revisions and refusals', async t => {
  const pg = await cluster()
  const pool = testPool(pg.app)
  const fixtures = new Fixtures()
  const api = await makeApi(service(pool, fixtures.resolve))
  t.after(async () => {
    try { await api.close(); await pool.end() }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)
  await pool.query('INSERT INTO repositories VALUES ($1)', [repo])

  let nextPr = 1
  async function setup(route: Route) {
    const pr = nextPr++
    const issue = 100 + pr // Each case can advance its own requirement.
    const scope = { repo_id: repo, pr, target_epoch: 1 }
    async function call<T>(path: string, body?: object, expected = body ? 201 : 200, credential = fixtures.token(pr)) {
      const res = await api.inject({
        url: '/v1/repos/' + repo + '/pulls/' + pr + '/' + path,
        method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + credential },
        payload: body && { command_id: randomUUID(), ...current, ...body },
      })
      assert.equal(res.statusCode, expected, path + ' ' + res.body)
      return res.json<T>()
    }
    const post = call<Receipt>
    fixtures.state.snapshot.requirements = {}
    if (route !== 'pr') {
      await pool.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,$2)', [repo, pr])
      await pool.query("INSERT INTO issues VALUES ($1,$2,'v1')", [repo, issue])
      await pool.query("INSERT INTO issue_pr VALUES ($1,$2,$3,'requirement','explicit')", [repo, issue, pr])
      fixtures.state.snapshot.requirements = { [issue]: 'v1' }
    }
    await post('targets/sync', initial, 201, syncToken)
    await fixtures.claim(pool, pr)
    return { call, post, scope, issue, status: () => call<Status>('status') }
  }

  type Key = { request_id: string, item_id: string, item_epoch: number }
  type Row = Key & { proof?: Status['answers'][number] | Status['declines'][number] }
  async function shared(route: Route, origin: 'A' | 'B', action: 'change' | 'reconsider' | 'replay') {
    const { call, post, scope, issue, status } = await setup(route)
    const sha = fixtures.state.snapshot.head.sha
    const conditions = 'windows offline'
    const items = [one, two].map(i => ({ ...i, ...(route === 'issue' && { issue }) }))
    async function register() {
      const request_id = (await post('requests', request(items))).request_id!
      return { v1: { request_id, item_id: 'V1', item_epoch: 1 }, v2: { request_id, item_id: 'V2', item_epoch: 1 } }
    }
    const path = (start: Receipt) => 'measurements/' + start.measurement_id + '/result'
    async function measure(key: Key) {
      const start = await post('measurements/start', key)
      assert.partialDeepStrictEqual(start, { ...key, sha, target_epoch: 1,
        conditions: key.item_epoch === 1 ? one.conditions : conditions })
      const result = await post(path(start), { result: 'pass' })
      assert.partialDeepStrictEqual(result, { ...key, sha, result: 'pass', start_receipt: start.receipt_id })
      return result
    }
    const choice = (key: Key) => ({ ...key, kind: 'test', answer: 'accept_measurement' } as const)
    async function accept(key: Key, source: Receipt, prior?: Receipt) {
      const intent = { ...choice(key), measurement_receipt: source.receipt_id,
        ...(prior && { corrects_receipt: prior.receipt_id }) }
      const body = { ...intent, decision_ref: fixtures.register({ ...scope, ...intent }) }
      const receipt = await post('answers', body)
      const details = { ...body, start_receipt: source.start_receipt!, sha }
      assert.partialDeepStrictEqual(receipt, details)
      return { ...key, body, receipt,
        proof: { ...details, receipt_id: receipt.receipt_id, origin_request: source.request_id! } }
    }
    async function decline(key: Key, revision?: { proposal_ref: string, corrects_receipt: string }) {
      const intent = { ...key, kind: 'test', answer: 'decline', reason_code: 'user_declined', ...revision } as const
      const body = { ...intent, decision_ref: fixtures.register({ ...scope, ...intent }) }
      const receipt = await post('answers', body)
      assert.partialDeepStrictEqual(receipt, body)
      return { ...key, receipt, proof: { ...body, receipt_id: receipt.receipt_id, origin_request: key.request_id } }
    }

    type Phase = 'sync' | 'apply' | 'plan_confirmed'
    function permissions(state: Status, phase: 'none' | Phase, canReport: boolean) {
      const allowed = ['inspect', 'sync'], blocked = ['review', 'post', 'merge']
      const list = (enabled: boolean) => enabled ? allowed : blocked
      list(phase !== 'sync').push('request', 'start', 'result', 'answer')
      if (phase === 'none') assert.equal(state.plan, undefined)
      else {
        assert.equal(state.plan?.next, phase)
        list(phase === 'plan_confirmed' && !state.blockers.length).push('review_start')
        blocked.push('review_interrupt', 'review_launch', 'review_result')
      }
      list(canReport).push('report')
      assert.deepEqual(state.allowed, allowed)
      assert.deepEqual(state.blocked, blocked)
    }

    // Each row is a destination with its expected proof, or just the key while unanswered.
    async function checkAnswers(...rows: Row[]) {
      const state = await status()
      assert.equal(state.target_epoch, 1)
      assert.equal(state.head.sha, sha)
      const answers: Status['answers'] = [], declines: Status['declines'] = [], blockers: Status['blockers'] = []
      const expected = rows.map(({ request_id, item_id, item_epoch, proof }) => {
        const code = !proof ? 'unanswered' : proof.answer === 'decline' ? 'declined' : 'answered'
        if (proof && proof.answer !== 'decline') answers.push(proof)
        else {
          if (proof) declines.push(proof)
          const until = !proof ? 'explicit_answer'
            : proof.proposal_ref ? 'accept_revision_or_withdraw' : 'explicit_answer_or_withdraw'
          blockers.push({ code, source: request_id + '/' + item_id, until })
        }
        return { request_id, item_id, item_epoch, required: true, state: code }
      })
      const actual = state.requests.flatMap(r => r.items.map(({ item_id, item_epoch, required, state }) =>
        ({ request_id: r.request_id, item_id, item_epoch, required, state })))
      assert.deepEqual(new Set(actual), new Set(expected))
      assert.deepEqual(new Set(state.answers), new Set(answers))
      assert.deepEqual(state.declines, declines)
      assert.deepEqual(new Set(state.blockers), new Set(blockers))
      const versions = await pool.query('SELECT condition_version FROM issues WHERE repo_id=$1 AND issue=$2', [repo, issue])
      const revised = route === 'issue' && rows.some(r => r.item_epoch === 2)
      assert.deepEqual(versions.rows, route === 'pr' ? [] : [{ condition_version: revised ? 'v2' : 'v1' }])
      return state
    }

    async function check(...rows: Row[]) {
      const state = await checkAnswers(...rows)
      permissions(state, 'none', false)
      return state
    }

    const first = await register()
    const m1 = await measure(first.v1), m2 = await measure(first.v2)
    await check(first.v1, first.v2)
    const firstV1 = await accept(first.v1, m1), firstV2 = await accept(first.v2, m2)
    const later = await register()
    await check(firstV1, firstV2, later.v1, later.v2)
    for (const measurement_receipt of [undefined, 'unknown', m2.receipt_id]) {
      const intent = { ...choice(later.v1), ...(measurement_receipt && { measurement_receipt }) }
      const refused = await post('answers', { ...intent, decision_ref: fixtures.register({ ...scope, ...intent }) }, 422)
      assert.equal(refused.error, 'missing_source')
      await check(firstV1, firstV2, later.v1, later.v2)
    }
    const held = await decline(later.v2)
    const laterV1 = await accept(later.v1, m1)
    await check(firstV1, firstV2, laterV1, held)
    const laterV2 = await accept(later.v2, m2, held.receipt)
    const b = origin === 'A' ? later.v1 : first.v1
    const [a, old] = origin === 'A' ? [firstV1, laterV1] : [laterV1, firstV1]
    const unchanged = [a, firstV2, laterV2]
    const answersWith = (row: Row) => checkAnswers(...unchanged, row)
    const answered = await check(...unchanged, old)
    const sources = await pool.query('SELECT start_receipt FROM measurements WHERE repo_id=$1 AND pr=$2', [repo, scope.pr])
    assert.deepEqual(new Set(sources.rows.map(r => r.start_receipt)), new Set([m1.start_receipt, m2.start_receipt]))

    const input = examplePlan(fixtures, scope.pr, answered.basis_receipt)
    const plan = (await post('plans', input)).receipt_id
    const q = assignment(fixtures, scope.pr, plan)
    const result = completion(fixtures, q.assignment_ref, (await post('plans', q)).receipt_id)
    const approval = (await post('plans', result.body, 201, result.credential)).receipt_id
    const trail = fixtures.plans.trails.get(input.plan_ref)!
    async function review(kind: 'code' | 'consistency', state: Status) {
      const run = round(fixtures, state, kind)
      const id = (await post('reviews/start', run.start)).receipt_id
      const r = run.bind(id)
      await post('reviews/' + id + '/launch', r.launch, 201, r.launcher)
      run.verify((await post('reviews/' + id + '/result', r.result, 201, r.reviewer)).receipt_id)
      return { review_id: id, usable: true, plan_id: plan, verdict: 'approved',
        ...(kind === 'consistency' && { code_review_id: state.reviews!.code.review_id }) }
    }
    async function registerReport(state: Status, expected_report: string | null, reviews: typeof original) {
      const ids = { code_review_id: reviews.code.review_id, consistency_review_id: reviews.consistency.review_id }
      const body = report(fixtures, state)
      assert.partialDeepStrictEqual(body, { ...ids, expected_report })
      const receipt = await post('reports', body)
      const document = { report_id: receipt.receipt_id, ...ids }
      assert.partialDeepStrictEqual(receipt, document)
      return document
    }

    const code = await review('code', await status())
    const consistency = await review('consistency', await status())
    const original = { code, consistency }
    const invalid = { code: { ...code, usable: false }, consistency: { ...consistency, usable: false } }
    const d1 = await registerReport(await status(), null, original)
    // Each report keeps the four answers used at registration, even after re-adoption.
    async function stored(...reports: [typeof d1, Status][]) {
      const { rows } = await pool.query(`SELECT r.report_id, r.previous_id, r.code_review_id, r.consistency_review_id,
        ARRAY(SELECT DISTINCT i.receipt_id FROM report_inputs i JOIN answers a USING(repo_id,pr,receipt_id)
          WHERE (i.repo_id,i.pr,i.report_id)=(r.repo_id,r.pr,r.report_id) ORDER BY i.receipt_id) AS answers
        FROM receipts e LEFT JOIN reports r ON (e.repo_id,e.pr,e.receipt_id)=(r.repo_id,r.pr,r.report_id)
        WHERE e.repo_id=$1 AND e.pr=$2 AND e.operation='report' ORDER BY e.event_seq`, [repo, scope.pr])
      assert.deepEqual(rows, reports.map(([document, state], i) => ({
        ...document, previous_id: reports[i - 1]?.[0].report_id ?? null,
        answers: state.answers.map(a => a.receipt_id).sort(),
      })))
    }
    function compare(state: Status, reviews: typeof original, document: typeof d1, expected: 'valid' | 'held' | 'stale',
                     blocker?: { code: string, source: string, until?: string }, phase: Phase = 'plan_confirmed') {
      permissions(state, phase, reviews.code.usable && reviews.consistency.usable)
      assert.partialDeepStrictEqual(state.plan, { plan_id: plan, state: phase === 'plan_confirmed' ? 'approved' : 'held' })
      assert.partialDeepStrictEqual(state.reviews, reviews)
      assert.partialDeepStrictEqual(state.report, { ...document, plan_id: plan, state: expected,
        usable: expected === 'valid' })
      if (blocker) {
        const cause = state.report.blockers.find(b => b.code === blocker.code && b.source === blocker.source)
        assert.partialDeepStrictEqual(cause, blocker)
      } else assert.deepEqual(state.report.blockers, [])
      return state
    }
    const valid = async (row: Row) => compare(await answersWith(row), original, d1, 'valid')
    const initial = await valid(old)
    assert.deepEqual(initial.requests, answered.requests)

    async function replayResult() {
      const replay = await post(path(m1), { result: 'pass', command_id: m1.command_id }, 200)
      assert.deepEqual(replay, { ...m1, duplicate: true })
    }
    if (action === 'replay') {
      await replayResult()
      await valid(old)
      const same = await post('answers', { ...old.body, command_id: old.receipt.command_id }, 200)
      assert.deepEqual(same, { ...old.receipt, duplicate: true })
      await valid(old)
      const again = await accept(b, m1, old.receipt)
      assert.notEqual(again.receipt.receipt_id, old.receipt.receipt_id)
      await valid(again)
      await stored([d1, answered])
      assert.deepEqual(await call('receipts/' + old.receipt.receipt_id), old.receipt)
      return
    }

    const delayed = await post('measurements/start', b)
    const proposal_ref = randomUUID()
    const refusal = action === 'reconsider'
      ? await decline(b, { proposal_ref, corrects_receipt: old.receipt.receipt_id }) : undefined
    let before: Status
    if (refusal) {
      const blocker = { code: 'declined', source: refusal.receipt.receipt_id, until: 'accept_revision_or_withdraw' }
      const held = async () => compare(await answersWith(refusal), invalid, d1, 'held', blocker)
      await held()
      // Re-adopting the same measurement for A cannot lift B's refusal.
      unchanged[0] = await accept(origin === 'A' ? first.v1 : later.v1, m1, a.receipt)
      await held()
      const ordinary = { ...choice(b), measurement_receipt: m1.receipt_id, corrects_receipt: refusal.receipt.receipt_id }
      await post('answers', { ...ordinary, decision_ref: fixtures.register({ ...scope, ...ordinary }) }, 409)
      before = await held()
    } else before = await valid(old)
    const revision = { ...b, proposal_ref, definition: one.definition, version: one.version, conditions,
      expected_seq: before.requests.find(r => r.request_id === b.request_id)!.expected_seq,
      ...(refusal && { corrects_receipt: refusal.receipt.receipt_id }),
      ...(route === 'issue' && { issue, condition_version: 'v2' }) }
    const decision_ref = fixtures.register({ ...scope, action: 'revise', ...revision })
    if (route === 'issue') {
      fixtures.state.snapshot.requirements = { [issue]: 'v2' }
      trail.push({ ...trail[0], evidence_revision: 'S2', requirements: { [issue]: 'v2' } })
      compare(await status(), invalid, d1, 'held', { code: 'target_changed', source: 'target' }, 'sync')
    }
    const sync = await post('targets/sync', fixtures.amend(scope.pr, before, [{ ...revision, decision_ref }]))
    const revised = { ...b, item_epoch: 2 }
    const change = { code: 'item_revised', source: sync.receipt_id, until: 'review_start' }
    const pending = async (row: Row) => compare(await answersWith(row), invalid, d1, 'stale',
      change, route === 'issue' ? 'apply' : 'plan_confirmed')
    const after = await pending(revised)
    assert.equal(after.basis_receipt, sync.receipt_id)
    const updated = after.requests.find(r => r.request_id === b.request_id)!
    assert.equal(updated.expected_seq, sync.event_seq)
    assert.equal(updated.items.find(i => i.item_id === b.item_id)!.revision_receipt, sync.receipt_id)
    const { rows } = await pool.query(`SELECT request_id, item_id, item_epoch, issue, condition_version
      FROM items WHERE repo_id=$1 AND pr=$2`, [repo, scope.pr])
    const history = [first.v1, first.v2, later.v1, later.v2, revised].map(key => ({
      ...key, issue: route === 'issue' ? issue : null,
      condition_version: route !== 'issue' ? null : key.item_epoch === 1 ? 'v1' : 'v2',
    }))
    assert.deepEqual(new Set(rows), new Set(history))
    assert.equal((await post(path(delayed), { result: 'pass' }, 409)).error, 'stale_source')
    await pending(revised)
    await replayResult()
    await pending(revised)
    const stale = { ...choice(revised), measurement_receipt: m1.receipt_id }
    const rejected = await post('answers', { ...stale, decision_ref: fixtures.register({ ...scope, ...stale }) }, 409)
    assert.equal(rejected.error, 'stale_source')
    await pending(revised)
    const fresh = await measure(revised)
    await pending(revised)
    const adopted = await accept(revised, fresh)
    let ready = await pending(adopted)
    if (route === 'issue') {
      const applied = await post('plans', apply(fixtures, scope.pr, plan, approval, sync.receipt_id, trail))
      ready = compare(await answersWith(adopted), invalid, d1, 'stale', change)
      assert.equal(ready.plan?.applied_receipt, applied.receipt_id)
    }
    const code2 = await review('code', ready)
    assert.notEqual(code2.review_id, code.review_id)
    const next = compare(await answersWith(adopted), { ...invalid, code: code2 }, d1, 'stale', change)
    const consistency2 = await review('consistency', next)
    assert.notEqual(consistency2.review_id, consistency.review_id)
    const currentReviews = { code: code2, consistency: consistency2 }
    const reviewed = compare(await answersWith(adopted), currentReviews, d1, 'stale', change)
    const d2 = await registerReport(reviewed, d1.report_id, currentReviews)
    assert.notEqual(d2.report_id, d1.report_id)
    const final = compare(await answersWith(adopted), currentReviews, d2, 'valid')
    assert.deepEqual(final.requests, reviewed.requests)
    await stored([d1, answered], [d2, reviewed])
    assert.deepEqual(await call('receipts/' + old.receipt.receipt_id), old.receipt)
    if (refusal) assert.deepEqual(await call('receipts/' + refusal.receipt.receipt_id), refusal.receipt)
  }

  for (const route of ['pr', 'linked', 'issue'] as const) {
    for (const origin of ['A', 'B'] as const) {
      for (const action of ['change', 'reconsider', 'replay'] as const) {
        await t.test(`01-02/${route}/${origin}/${action}`, () => shared(route, origin, action))
      }
    }
  }

  await t.test('Shared measurements still require the original revision after withdrawal', async () => {
    const { call, post, scope, status } = await setup('pr')
    const a = await post('requests', request())
    const conditions = 'windows offline'
    const edit = { ...item, request_id: a.request_id!, expected_seq: a.event_seq, proposal_ref: randomUUID(),
      definition: one.definition, version: one.version, conditions }
    const proof = { ...scope, action: 'revise', ...edit } as const
    const decision_ref = fixtures.register(proof)
    await post('targets/sync', fixtures.amend(scope.pr, await status(), [{ ...edit, decision_ref }]))
    const start = await post('measurements/start', { ...item, request_id: a.request_id, item_epoch: 2 })
    const result = await post('measurements/' + start.measurement_id + '/result', { result: 'pass' })

    const b = await post('requests', request([{ ...one, conditions }]))
    const c = await post('requests', request([{ ...one, conditions }]))
    const close = { action: 'withdraw', corrects_receipt: a.receipt_id, expected_seq: result.event_seq } as const
    const withdrawal = fixtures.register({ ...scope, ...close, request_id: a.request_id! })
    await post('requests', { ...close, decision_ref: withdrawal })

    function adopt(dest: Receipt) {
      const choice = decision(scope.pr, dest.request_id!, result.receipt_id)
      return answer(choice, fixtures.register(choice))
    }
    const accepted = await post('answers', adopt(b))
    const pending = adopt(c)
    fixtures.decisions.delete(decision_ref)
    await call('status', undefined, 503)
    await post('answers', pending, 503)
    await post('requests', request([two]))

    fixtures.decisions.set(decision_ref, proof)
    assert.deepEqual((await status()).answers.map(r => r.receipt_id), [accepted.receipt_id])
    const next = await post('answers', pending)
    const answers = (await status()).answers.map(r => r.receipt_id)
    assert.deepEqual(new Set(answers), new Set([accepted.receipt_id, next.receipt_id]))
  })

  await t.test('An ordinary decline survives a revision and requires its own correction', async () => {
    const { post, scope, status } = await setup('pr')
    const request_id = (await post('requests', request())).request_id!
    const key = { request_id, item_id: 'V1', item_epoch: 1 }
    const refusal = { ...key, kind: 'test', answer: 'decline', reason_code: 'user_declined' } as const
    const declined = await post('answers', { ...refusal, decision_ref: fixtures.register({ ...scope, ...refusal }) })
    const proposal_ref = randomUUID()
    const nested = { ...refusal, corrects_receipt: declined.receipt_id, proposal_ref }
    await post('answers', { ...nested, decision_ref: fixtures.register({ ...scope, ...nested }) }, 409)
    const before = await status()
    const revise = (conditions: string) => {
      const edit = { ...key, expected_seq: declined.event_seq, proposal_ref,
        definition: one.definition, version: one.version, conditions }
      const decision_ref = fixtures.register({ ...scope, action: 'revise', ...edit })
      return fixtures.amend(scope.pr, before, [{ ...edit, decision_ref }])
    }
    await post('targets/sync', revise(one.conditions), 409)
    const update = revise('updated')
    await post('targets/sync', update)
    const after = await status()
    assert.deepEqual(after.declines, before.declines)
    const revised = { ...key, item_epoch: 2 }
    const start = await post('measurements/start', revised)
    const result = await post('measurements/' + start.measurement_id + '/result', { result: 'pass' })
    const reply = { ...revised, kind: 'test', answer: 'accept_measurement', measurement_receipt: result.receipt_id } as const
    await post('answers', { ...reply, decision_ref: fixtures.register({ ...scope, ...reply }) }, 409)
    const corrected = { ...reply, corrects_receipt: declined.receipt_id }
    await post('answers', { ...corrected, decision_ref: fixtures.register({ ...scope, ...corrected }) })
    assert.deepEqual((await status()).blockers, [])
  })

  await t.test('One sync can change the head and one item without losing their distinct histories', async () => {
    const { post, scope, status, call } = await setup('pr')
    const request_id = (await post('requests', request())).request_id!
    const key = { request_id, item_id: 'V1', item_epoch: 1 }
    const start = await post('measurements/start', key)
    const m = await post('measurements/' + start.measurement_id + '/result', { result: 'pass' })
    const adopt = { ...key, kind: 'test', answer: 'accept_measurement', measurement_receipt: m.receipt_id } as const
    const answered = await post('answers', { ...adopt, decision_ref: fixtures.register({ ...scope, ...adopt }) })
    const before = await status()
    const edit = { ...key, expected_seq: answered.event_seq, definition: one.definition,
      version: '2', conditions: one.conditions, proposal_ref: randomUUID() }
    const proof = { ...scope, action: 'revise', ...edit } as const
    const decision_ref = fixtures.register(proof)
    const { head } = fixtures.state.snapshot
    const original = head.sha
    try {
      head.sha = 'd'.repeat(40)
      const change = fixtures.amend(scope.pr, before, [{ ...edit, decision_ref }])
      const receipt = await post('targets/sync', change)
      assert.equal(receipt.target_epoch, 2)
      assert.partialDeepStrictEqual((await status()).requests[0].items[0], { item_epoch: 2, state: 'unanswered' })
      fixtures.decisions.delete(decision_ref)
      await call('status', undefined, 503)
      await call('receipts/' + receipt.receipt_id, undefined, 503)
      await post('requests', { ...request(), target_epoch: 2 })
      fixtures.decisions.set(decision_ref, proof)
      assert.deepEqual(await call('receipts/' + receipt.receipt_id), receipt)
    } finally { head.sha = original }
  })

  async function roundTrip(mode: 'each sync' | 'GET only' | 'item') {
    const { post, scope, status } = await setup('pr')
    let epoch = 1
    const send = (path: string, body: object, code?: number) => post(path, { ...body, target_epoch: epoch }, code)
    const start = (key: Key) => send('measurements/start', key)
    const finish = (m: Receipt) => send('measurements/' + m.measurement_id + '/result', { result: 'pass' })
    const v1 = (r: Receipt) => ({ request_id: r.request_id!, item_id: 'V1', item_epoch: 1 })
    async function use(key: Key, source: Receipt, code = 201, corrects_receipt?: string) {
      const choice = { ...key, kind: 'test', answer: 'accept_measurement', measurement_receipt: source.receipt_id,
        ...(corrects_receipt && { corrects_receipt }) } as const
      const decision_ref = fixtures.register({ ...scope, target_epoch: epoch, ...choice })
      const receipt = await send('answers', { ...choice, decision_ref }, code)
      if (code === 409) assert.equal(receipt.error, 'stale_source')
      else assert.partialDeepStrictEqual(receipt, { ...choice, decision_ref, start_receipt: source.start_receipt })
      return receipt
    }

    const a = v1(await send('requests', mode === 'item' ? request() : request([one, two, { ...one, item_id: 'V3' }])))
    const original = await finish(await start(a))
    const approved = await use(a, original)
    if (mode !== 'item') {
      const no = { ...a, item_id: 'V2', kind: 'test', answer: 'decline', reason_code: 'user_declined' } as const
      const declined = await send('answers', { ...no, decision_ref: fixtures.register({ ...scope, ...no }) })
      const before = await status()
      assert.equal(before.declines[0].receipt_id, declined.receipt_id)
      assert.deepEqual(new Set(before.blockers), new Set([
        { source: a.request_id + '/V2', code: 'declined', until: 'explicit_answer_or_withdraw' },
        { source: a.request_id + '/V3', code: 'unanswered', until: 'explicit_answer' },
      ]))
      const { head } = fixtures.state.snapshot
      const sha = head.sha
      try {
        head.sha = 'e'.repeat(40)
        const away = await status()
        assert.ok(away.blockers.some(b => b.code === 'target_changed'))
        const intermediate = structuredClone(fixtures.targets.get(scope.pr)!)
        if (mode === 'each sync') {
          await send('targets/sync', fixtures.amend(scope.pr, away, [], [intermediate]))
          epoch = 2
          assert.equal((await status()).target_epoch, 2)
        }
        head.sha = sha
        const back = await status()
        assert.equal(back.target_epoch, epoch)
        assert.ok(back.blockers.some(b => b.code === 'target_changed'))
        const last = fixtures.targets.get(scope.pr)!
        const history = mode === 'GET only' ? [intermediate, last] : [last]
        if (mode === 'GET only') await send('targets/sync', fixtures.amend(scope.pr, back, [], [last]), 409)
        const sync = await send('targets/sync', fixtures.amend(scope.pr, back, [], history))
        assert.equal(sync.target_epoch, 3)
        epoch = 3
      } finally { head.sha = sha }
      const after = await status()
      assert.equal(after.target_epoch, 3)
      assert.equal(after.head.sha, sha)
      assert.deepEqual(after.answers, [])
      assert.deepEqual(after.declines, before.declines)
      const correction = after.requests[0].items.find(i => i.item_id === 'V1')!
      assert.partialDeepStrictEqual(correction, { state: 'unanswered', item_epoch: 1, corrects_receipt: approved.receipt_id })
      const c = v1(await send('requests', request()))
      await use(a, original, 409, correction.corrects_receipt)
      await use(c, original, 409)
      const fresh = await finish(await start(a))
      assert.deepEqual((await status()).answers, [])
      await use(a, fresh, 201, correction.corrects_receipt)
      await use(c, fresh)
      const final = await status()
      assert.equal(final.answers.length, 2)
      assert.deepEqual(final.declines, before.declines)
      assert.deepEqual(final.blockers, before.blockers)
      return
    }

    // A stays at item version 1. B returns to the same conditions at version 3.
    const registration = await send('requests', request())
    const b = v1(registration)
    await use(b, original)
    const late = await start(a)
    for (const conditions of ['windows offline', one.conditions]) {
      const before = await status()
      const expected_seq = before.requests.find(r => r.request_id === b.request_id)!.expected_seq
      const edit = { ...b, expected_seq, conditions, definition: one.definition, version: one.version,
        proposal_ref: randomUUID() }
      const decision_ref = fixtures.register({ ...scope, action: 'revise', ...edit })
      await send('targets/sync', fixtures.amend(scope.pr, before, [{ ...edit, decision_ref }]))
      b.item_epoch++
    }
    const delayed = await finish(late)
    await use(b, delayed, 409)
    const fresh = await finish(await start(a))
    const pending = await status()
    assert.equal(pending.target_epoch, 1)
    assert.deepEqual(pending.answers.map(r => r.receipt_id), [approved.receipt_id])
    assert.partialDeepStrictEqual(pending.requests.find(r => r.request_id === b.request_id)!.items[0],
      { item_epoch: 3, state: 'unanswered' })
    const accepted = await use(b, fresh)
    const from = { corrects_receipt: registration.receipt_id, expected_seq: accepted.event_seq }
    const decision_ref = fixtures.register({ ...scope, action: 'reissue', request_id: b.request_id, ...from })
    const next = await send('requests', { ...request(), ...from, decision_ref })
    assert.deepEqual(next.items, [{ item_id: 'V1', item_epoch: 3 }])
    const successor = { ...b, request_id: next.request_id! }
    await send('measurements/start', b, 409)
    await use(successor, delayed, 409)
    assert.deepEqual((await status()).answers.map(r => r.receipt_id), [approved.receipt_id])
    await use(successor, fresh)
    assert.deepEqual((await status()).blockers, [])
  }

  for (const mode of ['each sync', 'GET only', 'item'] as const) {
    await t.test('round trip / ' + mode, () => roundTrip(mode))
  }

  async function scenario(kind: 'test' | 'decision', route: Route, corrected: boolean, legacy: Legacy) {
    const { call, post, scope, issue, status } = await setup(route)
    const items = [{ ...one, item_id: 'F2', ...(route === 'issue' && { issue }) }]
    const a = await post('requests', { kind, items })
    let x = a
    if (corrected) {
      const from = { corrects_receipt: a.receipt_id, expected_seq: a.event_seq }
      const decision_ref = fixtures.register({ ...scope, action: 'reissue', request_id: a.request_id!, ...from })
      x = await post('requests', { kind, items, ...from, decision_ref })
      assert.notEqual(x.request_id, a.request_id)
    }
    const c = kind === 'test' ? await post('requests', { kind: 'operation', items }) : undefined
    const d = await post('requests', { kind: 'test', items })
    const { rows } = await pool.query(`SELECT issue, condition_version FROM items
      WHERE repo_id=$1 AND pr=$2 AND request_id=$3`, [repo, scope.pr, x.request_id])
    assert.deepEqual(rows, [route === 'issue'
      ? { issue, condition_version: 'v1' } : { issue: null, condition_version: null }])

    const decline = { ...target(x), kind, answer: 'decline', reason_code: 'user_declined' } as const
    const decision_ref = fixtures.register({ ...scope, ...decline })
    const original = await post('answers', { ...decline, decision_ref })
    assert.partialDeepStrictEqual(original, { ...decline, decision_ref })

    // D is always outstanding. Only the test cases also have an independent operation C.
    const held = { ...decline, receipt_id: original.receipt_id, decision_ref, origin_request: x.request_id }
    const confirmed: Partial<Status['answers'][number]>[] = []
    async function check() {
      const state = await status()
      const resolved = confirmed.some(a => a.request_id === x.request_id)
      const expected = [unanswered(d)]
      if (c && !confirmed.some(a => a.request_id === c.request_id)) expected.push(unanswered(c))
      if (!resolved) expected.push({
        source: x.request_id + '/F2', code: 'declined', until: 'explicit_answer_or_withdraw',
      })
      assert.deepEqual(new Set(state.blockers), new Set(expected))
      assert.deepEqual(state.declines, resolved ? [] : [held])
      assert.equal(state.answers.length, confirmed.length)
      for (const proof of confirmed) {
        assert.partialDeepStrictEqual(state.answers.find(a => a.request_id === proof.request_id), proof)
      }
    }
    await check()
    if (legacy !== 'none') {
      // Send v1 fields to A, including when the current request is B.
      const command_id = randomUUID()
      const rejected = await call('answers', { command_id, request_id: a.request_id, workflow_id: 'none',
        head_sha: fixtures.state.snapshot.head.sha, items: 'F2', required: 'yes', state: legacy }, 400)
      assert.deepEqual(rejected, { error: 'invalid_input' })
      await call('receipts?command_id=' + command_id, undefined, 404)
      await check()
    }

    const correction = { ...target(x), corrects_receipt: original.receipt_id }
    const operation = { ...(c ? target(c) : correction), kind: 'operation', answer: 'complete_operation' } as const
    const opRef = fixtures.register({ ...scope, ...operation })
    const completed = await post('answers', { ...operation, decision_ref: opRef }, c ? 201 : 409)
    if (c) confirmed.push({ ...operation, decision_ref: opRef, receipt_id: completed.receipt_id })
    else assert.equal(completed.outcome, 'rejected')
    await check()

    let result: Receipt | undefined
    if (kind === 'test') {
      const start = await post('measurements/start', target(x))
      result = await post('measurements/' + start.measurement_id + '/result', { result: 'pass' })
      await check()
    }
    const revised = result
      ? { ...correction, kind: 'test', answer: 'accept_measurement', measurement_receipt: result.receipt_id } as const
      : { ...correction, kind: 'decision', answer: 'acknowledge' } as const
    const newRef = fixtures.register({ ...scope, ...revised })
    const accepted = await post('answers', { ...revised, decision_ref: newRef })
    assert.partialDeepStrictEqual(accepted, { ...revised, decision_ref: newRef })
    confirmed.push({ ...revised, decision_ref: newRef, receipt_id: accepted.receipt_id })
    await check()
    assert.deepEqual(await call('receipts/' + original.receipt_id), original)
  }

  for (const corrected of [false, true]) {
    const path = corrected ? 'corrected' : 'direct'
    for (const route of ['pr', 'linked', 'issue'] as const) {
      for (const legacy of ['none', 'answered'] as const) {
        await t.test(`03/${route}/${path}/${label(legacy)}`, () => scenario('test', route, corrected, legacy))
      }
    }
    for (const legacy of ['none', 'answered', 'declined', 'withdrawn'] as const) {
      await t.test(`decision/${path}/${label(legacy)}`, () => scenario('decision', 'pr', corrected, legacy))
    }
  }

  await t.test('an ID issued for F1 cannot be used to answer F2', async () => {
    const { post, scope, status } = await setup('pr')
    const f1 = await post('requests', { kind: 'decision', items: [{ ...one, item_id: 'F1' }] })
    const before = await status()
    const wrong = { ...target(f1), kind: 'decision', answer: 'acknowledge' } as const
    await post('answers', { ...wrong, decision_ref: fixtures.register({ ...scope, ...wrong }) }, 409)
    assert.deepEqual(await status(), before)
  })
})
