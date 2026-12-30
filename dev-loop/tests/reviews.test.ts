import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/adapters/migrations.js'
import { makeApi } from '../src/api/index.js'
import type { Receipt, Status } from '../src/contracts/index.js'
import { service } from '../src/operations/service.js'
import type { Proof, ReviewEnd } from '../src/rules/reviews.js'
import { age, Fixtures, current, initial, item, repo, request, syncToken, token, transfer } from './fixtures.js'
import { assignment, completion, examplePlan } from './plan-fixtures.js'
import { report } from './report-fixtures.js'
import { round } from './review-fixtures.js'
import { cluster, testPool } from './postgres.js'

test('Formal reviews on PostgreSQL', async t => {
  const pg = await cluster()
  const admin = new Pool(pg.admin), pool = testPool(pg.app)
  const f = new Fixtures()
  const api = await makeApi(service(pool, f.resolve))
  t.after(async () => {
    try { await api.close(); await Promise.all([pool.end(), admin.end()]) }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)

  async function setup(pr: number) {
    async function call(path: string, body?: object, credential = f.token(pr), expected: number[] = [body ? 201 : 200]) {
      const response = await api.inject({ url: '/v1/repos/' + repo + '/pulls/' + pr + '/' + path,
        method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + credential },
        payload: body && { command_id: uuid(), ...body } })
      assert.ok(expected.includes(response.statusCode), [path, response.statusCode, response.body].join(' '))
      assert.doesNotMatch(response.body, /return_scope|rejected_result|boot_id|history_verified/)
      return response.json<Receipt>()
    }
    const state = () => call('status') as unknown as Promise<Status>
    const sync = await call('targets/sync', initial, syncToken)
    const old = await f.claim(pool, pr)
    async function approve(previous?: Status['plan']) {
      const body = examplePlan(f, pr, sync.receipt_id, previous?.plan_id, previous?.expected_plan)
      const plan = (await call('plans', body)).receipt_id
      const q = assignment(f, pr, plan)
      const done = completion(f, q.assignment_ref, (await call('plans', q)).receipt_id)
      const approval = await call('plans', done.body, done.credential)
      return { plan, approval, planToken: done.credential }
    }
    async function restoredHandoff() {
      const { head } = f.targets.get(pr)!
      const restored = { repo_id: repo, pr, target_epoch: 1, restore_id: current.restore_id,
        previous_restore_id: 'prior', head_repo_id: head.repo_id, head_ref: head.ref, claim_receipt: old.receipt_id }
      // Model the prior deployment on this row only, keeping the original token bound to its first claim.
      const { rowCount } = await admin.query(
        'UPDATE assignments SET restore_id=$1 WHERE repo_id=$2 AND pr=$3 AND claim_receipt=$4',
        [restored.previous_restore_id, repo, pr, old.receipt_id])
      assert.equal(rowCount, 1)
      return { repo_id: repo, pr, generation: old.generation, sha: head.sha, confirmed: true, restored } as const
    }
    async function reclaim(mode: 'restored' | 'expired', successor?: { actor: string, session: string }) {
      const restored = mode === 'restored' ? await restoredHandoff() : undefined
      await age(admin, pr, 300)
      if (!restored) {
        const free = await state()
        assert.partialDeepStrictEqual(free, { owner: null, generation: old.generation + 1 })
        assert.deepEqual(free.allowed, ['inspect'])
        assert.deepEqual(await call('requests', { ...current, ...request() }, old.token, [409]), { error: 'stale_owner' })
      }
      const proof = restored ?? await transfer(admin, pr)
      if (successor && !proof.restored) {
        f.state.identity = { ...f.state.identity, ...successor }
        Object.assign(proof.binding.target, successor)
      }
      await f.claim(pool, pr, old.generation + 1, 1, [proof])
      const after = await state()
      assert.partialDeepStrictEqual(after, { owner: f.state.identity.actor, generation: old.generation + 2,
        plan: { state: 'held', reason: 'assignment_changed' } })
      return after
    }
    async function begin(kind: 'code'|'consistency' = 'code') {
      const run = round(f, await state(), kind)
      const id = (await call('reviews/start', run.start)).receipt_id
      const r = run.bind(id)
      const path = 'reviews/' + id + '/'
      const proof = f.reviews.records.get(r.result.result_ref) as Proof<'result'>
      const launch = () => call(path + 'launch', r.launch, r.launcher)
      const finish = async () => {
        const accepted = await call(path + 'result', r.result, r.reviewer)
        run.verify(accepted.receipt_id)
        return accepted
      }
      return { id, run, r, path, launch, finish, proof }
    }
    return { call, state, begin, reclaim, approve, old, ...await approve() }
  }

  for (const [mode, first] of [['restored', 20], ['expired', 23]] as const) {
    const label = mode === 'restored' ? 'R2: restored' : 'T1: expired'
    await t.test(label + ' claim retains open findings and invalidates a verified approval', async () => {
      const { begin, reclaim, state, old, call } = await setup(first)
      const code = await begin()
      await code.launch()
      await code.finish()
      const check = await begin('consistency')
      await check.launch()
      check.proof.verdict = 'changes_requested'
      check.proof.findings = [{ finding_id: 'F1', reason: 'scope' }]
      await check.finish()
      const findings = [{ origin_id: check.id, finding_id: 'F1' }]
      const before = await state()
      assert.equal(before.reviews!.code.usable, true)
      assert.deepEqual(before.reviews!.consistency.findings, findings)
      const after = await reclaim(mode)
      assert.deepEqual(after.reviews!.consistency.findings, findings)
      assert.partialDeepStrictEqual(after.reviews!.code,
        { review_id: code.id, verdict: 'approved', usable: false, reason: 'assignment_changed' })
      assert.ok(after.blocked.includes('merge') && !after.allowed.includes('merge'))
      const body = { ...current, generation: after.generation, ...request() }
      assert.deepEqual(await call('requests', body, old.token, [409]), { error: 'stale_owner' })
      await call('requests', body)
    })

    for (const code of ['unanswered', 'declined']) await t.test(label + ' mandatory item remains ' + code, async t => {
      const pr = first + (code === 'unanswered' ? 1 : 2)
      const { call, state, reclaim, approve } = await setup(pr)
      const request_id = (await call('requests', { ...current, ...request() })).request_id!
      if (code === 'declined') {
        const refusal = { ...item, request_id, kind: 'test', answer: 'decline', reason_code: 'user_declined' } as const
        const decision_ref = f.register({ repo_id: repo, pr, target_epoch: 1, ...refusal })
        await call('answers', { ...current, ...refusal, decision_ref })
      }
      const before = await state()
      assert.partialDeepStrictEqual(before.requests, [{ request_id, items: [{ ...item, required: true, state: code }] }])
      assert.equal(before.declines.length, code === 'declined' ? 1 : 0)
      assert.deepEqual(before.blockers, [{ code, source: request_id + '/' + item.item_id,
        until: code === 'declined' ? 'explicit_answer_or_withdraw' : 'explicit_answer' }])
      const original = f.state.identity
      t.after(() => { f.state.identity = original })
      const successor = mode === 'expired' ? { actor: 'next', session: 'other-session' } : undefined
      const after = await reclaim(mode, successor)
      assert.equal(after.owner, successor?.actor ?? original.actor)
      assert.deepEqual(after.requests, before.requests)
      assert.deepEqual(after.blockers, before.blockers)
      assert.deepEqual(after.declines, before.declines)
      // Clear the separate plan hold so that only the mandatory item prevents a new review.
      await approve(after.plan)
      const reapproved = await state()
      assert.equal(reapproved.plan?.state, 'approved')
      assert.deepEqual(reapproved.blockers, before.blockers)
      assert.ok(reapproved.blocked.includes('review_start'))
      assert.equal((await call('reviews/start', round(f, reapproved).start, undefined, [409])).error, 'stale_review_basis')
    })
  }

  for (const kind of ['code', 'consistency'] as const) {
    for (const permitted of [false, true]) await t.test(
      'U2/U3: expired ' + kind + (permitted ? ' with permit' : ' before permit'), async () => {
      const pr = (kind === 'code' ? 26 : 28) + Number(permitted)
      const { call, state, begin, approve } = await setup(pr)
      const first = await begin()
      await first.launch()
      if (kind === 'code') {
        first.proof.verdict = 'changes_requested'
        first.proof.findings = [{ finding_id: 'F1', reason: 'scope' }]
      }
      await first.finish()
      if (kind === 'consistency') {
        const prior = await begin(kind)
        await prior.launch()
        await prior.finish()
        await call('reports', report(f, await state()))
        assert.equal((await state()).report.usable, true)
      }
      const { id, r, launch, path } = await begin(kind)
      const permit = f.reviews.records.get(r.launch.launch_ref) as Proof<'launch'>
      permit.local = kind === 'code'
      const launch_receipt = permitted ? (await launch()).receipt_id : uuid()
      const { termination_ref } = r.ended
      const proof = f.reviews.records.get(termination_ref) as Proof<'ended'>
      if (permit.local) proof.reason = 'boot_ended'
      const ended = { mode: 'ended', launch_receipt, termination_ref, proof } as const
      const cancel = { mode: 'cancel' } as const
      const before = await state()
      await age(admin, pr, 300)
      await call(path + 'result', r.result, r.reviewer, [403])
      const handoff = await transfer(admin, pr)
      const attempt = { kind, start_receipt: id, target_epoch: 1, evidence_ref: uuid() }
      async function reject(end: ReviewEnd) {
        const result = await f.tryClaim(pool, pr, 2, [{ ...handoff, interrupts: [{ ...attempt, end }] }])
        assert.equal(result.status, 409)
      }
      await reject(permitted ? cancel : ended)
      if (permitted) {
        const wrong = { ...attempt, end: { ...ended, termination_ref: r.launch.launch_ref } }
        assert.equal((await f.tryClaim(pool, pr, 2, [{ ...handoff, interrupts: [wrong] }])).status, 503)
        await reject({ ...ended, launch_receipt: uuid() })
        for (const change of [{ boot_id: uuid() }, { attempt_id: uuid() }, { execution_id: uuid() },
          { assignment_ref: uuid() }, { review_id: uuid() }, { pr: pr + 1 }, { reason: 'stop_requested' },
          { launcher: { ...proof.launcher, device: 'other' } }, { extra: true }])
          await reject({ ...ended, proof: Object.assign({ ...proof }, change) })
        if (!permit.local) await reject({ ...ended, proof: { ...proof, reason: 'boot_ended' } })
      } else await reject(Object.assign({ ...cancel }, { termination_ref }))
      assert.equal((await admin.query(`SELECT FROM receipts WHERE repo_id=$1 AND pr=$2 AND status=201
        AND event_seq>$3`, [repo, pr, before.accepted_seq])).rowCount, 0)

      const end = permitted ? ended : cancel
      await f.claim(pool, pr, 2, 1, [{ ...handoff, interrupts: [{ ...attempt, end }] }])
      const after = await state()
      const review = after.reviews![kind]
      assert.partialDeepStrictEqual(review, { review_id: id, state: 'interrupted', reason: end.mode, usable: false,
        next: 'register', findings: before.reviews![kind].findings })
      assert.ok(review.terminal_receipt)
      assert.equal(after.plan?.expected_plan, before.plan!.expected_plan)
      assert.equal(after.report.usable, false)
      assert.ok(after.blocked.includes('review_start') && after.blocked.includes('merge'))
      const { rows } = await admin.query(`
        SELECT actor,operation,event_seq,command_id,mode,attempt_id,verdict,source_ref,proof
        FROM review_terminals JOIN receipts USING(repo_id,pr,receipt_id)
        WHERE repo_id=$1 AND pr=$2 AND review_id=$3 AND receipt_id=$4`, [repo, pr, id, review.terminal_receipt])
      assert.deepEqual(rows, [{ actor: 'system', operation: 'review_interrupt', event_seq: after.accepted_seq,
        command_id: '@interrupt:' + id, mode: end.mode, attempt_id: permitted ? proof.attempt_id : null,
        verdict: null, source_ref: permitted ? termination_ref : null, proof: permitted ? proof : {} }])
      await call('receipts/' + review.terminal_receipt, undefined, undefined, [404])
      for (const who of [r.reviewer, f.token(pr)]) await call(path + 'result', r.result, who, [403])
      await call(path + 'launch', r.launch, r.launcher, [403])

      await approve(after.plan)
      const ready = await state()
      assert.ok(ready.allowed.includes('review_start'))
      assert.equal(ready.reviews![kind].next, kind === 'code' ? 'review_start' : 'check_code')
      if (kind === 'consistency') {
        assert.equal(ready.reviews!.code.usable, false)
        const code = await begin()
        await code.launch()
        await code.finish()
        assert.equal((await state()).reviews!.consistency.next, 'review_start')
      }
      const fresh = await begin(kind)
      assert.notEqual(fresh.id, id)
      await fresh.launch()
      await fresh.finish()
      assert.equal((await state()).reviews![kind].usable, true)
    })

    await t.test(kind + ': A–G, proof coverage, grant isolation, late result and both receipt selectors', async () => {
      const { call, state, begin, planToken } = await setup(kind === 'code' ? 11 : 12)
      if (kind === 'consistency') {
        const first = await begin()
        await first.launch()
        await first.finish()
      }
      const prior = await begin(kind)
      await prior.launch()
      await call(prior.path + 'interrupt', prior.r.ended, prior.r.launcher)
      const { r, launch, path, finish, proof, id } = await begin(kind)
      const permit = await launch()
      if (kind === 'code') {
        // Under the heartbeat commit gate a reader can still see the old, expired row.
        const lookups = ['receipts/' + permit.receipt_id, 'receipts?command_id=' + permit.command_id]
        await age(admin, proof.pr, 300)
        for (const path of lookups) await call(path, undefined, r.launcher, [403])
        const db = await admin.connect()
        try {
          await db.query('BEGIN')
          await db.query('SELECT pg_advisory_xact_lock(hashtext($1), $2::int)', [repo, proof.pr])
          await age(db, proof.pr, 0)
          for (const path of lookups) await call(path, undefined, r.launcher, [503])
          await db.query('COMMIT')
        } finally { db.release(true) }
        for (const path of lookups) assert.deepEqual(await call(path, undefined, r.launcher), permit)
      }
      const post = (body: object, credential: string, code: number) => call(path + 'result', body, credential, [code])
      await call('status', undefined, r.reviewer, [403])
      await call('targets/sync', current, r.reviewer, [403])
      for (const who of [f.token(proof.pr), r.launcher, planToken, prior.r.reviewer]) await post(r.result, who, 403)
      const identity = f.launchers.get(r.reviewer)!
      const other = uuid()
      f.launchers.set(other, { ...identity, session: 'other' })
      await post(r.result, other, 403)
      await post({ ...r.result, generation: current.generation + 1 }, r.reviewer, 409)
      await call(prior.path + 'result', prior.r.result, prior.r.reviewer, [403])
      await post({ ...r.result, command_id: uuid(), target_epoch: 2 }, r.reviewer, 409)
      await call('reviews/unknown/result', r.result, r.reviewer, [403])
      const bad = { ...r.result, command_id: uuid(), result_ref: uuid() }
      const reject = await post(bad, r.reviewer, 422)
      for (const change of [{ mandatory_complete: false }, { complete: false }, { execution_id: 'wrong' },
        { coverage: {} }, { checks: [{ origin_id: id, finding_id: 'extra', resolved: true, evidence: 'ok' }] },
        { verdict: 'changes_requested' }, { findings: [{ finding_id: 'F1', reason: 'open' }] }]) {
        const ref = uuid()
        f.reviews.records.set(ref, Object.assign(structuredClone(proof), change))
        await post({ ...bad, command_id: uuid(), result_ref: ref }, r.reviewer, 422)
      }
      const accepted = await finish()
      assert.equal((await state()).reviews![kind].usable, true)
      await post({ ...r.result, command_id: uuid() }, r.reviewer, 409)
      for (const receipt of [reject, accepted]) {
        for (const key of ['/' + receipt.receipt_id, '?command_id=' + receipt.command_id]) {
          assert.deepEqual(await call('receipts' + key, undefined, r.reviewer), receipt)
          for (const who of [r.launcher, prior.r.reviewer, planToken])
            await call('receipts' + key, undefined, who, [403])
        }
      }
      f.reviews.records.delete(r.result.result_ref)
      await call('receipts/' + accepted.receipt_id, undefined, token, [503])
      assert.equal((await state()).reviews![kind].usable, false)
      f.reviews.records.set(r.result.result_ref, proof)
      assert.deepEqual(await post(r.result, r.reviewer, 200), { ...accepted, duplicate: true })
    })
  }

  await t.test('Parallel starts, permits, cancellation and competing terminal operations have one winner', async () => {
    const { begin, call, state } = await setup(13)
    const again = <T extends object>(body: T) => ({ ...body, command_id: uuid() })
    async function race(left: Promise<Receipt>, right: Promise<Receipt>) {
      const results = await Promise.all([left, right])
      assert.equal(results.filter(r => r.outcome === 'accepted').length, 1)
      return results[0].outcome === 'accepted'
    }
    const pos = await state()
    const runs = [round(f, pos), round(f, pos)]
    const start = (run: ReturnType<typeof round>) => call('reviews/start', run.start, undefined, [201, 409])
    const winner = await race(start(runs[0]), start(runs[1]))
    const id = (await state()).reviews!.code.review_id!
    const r = runs[winner ? 0 : 1].bind(id)
    const path = 'reviews/' + id + '/'
    assert.ok((await state()).allowed.includes('review_interrupt'))
    const claim = f.claims.get(f.token(13))!
    claim.generation++
    assert.ok((await state()).blocked.includes('review_interrupt'))
    claim.generation--
    const launched = await race(call(path + 'launch', r.launch, r.launcher, [201, 409]),
      call(path + 'interrupt', { ...current, mode: 'cancel' }, undefined, [201, 409]))
    if (launched) await call(path + 'interrupt', r.ended, r.launcher)
    const next = await begin()
    const permit = (b: object) => call(next.path + 'launch', b, next.r.launcher, [201, 409])
    await race(permit(next.r.launch), permit(again(next.r.launch)))
    await call(next.path + 'interrupt', { ...current, mode: 'cancel' }, undefined, [409])
    await race(call(next.path + 'result', next.r.result, next.r.reviewer, [201, 403]),
      call(next.path + 'interrupt', next.r.ended, next.r.launcher, [201, 409]))
    const cancelled = await begin()
    await call(cancelled.path + 'interrupt', { ...current, mode: 'cancel' })
    await call(cancelled.path + 'launch', cancelled.r.launch, cancelled.r.launcher, [409])
    const completed = await begin()
    await completed.launch()
    await completed.finish()
    await call(completed.path + 'interrupt', completed.r.ended, completed.r.launcher, [409])
    assert.equal((await state()).reviews!.code.usable, true)
  })

  await t.test('Post identity, cleanup, late confirmation and interrupted replacement never select older approvals', async () => {
    const { call, state, begin, plan, approval } = await setup(14)
    const sample = await begin()
    await sample.launch()
    await sample.finish()
    const samplePost = f.reviews.posts.get(sample.id)!
    for (const reason of ['unattempted', 'unknown', 'ambiguous', 'unavailable', 'removed', 'changed'] as const) {
      f.reviews.posts.set(sample.id, { state: reason })
      const s = await state()
      assert.equal(s.reviews!.code.reason, 'post_' + reason)
      await call('reviews/start', round(f, s, 'consistency').start, undefined, [reason === 'unavailable' ? 503 : 409])
    }
    assert.ok(samplePost.state === 'matched')
    for (const change of [{ publisher: 'other' }, { post_id: 'new' }, { version: 'v2' }, { pr: 15 }]) {
      f.reviews.posts.set(sample.id, { ...samplePost, observed: { ...samplePost.observed, ...change } })
      assert.equal((await state()).reviews!.code.reason, 'post_mismatch')
    }
    const first = await begin()
    await first.launch()
    const receipt = await first.finish()
    const post = f.reviews.posts.get(first.id)!
    const c = await begin('consistency')
    await c.launch()
    await c.finish()
    f.reviews.posts.set(first.id, { state: 'unknown' })
    assert.equal((await state()).reviews!.consistency.usable, false)
    f.reviews.posts.set(first.id, post)
    assert.equal((await state()).reviews!.consistency.usable, true)
    first.run.verify(receipt.receipt_id)
    assert.equal((await state()).reviews!.consistency.usable, false)
    f.reviews.posts.set(first.id, post)
    assert.equal((await state()).reviews!.consistency.usable, false)
    const reuse = round(f, await state())
    reuse.assignment.reviewer.session = first.run.assignment.reviewer.session
    await call('reviews/start', reuse.start, undefined, [422])
    const next = await begin()
    await next.launch()
    await call(next.path + 'interrupt', next.r.ended, next.r.launcher)
    assert.equal((await state()).reviews!.code.state, 'interrupted')
    assert.equal((await state()).reviews!.consistency.usable, false)
    const earlier = await begin()
    await earlier.launch()
    await earlier.finish()
    f.reviews.posts.set(earlier.id, { state: 'unknown' })
    const fresh = await begin()
    await fresh.launch()
    await fresh.finish()
    assert.partialDeepStrictEqual((await state()).reviews!.code, { usable: true,
      blockers: [{ code: 'post_unknown', source: earlier.id, until: 'verify_post' }] })
    assert.equal((await state()).plan?.expected_plan, approval.receipt_id)
    await call('plans', assignment(f, 14, plan, approval.receipt_id))
    assert.equal((await state()).reviews!.code.usable, false)
  })

  await t.test('Late post confirmation cannot erase a newer unresolved check', async () => {
    const { begin, call, state } = await setup(19)
    const first = await begin()
    await first.launch()
    first.proof.verdict = 'changes_requested'
    first.proof.findings = [{ finding_id: 'F1', reason: 'scope' }]
    await first.finish()
    const prior = await begin()
    await prior.launch()
    await prior.finish()
    const resolution = f.reviews.posts.get(prior.id)!
    f.reviews.posts.set(prior.id, { state: 'unknown' })
    const latest = await begin()
    await latest.launch()
    latest.proof.verdict = 'changes_requested'
    latest.proof.checks[0].resolved = false
    await latest.finish()
    f.reviews.posts.set(prior.id, resolution)
    const s = await state()
    assert.deepEqual(s.reviews!.code.findings, [{ origin_id: first.id, finding_id: 'F1' }])
    const omitted = round(f, s)
    omitted.assignment.responses = []
    await call('reviews/start', omitted.start, undefined, [422])
  })

  await t.test('A finding survives missing split replies, interruption and loss of a resolution', async () => {
    const { begin, call, state } = await setup(15)
    const initial = await begin()
    await initial.launch()
    initial.proof.verdict = 'changes_requested'
    initial.proof.findings = [{ finding_id: 'F1', reason: 'version' }]
    await initial.finish()
    // First observation after migration can itself be a confirmed removal.
    const originalPost = f.reviews.posts.get(initial.id)!
    f.originalPosts.delete(initial.id)
    f.reviews.posts.set(initial.id, { state: 'removed' })
    const pos = await state()
    f.reviews.posts.set(initial.id, originalPost)
    assert.equal((await state()).reviews!.code.reason, 'post_changed')
    const expected = [{ origin_id: initial.id, finding_id: 'F1' }]
    assert.deepEqual(pos.reviews!.code.findings, expected)
    const incomplete = round(f, pos)
    incomplete.assignment.responses = []
    await call('reviews/start', incomplete.start, undefined, [422])
    const waiver = round(f, pos)
    const transfer = waiver.assignment.responses[0]
    transfer.action = 'deferred'
    transfer.decision = { ...expected[0], repo_id: repo, pr: 15, target_epoch: 1, source: uuid(),
      version: 'v1', conclusion: 'defer' }
    f.reviews.replies.set(transfer.ref, structuredClone(transfer))
    await call('reviews/start', waiver.start, undefined, [422])
    f.reviews.decisions.set(transfer.decision.source, transfer.decision)
    const ok = await call('reviews/start', { ...waiver.start, command_id: uuid() })
    await call('reviews/' + ok.receipt_id + '/interrupt', { ...current, mode: 'cancel' })
    const fixed = await begin()
    const reply = fixed.run.assignment.responses[0]
    const recorded = f.reviews.replies.get(reply.ref)!
    const part = recorded.parts.pop()!
    await call(fixed.path + 'launch', fixed.r.launch, fixed.r.launcher, [503])
    recorded.parts.push(part)
    await fixed.launch()
    await fixed.finish()
    const response = f.reviews.posts.get(fixed.id)!
    const usable = (await state()).reviews!.code
    assert.equal(usable.usable, true)
    assert.deepEqual(usable.findings, [])
    f.reviews.posts.set(fixed.id, { state: 'unknown' })
    assert.deepEqual((await state()).reviews!.code.findings, expected)
    f.reviews.posts.set(fixed.id, response)
    async function retry(path: string, body: { command_id: string }, who?: string) {
      recorded.parts.pop()
      assert.equal((await state()).reviews!.code.reason, 'reply_missing')
      await call(path, body, who, [503])
      await call('receipts?command_id=' + body.command_id, undefined, who, [404])
      recorded.parts.push(part)
      return call(path, body, who)
    }
    for (const intervening of [false, true]) {
      if (intervening) {
        const newer = await begin()
        await newer.launch()
        await newer.finish()
      }
      const c = round(f, await state(), 'consistency')
      const id = (await retry('reviews/start', c.start)).receipt_id
      const run = c.bind(id)
      await retry('reviews/' + id + '/launch', run.launch, run.launcher)
      c.verify((await retry('reviews/' + id + '/result', run.result, run.reviewer)).receipt_id)
      assert.equal((await state()).reviews!.consistency.usable, true)
      f.reviews.posts.set(fixed.id, { state: 'unavailable' })
      const held = (await state()).reviews!
      for (const review of [held.code, held.consistency])
        assert.deepEqual(review.blockers, [{ code: 'post_unavailable', source: fixed.id, until: 'restore_evidence' }])
      f.reviews.posts.set(fixed.id, response)
    }

    const active = await begin()
    await retry(active.path + 'launch', active.r.launch, active.r.launcher)
    f.reviews.posts.set(fixed.id, { state: 'removed' })
    assert.deepEqual((await state()).reviews!.code.findings, expected)
    assert.partialDeepStrictEqual((await state()).reviews!.code,
      { state: 'held', reason: 'review_conflict', next: 'review_interrupt' })
    await call(active.path + 'result', active.r.result, active.r.reviewer, [409])
    await call(active.path + 'interrupt', active.r.ended, active.r.launcher)
    assert.equal((await begin()).run.assignment.responses.length, 1)
  })

  await t.test('After a push, require termination of the exact execution, even before target sync', async () => {
    const { begin, state, call } = await setup(16)
    const { path, launch, r } = await begin()
    await launch()
    const head = f.state.snapshot.head.sha
    f.state.snapshot.head.sha = 'd'.repeat(40)
    try {
      await call(path + 'result', r.result, r.reviewer, [409])
      const end = f.reviews.records.get(r.ended.termination_ref) as Proof<'ended'>
      for (const change of [{ reason: 'timeout' }, { boot_id: 'unknown' }, { execution_id: 'other' }]) {
        const ref = uuid()
        f.reviews.records.set(ref, Object.assign(structuredClone(end), change))
        await call(path + 'interrupt', { ...r.ended, command_id: uuid(), termination_ref: ref }, r.launcher, [422])
      }
      end.reason = 'boot_ended'
      await call(path + 'interrupt', r.ended, r.launcher)
      assert.equal((await state()).reviews!.code.state, 'interrupted')
    } finally { f.state.snapshot.head.sha = head }
  })

  await t.test('Lost COMMIT acknowledgement on the permit recovers by lookup, never another 201', async t => {
    const { begin, state } = await setup(17)
    const { id, r } = await begin()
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
    const recovered = await service(isolated, f.resolve)({ op: 'review_launch', repo_id: repo, pr: 17,
      id, token: r.launcher, body: r.launch })
    assert.equal(recovered.status, 200)
    assert.equal((recovered.data as Receipt).duplicate, true)
    assert.equal((await state()).reviews!.code.launch_receipt, (recovered.data as Receipt).receipt_id)
  })

  await t.test('Privilege loss during the PR wait or terminal insert leaves no acceptance or rejection', async t => {
    const { begin, call, state } = await setup(18)
    const { path, launch, r } = await begin()
    await launch()
    const who = f.launchers.get(r.reviewer)!
    const blocker = await admin.connect()
    try {
      for (const lock of ['SELECT FROM pulls WHERE pr=18 FOR UPDATE', 'LOCK TABLE review_terminals IN SHARE MODE']) {
        for (const change of ['restore', 'credential']) {
          await blocker.query('BEGIN')
          await blocker.query(lock)
          const pending = call(path + 'result', r.result, r.reviewer, [change === 'restore' ? 409 : 401])
          await t.waitFor(async () => {
            assert.ok((await blocker.query('SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))')).rowCount)
          })
          if (change === 'restore') await blocker.query("UPDATE deployment SET restore_id='new'")
          else f.launchers.delete(r.reviewer)
          await blocker.query('COMMIT')
          await pending
          await admin.query("UPDATE deployment SET restore_id='initial'")
          f.launchers.set(r.reviewer, who)
          await call('receipts?command_id=' + r.result.command_id, undefined, token, [404])
        }
      }
    } finally { await blocker.query('ROLLBACK'); blocker.release() }
    assert.equal((await state()).reviews!.code.state, 'running')
    await call(path + 'result', r.result, r.reviewer)
  })
})
