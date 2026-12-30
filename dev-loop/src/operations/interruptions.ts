import { isDeepStrictEqual as same } from 'node:util'
import type { PoolClient } from 'pg'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { Id, PositiveInt, strict } from '../contracts/index.js'
import { ReviewEnd } from '../rules/reviews.js'
import type { Access } from '../rules/sources.js'
import { Fault } from './common.js'
import { decisions } from './decisions.js'

// Only the trusted handoff observer may supply these per-start attestations.
// "not_started" means the launcher has sealed this start against a late dispatch.
const basis = { start_receipt: Id, target_epoch: PositiveInt, evidence_ref: Id }
const measurement = { ...basis, kind: Type.Literal('measurement'), measurement_id: Id,
  request_id: Id, item_id: Id, item_epoch: PositiveInt }
const plan = { ...basis, kind: Type.Literal('plan'), assignment_ref: Id, plan_id: Id, launcher: Id, reviewer: Id }
const ended = { mode: Type.Literal('ended'), execution_id: Id }
const unstarted = { mode: Type.Literal('not_started') }
export const Interruption = Type.Union([
  strict({ ...plan, ...ended }), strict({ ...plan, ...unstarted }),
  strict({ ...measurement, ...ended }), strict({ ...measurement, ...unstarted }),
  strict({ ...basis, kind: Type.Union([Type.Literal('code'), Type.Literal('consistency')]), end: ReviewEnd }),
])
export type Interruption = Static<typeof Interruption>
type Kind = 'measurement' | 'plan'

// The key is reserved outside the command alphabet. No caller-supplied SQL.
function matches(start: string, kind: Kind) {
  return `stop.command_id='@interrupt:' || ${start} AND stop.status=201 AND stop.actor='system'
    AND stop.operation='attempt_interrupt' AND stop.details->>'kind'='${kind}'
    AND stop.details->>'start_receipt'=${start}`
}

export function interruptionJoin(alias: 'm' | 'q', column: 'start_receipt' | 'receipt_id', kind: Kind) {
  return `LEFT JOIN receipts stop ON stop.repo_id=${alias}.repo_id AND stop.pr=${alias}.pr
    AND ${matches(alias + '.' + column, kind)}`
}

export async function interrupted(db: PoolClient, repo: string, pr: number, start: string, kind: Kind) {
  const { rows: [row] } = await db.query(`
    SELECT (${matches('$3::text', kind)}) AS valid FROM receipts stop
    WHERE repo_id=$1 AND pr=$2 AND command_id='@interrupt:' || $3::text`, [repo, pr, start])
  if (row && !row.valid) throw new Fault(503, 'unavailable')
  return !!row
}

// Include earlier rounds and older targets. Resync, release and claim all
// consult the same set, even for a PR that has never held a lease.
export const unfinished = `(
  SELECT r.repo_id,r.pr,r.target_epoch,r.kind,r.review_id AS start_receipt FROM reviews r
  LEFT JOIN review_terminals t USING(repo_id,pr,review_id) WHERE t.review_id IS NULL
  UNION ALL
  SELECT m.repo_id,m.pr,m.target_epoch,'measurement',m.start_receipt FROM measurements m
  LEFT JOIN results t USING(repo_id,pr,measurement_id)
  ${interruptionJoin('m', 'start_receipt', 'measurement')}
  WHERE t.measurement_id IS NULL AND stop.receipt_id IS NULL
  UNION ALL
  SELECT q.repo_id,q.pr,q.target_epoch,'plan',q.receipt_id FROM plan_requests q
  ${interruptionJoin('q', 'receipt_id', 'plan')}
  WHERE stop.receipt_id IS NULL AND NOT EXISTS (SELECT FROM plan_results n
    WHERE (n.repo_id,n.pr,n.review_request_id)=(q.repo_id,q.pr,q.receipt_id))
) AS running`

type Former = {
  repo_id: string, pr: number, claim_seq: number, basis_receipt: string, target_epoch: number,
  actor: string, session: string, device: string, generation: number, restore_id: string
}
function conflict(): never { throw new Fault(409, 'conflict') }

export async function matchInterruptions(db: PoolClient, p: Former, access: Access,
                                         evidence: readonly Interruption[]) {
  const { repo_id, pr, target_epoch, actor, session, device, generation, restore_id } = p
  const owner = { actor, session, device, generation, restore_id }
  if (!Array.isArray(evidence) || !evidence.every(e => Value.Check(Interruption, e))) conflict()
  const byStart = new Map(evidence.map((e: Interruption) => [e.start_receipt, e]))
  if (!p.claim_seq || byStart.size !== evidence.length) conflict()
  const { rows } = await db.query(`
    SELECT running.*,s.event_seq,b.event_seq AS basis_seq,m.measurement_id,m.request_id,m.item_id,m.item_epoch,m.sha,
      q.plan_id,q.assignment_ref,q.proof->'owner' AS owner,q.proof->>'launcher' AS launcher,q.proof->>'reviewer' AS reviewer
    FROM ${unfinished}
    JOIN receipts s ON (s.repo_id,s.pr,s.receipt_id)=(running.repo_id,running.pr,running.start_receipt)
    JOIN receipts b ON (b.repo_id,b.pr,b.receipt_id)=(running.repo_id,running.pr,$3)
    LEFT JOIN measurements m ON (m.repo_id,m.pr,m.start_receipt)=(running.repo_id,running.pr,running.start_receipt)
    LEFT JOIN plan_requests q ON (q.repo_id,q.pr,q.receipt_id)=(running.repo_id,running.pr,running.start_receipt)
    WHERE running.repo_id=$1 AND running.pr=$2 ORDER BY s.event_seq`, [repo_id, pr, p.basis_receipt])
  if (rows.length !== evidence.length) conflict()
  const answers = rows.some(r => r.kind === 'measurement') ? await decisions(db, access, target_epoch) : undefined
  const ordered: Interruption[] = []
  for (const r of rows) {
    const e = byStart.get(r.start_receipt)
    if (!e || r.kind !== e.kind || e.target_epoch !== target_epoch || r.target_epoch !== target_epoch ||
        r.event_seq <= p.claim_seq || r.event_seq <= r.basis_seq) conflict()
    if (e.kind === 'measurement') {
      if (!answers?.checkVersion(e) || r.sha !== access.snapshot.head.sha ||
          e.measurement_id !== r.measurement_id || e.request_id !== r.request_id ||
          e.item_id !== r.item_id || e.item_epoch !== r.item_epoch) conflict()
    } else if (e.kind === 'plan') {
      if (r.plan_id !== e.plan_id || r.assignment_ref !== e.assignment_ref ||
          r.launcher !== e.launcher || r.reviewer !== e.reviewer || !same(owner, r.owner)) conflict()
    }
    byStart.delete(r.start_receipt)
    ordered.push(e)
  }
  return { ordered, owner }
}
