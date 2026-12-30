import { createHash } from 'node:crypto'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { Id, PositiveInt, PrParam, strict } from './index.js'

export const fileLimits = {
  stored: 64 * 1024 * 1024, expanded: 128 * 1024 * 1024, line: 64 * 1024, timeout: 30_000,
} as const

function choices<T extends string>(values: readonly T[], description?: string) {
  return Type.Enum(values, { type: 'string', ...(description && { description }) })
}

const itemStates = ['declined', 'answered', 'unanswered', 'superseded', 'withdrawn', 'unknown']
const states = {
  research: ['found', 'absent', 'running', 'unknown'],
  request: itemStates, revision: itemStates, answer: itemStates,
  measurement: ['running', 'pass', 'fail', 'interrupted', 'unknown'],
  plan: ['registered', 'pending', 'approved', 'changes_requested', 'needs_user', 'held', 'interrupted', 'superseded', 'unknown'],
  review: ['ready', 'running', 'approved', 'changes_requested', 'held', 'interrupted', 'superseded', 'unknown'],
  report: ['valid', 'held', 'stale', 'superseded', 'unknown'],
}
const kind = choices(Object.keys(states) as (keyof typeof states)[])
const state = choices([...new Set(Object.values(states).flat())],
  Object.entries(states).map(([name, options]) => name + ' (' + options.join(', ') + ')').join('\n'))
const runKind = choices(['research', 'measurement', 'plan', 'review'],
  'Supply run_id with run_kind. Research uses a UUID. All other run IDs also require pr.')
const answer = choices(['decline', 'accept_measurement', 'complete_operation', 'acknowledge'])
export const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$' })
const cursor = Type.String({ pattern: '^[A-Za-z0-9_-]{1,2048}$' })
const utc = Type.String({
  pattern: '^[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\\.[0-9]{1,6})?Z$',
})
const short = Type.String({ maxLength: 512, pattern: '^(?=.*\\S)[^\\x00-\\x1f\\x7f-\\x9f]+$' })
const search = Type.String({ ...short, maxLength: 128 })

const numbers = { issue: Type.Optional(PrParam), pr: Type.Optional(PrParam) }
export const HistoryParams = strict({
  ...numbers, from: Type.Optional(utc), to: Type.Optional(utc), actor: Type.Optional(short),
  kind: Type.Optional(kind), answer: Type.Optional(answer), state: Type.Optional(state),
  run_kind: Type.Optional(runKind), run_id: Type.Optional(Id), q: Type.Optional(search),
  limit: Type.Optional(Type.String({ pattern: '^(?:[1-9][0-9]?|100)$' })), after: Type.Optional(cursor),
})
export const FileParams = strict({ ...numbers, issue: PrParam, run_id: Uuid, receipt_id: Uuid })
export const HistoryQuery = strict({
  ...HistoryParams.properties, issue: Type.Optional(PositiveInt), pr: Type.Optional(PositiveInt),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
})
export const FileQuery = strict({ ...FileParams.properties, issue: PositiveInt, pr: Type.Optional(PositiveInt) })
export type HistoryQuery = Static<typeof HistoryQuery>
export type FileQuery = Static<typeof FileQuery>

// Compare UTC bounds as fixed-width strings so PostgreSQL microseconds survive.
function timestamp(value: string) {
  const [year, month, day] = value.slice(0, 10).split('-').map(Number)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  if (!year || day > [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month]) return
  return value.slice(0, 19) + '.' + value.slice(20, -1).padEnd(6, '0') + 'Z'
}

export function historyQuery(raw: unknown): HistoryQuery | undefined {
  if (!Value.Check(HistoryParams, raw)) return
  const { issue, pr, limit, from, to, ...filters } = raw
  const { kind, state, answer, run_kind, run_id } = filters
  if (answer && kind && kind !== 'answer') return
  const category = answer ? 'answer' : kind
  if (category && state && !states[category].includes(state)) return
  if (Boolean(run_kind) !== Boolean(run_id)) return
  if (run_kind && (run_kind === 'research' ? !Value.Check(Uuid, run_id) : !pr)) return
  const lower = from && timestamp(from), upper = to && timestamp(to)
  if ((from && !lower) || (to && !upper) || (lower && upper && lower >= upper)) return
  const query = {
    ...filters, ...(issue && { issue: Number(issue) }), ...(pr && { pr: Number(pr) }),
    ...(limit && { limit: Number(limit) }), ...(lower && { from: lower }), ...(upper && { to: upper }),
  }
  if (Value.Check(HistoryQuery, query)) return query
}

export function fileQuery(raw: unknown): FileQuery | undefined {
  if (!Value.Check(FileParams, raw)) return
  const { issue, pr, ...ids } = raw
  const query = { ...ids, issue: Number(issue), ...(pr && { pr: Number(pr) }) }
  if (Value.Check(FileQuery, query)) return query
}

const id = Type.Optional(Id)
const index = Type.Optional(PositiveInt)
export const HistoryRow = strict({
  kind, receipt_id: Id, event_seq: PositiveInt, actor: short, recorded_at: utc, state, summary: short,
  issue: index, pr: index, target_epoch: index, item_epoch: index, plan_version: index, prior_epoch: index,
  issues: Type.Optional(Type.Array(PositiveInt)), file_ids: Type.Optional(Type.Array(Uuid)),
  run_kind: Type.Optional(runKind), run_id: id, request_id: id, item_id: id, condition_version: Type.Optional(short),
  start_receipt: id, result_receipt: id, measurement_receipt: id, corrects_receipt: id, successor_receipt: id,
  answer: Type.Optional(answer), checked_at: Type.Optional(utc), reason: Type.Optional(short), excerpt: Type.Optional(short),
  verdict: id, review_kind: id, action: id,
  sha: Type.Optional(Type.String({ pattern: '^[a-f0-9]{40}$' })), plan_id: id, review_id: id, report_id: id,
  result: id, execution_id: id, version: Type.Optional(short), request_kind: id, origin_request: id,
  previous_request: id, successor_id: id, review_request_id: id, code_review_id: id, consistency_review_id: id,
})
export type HistoryRow = Static<typeof HistoryRow>
export const BrowsePage = strict({
  items: Type.Array(HistoryRow, { maxItems: 100 }), total: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  next: Type.Union([cursor, Type.Null()]), as_of: utc,
})
export type BrowsePage = Static<typeof BrowsePage>
export function validPage(data: unknown, limit = 20): data is BrowsePage {
  if (!Value.Check(BrowsePage, data) || !timestamp(data.as_of)) return false
  return data.items.length <= Math.min(data.total, limit) && (!data.next || data.items.length === limit) &&
    data.items.every(row => states[row.kind].includes(row.state) && timestamp(row.recorded_at) &&
      (!row.checked_at || timestamp(row.checked_at)))
}

export type Download = { bytes: Buffer, format: 'jsonl' | 'binary', sha256: string, stillCurrent?: () => boolean }
export const formatHeader = 'x-dev-loop-format'
export const digestHeader = 'x-dev-loop-sha256'
export const fileResponse = {
  headers: {
    'content-disposition': Type.String({ enum: ['attachment'] }),
    'content-length': Type.Integer({ minimum: 0, maximum: fileLimits.expanded }),
    [formatHeader]: choices(['jsonl', 'binary']),
    [digestHeader]: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  },
  content: { 'application/octet-stream': { schema: Type.String({ format: 'binary' }) } },
}
export function validDownload({ bytes, format, sha256 }: Download) {
  return Buffer.isBuffer(bytes) && Value.Check(fileResponse.headers[formatHeader], format) &&
    bytes.length <= (format === 'jsonl' ? fileLimits.expanded : fileLimits.stored) &&
    createHash('sha256').update(bytes).digest('hex') === sha256
}
export type BrowseSelection =
  | { op: 'history', query: HistoryQuery }
  | { op: 'file', file_id: string, query: FileQuery }
export type BrowseInput = { repo_id: string, token: string, signal?: AbortSignal } & BrowseSelection
export type Browse = (input: BrowseInput) => Promise<BrowsePage | Download>

function failure(...codes: string[]) { return strict({ error: choices(codes) }) }
export const browseErrors = {
  400: failure('invalid_input'), 401: failure('unauthorized'), 403: failure('forbidden'), 404: failure('not_found'),
  409: failure('stale_owner', 'file_expired', 'restart_search'), 422: failure('evidence_limit', 'evidence_unavailable'),
  503: failure('unavailable'),
}
export function validError(status: number, data: unknown) {
  const schema = browseErrors[status as keyof typeof browseErrors]
  return schema && Value.Check(schema, data)
}
