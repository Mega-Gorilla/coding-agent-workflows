import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { Uuid } from './browse.js'
import { Id, PositiveInt, strict } from './index.js'
import { matchesPreview, previewDigest, previewFiles, previewNote as note, summary, type PreviewTarget } from './preview.js'

export const planSources = ['spec', 'code', 'tests', 'history'] as const
const maxIssues = 100
const key = { request: Uuid, id: Id }
export const PlanContext = strict({
  kind: Type.Enum(['draft', 'review'] as const),
  planRunId: Type.Union([Uuid, Type.Null()]), planDigest: Type.Union([previewDigest, Type.Null()]),
  priorThread: Type.Union([Id, Type.Null()]), open: Type.Array(strict(key), { maxItems: maxIssues }),
})
export type PlanContext = Static<typeof PlanContext>

const notes = Type.Array(note, { maxItems: 20 })
const common = {
  runId: Uuid, inputDigest: previewDigest,
  sources: Type.Array(Type.Enum(planSources, { type: 'string' }), {
    minItems: planSources.length, maxItems: planSources.length,
  }),
  locations: Type.Array(strict({
    path: Type.Enum(previewFiles.map(f => f.path), { type: 'string' }), line: PositiveInt,
  }), { minItems: 2, maxItems: 20 }),
  unchecked: notes, reason: note,
  questions: Type.Array(strict({
    id: Id, question: note, options: Type.Array(note, { minItems: 2, maxItems: 5 }),
  }), { maxItems: maxIssues }),
}

export const PlanDraft = strict({
  kind: Type.Literal('draft'), ...common,
  condition: note, current: note, evidence: note, counterexample: note,
  external: strict({ required: Type.Boolean(), reason: note }),
  proposal: note, excluded: note, impact: note, verify: note,
  depth: Type.Enum(['brief', 'standard', 'detailed'] as const, { type: 'string' }),
  responses: Type.Array(strict({ ...key, response: note }), { maxItems: maxIssues }),
})
export type PlanDraft = Static<typeof PlanDraft>

export const PlanReview = strict({
  kind: Type.Literal('review'), ...common, planRunId: Uuid, planDigest: previewDigest,
  verdict: Type.Enum(['approved', 'changes_requested', 'needs_user'] as const, { type: 'string' }),
  checked: Type.Array(note, { minItems: 1, maxItems: 20 }), suggestions: notes,
  findings: Type.Array(strict({ id: Id, condition: note, example: note, verify: note }), { maxItems: maxIssues }),
  checks: Type.Array(strict({ ...key, resolved: Type.Boolean(), evidence: note }), { maxItems: maxIssues }),
})
export type PlanReview = Static<typeof PlanReview>

type Issue = PlanContext['open'][number]
const issueKey = (issue: Issue) => issue.request + '/' + issue.id

export function validPlanContext(ctx: PlanContext, runId: string) {
  const { kind, planRunId, planDigest, priorThread, open } = ctx
  return Value.Check(PlanContext, { kind, planRunId, planDigest, priorThread, open }) &&
    (kind === 'draft' ? planRunId === null && planDigest === null :
      planRunId !== null && planRunId !== runId && planDigest !== null && priorThread !== null) &&
    new Set(open.map(issueKey)).size === open.length &&
    open.every(i => i.request !== runId && i.request !== planRunId && summary(i.id))
}

// The shape and size have already been checked. Include all nested free text,
// even in optional suggestions, choices and responses to earlier findings.
function summaries(value: unknown): boolean {
  if (typeof value === 'string') return summary(value)
  return !value || typeof value !== 'object' || Object.values(value).every(summaries)
}

function covers(open: Issue[], items: Issue[]) {
  const pending = new Set(open.map(issueKey))
  return items.every(item => pending.delete(issueKey(item))) && !pending.size
}

export function readyForReview(draft: PlanDraft): boolean {
  return !draft.external.required && !draft.questions.length && !draft.unchecked.length
}

export function validPlanResult(value: unknown, target: PreviewTarget, ctx: PlanContext): value is PlanDraft | PlanReview {
  if (!validPlanContext(ctx, target.runId) || !Value.Check(ctx.kind === 'draft' ? PlanDraft : PlanReview, value) ||
      !matchesPreview(value, target) || !summaries(value) || new Set(value.sources).size !== planSources.length ||
      !target.files.every(file => value.locations.some(loc => loc.path === file.path)) ||
      !value.locations.every(loc => target.files.some(file => loc.path === file.path && loc.line <= file.maxLine)) ||
      new Set(value.locations.map(loc => loc.path + ':' + loc.line)).size !== value.locations.length ||
      value.questions.some(q => new Set(q.options.map(o => o.trim())).size !== q.options.length)) return false

  if (value.kind === 'draft') return covers(ctx.open, value.responses) &&
    new Set(value.questions.map(q => q.id)).size === value.questions.length

  // As in operations/plans.checkResult, success of a turn says nothing about
  // its verdict. This trial also requires no mandatory gaps for approval.
  const issues = [...value.findings, ...value.questions]
  const unresolved = value.checks.filter(c => !c.resolved).length
  return value.planRunId === ctx.planRunId && value.planDigest === ctx.planDigest &&
    covers(ctx.open, value.checks) && issues.length + unresolved <= maxIssues &&
    new Set(issues.map(i => i.id)).size === issues.length &&
    (value.verdict !== 'approved' || !(issues.length || unresolved || value.unchecked.length)) &&
    (value.verdict === 'needs_user') === Boolean(value.questions.length) &&
    (value.verdict !== 'changes_requested' || !!value.findings.length || !!unresolved)
}
