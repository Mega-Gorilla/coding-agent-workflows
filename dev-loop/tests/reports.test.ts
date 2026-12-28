import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import type { Body, Op, Receipt, Report, Status } from '../src/contracts/index.js'
import { digest } from '../src/operations/common.js'
import { service } from '../src/operations/service.js'
import type { Bundle } from '../src/rules/reports.js'
import type { Proof } from '../src/rules/reviews.js'
import { Fixtures, initial, repo, syncToken } from './fixtures.js'
import { cluster, testPool } from './postgres.js'
import { approved, passing, report } from './report-fixtures.js'
import { round } from './review-fixtures.js'

test('Registered reports retain their original evidence and never grant merge rights', async t => {
  const pg = await cluster()
  const pool = testPool(pg.app), other = testPool(pg.app)
  t.after(async () => {
    try { await Promise.all([pool.end(), other.end()]) }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)
  async function setup(pr: number) {
    const f = new Fixtures()
    const send = service(pool, f.resolve)
    const scope = { token: syncToken, repo_id: repo, pr }
    async function call<T = Receipt>(op: Op, body?: Body, id?: string, who = scope.token, code = body ? 201 : 200) {
      const result = await send({ ...scope, op, body, id, token: who })
      assert.equal(result.status, code, op + ' ' + JSON.stringify(result.data))
      return result.data as T
    }
    const status = () => call<Status>('status')
    const submit = (body: Report, code = 201) => call('report', body, undefined, scope.token, code)
    const missing = async (b: Report) =>
      assert.equal((await send({ ...scope, op: 'receipt', command: b.command_id })).status, 404)
    await call('sync', { ...initial, command_id: uuid() })
    scope.token = (await f.claim(pool, pr)).token
    await approved(f, call, status)
    return { f, call, status, submit, missing, scope, send }
  }

  await t.test('Scope, grants, expected IDs, and manifest must all agree', async () => {
    const { f, status, scope, send, submit, missing } = await setup(1)
    const s = await status()
    assert.equal(s.report.state, 'none')
    assert.ok(s.blocked.includes('report'))
    const body = report(f, s)
    const input = { ...scope, op: 'report' as const, body }
    assert.equal((await send({ ...input, repo_id: '3' })).status, 403)
    f.launchers.set('reader', { ...f.state.identity, role: 'viewer', write: false })
    for (const credential of f.launchers.keys())
      assert.equal((await send({ ...input, token: credential })).status, 403)
    await missing(body)
    for (const key of ['expected_report', 'basis_receipt', 'expected_plan', 'code_review_id', 'consistency_review_id'])
      await submit({ ...body, command_id: uuid(), [key]: uuid() }, 409)

    const edition = f.reports.records.get(body.report_ref)!
    for (const patch of [
      { pr: 2 }, { repo_id: '3' }, { base: edition.head }, { owner: { ...edition.owner, session: 'wrong' } },
      { code: edition.consistency }, { consistency: { ...edition.consistency, post_id: uuid() } },
      { checks: passing(s) }, { closures: [uuid()] }, { content_hash: 'x' }, { answers: [{}] },
    ]) {
      const b = { ...edition, ...patch } as Bundle
      const report_ref = digest(b)
      f.reports.records.set(report_ref, b)
      await submit({ ...body, command_id: uuid(), report_ref }, 422)
    }
    assert.equal((await status()).report.report_id, null)
    const accepted = await submit(body)
    assert.equal(accepted.report_id, accepted.receipt_id)
    await submit({ ...body, report_ref: uuid() }, 409)
    const read = await send({ ...scope, token: 'reader', op: 'status' })
    assert.equal(read.status, 200)
    const view = read.data as Status
    assert.equal(view.report.usable, true)
    for (const action of ['report', 'post', 'review', 'merge']) assert.ok(view.blocked.includes(action))
    assert.ok(!JSON.stringify(view).includes(edition.content_hash))
  })

  await t.test('A changed reference during reobservation gets no receipt. No fallback to an older report', async () => {
    const { f, status, scope, submit, missing, send } = await setup(2)
    const d1 = report(f, await status())
    await submit(d1)
    const body = report(f, await status())
    const original = f.reports.records.get(body.report_ref)!
    let calls = 0
    const refresh = service(pool, async (...args) => {
      const observed = await f.resolve(...args)
      if (!calls++) f.reports.records.set(body.report_ref, { ...original, version: uuid() })
      return observed
    })
    assert.equal((await refresh({ ...scope, op: 'report', body })).status, 503)
    assert.equal(calls, 2)
    await missing(body)
    f.reports.records.set(body.report_ref, original)
    const d2 = await submit(body)
    f.reports.records.delete(body.report_ref)
    const after = await status()
    assert.partialDeepStrictEqual(after.report, { report_id: d2.report_id, usable: false, state: 'held' })
    assert.ok(after.allowed.includes('report'))
    await submit(body, 503)
    f.reports.records.set(body.report_ref, original)
    f.reports.revoked.add(body.report_ref)
    assert.equal((await status()).report.state, 'stale')
    const prior = await send({ ...scope, op: 'receipt', command: body.command_id })
    assert.equal(prior.status, 200)
    assert.deepEqual(prior.data, d2)
    await submit(report(f, await status()))
    assert.equal((await status()).report.state, 'valid')
  })

  await t.test('Test runs are independent of the document. Only continuous, complete results count', async () => {
    const { f, status, submit, scope: { pr }, missing } = await setup(3)
    const s = await status()
    const body = report(f, s)
    const checks = f.reports.checks, ok = structuredClone(checks.get(pr)!)
    await submit(body)
    const retry = report(f, await status())
    checks.delete(pr)
    assert.equal((await status()).report.state, 'held')
    await submit(retry, 503)
    await missing(retry)
    checks.set(pr, { ...ok, results: [...ok.results].reverse() })
    assert.equal((await status()).report.state, 'valid')
    const saved = await submit(retry)
    const [ci, suite] = ok.results
    for (const results of [[ci], [suite], [ci, { ...ci, run_id: uuid() }], [ci, { ...suite, run_id: ci.run_id }],
        [ci, { ...suite, pr: 99 }], [ci, { ...suite, version: 'older' }],
        ...['skip', 'pending', 'fail'].map(outcome => [ci, { ...suite, outcome }])]) {
      checks.set(pr, { ...ok, results })
      const next = await status()
      assert.partialDeepStrictEqual(next.report, { report_id: saved.report_id, state: 'stale', usable: false })
      assert.ok(next.blocked.includes('report'))
      await submit(report(f, next), 409)
    }
    checks.set(pr, structuredClone(ok))
    const changed = await status()
    assert.equal(changed.report.state, 'stale')
    assert.ok(changed.allowed.includes('report'))
    await submit(retry, 200)
    checks.set(pr, { ...ok, required: [], results: [suite] })
    await submit(report(f, await status()))
    assert.equal((await status()).report.state, 'valid')
  })

  await t.test('The first report cannot adopt a replacement as the original publication', async () => {
    const { f, status, submit, missing } = await setup(5)
    const s = await status()
    const id = s.reviews!.consistency.review_id!
    const post = f.reviews.posts.get(id)!
    assert.ok(post.state === 'matched')
    const candidate = report(f, s)
    const checks = f.reports.checks.get(s.pr)!
    f.reports.checks.delete(s.pr)
    f.reviews.posts.set(id, { state: 'unknown' })
    await submit(candidate, 503)
    await missing(candidate)
    f.reports.checks.set(s.pr, checks)
    const updated = { ...post.original, post_id: uuid() }
    f.reviews.posts.set(id, { state: 'matched', original: updated, observed: structuredClone(updated) })
    await submit(report(f, s), 409)
    assert.partialDeepStrictEqual((await status()).report, { state: 'none', next: 'review_start' })
  })

  await t.test('A later approval retains the resolving review, reply parts and original publication', async () => {
    const { f, call, status, submit, scope, missing } = await setup(4)
    const peer = async () => {
      const result = await service(other, f.resolve)({ ...scope, op: 'status' })
      assert.equal(result.status, 200)
      return result.data as Status
    }
    async function review(kind: 'code'|'consistency', raise = false, replacing = false) {
      const run = round(f, await status(), kind)
      const id = (await call('review_start', run.start)).receipt_id
      const b = run.bind(id)
      if (raise) {
        const result = f.reviews.records.get(b.result.result_ref) as Proof<'result'>
        result.verdict = 'changes_requested'
        result.findings = [{ finding_id: 'F1', reason: 'scope' }]
      }
      if (replacing) assert.equal((await peer()).report.next, 'review_launch')
      await call('review_launch', b.launch, id, b.launcher)
      if (replacing) assert.equal((await peer()).report.next, 'review_result')
      const receipt = await call('review_result', b.result, id, b.reviewer)
      run.verify(receipt.receipt_id)
      return { id, run, receipt, ref: b.result.result_ref }
    }
    const r0 = await review('code', true)
    const r1 = await review('code')
    const r2 = await review('code')
    const c2 = await review('consistency')
    // A migrated publisher already has verified records but no report history.
    f.originalPosts.clear()
    f.originalReplies.clear()
    const body = report(f, await status())
    const original = f.reports.records.get(body.report_ref)!
    const absent = { ...original, resolutions: [] }
    f.reports.records.set(digest(absent), absent)
    await submit({ ...body, command_id: uuid(), report_ref: digest(absent) }, 422)
    const saved = await submit(body)
    const retry = report(f, await status())
    const posts = f.reviews.posts
    posts.set(r0.id, { state: 'unknown' })
    const unrelated = await peer()
    assert.ok(unrelated.reviews!.code.blockers.some(b => b.source === r0.id && b.until === 'verify_post'))
    assert.ok(unrelated.report.usable)
    const reply = f.reviews.replies.get(r1.run.assignment.responses[0].ref)!
    const proof = posts.get(r1.id)!, consistency = posts.get(c2.id)!
    const part = reply.parts.pop()!
    async function held(code: string, source: string) {
      const s = await peer()
      assert.partialDeepStrictEqual(s.report, { report_id: saved.receipt_id, state: 'held', usable: false })
      assert.ok(s.report.blockers.some(b => b.source === source && b.code === code))
      assert.ok(!s.report.blockers.some(b => b.source === r0.id))
      await submit(retry, 503)
      await missing(retry)
    }
    await held('reply_missing', reply.ref)
    posts.set(c2.id, { state: 'unavailable' })
    await held('post_unavailable', c2.id)
    reply.parts.push(part)
    posts.set(c2.id, consistency)
    assert.ok((await peer()).report.usable)
    posts.set(r1.id, { state: 'unavailable' })
    await held('post_unavailable', r1.id)
    posts.set(r1.id, { state: 'ambiguous' })
    const ambiguous = await peer()
    assert.equal(ambiguous.report.next, 'verify_post')
    assert.ok(ambiguous.report.blockers.some(b => b.source === r1.id && b.until === 'verify_post'))
    posts.set(r1.id, proof)
    const code = posts.get(r2.id)!, result = f.reviews.records.get(c2.ref)!
    posts.set(r2.id, { state: 'unknown' })
    f.reviews.records.delete(c2.ref)
    await held('review_evidence', c2.id)
    f.reviews.records.set(c2.ref, result)
    posts.set(r2.id, code)
    assert.ok((await peer()).report.usable)
    await submit(retry)
    const pending = report(f, await status())
    // A different publication ID cannot become the old original, even on late delivery.
    r1.run.verify(r1.receipt.receipt_id)
    assert.equal((await peer()).report.state, 'stale')
    posts.set(r1.id, proof)
    const after = await status()
    assert.partialDeepStrictEqual(after.report, { state: 'stale', next: 'review_start' })
    assert.deepEqual(after.reviews!.code.findings, [{ origin_id: r0.id, finding_id: 'F1' }])
    await submit(pending, 409)
    const freshReview = await review('code', false, true)
    await review('consistency', false, true)
    f.reviews.replies.delete(reply.ref)
    const suite = f.reports.checks.get(scope.pr)!.results.at(-1)!
    suite.outcome = 'fail'
    assert.equal((await peer()).report.next, 'run_checks')
    suite.outcome = 'pass'
    const fresh = await submit(report(f, await status()))
    assert.partialDeepStrictEqual((await peer()).report, { report_id: fresh.receipt_id, state: 'valid' })
    const ref = freshReview.run.assignment.responses[0].ref
    const before = structuredClone(f.reviews.replies.get(ref)!)
    f.reviews.replies.get(ref)!.parts[0].version = 'replacement'
    assert.equal((await peer()).report.state, 'stale')
    f.reviews.replies.set(ref, before)
    const restored = await peer()
    assert.partialDeepStrictEqual(restored.report, { state: 'stale', next: 'review_start' })
    assert.deepEqual(restored.reviews!.code.findings, [{ origin_id: r0.id, finding_id: 'F1' }])
  })
})
