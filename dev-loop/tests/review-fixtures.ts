import { randomUUID as uuid } from 'node:crypto'
import type { Status, ReviewStart, ReviewLaunch, ReviewResult, ReviewInterrupt } from '../src/contracts/index.js'
import type { Proof } from '../src/rules/reviews.js'
import type { Fixtures } from './fixtures.js'

export function round(f: Fixtures, s: Status, kind: 'code'|'consistency' = 'code',
                      optional: Proof<'assignment'>['optional'] = []) {
  const { repo_id, pr, target_epoch, basis_receipt, generation } = s
  const { actor, session, device, restore_id } = f.state.owner
  const common = { target_epoch, generation, restore_id }
  const prev = s.reviews![kind]
  const code_review_id = s.reviews!.code.review_id!
  const assignment_ref = uuid()
  const request = { ...common, expected_review: prev.review_id, expected_plan: s.plan!.expected_plan,
    basis_receipt, command_id: uuid(), assignment_ref }
  const start: ReviewStart = kind === 'code' ? { ...request, kind } : { ...request, kind, code_review_id }
  const reviewer = { actor: 'codex', device, session: kind === 'code' ? uuid() : 'project-session' }
  const registered = { actor: 'starter', session: 'service', device }
  const context: Proof<'assignment'>['context'] = kind === 'code'
    ? { kind, head: s.head.sha, merge_base: s.merge_base, full_diff: true, fresh: true, inherited: false }
    : { kind, code_review_id, registered_session: reviewer.session, history_verified: true, role: 'project',
        cleanup_basis: basis_receipt }
  const environment = { context, reviewer, agent: 'codex', model: 'simulation',
    permissions: 'read_only_isolated_tests', independent: true } as const
  const responses = prev.findings.map(key => {
    const reply = { ...key, repo_id, pr, action: 'fixed' as const, reason: 'covered', ref: uuid(), version: 'v1',
      parts: [{ id: uuid(), version: 'first' }, { id: uuid(), version: 'second' }] }
    f.reviews.replies.set(reply.ref, structuredClone(reply))
    return reply
  })
  const assignment: Proof<'assignment'> = { type: 'assignment', ...environment, launcher: registered,
    repo_id, pr, target_epoch, owner: { actor, session, device, generation, restore_id },
    basis_receipt, expected_review: prev.review_id, expected_plan: request.expected_plan,
    optional, publisher: 'publisher', responses }
  f.reviews.records.set(assignment_ref, assignment)
  let returned: Proof<'result'>
  function bind(review_id: string) {
    const attempt_id = uuid()
    const grant = { pr, assignment_ref, review_request_id: review_id, attempt_id }
    const launcher = uuid(), credential = uuid()
    f.launchers.set(launcher, { ...f.state.identity, ...registered, grant, role: 'review_launcher', write: false })
    f.launchers.set(credential, { ...f.state.identity, ...reviewer, grant, role: 'review_return', write: false })
    const run = { repo_id, pr, assignment_ref, review_id, attempt_id, execution_id: uuid(), boot_id: 'boot', launcher: registered }
    const launch: ReviewLaunch = { ...common, attempt_id, launch_ref: uuid(), command_id: uuid() }
    const result: ReviewResult = { ...common, attempt_id, result_ref: uuid(), command_id: uuid() }
    const ended: ReviewInterrupt = { ...common, mode: 'ended', attempt_id, termination_ref: uuid(), command_id: uuid() }
    const permit: Proof<'launch'> = { ...run, ...environment, type: 'launch', local: true, inputs_verified: true }
    returned = { ...run, reviewer, type: 'result', coverage: context, complete: true, content_id: uuid(),
      mandatory_complete: true, verdict: 'approved', checked: ['scope'], tests: [{name:'test', outcome:'pass'}],
      unchecked: [], findings: [], suggestions: [], checks: prev.findings.map(k => ({ ...k, resolved: true, evidence: 'ok' })) }
    f.reviews.records.set(launch.launch_ref, structuredClone(permit))
    f.reviews.records.set(result.result_ref, structuredClone(returned))
    f.reviews.records.set(ended.termination_ref, { ...run, type: 'ended', reason: 'terminated', evidence: 'exit' })
    return { launch, result, ended, launcher, reviewer: credential }
  }
  function verify(receipt_id: string) {
    const post = { repo_id, pr, target_epoch, receipt_id, publisher: assignment.publisher,
      review_id: returned.review_id, content_id: returned.content_id, post_id: uuid(), version: 'v1' }
    if (!f.originalPosts.has(post.review_id)) f.originalPosts.set(post.review_id, structuredClone(post))
    for (const reply of assignment.responses)
      if (!f.originalReplies.has(reply.ref)) f.originalReplies.set(reply.ref, structuredClone(reply))
    f.reviews.posts.set(returned.review_id, { state: 'matched', original: post, observed: structuredClone(post) })
  }
  return { start, bind, verify, assignment }
}
