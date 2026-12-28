import { isDeepStrictEqual as same } from 'node:util'
import type { PoolClient } from 'pg'
import type { Receipt, Report, Status } from '../contracts/index.js'
import type { Point } from '../rules/plans.js'
import { checkRuns, readBundle, sameChecks, targetOf, validManifest,
  type Bundle, type Checks, type Resolution } from '../rules/reports.js'
import type { Access } from '../rules/sources.js'
import { Fault } from './common.js'
import { decisions, describe } from './decisions.js'
import { planContext, sameAssignment } from './plans.js'
import { changedInputs, continuous, reviewBasis, type ReviewBasis } from './review-basis.js'
import { reviewStatus } from './reviews.js'
import type { revision } from './revisions.js'

type Current = Awaited<ReturnType<typeof revision>>
type Blocker = Status['report']['blockers'][number]
type Saved = {
  ref: string, version: string, basis: ReviewBasis, posts: Pick<Bundle, 'code'|'consistency'>,
  resolutions: Resolution[], checks: Checks, optional: Bundle['optional'],
  planItems: Point['items'], reviewItems: ReviewBasis['items']
}
type Row = { report_id: string, event_seq: number, proof: Saved, replaced_by?: string }
type Context = Awaited<ReturnType<typeof reportContext>>
function conflict(): never { throw new Fault(409, 'report_conflict') }
function invalid(): never { throw new Fault(422, 'invalid_report') }
function unavailable(): never { throw new Fault(503, 'report_unavailable') }

async function latest(db: PoolClient, a: Access) {
  const { rows } = await db.query<Row>(`
    SELECT r.report_id,e.event_seq,r.proof,t.sync_receipt AS replaced_by FROM reports r JOIN receipts e
      ON (r.repo_id,r.pr,r.report_id)=(e.repo_id,e.pr,e.receipt_id)
    LEFT JOIN targets t ON (t.repo_id,t.pr,t.target_epoch)=(r.repo_id,r.pr,r.target_epoch::bigint+1)
    WHERE r.repo_id=$1 AND r.pr=$2 ORDER BY e.event_seq DESC LIMIT 1`, [a.identity.repo_id, a.pr])
  return rows.at(0)
}

// A historical receipt attests to the edition accepted at the time.
// It grants no capability, and does not depend on today's test results.
export async function checkReportReceipt(db: PoolClient, a: Access, id: string) {
  const { rows: [row] } = await db.query<Pick<Row, 'report_id' | 'proof'>>(
    'SELECT report_id,proof FROM reports WHERE repo_id=$1 AND pr=$2 AND report_id=$3',
    [a.identity.repo_id, a.pr, id])
  if (!row || readBundle(a, row.proof.ref, true).version !== row.proof.version) unavailable()
}

export async function reportContext(db: PoolClient, a: Access, current: Current) {
  const answers = await decisions(db, a, current.epoch)
  const state = describe(answers, current.changed, current.pending)
  const position = await planContext(db, a, current, answers)
  const { plan } = position
  const review = await reviewStatus(db, a, current, answers, plan)
  const { code, consistency, busy } = review
  const blockers: Blocker[] = state.blockers.map(b => {
    const refusal = state.declines.find(d => d.request_id + '/' + d.item_id === b.source)
    return refusal ? { ...b, source: refusal.receipt_id } : b
  })
  if (plan?.state !== 'approved') blockers.push({ code: plan?.reason ?? 'plan_required',
    source: plan?.expected_plan ?? 'plan', until: plan?.next ?? 'register' })
  // The public review may also list unrelated earlier deliveries to inspect.
  // Only the actual prerequisites of this pair can prevent registration.
  for (const r of [code, consistency]) {
    if (!r.post) blockers.push(r.status.blockers[0])
  }
  let failure = code.unavailable ?? consistency.unavailable
  if (plan?.reason === 'plan_evidence') failure = new Fault(503, 'plan_evidence')
  for (const source of review.missingSources) {
    failure = new Fault(503, 'review_evidence')
    blockers.push({ code: failure.code, source, until: 'restore_evidence' })
  }
  const last = await latest(db, a)
  // Look at the actual publications, even if evaluation stopped at a missing
  // prerequisite (e.g. consistency couldn't read the code verdict).
  const posts = [review.code.status, review.consistency.status].flatMap(s =>
    s.terminal_receipt && s.verdict && s.review_id ? [s.review_id] : [])
  for (const id of new Set([...posts, ...review.resolutions.map(r => r.review_id)])) {
    const currentPost = a.reviews?.posts.get(id)
    if (!currentPost || currentPost.state === 'unavailable') {
      blockers.push({ code: 'post_unavailable', source: id, until: 'restore_evidence' })
      failure = new Fault(503, 'post_unavailable')
    } else if (currentPost.state === 'unknown' || currentPost.state === 'ambiguous') {
      blockers.push({ code: 'post_' + currentPost.state, source: id, until: 'verify_post' })
    }
  }
  const resolutions: Resolution[] = []
  for (const entry of review.resolutions) {
    const { reply, post, failure: error, review_id } = entry
    if (entry.replyError) {
      const { code, status } = entry.replyError
      if (status === 503) failure = entry.replyError
      blockers.push({ code, source: code === 'decision_changed' ? reply.decision!.source : reply.ref,
        until: status === 503 ? 'verify_reply' : 'review_start' })
    }
    if (error || !post) {
      if (error?.status === 503) failure = error
      const code = error?.code ?? 'post_unavailable'
      const uncertain = ['post_unknown', 'post_ambiguous', 'post_unattempted'].includes(code)
      blockers.push({ code, source: review_id,
        until: error?.status === 503 ? 'restore_evidence' : uncertain ? 'verify_post' : 'review_start' })
      continue
    }
    const { origin_id, finding_id, ref, version, parts, decision } = reply
    resolutions.push({ origin_id, finding_id, post, ref, version, parts,
      ...(decision && { decision: { source: decision.source, version: decision.version } }) })
  }
  if (last) {
    const fixed = new Map(savedPosts(last.proof).map(p => [p.review_id, p]))
    for (const post of [code.post, consistency.post, ...resolutions.map(r => r.post)]) {
      if (post && fixed.has(post.review_id) && !same(fixed.get(post.review_id), post))
        blockers.push({ code: 'post_changed', source: post.review_id, until: 'review_start' })
    }
  }
  let checks: Checks | undefined
  if (last || a.reports?.checks.has(a.pr) ||
      (code.status.verdict === 'approved' && consistency.status.verdict === 'approved')) {
    try { checks = checkRuns(a, current.epoch) }
    catch (e) {
      if (!(e instanceof Fault)) throw e
      if (e.status === 503) failure = e
      blockers.push({ code: e.code, source: 'checks', until: e.status === 503 ? 'restore_evidence' : 'run_checks' })
    }
  }
  const ready = !busy && !blockers.length && !!code.post && !!consistency.post && !!checks
  return { answers, state, position, review, checks, blockers, ready, failure, resolutions, last }
}

function savedPosts({ posts, resolutions }: Saved) {
  return [posts.code, posts.consistency, ...resolutions.map(r => r.post)]
}

function sameMembers(left: unknown[], right: unknown[]) {
  return Array.isArray(left) && left.length === right.length && same(new Set(left), new Set(right))
}

export async function prepareReport(db: PoolClient, a: Access, current: Current, body: Report, id: string) {
  const ctx = await reportContext(db, a, current)
  const { position, answers, review, checks, resolutions } = ctx
  const { code, consistency } = review
  if ((ctx.last?.report_id ?? null) !== body.expected_report || body.expected_plan !== position.plan?.expected_plan ||
      body.basis_receipt !== current.basis?.receipt_id || code.status.review_id !== body.code_review_id ||
      consistency.status.review_id !== body.consistency_review_id) conflict()
  if (ctx.failure) throw ctx.failure
  if (!ctx.ready || !code.post || !consistency.post || !checks || !position.point) conflict()
  const ref = body.report_ref
  const b = readBundle(a, ref)
  if (!validManifest(b) || a.reports!.revoked.has(ref)) invalid()
  const basis = await reviewBasis(db, a, current, b.optional, undefined, answers, position.plan)
  const posts = { code: code.post, consistency: consistency.post }
  const adopted = basis.items.map(({ request_id, item_id, item_epoch, reply }) => {
    if (!reply || reply.answer === 'decline') invalid()
    return { request_id, item_id, item_epoch, receipt_id: reply.receipt_id, decision_ref: reply.decision_ref,
      ...(reply.answer === 'accept_measurement' &&
        { start_receipt: reply.start_receipt, measurement_receipt: reply.measurement_receipt }) }
  })
  const { optional, answers: entries, closures, resolutions: supplied, version, content_hash, checks: bound, ...fixed } = b
  if (optional.some(i => answers.active.get(i.request_id)?.items.get(i.item_id)?.required !== false) ||
      !sameMembers(entries, adopted) || !sameMembers(closures, answers.closures.map(c => c.receipt_id)) ||
      !sameMembers(supplied, resolutions) ||
      !sameChecks(bound, checks) || !same(fixed, { ...targetOf(a, current.epoch), ...posts, owner: basis.owner,
        basis_receipt: basis.basis_receipt, previous_id: body.expected_report, plan_id: basis.plan_id,
        approval_receipt: basis.approval_receipt, expected_plan: body.expected_plan })) invalid()
  const proof: Saved = { ref, version, basis, posts, checks, resolutions, optional,
    planItems: position.point.items, reviewItems: review.bases.flatMap(r => r.items) }
  const { repo_id, pr } = b
  const details: Partial<Receipt> = { report_id: id, report_ref: ref, repo_id, pr, plan_id: basis.plan_id,
    basis_receipt: basis.basis_receipt, plan_version: basis.plan_version,
    code_review_id: code.post.review_id, consistency_review_id: consistency.post.review_id }
  return { details, save: async () => {
    const key = [repo_id, pr, id]
    await db.query(`INSERT INTO reports (repo_id,pr,report_id,previous_id,target_epoch,code_review_id,
      consistency_review_id,proof) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [...key, body.expected_report, current.epoch, code.post!.review_id, consistency.post!.review_id, proof])
    const inputs = [...basis.inputs]
    for (const [role, post] of Object.entries(posts)) {
      inputs.push({ role, receipt_id: post.review_id }, { role: role + '_result', receipt_id: post.receipt_id })
    }
    for (const { post, origin_id } of resolutions) inputs.push(
      { role: 'finding', receipt_id: origin_id }, { role: 'resolution', receipt_id: post.review_id },
      { role: 'resolution_result', receipt_id: post.receipt_id })
    await db.query(`INSERT INTO report_inputs
      SELECT DISTINCT $1::text,$2::integer,$3::text,receipt_id,role
      FROM jsonb_to_recordset($4) AS i(receipt_id text, role text)`, [...key, JSON.stringify(inputs)])
  } }
}

function resume(held: Blocker[], changed: Blocker[] = []) {
  // The first occurrence points to the earliest affected step (plan, review, report).
  const unique = new Map<string, Blocker>()
  for (const b of [...changed, ...held]) {
    const key = b.code + '/' + b.source
    if (!unique.has(key)) unique.set(key, b)
  }
  const blockers = [...unique.values()]
  // Historical reasons explain invalidation. Only current dependencies
  // can require another action after their replacements have been verified.
  const prerequisite = held.find(b => b.code === 'review_end_unknown')
    ?? held.find(b => b.code === 'target_changed' || b.code === 'issue_changed')
    ?? held.find(b => ['verify_post', 'verify_reply', 'restore_source', 'restore_evidence'].includes(b.until))
    ?? held.find(b => b.code === 'declined' || b.code === 'unanswered')
    ?? held.find(b => b.until === 'register' || b.until === 'apply' || b.until === 'review_interrupt')
    ?? held.find(b => b.until === 'review_launch' || b.until === 'review_result')
    ?? held.find(b => ['post_changed', 'post_removed', 'post_mismatch', 'reply_changed', 'decision_changed'].includes(b.code))
  return { blockers, next: prerequisite?.until ?? held[0]?.until ?? blockers[0]?.until ?? 'report' }
}

// Confirmed changes are independent of the availability of other evidence.
// Keep their sources even if a plan or either review currently short-circuits.
export async function reportStatus(db: PoolClient, a: Access, current: Current, ctx: Context): Promise<Status['report']> {
  const { position, review, answers, last } = ctx
  const held = [...ctx.blockers]
  if (!last) return { report_id: null, state: 'none', usable: false, reason: 'not_registered', ...resume(held) }
  const { report_id, proof } = last
  const { basis, posts, ref, version } = proof
  const { target_epoch, plan_id, plan_version, snapshot: { head, base, merge_base } } = basis
  const changed: Blocker[] = []
  const stale = (code: string, source: string, until = 'report') => changed.push({ code, source, until })
  if (current.epoch !== target_epoch) stale('target_replaced', last.replaced_by ?? unavailable(), 'review_start')
  if (!sameAssignment(a, last.event_seq, basis.owner)) stale('owner_changed', 'owner', 'register')
  if (position.request !== basis.review_request_id || position.approval !== basis.approval_receipt ||
      position.plan?.plan_id !== plan_id) stale('plan_replaced', position.request ?? position.plan?.expected_plan ?? 'plan', 'request')
  let from = basis.applied_receipt ?? basis.approval_receipt
  for (const step of position.applications) {
    if (step.from_receipt !== from) continue
    if (step.interval.some(p => changedInputs(step.interval[0], p)))
      stale('plan_inputs_changed', step.id, 'review_start')
    from = step.id
  }
  if (position.plan?.reason === 'premise_changed' || position.plan?.reason === 'decision_changed')
    stale(position.plan.reason, position.plan.expected_plan, 'register')
  for (const kind of ['code', 'consistency'] as const) {
    const latest = review[kind].status.review_id
    if (latest !== posts[kind].review_id) stale('review_replaced', latest ?? kind)
  }
  for (const post of savedPosts(proof)) {
    const observed = a.reviews?.posts.get(post.review_id)
    if (observed?.state === 'changed' || observed?.state === 'removed' ||
        (observed?.state === 'matched' && (!same(post, observed.original) || !same(post, observed.observed)))) {
      stale('post_changed', post.review_id, 'review_start')
    }
  }

  for (const saved of proof.resolutions) {
    const change = a.reviews?.changedReplies.get(saved.ref)
    if (change) stale(change, change === 'decision_changed' && saved.decision ? saved.decision.source : saved.ref, 'review_start')
  }
  const original = new Set(basis.inputs.map(i => i.receipt_id))
  for (const req of answers.registrations.values()) {
    if (!original.has(req.receipt_id) && [...req.items.values()].some(i => i.required))
      stale('required_added', req.receipt_id, 'review_start')
  }
  const inspect = (item: Point['items'][number], until: string) => {
    const request = answers.active.get(item.request_id)
    if (!request) {
      const closed = answers.closures.find(c => c.request_id === item.request_id)
      if (closed) stale('request_closed', closed.receipt_id, until)
      return
    }
    const entry = request.items.get(item.item_id)
    if (entry && entry.item_epoch !== item.item_epoch) {
      const revision = entry.revisions?.find(v => v.prior_epoch === item.item_epoch)
      stale('item_revised', revision?.receipt_id ?? request.receipt_id, until)
      return
    }
    return entry
  }
  for (const item of proof.planItems) inspect(item, 'register')
  function inspectAnswers(items: ReviewBasis['items'], until: string) {
    for (const item of items) {
      const entry = inspect(item, until)
      if (!entry || entry.detached) continue
      const reply = entry.reply
      if (reply?.answer === 'decline' && reply.proposal_ref && reply.receipt_id !== item.reply?.receipt_id) {
        held.push({ code: 'declined', source: reply.receipt_id, until: 'accept_revision_or_withdraw' })
        const prior = [...answers.replyChain(reply)][1]
        if (!continuous(answers, item.reply, prior)) stale('answer_changed', prior?.receipt_id ?? item.request_id, until)
      } else if (!continuous(answers, item.reply, reply)) {
        stale('answer_changed', reply?.receipt_id ?? item.request_id, until)
      }
    }
  }
  inspectAnswers(proof.reviewItems, 'review_start')
  inspectAnswers(basis.items, 'report')

  const runs = a.reports?.checks.get(a.pr)
  if (runs && !held.some(b => b.code === 'checks_unavailable') && !sameChecks(runs, proof.checks))
    stale('checks_changed', 'checks', ctx.checks ? 'report' : 'run_checks')
  if (a.reports?.revoked.has(ref)) stale('report_revoked', ref)
  else {
    try { readBundle(a, ref, true) }
    catch (e) {
      if (!(e instanceof Fault)) throw e
      held.push({ code: e.code, source: ref, until: 'restore_evidence' })
    }
  }
  if (!changed.length && !held.length && ctx.ready) {
    try {
      await reviewBasis(db, a, current, proof.optional, basis, answers, position.plan)
    } catch (e) {
      if (!(e instanceof Fault)) throw e
      held.push({ code: e.code, source: report_id, until: 'restore_evidence' })
    }
  }
  const { blockers, next } = resume(held, changed)
  const state = changed.length ? 'stale' : blockers.length ? 'held' : 'valid'
  return { report_id, report_ref: ref, version, target_epoch, head, base, merge_base, plan_id, plan_version,
    code_review_id: posts.code.review_id, consistency_review_id: posts.consistency.review_id,
    state, usable: state === 'valid', blockers, reason: blockers[0]?.code ?? 'verified',
    next: state === 'valid' ? 'present' : ctx.ready && changed.length ? 'report' : next }
}
