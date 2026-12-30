import { isDeepStrictEqual as same } from 'node:util'
import type { PoolClient } from 'pg'
import type { Input, Receipt, ReviewStart, Status } from '../contracts/index.js'
import { checkAssignment, checkLaunch, checkResult, evidence, findingKey, invalid, publication, replyChange, replyCurrent,
  type ReviewEnd, type Finding, type Post, type Proof } from '../rules/reviews.js'
import type { Access } from '../rules/sources.js'
import { Fault } from './common.js'
import { decisions } from './decisions.js'
import { sameAssignment } from './plans.js'
import type { revision } from './revisions.js'
import { reviewBasis, type ReviewBasis } from './review-basis.js'

type Current = Awaited<ReturnType<typeof revision>>
type Reviews = NonNullable<Status['reviews']>
type Kind = keyof Reviews
type Review = { repo_id: string, pr: number, review_id: string, kind: Kind }
type Start = { assignment: Proof<'assignment'>, basis: ReviewBasis, code?: Post }
type Row = {
  review_id: string, event_seq: number, kind: Kind, assignment_ref: string, proof: Start,
  plan_id: string, approval_receipt: string, applied_receipt: string | null,
  attempt_id: string | null, execution_id: string | null,
  launch_receipt: string | null, launch_ref: string, launch: Proof<'launch'> | null,
  terminal_receipt: string | null, mode: 'result' | 'ended' | 'cancel' | null,
  source_ref: string, terminal: Proof<'result' | 'ended'> | null
}
const scope = (a: Access) => [a.identity.repo_id, a.pr] as const
function unavailable(): never { throw new Fault(503, 'review_evidence') }
function conflict(): never { throw new Fault(409, 'review_conflict') }

// Select starts, not returned or visible results. Even an interruption is
// a newer start than the preceding approval. Never skip a row on source loss.
async function history(db: PoolClient, keys: readonly [string, number], receipt?: string) {
  return (await db.query<Row>(`
    SELECT r.review_id,e.event_seq,r.kind,r.assignment_ref,r.proof,r.plan_id,r.approval_receipt,r.applied_receipt,
           l.receipt_id launch_receipt,l.launch_ref,l.attempt_id,l.execution_id,
           l.proof AS launch,t.receipt_id terminal_receipt,t.mode,t.source_ref,t.proof AS terminal
    FROM reviews r
    LEFT JOIN review_launches l USING(repo_id,pr,review_id)
    LEFT JOIN review_terminals t USING(repo_id,pr,review_id)
    JOIN receipts e ON (r.repo_id,r.pr,r.review_id)=(e.repo_id,e.pr,e.receipt_id)
    WHERE r.repo_id=$1 AND r.pr=$2 AND ($3::text IS NULL OR $3 IN (r.review_id,l.receipt_id,t.receipt_id))
    ORDER BY e.event_seq`, [...keys, receipt])).rows
}

export async function checkReviewGrant(db: PoolClient, a: Access) {
  const i = a.identity
  if (i.role !== 'review_return' && i.role !== 'review_launcher') return
  const g = i.grant!
  const { rows: [row] } = await db.query<{ proof: Start, event_seq: number, mode: string, attempt_id: string }>(`
    SELECT r.proof,e.event_seq,t.mode,l.attempt_id FROM reviews r
    LEFT JOIN review_terminals t USING(repo_id,pr,review_id)
    LEFT JOIN review_launches l USING(repo_id,pr,review_id)
    JOIN receipts e ON (r.repo_id,r.pr,r.review_id)=(e.repo_id,e.pr,e.receipt_id)
    WHERE r.repo_id=$1 AND r.pr=$2 AND r.review_id=$3 AND r.assignment_ref=$4`,
  [...scope(a), g.review_request_id, g.assignment_ref])
  const role = i.role === 'review_return' ? 'reviewer' : 'launcher'
  if (!row || !same(row.proof.assignment[role], { actor: i.actor, device: i.device, session: i.session }) ||
      !sameAssignment(a, row.event_seq, row.proof.basis.owner) || !a.planOwnerAuthorized ||
      row.proof.basis.owner.restore_id !== i.restore_id ||
      (row.attempt_id && g.attempt_id !== row.attempt_id) ||
      (role === 'reviewer' && row.mode && row.mode !== 'result')) throw new Fault(403, 'forbidden')
}

function present(a: Access, ref: string, proof: object) {
  if (!same(a.reviews?.records.get(ref), proof)) unavailable()
}

function sources(a: Access, row: Row, through = row.terminal_receipt) {
  present(a, row.assignment_ref, row.proof.assignment)
  if (through === row.review_id) return
  if (row.launch) present(a, row.launch_ref, row.launch)
  if (through === row.launch_receipt) return
  if (row.source_ref && row.terminal) present(a, row.source_ref, row.terminal)
}

export async function checkReviewReceipt(db: PoolClient, a: Access, id: string) {
  const [row] = await history(db, scope(a), id)
  if (!row) unavailable()
  sources(a, row, id)
}

function posted(a: Access, row: Row) {
  if (row.terminal?.type !== 'result') conflict()
  return publication(a, row.review_id, row.terminal_receipt!, row.proof.assignment, row.terminal)
}

class MissingEvidence extends Fault {
  constructor(code: string, readonly ref: string) { super(503, code) }
}

function replyFailure(a: Access, reply: Proof<'assignment'>['responses'][number], epoch: number) {
  if (replyCurrent(a, reply, epoch)) return
  const change = replyChange(a.reviews, reply)
  return change ? new Fault(409, change) : new MissingEvidence('reply_missing', reply.ref)
}

// Replay in start order. Each check supersedes the previous decision on
// that finding, even when an older post becomes readable much later.
function pending(a: Access, rows: Row[], kind: Kind) {
  // A later approval with no checks still relies on these earlier decisions.
  const resolutions = new Map<string, { review_id: string, reply: Proof<'assignment'>['responses'][number],
    post?: Post, failure?: Fault, replyError?: Fault }>()
  const open = new Map<string, { finding: Finding, missing?: Fault }>()
  for (const row of rows) {
    const result = row.terminal
    if (row.kind !== kind || result?.type !== 'result') continue
    for (const { finding_id } of result.findings) {
      const f = { origin_id: row.review_id, finding_id }
      open.set(findingKey(f), { finding: f })
    }
    if (!result.checks.length) continue
    let failure: Fault | undefined, post: Post | undefined
    try {
      sources(a, row)
      post = posted(a, row)
    } catch (e) {
      if (!(e instanceof Fault)) throw e
      failure = e.status === 503 ? new MissingEvidence(e.code, row.review_id) : e
    }
    const replies = new Map(row.proof.assignment.responses.map(r => [findingKey(r), r]))
    for (const { origin_id, finding_id, resolved } of result.checks) {
      const finding = { origin_id, finding_id }
      const key = findingKey(finding)
      const reply = replies.get(key)
      if (!resolved || !reply) {
        resolutions.delete(key)
        open.set(key, { finding })
        continue
      }
      const replyError = replyFailure(a, reply, row.proof.basis.target_epoch)
      resolutions.set(key, { review_id: row.review_id, reply, post, failure, replyError })
      if (failure || replyError)
        open.set(key, { finding, missing: [failure, replyError].find(e => e?.status === 503) })
      else open.delete(key)
    }
  }
  // A fresh round may explicitly recheck a finding. Only operations relying
  // on its prior resolution need to wait for the missing evidence.
  function matches(responses: Finding[]) {
    const ids = new Set(responses.map(findingKey))
    for (const [key, entry] of open)
      if (entry.missing && !ids.has(key)) throw entry.missing
    return ids.size === open.size && [...open.keys()].every(key => ids.has(key))
  }
  return { findings: [...open.values()].map(entry => entry.finding), matches, resolutions }
}

// The read model and both writes must agree on whether this round can
// continue. A missing reply may be restored. A changed scope needs a new ID.
function checkInputs(a: Access, row: Row, open: ReturnType<typeof pending>) {
  sources(a, row)
  const { assignment, basis } = row.proof
  for (const r of assignment.responses) {
    const error = replyFailure(a, r, basis.target_epoch)
    if (error) throw error
  }
  if (!row.mode && !open.matches(assignment.responses)) conflict()
}

type Evaluation = { status: Reviews[Kind], post?: Post, unavailable?: Fault }

function requireCode(code?: Evaluation, expected?: Post) {
  if (code?.unavailable) throw code.unavailable
  const post = code?.post
  if (!post || (expected && !same(post, expected))) throw new Fault(409, 'code_required')
  return post
}

async function evaluate(db: PoolClient, a: Access, current: Current, rows: Row[], kind: Kind,
                        answers: Awaited<ReturnType<typeof decisions>>, plan?: Status['plan'],
                        code?: Evaluation, open = pending(a, rows, kind)): Promise<Evaluation> {
  const r = rows.findLast(r => r.kind === kind)
  const { findings } = open
  const result = r?.terminal?.type === 'result' ? r.terminal : undefined
  function describe(state: string, reason: string, next: string, post?: Post, source?: string) {
    const usable = Boolean(post)
    const status: Reviews[Kind] = { state, reason, next, usable, findings, review_id: r?.review_id ?? null,
      blockers: usable ? [] : [{ code: reason, source: source ?? r?.review_id ?? kind, until: next }],
      ...(r && { plan_id: r.proof.basis.plan_id, reviewer: r.proof.assignment.reviewer.actor }),
      ...(r?.launch_receipt && { launch_receipt: r.launch_receipt }),
      ...(r?.terminal_receipt && { terminal_receipt: r.terminal_receipt }),
      ...(r?.proof.code && { code_review_id: r.proof.code.review_id }),
      ...(result && { verdict: result.verdict }) }
    return { status, post }
  }
  const nextStart = plan?.state !== 'approved' ? plan?.next ?? 'register'
    : kind === 'consistency' && !code?.post ? 'check_code' : 'review_start'
  if (!r) return describe('none', 'not_started', nextStart)
  if (r.mode && !result) return describe('interrupted', r.mode, nextStart)
  const assigned = sameAssignment(a, r.event_seq, r.proof.basis.owner)
  // Expiration is not proof that an old process has stopped. Preserve the
  // open round without offering a launch or cancellation to another owner.
  if (!assigned && !r.mode) return describe('held', 'review_end_unknown', 'verify_termination')
  if (plan?.state === 'held') return describe('held', plan.reason, plan.next)
  if (!assigned) return describe('held', 'assignment_changed', nextStart)
  try {
    if (kind === 'consistency') requireCode(code, r.proof.code)
    await reviewBasis(db, a, current, r.proof.assignment.optional, r.proof.basis, answers, plan)
    checkInputs(a, r, open)
    if (!result) return r.launch ? describe('running', 'await_result', 'review_result')
      : describe('ready', 'await_launch', 'review_launch')
    const post = posted(a, r)
    // An approval relies on every earlier finding being verifiably closed.
    if (result.verdict !== 'approved' || !open.matches([]))
      return describe('changes_requested', 'open_findings', 'respond')
    return describe('approved', 'verified', kind === 'code' ? 'check_consistency' : 'final_inputs', post)
  } catch (e) {
    if (!(e instanceof Fault)) throw e
    if (e.status === 503) {
      const unavailable = e instanceof MissingEvidence ? e : new MissingEvidence(e.code, r.review_id)
      const next = e.code === 'reply_missing' ? 'verify_reply' : 'restore_evidence'
      return { ...describe('held', e.code, next, undefined, unavailable.ref), unavailable }
    }
    const inspect = ['post_unknown', 'post_ambiguous', 'post_unattempted'].includes(e.code)
    return describe('held', e.code, inspect ? 'verify_post'
      : !r.mode ? 'review_interrupt' : e.code === 'code_required' ? 'check_code' : 'review_start')
  }
}

export async function reviewStatus(db: PoolClient, a: Access, current: Current,
                                   answers: Awaited<ReturnType<typeof decisions>>, plan?: Status['plan']) {
  const rows = await history(db, scope(a))
  const first = pending(a, rows, 'code'), second = pending(a, rows, 'consistency')
  const code = await evaluate(db, a, current, rows, 'code', answers, plan, undefined, first)
  const consistency = await evaluate(db, a, current, rows, 'consistency', answers, plan, code, second)
  const reviews = { code: code.status, consistency: consistency.status }
  // A new round supersedes an approval, but it cannot resolve the delivery
  // of an earlier post. Keep those references separate from usability.
  for (const row of rows) {
    const state = a.reviews?.posts.get(row.review_id)?.state
    const latest = reviews[row.kind]
    if (row.mode === 'result' && (state === 'unknown' || state === 'ambiguous') &&
        !latest.blockers.some(b => b.source === row.review_id && b.code === 'post_' + state))
      latest.blockers.push({ code: 'post_' + state, source: row.review_id, until: 'verify_post' })
  }
  const active = rows.find(r => !r.mode)
  const canCancel = !!active && !active.launch && sameAssignment(a, active.event_seq, active.proof.basis.owner)
  const resolutions = [...first.resolutions.values(), ...second.resolutions.values()]
  // A failed prerequisite can short-circuit evaluation before the other
  // result's own evidence is read. A report needs both sets of sources.
  const latest = rows.filter(r => r.review_id === reviews[r.kind].review_id)
  const missingSources: string[] = []
  for (const row of latest) {
    if (row.mode !== 'result' || reviews[row.kind].usable) continue
    try { sources(a, row) }
    catch (e) {
      if (!(e instanceof Fault) || e.status !== 503) throw e
      missingSources.push(row.review_id)
    }
  }
  const bases = latest.map(r => r.proof.basis)
  return { reviews, canCancel, busy: !!active, code, consistency, resolutions, bases, missingSources }
}

type Change = { details: Partial<Receipt>, save: () => Promise<void> }

function matchesAttempt(row: Row, p: Proof<'launch'|'result'|'ended'>) {
  if (p.review_id !== row.review_id || p.assignment_ref !== row.assignment_ref) return false
  const launch = row.launch
  if (p.type === 'launch') return !launch
  return !!launch && p.repo_id === launch.repo_id && p.pr === launch.pr &&
    p.review_id === launch.review_id && p.assignment_ref === launch.assignment_ref &&
    p.attempt_id === row.attempt_id && p.execution_id === row.execution_id &&
    p.attempt_id === launch.attempt_id && p.execution_id === launch.execution_id && p.boot_id === launch.boot_id &&
    same(p.launcher, launch.launcher) && same(p.launcher, row.proof.assignment.launcher) &&
    (p.type !== 'ended' || p.reason !== 'boot_ended' || launch.local)
}

function terminal(db: PoolClient, { repo_id, pr, review_id, kind }: Review, id: string,
                  proof?: Proof<'result'|'ended'>, ref?: string): Change {
  const keys = [repo_id, pr, review_id]
  const mode = proof?.type ?? 'cancel'
  const result = proof?.type === 'result' ? proof : undefined
  return { details: { repo_id, pr, review_id, review_kind: kind, mode,
    ...(proof && { attempt_id: proof.attempt_id, execution_id: proof.execution_id }),
    ...(result && { reviewer: result.reviewer.actor, verdict: result.verdict, result_ref: ref }),
    ...(mode === 'ended' && { termination_ref: ref }) },
    save: async () => {
      await db.query('INSERT INTO review_terminals VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [...keys, id, proof?.attempt_id, mode, result?.verdict, ref, proof ?? {}])
      if (!result) return
      for (const f of [...result.checks, ...result.findings])
        await db.query('INSERT INTO review_findings VALUES ($1,$2,$3,$4,$5,$6)',
          [...keys, 'origin_id' in f ? f.origin_id : review_id, f.finding_id, f])
    } }
}

// The claiming transaction holds the PR lock. Match the expired assignment
// and its original permit without granting either owner the launcher's role.
export async function recoverReview(db: PoolClient, access: Access,
                                    args: Review & Pick<ReviewBasis, 'target_epoch'|'basis_receipt'|'owner'>,
                                    end: ReviewEnd, receipt: string) {
  const { repo_id, pr, review_id, kind, target_epoch, basis_receipt, owner } = args
  const [row] = await history(db, [repo_id, pr], review_id)
  if (!row || row.review_id !== review_id || row.kind !== kind || row.mode) conflict()
  sources(access, row)
  const { assignment, basis } = row.proof
  if (assignment.repo_id !== repo_id || assignment.pr !== pr || assignment.context.kind !== kind ||
      assignment.target_epoch !== target_epoch || basis.target_epoch !== target_epoch ||
      assignment.basis_receipt !== basis_receipt || basis.basis_receipt !== basis_receipt ||
      !same(assignment.owner, owner) || !same(basis.owner, owner) || basis.plan_id !== row.plan_id ||
      basis.approval_receipt !== row.approval_receipt || (basis.applied_receipt ?? null) !== row.applied_receipt ||
      assignment.expected_plan !== (row.applied_receipt ?? row.approval_receipt)) conflict()
  if (end.mode === 'cancel') {
    if (row.launch_receipt) conflict()
    return terminal(db, args, receipt).save()
  }
  const p = end.proof
  if (end.launch_receipt !== row.launch_receipt || p.repo_id !== repo_id || p.pr !== pr || !matchesAttempt(row, p)) conflict()
  present(access, end.termination_ref, p)
  return terminal(db, args, receipt, p, end.termination_ref).save()
}

export async function prepareReview(db: PoolClient, input: Input, a: Access, current: Current | undefined,
                                    id: string): Promise<Change> {
  const b = input.body!
  const rows = await history(db, scope(a))
  const { repo_id, pr } = input
  const args = scope(a)
  const active = rows.find(r => !r.mode)
  const kind = input.op === 'review_start' ? (b as ReviewStart).kind : active?.kind
  if (!kind) conflict()
  const start = input.op === 'review_start'
  const review_id = start ? id : input.id!
  const review = { repo_id, pr, review_id, kind }
  const details = { repo_id, pr, review_id, review_kind: kind }
  const keys = [...args, review_id]
  if (!start && (!active || active.review_id !== review_id || active.proof.basis.target_epoch !== b.target_epoch ||
      !sameAssignment(a, active.event_seq, active.proof.basis.owner))) conflict()
  const launch = active?.launch
  // Closing an old execution never grants permission to work on the new target.
  if ('mode' in b && b.mode === 'cancel') {
    if (launch) conflict()
    return terminal(db, review, id)
  }
  function attempt(ref: string, type: 'launch'|'result'|'ended') {
    if (!active || !('attempt_id' in b) || (type === 'launch' ? launch : !launch)) conflict()
    const p = evidence(a, ref, type)
    if (p.type === 'assignment' || p.attempt_id !== b.attempt_id || !matchesAttempt(active, p)) invalid()
    return p
  }
  if ('termination_ref' in b) {
    const p = attempt(b.termination_ref, 'ended')
    if (p.type !== 'ended') invalid()
    return terminal(db, review, id, p, b.termination_ref)
  }

  if (!current) conflict()
  let code: Post | undefined
  if (kind === 'consistency') {
    const answers = await decisions(db, a, current.epoch)
    const evaluated = await evaluate(db, a, current, rows, 'code', answers)
    code = requireCode(evaluated, active?.proof.code)
  }
  const open = pending(a, rows, kind)
  if ('expected_review' in b) {
    if (active || (rows.findLast(r => r.kind === kind)?.review_id ?? null) !== b.expected_review ||
        b.basis_receipt !== current.basis?.receipt_id ||
        (b.kind === 'consistency' && b.code_review_id !== code?.review_id)) conflict()
    const assignment = checkAssignment(a, b)
    if (!open.matches(assignment.responses)) invalid()
    if (rows.some(r => (kind === 'code' || r.kind === 'code') &&
        r.proof.assignment.reviewer.session === assignment.reviewer.session)) invalid()
    const basis = await reviewBasis(db, a, current, assignment.optional)
    if (b.expected_plan !== (basis.applied_receipt ?? basis.approval_receipt)) conflict()
    const proof: Start = { assignment, basis, ...(code && { code }) }
    return { details: { ...details, plan_id: basis.plan_id, basis_receipt: b.basis_receipt,
      assignment_ref: b.assignment_ref, reviewer: assignment.reviewer.actor, code_review_id: code?.review_id },
      save: async () => {
        await db.query('INSERT INTO reviews VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
          [...keys, kind, b.expected_review, b.target_epoch, basis.plan_id, basis.approval_receipt,
            basis.applied_receipt, code?.review_id, b.assignment_ref, proof])
        const inputs = [...basis.inputs]
        if (code) inputs.push({receipt_id: code.receipt_id, role: 'code_result'})
        await db.query(`INSERT INTO review_inputs SELECT $1,$2,$3,x.receipt_id,x.role
          FROM jsonb_to_recordset($4::jsonb) AS x(receipt_id text,role text)`, [...keys, JSON.stringify(inputs)])
      } }
  }
  if (!active) conflict()
  const { assignment, basis } = active.proof
  await reviewBasis(db, a, current, assignment.optional, basis)
  checkInputs(a, active, open)
  if ('launch_ref' in b) {
    const p = attempt(b.launch_ref, 'launch')
    if (p.type !== 'launch') invalid()
    checkLaunch(p, assignment)
    return { details: { ...details, attempt_id: b.attempt_id, execution_id: p.execution_id, launch_ref: b.launch_ref },
      save: async () => {
        await db.query('INSERT INTO review_launches VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [...keys, id, b.attempt_id, p.execution_id, b.launch_ref, p])
      } }
  }
  if (!('result_ref' in b)) invalid()
  const p = attempt(b.result_ref, 'result')
  if (p.type !== 'result') invalid()
  checkResult(p, assignment)
  return terminal(db, review, id, p, b.result_ref)
}
