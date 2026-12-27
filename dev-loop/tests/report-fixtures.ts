import { randomUUID as uuid } from 'node:crypto'
import type { Body, Op, Receipt, Report, Status } from '../src/contracts/index.js'
import { digest } from '../src/operations/common.js'
import type { Bundle, Checks, Resolution, Selection } from '../src/rules/reports.js'
import { findingKey } from '../src/rules/reviews.js'
import type { Fixtures } from './fixtures.js'
import { assignment, completion, examplePlan } from './plan-fixtures.js'
import { round } from './review-fixtures.js'

type Call = (op: Op, body?: Body, id?: string, who?: string) => Promise<Receipt>
export async function approved(f: Fixtures, call: Call, status: () => Promise<Status>) {
  const { pr, basis_receipt } = await status()
  const plan = examplePlan(f, pr, basis_receipt)
  const register = (body: object, who?: string) => call('plan', { command_id: uuid(), ...body } as Body, undefined, who)
  const request = assignment(f, pr, (await register(plan)).receipt_id)
  const result = completion(f, request.assignment_ref, (await register(request)).receipt_id)
  await register(result.body, result.credential)
  for (const kind of ['code', 'consistency'] as const) {
    const r = round(f, await status(), kind)
    const id = (await call('review_start', r.start)).receipt_id
    const b = r.bind(id)
    await call('review_launch', b.launch, id, b.launcher)
    r.verify((await call('review_result', b.result, id, b.reviewer)).receipt_id)
  }
  return plan
}

export function passing(s: Status): Checks {
  const { repo_id, pr, target_epoch, head, base, merge_base } = s
  const scope = { repo_id, pr, target_epoch, head, base, merge_base }
  const required = [{ name: 'ci', version: '1' }], suite = { name: 'all', version: '1' }
  return { ...scope, required, suite, revision: uuid(), results: [...required, suite].map(spec =>
    ({ ...scope, ...spec, outcome: 'pass', run_id: uuid(), result_version: '1' })) }
}

// Construct a manifest from the caller's IDs and the synthetic publisher's records.
export function report(f: Fixtures, s: Status, optional: Selection[] = []): Report {
  const { repo_id, pr, target_epoch, head, base, merge_base, basis_receipt } = s
  const { expected_plan, plan_id, approval_receipt } = s.plan!
  const { generation, restore_id, session, device, actor } = f.state.owner
  const code_review_id = s.reviews!.code.review_id!, consistency_review_id = s.reviews!.consistency.review_id!
  function post(id: string) {
    const p = f.reviews.posts.get(id)
    if (p?.state !== 'matched') throw Error('missing synthetic post')
    return p.original
  }
  const resolutions = new Map<string, Resolution>()
  for (const rec of f.reviews.records.values()) {
    if (rec.type !== 'result' || rec.pr !== pr) continue
    const assignment = f.reviews.records.get(rec.assignment_ref)
    if (assignment?.type !== 'assignment') continue
    for (const check of rec.checks) {
      const key = findingKey(check)
      const publication = f.reviews.posts.get(rec.review_id)
      if (!check.resolved || publication?.state !== 'matched') { resolutions.delete(key); continue }
      const { origin_id, finding_id, ref, version, parts, decision } =
        assignment.responses.find(r => findingKey(r) === key)!
      resolutions.set(key, { origin_id, finding_id, ref, version, parts, post: publication.original,
        ...(decision && { decision: { source: decision.source, version: decision.version } }) })
    }
  }
  const answers = s.answers.filter(a => s.requests.find(r => r.request_id === a.request_id)!
    .items.find(i => i.item_id === a.item_id)!.required ||
    optional.some(i => i.request_id === a.request_id && i.item_id === a.item_id)).map(a => ({
      request_id: a.request_id, item_id: a.item_id, item_epoch: a.item_epoch, decision_ref: a.decision_ref,
      receipt_id: a.receipt_id, ...(a.answer === 'accept_measurement' &&
        { measurement_receipt: a.measurement_receipt, start_receipt: a.start_receipt }),
    }))
  const checks = f.reports.checks.get(pr) ?? passing(s)
  f.reports.checks.set(pr, checks)
  const expected_report = s.report.report_id
  const bundle: Bundle = {
    repo_id, pr, target_epoch, head, base, merge_base, version: uuid(),
    content_hash: digest({ scope: 'all changes', risks: 'synthetic', impact: 'test only',
      unchecked: ['external posting disabled'], rollback: 'restore prior distribution', answers }),
    owner: { generation, restore_id, session, device, actor }, previous_id: expected_report, basis_receipt,
    expected_plan, plan_id, approval_receipt: approval_receipt!, code: post(code_review_id),
    consistency: post(consistency_review_id), resolutions: [...resolutions.values()], optional, answers,
    closures: s.closures.map(c => c.receipt_id), checks,
  }
  for (const p of [bundle.code, bundle.consistency, ...bundle.resolutions.map(r => r.post)])
    if (!f.originalPosts.has(p.review_id)) f.originalPosts.set(p.review_id, structuredClone(p))
  f.observeReports(pr)
  const report_ref = digest(bundle)
  f.reports.records.set(report_ref, structuredClone(bundle))
  return { command_id: uuid(), target_epoch, generation, restore_id, basis_receipt, expected_report,
    expected_plan, code_review_id, consistency_review_id, report_ref }
}
