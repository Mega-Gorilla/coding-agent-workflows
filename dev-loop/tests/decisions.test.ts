import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { makeApi } from '../src/api/index.js'
import type { Receipt, Status } from '../src/contracts/index.js'
import { service } from '../src/operations/service.js'
import { Fixtures, current, one, repo, token } from './fixtures.js'
import { cluster } from './postgres.js'

type Route = 'pr' | 'linked' | 'issue'
type Legacy = 'none' | 'answered' | 'declined' | 'withdrawn'
const label = (state: Legacy) => state === 'none' ? 'no v1 input' : `v1 ${state} to A rejected without receipt`
const target = (request: Receipt) => ({ request_id: request.request_id!, item_id: 'F2', item_epoch: 1 })
const unanswered = (request: Receipt) => ({
  source: request.request_id + '/F2', code: 'unanswered', until: 'explicit_answer',
})

test('F253: only an explicit answer for the declined item clears its hold', async t => {
  const pg = await cluster()
  const pool = new Pool(pg.app)
  const fixtures = new Fixtures()
  const api = await makeApi(service(pool, fixtures.resolve))
  t.after(async () => {
    try { await api.close(); await pool.end() }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)
  await pool.query('INSERT INTO repositories VALUES ($1)', [repo])
  await pool.query("INSERT INTO issues VALUES ($1,98,'v1')", [repo])

  let nextPr = 1
  async function setup(route: Route) {
    const pr = nextPr++
    const scope = { repo_id: repo, pr, target_epoch: 1 }
    async function call<T>(path: string, body?: object, expected = body ? 201 : 200) {
      const res = await api.inject({
        url: '/v1/repos/' + repo + '/pulls/' + pr + '/' + path,
        method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token },
        payload: body && { command_id: randomUUID(), ...current, ...body },
      })
      assert.equal(res.statusCode, expected, path + ' ' + res.body)
      return res.json<T>()
    }
    const post = (path: string, body: object, code?: number) => call<Receipt>(path, body, code)
    fixtures.state.snapshot.requirements = {}
    if (route !== 'pr') {
      await pool.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,$2)', [repo, pr])
      await pool.query("INSERT INTO issue_pr VALUES ($1,98,$2,'requirement','explicit')", [repo, pr])
      fixtures.state.snapshot.requirements = { 98: 'v1' }
    }
    await post('targets/sync', { target_epoch: 0 })
    return { call, post, scope, status: () => call<Status>('status') }
  }

  async function scenario(kind: 'test' | 'decision', route: Route, corrected: boolean, legacy: Legacy) {
    const { call, post, scope, status } = await setup(route)
    const items = [{ ...one, item_id: 'F2', ...(route === 'issue' && { issue: 98 }) }]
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
      ? { issue: 98, condition_version: 'v1' } : { issue: null, condition_version: null }])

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
