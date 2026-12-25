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
const result = Type.Union([Type.Literal('pass'), Type.Literal('fail')])

const common = { command_id: Id, restore_id: Id, generation, target_epoch: PositiveInt }
const item = { request_id: Id, item_id: Id, item_epoch: PositiveInt }
const nonBlank = Type.Intersect([text, Type.String({ pattern: '\\S' })])
export const TestSpec = Type.Object({ definition: nonBlank, version: nonBlank, conditions: nonBlank })
export const Sync = strict({ ...common, target_epoch: epoch })
export const RequestBody = strict({
  ...common, kind: test,
  items: Type.Array(strict({
    item_id: Id, required: Type.Boolean(), ...TestSpec.properties, issue: Type.Optional(PositiveInt),
  }), { minItems: 1, maxItems: 100 }),
})
export const Start = strict({ ...common, ...item })
export const Finish = strict({ ...common, result })
export const Answer = strict({
  ...common, ...item, kind: test, answer: Type.Literal('accept_measurement'),
  measurement_receipt: Type.Optional(Id), decision_ref: Id,
})

export type Sync = Static<typeof Sync>
export type RequestBody = Static<typeof RequestBody>
export type Start = Static<typeof Start>
export type Finish = Static<typeof Finish>
export type Answer = Static<typeof Answer>
export type Body = Sync | RequestBody | Start | Finish | Answer

export const Receipt = strict({
  receipt_id: Id, command_id: Id, operation: Id, duplicate: Type.Boolean(),
  outcome: Type.Union([Type.Literal('accepted'), Type.Literal('rejected')]),
  event_seq: PositiveInt, target_epoch: epoch, actor: text, recorded_at: text,
  error: Type.Optional(Id), request_id: Type.Optional(Id), item_id: Type.Optional(Id),
  item_epoch: Type.Optional(PositiveInt), measurement_id: Type.Optional(Id),
  start_receipt: Type.Optional(Id), measurement_receipt: Type.Optional(Id),
  result: Type.Optional(result), decision_ref: Type.Optional(Id), sha: Type.Optional(sha),
  definition: Type.Optional(text), version: Type.Optional(text), conditions: Type.Optional(text),
  checked_at: Type.Optional(text),
  items: Type.Optional(Type.Array(strict({ item_id: Id, item_epoch: PositiveInt }))),
})
const ref = strict({ repo_id: RepoId, ref: text, sha })
// Input from the trusted source only. Never accept a revision from the CLI.
export const TargetSnapshot = strict({
  head: ref, base: ref, merge_base: sha, criteria: text, decisions: text,
  requirements: Type.Record(PrParam, text, { additionalProperties: false }),
  source_revision: Id,
})
export type TargetSnapshot = Static<typeof TargetSnapshot>
export const Status = strict({
  repo_id: RepoId, pr: PositiveInt, target_epoch: PositiveInt, head: ref, base: ref, merge_base: sha,
  checked_at: text, generation, owner: text,
  answers: Type.Array(strict({
    ...item, receipt_id: Id, measurement_receipt: Id, start_receipt: Id,
    origin_request: Id, decision_ref: Id, sha,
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
