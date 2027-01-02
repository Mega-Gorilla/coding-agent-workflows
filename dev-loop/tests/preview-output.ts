import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canRevise } from '../src/operations/preview-flow.js'
import { previewFiles, validPreviewResult, type PreviewTarget } from '../src/contracts/preview.js'
import { planSources, readyForReview, validPlanResult,
  type PlanContext, type PlanDraft, type PlanReview } from '../src/contracts/preview-plan.js'

function common({ runId, inputDigest }: PreviewTarget) {
  return { runId, inputDigest, sources: [...planSources], questions: [], unchecked: [],
    locations: [{ path: previewFiles[0].path, line: 19 }, { path: previewFiles[1].path, line: 4 }] }
}

export function sampleDraft(target: PreviewTarget): PlanDraft {
  return { ...common(target), kind: 'draft', condition: '100商品を受け付け、割引を一度だけ引く',
    current: '101商品の拒否は確認済み', evidence: '100を超えた場合に例外', counterexample: '100商品で例外なら失敗',
    external: { required: false, reason: '合成注文の仕様と現物で判断できる' },
    proposal: '1円を100個、割引1円のとき99 円と表示する試験を加える', excluded: '本体の変更',
    impact: '境界値の退行を検出', verify: '既存の101商品の拒否と追加した100商品の受理をともに確認',
    depth: 'brief', reason: '合成試験1件の追加に限る', responses: [] }
}

export function sampleReview(target: PreviewTarget, planRunId: string, planDigest: string): PlanReview {
  return { ...common(target), kind: 'review', planRunId, planDigest, verdict: 'approved',
    reason: '上限値と割引回数を確認できる', checked: ['仕様、件数判定、既存試験、追加する試験の期待値'],
    suggestions: [], findings: [], checks: [] }
}

const planRunId = '00000000-0000-4000-8000-000000000001', planDigest = 'a'.repeat(64)
const target = { runId: '00000000-0000-4000-8000-000000000002', inputDigest: 'b'.repeat(64), files: previewFiles }
const draft: PlanContext = { kind: 'draft', planRunId: null, planDigest: null, priorThread: null, open: [] }
const review: PlanContext = { kind: 'review', planRunId, planDigest, priorThread: 'author', open: [] }
const plan = sampleDraft(target), approved = sampleReview(target, planRunId, planDigest)
const question = { id: 'q1', question: '上限を変更するか', options: ['100のまま', '再検討'] }
export const draftHolds = [
  { external: { required: true, reason: '外部仕様の調査が必要' } }, { unchecked: ['上限'] }, { questions: [question] },
]

test('T4: match the role, exact trial files, sources, and short summaries before retaining output', () => {
  const [loc, other] = plan.locations
  for (const [value, ctx] of [[plan, draft], [approved, review]] as const) {
    assert.ok(validPlanResult(value, target, ctx))
    assert.equal(validPreviewResult(value, target), false)
    assert.equal(validPlanResult(value, target, ctx === draft ? review : draft), false)
    for (const change of [
      { extra: 'private' }, { runId: planRunId }, { inputDigest: planDigest }, { unchecked: undefined },
      { sources: ['spec','code','tests'] }, { sources: ['spec','code','tests','other'] },
      { sources: ['spec','code','tests','tests'] }, { locations: [loc, loc] }, { locations: [loc, other, loc] },
      { locations: [{ ...loc, path: 'other.ts' }, other] }, { locations: [{ ...loc, line: 21 }, other] },
      { locations: [loc, { ...other, line: 0 }] }, { reason: ' ' }, { reason: 'stderr: private' },
      { unchecked: Array(20).fill('あ'.repeat(512)), reason: 'あ'.repeat(512) },
    ]) assert.equal(validPlanResult({ ...value, ...change }, target, ctx), false)
  }
  assert.equal(validPlanResult({ ...plan, external: { required: true, reason: 'Bearer private' } }, target, draft), false)
  assert.equal(validPlanResult({ ...approved, suggestions: ['line\nline'] }, target, review), false)
})

test('T5: retained holds block the next stage, suggestions alone do not block approval', () => {
  assert.ok(readyForReview(plan))
  for (const change of draftHolds) {
    const held = { ...plan, ...change }
    assert.ok(validPlanResult(held, target, draft))
    assert.equal(readyForReview(held), false)
  }
  const finding = { id: 'f1', condition: '上限', example: '100個', verify: '割引後の額を確認' }
  assert.ok(validPlanResult({ ...approved, suggestions: ['試験名の変更'] }, target, review))
  const rejected = { ...approved, verdict: 'changes_requested' as const, findings: [finding] }
  assert.ok(validPlanResult(rejected, target, review))
  assert.equal(canRevise(rejected), true)
  assert.equal(canRevise({ ...rejected, unchecked: ['割引の条件'] }), false)
  const held = { ...approved, verdict: 'needs_user', questions: [question] }
  assert.ok(validPlanResult(held, target, review))
  for (const change of [
    { planRunId: target.runId }, { planDigest: target.inputDigest }, { unchecked: ['未確認'] },
    { questions: [question] }, { findings: [finding] }, { verdict: 'changes_requested' }, { verdict: 'needs_user' },
    { ...held, questions: [{ ...question, options: ['同じ', '同じ'] }] },
    { ...held, findings: [{ ...finding, id: question.id }] }, { ...held, findings: [{ ...finding, verify: ' ' }] },
  ]) assert.equal(validPlanResult({ ...approved, ...change }, target, review), false)
})

test('T5: match every response and resolution by both earlier review and issue ID', () => {
  const open = ['3', '4'].map(suffix => ({ request: planRunId.slice(0, -1) + suffix, id: 'f1' }))
  const revision = { ...draft, open, priorThread: 'reviewer' }, retry = { ...review, open }
  const responses = open.map(key => ({ ...key, response: '期待値を追加' }))
  const checks = open.map(key => ({ ...key, resolved: true, evidence: '割引後の値を照合済み' }))
  assert.ok(validPlanResult({ ...plan, responses }, target, revision))
  assert.ok(validPlanResult({ ...approved, checks }, target, retry))
  for (const count of [0, 1]) {
    assert.equal(validPlanResult({ ...plan, responses: responses.slice(0, count) }, target, revision), false)
    assert.equal(validPlanResult({ ...approved, checks: checks.slice(0, count) }, target, retry), false)
  }
  for (const keys of [[open[0]], [open[0], open[0]], [open[0], { ...open[1], id: 'older' }]]) {
    assert.equal(validPlanResult({ ...plan, responses }, target, { ...revision, open: keys }), false)
    assert.equal(validPlanResult({ ...approved, checks }, target, { ...retry, open: keys }), false)
  }
  checks[0].resolved = false
  assert.equal(validPlanResult({ ...approved, checks }, target, retry), false)
  assert.ok(validPlanResult({ ...approved, checks, verdict: 'changes_requested' }, target, retry))
})
