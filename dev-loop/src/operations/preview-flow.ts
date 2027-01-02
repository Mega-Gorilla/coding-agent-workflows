import { Type, type Static } from 'typebox'
import { Uuid } from '../contracts/browse.js'
import { strict } from '../contracts/index.js'
import { PlanContext, readyForReview, type PlanReview, type PlanDraft } from '../contracts/preview-plan.js'
import { digest, Fault } from './common.js'

const exercise = { repository: 1382771811, pr: 149, caseId: 'order-limit-100' } as const
const nullableId = Type.Union([Uuid, Type.Null()])
export const PlanStep = strict({
  repository: Type.Literal(exercise.repository), pr: Type.Literal(exercise.pr), caseId: Type.Literal(exercise.caseId),
  previousRunId: nullableId, reviewRunId: nullableId, context: PlanContext,
})
export type PlanStep = Static<typeof PlanStep>
export type Next = {
  step: PlanStep, revision: string, requestId: string, draft?: PlanDraft, review?: PlanReview,
  retry?: RetryInput,
}
type RetryInput = { inputDigest: string, settingsDigest: string, model: string }
export function sameInput(expected: RetryInput | undefined, current: RetryInput) {
  return !expected || (expected.inputDigest === current.inputDigest && expected.settingsDigest === current.settingsDigest &&
    expected.model === current.model)
}

export function canRevise(review: PlanReview) {
  return review.verdict === 'changes_requested' && !review.unchecked.length && review.checks.every(c => c.resolved)
}

type Prior = {
  step: PlanStep, threadId: string, result: PlanDraft | PlanReview,
}

export function slot(restoreId: string, launcher: string, previousRunId: string | null) {
  return 'a2a:' + digest({ restoreId, launcher, caseId: exercise.caseId, previousRunId })
}

export function version(revision: string, draft: PlanDraft) {
  return digest({ ...exercise, revision, draft })
}

// Physical predecessor and semantic inputs differ only across proven non-sends.
// Each accepted revision carries the review which enumerated its obligations.
export async function transition(previousRunId: string | null, revision: string, prior: Prior | undefined,
                                 readReview: (id: string) => Promise<Prior>) {
  const step: PlanStep = { ...exercise, previousRunId, reviewRunId: null,
    context: { kind: 'draft', planRunId: null, planDigest: null, priorThread: null, open: [] } }
  let draft: PlanDraft | undefined, review: PlanReview | undefined
  if (prior) {
    if (prior.result.kind === 'draft') {
      draft = prior.result
      if (!readyForReview(draft)) throw new Fault(409, 'conflict')
      step.context = { kind: 'review', planRunId: draft.runId, planDigest: version(revision, draft),
        priorThread: prior.threadId, open: prior.step.context.open }
      step.reviewRunId = prior.step.reviewRunId
      if (step.reviewRunId) {
        const origin = await readReview(step.reviewRunId)
        if (origin.result.kind !== 'review' || !canRevise(origin.result))
          throw new Fault(409, 'conflict')
        review = origin.result
      }
    } else {
      review = prior.result
      if (!canRevise(review)) throw new Fault(409, 'conflict')
      step.reviewRunId = review.runId
      step.context.priorThread = prior.threadId
      const request = review.runId
      step.context.open = review.findings.map(({ id }) => ({ request, id }))
    }
  }
  return { step, draft, review }
}
