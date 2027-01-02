import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { Id, PositiveInt, strict } from '../contracts/index.js'
import { Uuid } from '../contracts/browse.js'
import { PreviewResult, PreviewTargetChanged, previewFiles, previewLimits, validPreviewResult, type PreviewFile } from '../contracts/preview.js'
import { atomic, checkPreviewAccess, checkRestore, digest, Fault } from './common.js'
import { PlanDraft, PlanReview, validPlanResult } from '../contracts/preview-plan.js'
import { PlanStep, sameInput, slot, transition, version, type Next } from './preview-flow.js'

const hash = Type.String({ pattern: '^[a-f0-9]{64}$' })
const sha = Type.String({ pattern: '^[a-f0-9]{40}$' })
const fields = {
  permitId: hash, questionId: hash, sourceId: hash, revision: hash,
  head: sha, base: sha, mergeBase: sha, inputDigest: hash, settingsDigest: hash, model: Id,
  plan: Type.Optional(PlanStep), baseRefOid: Type.Optional(sha),
  files: Type.Array(strict({ path: Type.String(), maxLine: PositiveInt })),
}
const request = strict(fields)
const stored = strict({ ...fields, bodyDigest: hash })
export type PreviewRequest = Omit<Static<typeof request>, 'files'> & { files: readonly PreviewFile[] }
type Recorded = PreviewRequest & { bodyDigest: string }
const recovery = strict({
  runId: Uuid, restoreId: Id, previousLauncherStopped: Type.Literal(true),
  childStopped: Type.Literal(true), workPreserved: Type.Literal(true), sourceId: hash,
})
export type RecoveryProof = Static<typeof recovery>
export type PreviewSource = {
  launcher: string
  restoreId: string
  // Resolve the designated chat's immutable answer and recheck all conditions outside DB locks.
  current: () => Promise<PreviewRequest>
  bodyDigest: (runId: string) => string
  stillCurrent?: () => boolean
  matchesObservation?: (revision: string) => boolean
  planRevision?: () => Promise<string>
  recovery?: (runId: string) => Promise<RecoveryProof>
}

const outcome = Type.Union([
  strict({ state: Type.Literal('completed'), result: Type.Union([PreviewResult, PlanDraft, PlanReview]),
    elapsedMs: Type.Optional(Type.Integer({ minimum: 0, maximum: previewLimits.timeout })), threadId: Id, turnId: Id,
    totalTokens: Type.Union([Type.Null(), Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })]) }),
  strict({ state: Type.Enum(['unknown', 'stopped'] as const),
    reason: Type.Enum(['disconnected', 'not_sent', 'invalid', 'interrupted'] as const) }),
])
export type PreviewOutcome = Static<typeof outcome>
const record = Type.Union([outcome,
  strict({ state: Type.Literal('stopped'), reason: Type.Literal('stale') }),
  strict({ state: Type.Literal('stopped'), reason: Type.Literal('manual_stop'), proof: recovery }),
])
type RecordValue = Static<typeof record>
export type PreviewView = {
  runId: string, requestId: string, state: 'pending' | 'stale' | RecordValue['state'], reason: string,
  request?: Recorded, result?: PreviewResult | PlanDraft | PlanReview, historical?: boolean, elapsedMs?: number, totalTokens?: number | null,
  draftUsage?: { elapsedMs: number, totalTokens: number | null, separateThread: boolean },
}

function validRequest(value: PreviewRequest) {
  return isDeepStrictEqual(value.files, previewFiles) && value.permitId === digest({ questionId: value.questionId })
}

type Row = {
  run_id: string, request_id: string, permission_id: string, request: Recorded,
  status: 'pending' | RecordValue['state'], invalidated: boolean, reason: string,
  result: RecordValue | null, result_digest: string | null,
}

function validResult(value: unknown, row: Row): value is RecordValue {
  if (!Value.Check(record, value)) return false
  if (value.state !== 'completed') return true
  const target = { runId: row.run_id, inputDigest: row.request.inputDigest, files: row.request.files }
  const ctx = row.request.plan?.context
  return ctx ? value.elapsedMs !== undefined && value.threadId !== ctx.priorThread &&
    validPlanResult(value.result, target, ctx) : validPreviewResult(value.result, target)
}

function reason(value: RecordValue) {
  return value.state === 'completed' ? 'completed' : value.reason
}

function view(row: Row, fresh: boolean): PreviewView {
  const { run_id: runId, request_id: requestId, status: state, result } = row
  if (state === 'pending' ? result !== null || row.reason !== 'completion_unconfirmed' :
      !validResult(result, row) || digest(result) !== row.result_digest ||
      result.state !== state || reason(result) !== row.reason) throw new Fault(503, 'unavailable')
  if (!fresh) return { runId, requestId, state: state === 'completed' ? 'stale' : state,
    reason: state === 'completed' ? 'stale' : row.reason }
  return { runId, requestId, state, reason: row.reason, request: row.request,
    ...(result?.state === 'completed' && { result: result.result, totalTokens: result.totalTokens, elapsedMs: result.elapsedMs }) }
}

export type Reservation = { requestId: string, request: Recorded }
type Action =
  | { op: 'check', reservation: Reservation }
  | { op: 'finish', reservation: Reservation, outcome: PreviewOutcome }
  | { op: 'recover' }
  | { op: 'show' | 'lookup' }

// Scope the observation to one ticket. A failed preflight must not block
// recording a confirmed non-send with the original reservation.
export function previewOperations(pool: Pool, source: PreviewSource, available: () => void) {
  const { restoreId, launcher } = source
  if (!Value.Check(Id, restoreId) || !Value.Check(Id, launcher)) throw new Fault(403, 'forbidden')
  let revision: string | undefined
  function verify() {
    available()
    if (revision && source.matchesObservation && !source.matchesObservation(revision))
      throw new Fault(503, 'unavailable')
  }

  function transaction<T>(work: (db: PoolClient) => Promise<T>) {
    return atomic(pool, async db => {
      verify()
      await checkRestore(db, { restore_id: restoreId })
      const result = await work(db)
      await checkRestore(db, { restore_id: restoreId })
      await checkPreviewAccess(db)
      return result
    }, verify)
  }

  async function observe(action?: Action) {
    try {
      const value = structuredClone(await source.current())
      if (Value.Check(request, value) && validRequest(value)) {
        if (action?.op !== 'finish' || action.outcome.state === 'completed') revision = value.revision
        return value
      }
    } catch (error) {
      // A denied read cannot fall back to a stale receipt. Never forward upstream details.
      if ((action?.op === 'lookup' || action?.op === 'show') && error instanceof Fault && error.status === 403)
        throw new Fault(403, 'forbidden')
    }
  }

  // The approved template has a fixed placeholder. Only the reservation knows
  // the real run ID, so bind the exact UTF-8 body here and reuse that ID on replay.
  function bind(current: PreviewRequest, runId: string): Recorded {
    const bodyDigest = source.bodyDigest(runId)
    if (!Value.Check(hash, bodyDigest)) throw new Fault(503, 'unavailable')
    return { ...current, bodyDigest }
  }

  const planning = !!source.planRevision
  async function currentRevision() {
    const value = await source.planRevision?.().catch(error => error instanceof PreviewTargetChanged ? error : undefined)
    if (value instanceof PreviewTargetChanged) return null
    if (!Value.Check(hash, value)) throw new Fault(403, 'forbidden')
    revision = value
    return value
  }

  async function read(db: PoolClient, id: string, byRequest = false, lock = true) {
    const { rows: [row] } = await db.query<Row>(`
      SELECT run_id,request_id,permission_id,request,status,invalidated,reason,result,result_digest
      FROM public.preview_runs WHERE (run_id=$1 OR request_id=$2)
        AND restore_id=$3 AND launcher=$4 ${lock ? 'FOR UPDATE' : ''}`,
      [byRequest ? null : id, byRequest ? id : null, restoreId, launcher])
    if (!row || !!row.request.plan !== planning) throw new Fault(404, 'not_found')
    if (!Value.Check(Uuid, row.run_id) || !Value.Check(Id, row.request_id) ||
        !Value.Check(stored, row.request) || !validRequest(row.request) || row.request.permitId !== row.permission_id ||
        (row.request.plan && row.request_id !== slot(restoreId, launcher, row.request.plan.previousRunId)))
      throw new Fault(503, 'unavailable')
    return row
  }

  async function occupied(db: PoolClient, requestId: string) {
    return !!(await db.query('SELECT 1 FROM public.preview_runs WHERE request_id=$1', [requestId])).rowCount
  }

  async function resolveStep(db: PoolClient, previous: string | null, rev: string,
                             mode: 'inspect' | 'reserve' | 'verify'): Promise<Next> {
    const conflict = () => new Fault(409, 'conflict')
    async function parent(id: string) {
      // Verification already holds the child. Do not lock the chain in reverse order.
      const row = await read(db, id, false, mode === 'reserve')
      view(row, true)
      if (row.invalidated || row.request.revision !== rev || !row.request.plan) throw conflict()
      return row
    }
    async function confirmed(row: Row) {
      if (row.result?.state !== 'completed' || !('kind' in row.result.result) || !row.request.plan) throw conflict()
      const { result, threadId } = row.result
      if (result.kind === 'review') {
        const draft = (await parent(result.planRunId)).result
        if (draft?.state !== 'completed' || !('kind' in draft.result) || draft.result.kind !== 'draft' ||
            draft.threadId !== row.request.plan.context.priorThread || version(rev, draft.result) !== result.planDigest)
          throw conflict()
      }
      return { step: row.request.plan, result, threadId }
    }
    let row: Row | null = previous === null ? null : await parent(previous)
    const requestId = slot(restoreId, launcher, previous)
    // INSERT arbitrates simultaneous reservations. A matching loser only gets the existing receipt.
    if (mode === 'inspect' && await occupied(db, requestId)) throw conflict()
    // Follow only consecutive, proven non-sends of the very same step.
    const seen = new Set<string>()
    let retry: PlanStep | undefined
    let input: Next['retry']
    while (row && row.status === 'stopped' && row.reason === 'not_sent') {
      const step = row.request.plan!
      if (seen.has(row.run_id) || (retry && !isDeepStrictEqual(step, { ...retry, previousRunId: step.previousRunId })))
        throw conflict()
      seen.add(row.run_id)
      const { inputDigest, settingsDigest, model } = row.request
      if (!sameInput(input, row.request)) throw conflict()
      input = { inputDigest, settingsDigest, model }
      retry = step
      row = step.previousRunId === null ? null : await parent(step.previousRunId)
    }
    const next = await transition(previous, rev, row ? await confirmed(row) : undefined, async id => confirmed(await parent(id)))
    if (retry && !isDeepStrictEqual(next.step, { ...retry, previousRunId: previous })) throw conflict()
    return { ...next, revision: rev, requestId, retry: input }
  }

  async function next(previous: string | null, expected?: string) {
    if (previous !== null && !Value.Check(Uuid, previous)) throw new Fault(400, 'invalid_input')
    const rev = await currentRevision()
    if (rev === null) throw new Fault(403, 'forbidden')
    if (expected !== undefined && expected !== slot(restoreId, launcher, previous)) throw new Fault(409, 'conflict')
    return transaction(db => resolveStep(db, previous, rev, expected ? 'verify' : 'inspect'))
  }

  async function verifyStep(db: PoolClient, id: string, request: PreviewRequest, mode: 'reserve' | 'verify') {
    if (!request.plan) return
    const next = await resolveStep(db, request.plan.previousRunId, request.revision, mode)
    if (next.requestId !== id || !isDeepStrictEqual(next.step, request.plan) || !sameInput(next.retry, request))
      throw new Fault(409, 'conflict')
  }

  async function start(requestId: string) {
    if (planning !== requestId.startsWith('a2a:')) throw new Fault(409, 'conflict')
    const current = await observe()
    if (planning && !current) throw new Fault(403, 'forbidden')
    if (current && !!current.plan !== planning) throw new Fault(409, 'conflict')
    const result = await transaction(async db => {
      if (!current) {
        await db.query(`
          UPDATE public.preview_runs SET invalidated=true
          WHERE request_id=$1 AND restore_id=$2 AND launcher=$3 AND NOT invalidated AND NOT (request ? 'plan')`,
          [requestId, restoreId, launcher])
        return
      }
      await verifyStep(db, requestId, current, 'reserve')
      const runId = randomUUID()
      const request = bind(current, runId)
      const inserted = await db.query(`
        INSERT INTO public.preview_runs(run_id,request_id,permission_id,restore_id,launcher,request)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [runId, requestId, current.permitId, restoreId, launcher, request])
      if (inserted.rowCount) return { status: 201 as const, runId, reservation: { requestId, request } }
      const { rows: [previous] } = await db.query<Row>(`
        SELECT run_id,request_id,request FROM public.preview_runs
        WHERE permission_id=$1 AND restore_id=$2 AND launcher=$3 FOR UPDATE`,
        [current.permitId, restoreId, launcher])
      if (!previous || !!previous.request.plan !== planning) return
      if (!isDeepStrictEqual(previous.request, bind(current, previous.run_id))) {
        if (!planning) await db.query('UPDATE public.preview_runs SET invalidated=true WHERE run_id=$1', [previous.run_id])
        return
      }
      if (previous.request_id === requestId && Value.Check(Uuid, previous.run_id))
        return { status: 200 as const, runId: previous.run_id }
    })
    if (!current) throw new Fault(403, 'forbidden')
    if (!result) throw new Fault(409, 'conflict')
    return result
  }

  async function run(id: string, action: Action) {
    const manual = action.op === 'recover'
    if (planning && manual) throw new Fault(403, 'forbidden')
    if (planning && (action.op === 'show' || action.op === 'lookup')) {
      const rev = await currentRevision()
      return transaction(async db => {
        const row = await read(db, id, action.op === 'lookup')
        if (rev === null && row.status !== 'pending' && row.status !== 'unknown') throw new Fault(403, 'forbidden')
        const fresh = !row.invalidated && row.request.revision === rev
        const historical = !fresh || await occupied(db, slot(restoreId, launcher, row.run_id))
        if (fresh && row.status === 'completed') await verifyStep(db, row.request_id, row.request, 'verify')
        const shown = view(row, fresh)
        const origin = shown.request?.plan?.context.planRunId
        if (origin && row.result?.state === 'completed') {
          const draft = (await read(db, origin, false, false)).result
          if (draft?.state !== 'completed' || draft.elapsedMs === undefined || draft.threadId === row.result.threadId)
            throw new Fault(409, 'conflict')
          shown.draftUsage = { elapsedMs: draft.elapsedMs, totalTokens: draft.totalTokens, separateThread: true }
        }
        if (row.status === 'pending' || row.status === 'unknown') delete shown.request
        return { ...shown, historical }
      })
    }
    let proof: RecoveryProof | undefined
    if (manual) {
      try { proof = structuredClone(await source.recovery?.(id)) }
      catch { throw new Fault(403, 'forbidden') }
      if (!Value.Check(recovery, proof) || proof.runId !== id || proof.restoreId !== restoreId)
        throw new Fault(403, 'forbidden')
    }
    const current = manual ? undefined : await observe(action)
    const answer = await transaction(async db => {
      const row = await read(db, id, action.op === 'lookup')
      if ('reservation' in action && (row.request_id !== action.reservation.requestId ||
          !isDeepStrictEqual(row.request, action.reservation.request))) throw new Fault(409, 'conflict')

      // Commit the invalidation even on a rejected preflight. A later A -> B -> A
      // must not resurrect this observation, including after the listener exits.
      const fresh = !row.invalidated && !!current && isDeepStrictEqual(row.request, bind(current, row.run_id))
      if (fresh && (action.op === 'check' || (action.op === 'finish' && action.outcome.state === 'completed')))
        await verifyStep(db, row.request_id, row.request, 'verify')
      if (!manual && !fresh && !row.invalidated && !planning)
        await db.query('UPDATE public.preview_runs SET invalidated=true WHERE run_id=$1', [row.run_id])
      if (action.op === 'show' || action.op === 'lookup') return view(row, fresh)
      if (action.op === 'check') return fresh && row.status === 'pending'

      let value: RecordValue
      if (action.op === 'finish') {
        if (!Value.Check(outcome, action.outcome) || !validResult(action.outcome, row))
          throw new Fault(422, 'invalid_result')
        value = !fresh && action.outcome.state === 'completed'
          ? { state: 'stopped', reason: 'stale' } : action.outcome
      } else {
        if (!proof || proof.sourceId === row.request.sourceId) throw new Fault(403, 'forbidden')
        value = { state: 'stopped', reason: 'manual_stop', proof }
      }
      const signature = digest(value)
      if (row.status !== 'pending' && !(manual && row.status === 'unknown'))
        return row.result_digest === signature && isDeepStrictEqual(row.result, value)
      const saved = await db.query(`
        UPDATE public.preview_runs SET status=$1,reason=$2,result=$3,result_digest=$4,finished_at=clock_timestamp()
        WHERE run_id=$5 AND status=$6 AND restore_id=$7 AND launcher=$8 AND request=$9`,
        [value.state, reason(value), value, signature, row.run_id, row.status, restoreId, launcher, row.request])
      return saved.rowCount === 1
    })
    if (answer === false) throw new Fault(409, 'conflict')
    return answer
  }
  return { start, run, verify, next }
}
