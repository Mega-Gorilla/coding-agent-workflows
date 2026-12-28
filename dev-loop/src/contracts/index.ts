import { Type, type Static, type TProperties } from 'typebox'

export function strict<T extends TProperties>(fields: T) {
  return Type.Object(fields, { additionalProperties: false })
}

export const RepoId = Type.String({ pattern: '^[1-9][0-9]{0,31}$' })
export const PrParam = Type.String({ pattern: '^[1-9][0-9]{0,9}$' })
export const PositiveInt = Type.Integer({ minimum: 1, maximum: 2147483647 })
export const Id = Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' })
const text = Type.String({ minLength: 1, maxLength: 512, pattern: '^[^\\x00-\\x1f\\x7f]+$' })
const sha = Type.String({ pattern: '^[a-f0-9]{40}$' })
const generation = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const epoch = Type.Integer({ minimum: 0, maximum: 2147483647 })
const test = Type.Literal('test')
const kind = Type.Union([test, Type.Literal('operation'), Type.Literal('decision')])
const decline = Type.Literal('decline')
const reason = Type.Literal('user_declined')
const accepted = Type.Union([Type.Literal('accept_measurement'), Type.Literal('complete_operation'), Type.Literal('acknowledge')])
const result = Type.Union([Type.Literal('pass'), Type.Literal('fail')])

const common = { command_id: Id, restore_id: Id, generation, target_epoch: PositiveInt }
const item = { request_id: Id, item_id: Id, item_epoch: PositiveInt }
const nonBlank = Type.Intersect([text, Type.String({ pattern: '\\S' })])
export const TestSpec = Type.Object({ definition: nonBlank, version: nonBlank, conditions: nonBlank })
const sync = { ...common, target_epoch: epoch }
export const Sync = Type.Union([
  strict({ ...sync, generation: Type.Literal(0), target_epoch: Type.Literal(0) }),
  strict(sync), strict({ ...sync, basis_receipt: Id, change_ref: Id })])
const registration = {
  ...common, kind,
  items: Type.Array(strict({
    item_id: Id, required: Type.Boolean(), ...TestSpec.properties, issue: Type.Optional(PositiveInt),
  }), { minItems: 1, maxItems: 100 }),
}
const close = { corrects_receipt: Id, expected_seq: PositiveInt, decision_ref: Id }
export const RequestBody = Type.Union([
  strict(registration), strict({ ...registration, ...close }),
  strict({ ...common, action: Type.Literal('withdraw'), ...close }),
])
export const Start = strict({ ...common, ...item })
export const Finish = strict({ ...common, result })
const reply = { ...common, ...item, decision_ref: Id, corrects_receipt: Type.Optional(Id) }
export const Answer = Type.Union([
  strict({ ...reply, kind: test, answer: Type.Literal('accept_measurement'), measurement_receipt: Type.Optional(Id) }),
  strict({ ...reply, kind: Type.Literal('operation'), answer: Type.Literal('complete_operation') }),
  strict({ ...reply, kind: Type.Literal('decision'), answer: Type.Literal('acknowledge') }),
  strict({ ...reply, kind, answer: decline, reason_code: reason }),
  strict({ ...reply, kind: test, answer: decline, reason_code: reason, proposal_ref: Id }),
])
const register = { ...common, action: Type.Literal('register'), basis_receipt: Id, plan_ref: Id }
const plan = { ...common, expected_plan: Id, plan_id: Id }
export const Plan = Type.Union([
  strict({ ...register, expected_plan: Type.Null(), previous_plan_id: Type.Null() }),
  strict({ ...register, expected_plan: Id, previous_plan_id: Id }),
  strict({ ...plan, action: Type.Literal('request'), assignment_ref: Id }),
  strict({ ...plan, action: Type.Literal('result'), review_request_id: Id, result_ref: Id }),
  strict({ ...plan, action: Type.Literal('apply'), basis_receipt: Id, approval_receipt: Id, applicability_ref: Id }),
])
const reviewStart = {
  ...common, expected_review: Type.Union([Id, Type.Null()]), expected_plan: Id, basis_receipt: Id, assignment_ref: Id,
}
export const ReviewStart = Type.Union([
  strict({ ...reviewStart, kind: Type.Literal('code') }),
  strict({ ...reviewStart, kind: Type.Literal('consistency'), code_review_id: Id }),
])
export const ReviewLaunch = strict({ ...common, attempt_id: Id, launch_ref: Id })
export const ReviewResult = strict({ ...common, attempt_id: Id, result_ref: Id })
export const ReviewInterrupt = Type.Union([
  strict({ ...common, mode: Type.Literal('cancel') }),
  strict({ ...common, mode: Type.Literal('ended'), attempt_id: Id, termination_ref: Id }),
])

export const Report = strict({
  ...common, expected_report: Type.Union([Id, Type.Null()]), expected_plan: Id, basis_receipt: Id,
  code_review_id: Id, consistency_review_id: Id, report_ref: Id,
})
export type Report = Static<typeof Report>
export type Sync = Static<typeof Sync>
export type RequestBody = Static<typeof RequestBody>
export type Registration = Extract<RequestBody, { items: unknown }>
export type Start = Static<typeof Start>
export type Finish = Static<typeof Finish>
export type Answer = Static<typeof Answer>
export type Plan = Static<typeof Plan>
export type ReviewStart = Static<typeof ReviewStart>
export type ReviewLaunch = Static<typeof ReviewLaunch>
export type ReviewResult = Static<typeof ReviewResult>
export type ReviewInterrupt = Static<typeof ReviewInterrupt>
export type Body = Sync | RequestBody | Start | Finish | Answer | Plan
  | ReviewStart | ReviewLaunch | ReviewResult | ReviewInterrupt | Report

const action = Type.Union([Type.Literal('withdraw'), Type.Literal('reissue')])
const receiptAction = Type.Union([
  ...action.anyOf, Type.Literal('register'), Type.Literal('request'), Type.Literal('result'), Type.Literal('apply'),
])
const reviewVerdict = Type.Union([Type.Literal('approved'), Type.Literal('changes_requested')])
const verdict = Type.Union([...reviewVerdict.anyOf, Type.Literal('needs_user')])
const review = {
  review_request_id: Type.Optional(Id), approval_receipt: Type.Optional(Id), reviewer: Type.Optional(Id),
  evidence_revision: Type.Optional(Id), verdict: Type.Optional(verdict),
}
export const Receipt = strict({
  receipt_id: Id, command_id: Id, operation: Id, duplicate: Type.Boolean(),
  outcome: Type.Union([Type.Literal('accepted'), Type.Literal('rejected')]),
  event_seq: PositiveInt, target_epoch: epoch, actor: text, recorded_at: text,
  error: Type.Optional(Id), request_id: Type.Optional(Id), item_id: Type.Optional(Id),
  item_epoch: Type.Optional(PositiveInt), measurement_id: Type.Optional(Id),
  start_receipt: Type.Optional(Id), measurement_receipt: Type.Optional(Id),
  result: Type.Optional(result), decision_ref: Type.Optional(Id), sha: Type.Optional(sha),
  definition: Type.Optional(text), version: Type.Optional(text), conditions: Type.Optional(text),
  checked_at: Type.Optional(text), proposal_ref: Type.Optional(Id),
  basis_receipt: Type.Optional(Id), change_ref: Type.Optional(Id),
  kind: Type.Optional(kind), answer: Type.Optional(Type.Union([accepted, decline])),
  reason_code: Type.Optional(reason), corrects_receipt: Type.Optional(Id),
  action: Type.Optional(receiptAction), previous_request: Type.Optional(Id), expected_seq: Type.Optional(PositiveInt),
  items: Type.Optional(Type.Array(strict({ item_id: Id, item_epoch: PositiveInt }))),
  plan_id: Type.Optional(Id), plan_version: Type.Optional(PositiveInt), ...review,
  repo_id: Type.Optional(RepoId), pr: Type.Optional(PositiveInt),
  review_id: Type.Optional(Id), review_kind: Type.Optional(Id), code_review_id: Type.Optional(Id),
  attempt_id: Type.Optional(Id), execution_id: Type.Optional(Id), mode: Type.Optional(Id),
  assignment_ref: Type.Optional(Id), launch_ref: Type.Optional(Id), termination_ref: Type.Optional(Id),
  result_ref: Type.Optional(Id), report_ref: Type.Optional(Id), report_id: Type.Optional(Id),
  consistency_review_id: Type.Optional(Id),
})
const ref = strict({ repo_id: RepoId, ref: text, sha })
// Input from the trusted source only. Never accept a revision from the CLI.
export const TargetSnapshot = strict({
  head: ref, base: ref, merge_base: sha, criteria: text, decisions: text,
  requirements: Type.Record(PrParam, text, { additionalProperties: false }),
  source_revision: Id,
})
export type TargetSnapshot = Static<typeof TargetSnapshot>
const currentAnswer = {
  ...item, kind, receipt_id: Id, decision_ref: Id, corrects_receipt: Type.Optional(Id),
}
const reviewStatus = strict({
  review_id: Type.Union([Id, Type.Null()]), state: Id, usable: Type.Boolean(), reason: Id, next: Id,
  launch_receipt: Type.Optional(Id), terminal_receipt: Type.Optional(Id), plan_id: Type.Optional(Id),
  code_review_id: Type.Optional(Id), verdict: Type.Optional(reviewVerdict), reviewer: Type.Optional(Id),
  findings: Type.Array(strict({ origin_id: Id, finding_id: Id })),
  blockers: Type.Array(strict({ code: Id, source: text, until: Id })),
})
export const Status = strict({
  repo_id: RepoId, pr: PositiveInt, target_epoch: PositiveInt, head: ref, base: ref, merge_base: sha,
  checked_at: text, generation: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  owner: Type.Union([text, Type.Null()]),
  basis_receipt: Id, basis_revision: Id, observed_revision: Id, accepted_seq: PositiveInt,
  plan: Type.Optional(strict({
    expected_plan: Id, plan_id: Id, plan_version: PositiveInt, ...review,
    state: Type.Union([Type.Literal('registered'), Type.Literal('pending'), ...verdict.anyOf, Type.Literal('held')]),
    reason: Id, next: Id, result_receipt: Type.Optional(Id), applied_receipt: Type.Optional(Id),
    target_epoch: Type.Optional(PositiveInt),
  })),
  reviews: Type.Optional(strict({ code: reviewStatus, consistency: reviewStatus })),
  report: strict({
    report_id: Type.Union([Id, Type.Null()]), report_ref: Type.Optional(Id), version: Type.Optional(Id),
    state: Type.Union([Type.Literal('none'), Type.Literal('valid'), Type.Literal('held'), Type.Literal('stale')]),
    usable: Type.Boolean(), reason: Id, next: Id,
    blockers: Type.Array(strict({ code: Id, source: text, until: Id })),
    target_epoch: Type.Optional(PositiveInt), head: Type.Optional(ref), base: Type.Optional(ref),
    merge_base: Type.Optional(sha), plan_id: Type.Optional(Id), plan_version: Type.Optional(PositiveInt),
    code_review_id: Type.Optional(Id), consistency_review_id: Type.Optional(Id),
  }),
  requests: Type.Array(strict({
    request_id: Id, kind, receipt_id: Id, expected_seq: PositiveInt,
    items: Type.Array(strict({ item_id: Id, item_epoch: PositiveInt, required: Type.Boolean(),
      corrects_receipt: Type.Optional(Id), revision_receipt: Type.Optional(Id),
      state: Type.Union([Type.Literal('unanswered'), Type.Literal('answered'), Type.Literal('declined')]) })),
  })),
  closures: Type.Array(strict({
    request_id: Id, successor_id: Type.Optional(Id), receipt_id: Id, action, ...close,
  })),
  answers: Type.Array(Type.Union([
    strict({ ...currentAnswer, answer: Type.Literal('accept_measurement'),
      measurement_receipt: Id, start_receipt: Id, origin_request: Id, sha }),
    strict({ ...currentAnswer, answer: Type.Union([Type.Literal('complete_operation'), Type.Literal('acknowledge')]) }),
  ])),
  declines: Type.Array(strict({
    ...currentAnswer, answer: decline, reason_code: reason, origin_request: Id, proposal_ref: Type.Optional(Id),
  })),
  blockers: Type.Array(strict({ code: Id, source: text, until: text })),
  allowed: Type.Array(Id), blocked: Type.Array(Id),
})
export const Failure = strict({ error: Id })
const refusal = Type.Union([Failure, Receipt])
const errors = {
  400: Failure, 401: Failure, 403: Failure, 404: Failure, 409: Failure, 422: Failure, 503: Failure,
}
export const updateResponses = { ...errors, 200: Receipt, 201: Receipt, 409: refusal, 422: refusal }
export const receiptResponses = { ...errors, 200: Receipt }
export const statusResponses = { ...errors, 200: Status }

export type Receipt = Static<typeof Receipt>
export type Status = Static<typeof Status>

export const updates = [
  { op: 'sync', path: 'targets/sync', body: Sync },
  { op: 'request', path: 'requests', body: RequestBody },
  { op: 'start', path: 'measurements/start', body: Start },
  { op: 'result', path: 'measurements/:id/result', body: Finish },
  { op: 'answer', path: 'answers', body: Answer },
  { op: 'plan', path: 'plans', body: Plan },
  { op: 'report', path: 'reports', body: Report },
  { op: 'review_start', path: 'reviews/start', body: ReviewStart },
  { op: 'review_launch', path: 'reviews/:id/launch', body: ReviewLaunch },
  { op: 'review_result', path: 'reviews/:id/result', body: ReviewResult },
  { op: 'review_interrupt', path: 'reviews/:id/interrupt', body: ReviewInterrupt },
] as const
export type Op = (typeof updates)[number]['op'] | 'receipt' | 'status'
export type Input = {
  repo_id: string
  pr: number
  op: Op
  token: string
  id?: string
  command?: string
  body?: Body
}
export type Result = { status: number; data: Receipt | Status | Static<typeof Failure> }
export type Service = (input: Input) => Promise<Result>
