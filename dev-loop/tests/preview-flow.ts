import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { listenPreview } from '../src/api/preview.js'
import { planDisplay } from '../src/cli/preview-plan.js'
import { revision } from '../src/cli/preview-target.js'
import { snapshot } from './preview-target.js'
import { previewFiles, type PreviewTarget } from '../src/contracts/preview.js'
import type { PlanDraft, PlanReview } from '../src/contracts/preview-plan.js'
import { digest } from '../src/operations/common.js'
import type { Next, PlanStep } from '../src/operations/preview-flow.js'
import { allRows, type Cluster } from './postgres.js'
import { approval, loseResponse } from './preview-db.js'
import { sampleDraft, sampleReview } from './preview-output.js'

type Api = Awaited<ReturnType<typeof listenPreview>>
const conflict = { status: 409 }
const review = ({ step: { context } }: Next, target: PreviewTarget) =>
  sampleReview(target, context.planRunId!, context.planDigest!)

// One synthetic target, independent launchers for each possible ending.
export async function previewFlow(pg: Cluster, t: TestContext) {
  const baseline = await pg.withAdmin(allRows)
  const meta = snapshot()
  const base = { ...approval(), revision: revision(meta, '') }, listeners: Api[] = []
  let input = base, readable = true
  function allow(plan: PlanStep, { questionId, sourceId, permitId } = approval()) {
    input = { ...base, questionId, sourceId, permitId, plan, inputDigest: digest(plan.context) }
  }
  async function open(launcher: string, legacy = false) {
    const { plan, ...samePermit } = input
    const api = await listenPreview(pg.preview, {
      launcher, restoreId: 'initial', current: async () => legacy ? samePermit : input,
      bodyDigest: runId => digest({ runId, input }),
      planRevision: legacy ? undefined : async () => {
        if (!readable) throw new Error('access revoked')
        return revision(meta, '')
      },
    })
    listeners.push(api)
    return api
  }
  async function complete<T extends PlanDraft | PlanReview>(api: Api, next: Next, respond: (t: PreviewTarget) => T) {
    allow(next.step)
    const { runId, status } = await api.start(next.requestId)
    assert.equal(status, 201)
    await api.beforeTurn(runId)
    const result = respond({ runId, inputDigest: input.inputDigest, files: previewFiles })
    await api.finish(runId, { state: 'completed', threadId: randomUUID(), turnId: randomUUID(),
      elapsedMs: 123, totalTokens: 42, result })
    const view = await api.show(runId)
    assert.equal(view.historical, false)
    assert.equal(view.elapsedMs, 123)
    assert.equal(view.totalTokens, 42)
    assert.deepEqual(view.result, result)
    return result
  }
  const restore = (id: string) => pg.withAdmin(db =>
    db.query('UPDATE deployment SET restore_id=$1 WHERE singleton', [id]))
  try {
    const direct = await open('direct')
    const first = await direct.next(null)
    const plan = await complete(direct, first, sampleDraft)
    await assert.rejects(direct.next(null), conflict)
    const same = await direct.next(null, first.requestId)
    assert.equal((await direct.start(same.requestId)).status, 200)
    await assert.rejects(direct.beforeTurn(plan.runId), conflict)
    const legacy = await open('direct', true)
    const check = await direct.next(plan.runId)
    await assert.rejects(direct.start(check.requestId), conflict)
    allow(check.step)
    await assert.rejects(legacy.show(plan.runId), { status: 404 })
    await assert.rejects(legacy.lookup(first.requestId), { status: 404 })
    await assert.rejects(legacy.start(first.requestId), conflict)
    await assert.rejects(legacy.start('same-answer'), conflict)
    await legacy.stop()
    readable = false
    await assert.rejects(direct.show(plan.runId), { status: 403 })
    readable = true
    assert.deepEqual((await direct.lookup(first.requestId)).result, plan)
    await restore('restored')
    try {
      await assert.rejects(direct.show(plan.runId), conflict)
      await assert.rejects(direct.start(check.requestId), conflict)
    } finally { await restore('initial') }
    const approved = await complete(direct, check, t => ({ ...review(check, t), suggestions: ['試験名の変更'] }))
    assert.equal(approved.verdict, 'approved')
    const shown = planDisplay(await direct.show(approved.runId))
    assert.deepEqual(shown.draftUsage, { elapsedMs: 123, totalTokens: 42, separateThread: true })
    const issue98 = meta.data.repository.issue98
    const version = issue98.version
    issue98.version = digest({ update: 1 })
    await assert.rejects(direct.show(approved.runId), { status: 403 })
    issue98.version = version
    await assert.rejects(direct.next(approved.runId), conflict)
    // Change the restore generation while the lookup is waiting on this exact row.
    await pg.withAdmin(async db => {
      await db.query('BEGIN')
      try {
        await db.query('SELECT FROM preview_runs WHERE run_id=$1 FOR UPDATE', [approved.runId])
        const waiting = assert.rejects(direct.show(approved.runId), conflict)
        await t.waitFor(async () => {
          assert.ok((await db.query('SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))')).rowCount)
        })
        await db.query("UPDATE deployment SET restore_id='new'")
        await db.query('COMMIT')
        await waiting
      } finally {
        await db.query('ROLLBACK')
        await db.query("UPDATE deployment SET restore_id='initial'")
      }
    })
    await pg.withAdmin(db => db.query('UPDATE preview_runs SET invalidated=true WHERE run_id=$1', [plan.runId]))
    await assert.rejects(direct.show(approved.runId), conflict)
    await direct.stop()

    const author = await open('revision'), peer = await open('revision')
    const original = await complete(author, await author.next(null), t =>
      ({ ...sampleDraft(t), proposal: '1円を99個、割引1円で98 円と表示する試験を加える' }))
    const r1 = await author.next(original.runId)
    allow(r1.step)
    const old = input
    const [a, b] = await Promise.all([author.start(r1.requestId), peer.start(r1.requestId)])
    assert.deepEqual([a.status, b.status].sort(), [200, 201])
    assert.equal(a.runId, b.runId)
    const [owner, other] = a.status === 201 ? [author, peer] : [peer, author]
    await assert.rejects(other.beforeTurn(a.runId), conflict)
    await owner.finish(a.runId, { state: 'stopped', reason: 'not_sent' })
    await Promise.all([author.stop(), peer.stop()])
    const api = await open('revision')
    assert.equal((await api.lookup(r1.requestId)).reason, 'not_sent')
    await assert.rejects(api.next(original.runId), conflict)
    allow(r1.step)
    await assert.rejects(api.start(r1.requestId), conflict)

    // A stopped review advances the chain, but must keep the exact draft.
    const r2 = await api.next(a.runId)
    assert.equal(r2.step.previousRunId, a.runId)
    assert.deepEqual(r2.step.context, r1.step.context)
    assert.deepEqual(r2.draft, original)
    allow(r2.step, old)
    await assert.rejects(api.start(r2.requestId), conflict)
    for (const key of ['inputDigest', 'settingsDigest'] as const) {
      allow(r2.step)
      input = { ...input, [key]: digest({ changed: key }) }
      await assert.rejects(api.start(r2.requestId), conflict)
    }
    for (const context of [first.step.context, { ...r2.step.context, planDigest: digest({}) }]) {
      allow({ ...r2.step, context })
      await assert.rejects(api.start(r2.requestId), conflict)
    }
    const finding = { id: 'limit', condition: '100個での受理', example: '99個では上限未満', verify: '100個で確認' }
    const rejected = await complete(api, r2, t => ({ ...review(r2, t),
      verdict: 'changes_requested' as const, reason: '上限ちょうどの入力がない', findings: [finding] }))
    const issue = { request: rejected.runId, id: finding.id }
    const invalidate = (flag: boolean) => pg.withAdmin(db =>
      db.query('UPDATE preview_runs SET invalidated=$2 WHERE run_id=$1', [original.runId, flag]))
    await invalidate(true)
    await assert.rejects(api.next(rejected.runId), conflict)
    await invalidate(false)
    const revise = await api.next(rejected.runId)
    assert.deepEqual(revise.review, rejected)
    assert.deepEqual(revise.step.context.open, [issue])
    const revised = await complete(api, revise, t => ({ ...sampleDraft(t),
      responses: [{ ...issue, response: '入力を100個に変更' }] }))
    const recheck = await api.next(revised.runId)
    assert.deepEqual(recheck.draft, revised)
    assert.deepEqual(recheck.review, rejected)
    assert.deepEqual(recheck.step.context.open, [issue])
    assert.equal(recheck.step.context.planRunId, revised.runId)
    assert.notEqual(recheck.step.context.planDigest, r2.step.context.planDigest)
    allow({ ...recheck.step, context: r2.step.context })
    await assert.rejects(api.start(recheck.requestId), conflict)
    const final = await complete(api, recheck, t => ({ ...review(recheck, t),
      checks: [{ ...issue, resolved: true, evidence: '100個の期待値を確認' }] }))
    assert.equal(final.verdict, 'approved')
    assert.equal((await api.show(rejected.runId)).historical, true)
    await assert.rejects(api.next(final.runId), conflict)
    await api.stop()

    // A lost receipt leaves the sole slot open. Reading it after restart cannot arm a turn.
    const lost = await open('lost')
    const pending = await lost.next(null)
    allow(pending.step)
    await loseResponse(201, () => lost.start(pending.requestId))
    await lost.stop()
    const before = await pg.withAdmin(allRows)
    const restarted = await open('lost')
    const held = await restarted.lookup(pending.requestId)
    assert.equal(held.state, 'pending')
    assert.equal(held.reason, 'completion_unconfirmed')
    assert.equal(held.request, undefined)
    await assert.rejects(restarted.beforeTurn(held.runId), conflict)
    await assert.rejects(restarted.next(held.runId), conflict)
    issue98.version = digest({ update: 2 })
    const limited = await restarted.lookup(pending.requestId)
    assert.deepEqual(limited, { runId: held.runId, requestId: pending.requestId, state: 'pending',
      reason: 'completion_unconfirmed', historical: true })
    assert.deepEqual(await restarted.show(held.runId), limited)
    assert.match(planDisplay(limited).next, /再送しない/)
    await assert.rejects(restarted.next(null), { status: 403 })
    meta.data.repository.viewerPermission = 'READ'
    await assert.rejects(restarted.lookup(pending.requestId), { status: 403 })
    meta.data.repository.viewerPermission = 'WRITE'
    await restore('restored')
    try { await assert.rejects(restarted.show(held.runId), conflict) }
    finally { await restore('initial') }
    assert.deepEqual(await pg.withAdmin(allRows), before)
    delete baseline.preview_runs
    delete before.preview_runs
    assert.deepEqual(before, baseline)
  } finally { await Promise.all(listeners.map(api => api.stop())) }
}
