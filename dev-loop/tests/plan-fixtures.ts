import { randomUUID } from 'node:crypto'
import { repo, type Fixtures } from './fixtures.js'
import type { Proof, ProofOf, Point } from '../src/rules/plans.js'

export function remember(f: Fixtures, proof: Proof) {
  const ref = randomUUID()
  f.plans.records.set(ref, structuredClone(proof))
  return ref
}

export function examplePlan(f: Fixtures, pr: number, basis_receipt: string,
                            previous_plan_id: string | null = null, expected_plan = previous_plan_id, target_epoch = 1) {
  const point: Point = { target_epoch, evidence_revision: 'S1', premise: 'scope-1',
    requirements: { ...f.state.snapshot.requirements }, items: [], decisions: [], sources: [{ source: 'docs', version: '1' }] }
  const plan_ref = remember(f, { repo_id: repo, pr, kind: 'register', target_epoch, expected_plan,
    basis_receipt, version: randomUUID(), reason: 'authorization', summary: 'check request binding',
    depth: 'detailed', unknowns: ['live launcher'], point })
  f.plans.trails.set(plan_ref, [point])
  const { generation, restore_id } = f.owner(pr)
  return { generation, restore_id, target_epoch, action: 'register', expected_plan, previous_plan_id, plan_ref, basis_receipt }
}

export function assignment(f: Fixtures, pr: number, plan_id: string, expected_plan = plan_id,
                           overrides: Partial<ProofOf<'request'>> = {}) {
  const owner = f.owner(pr)
  const proof: ProofOf<'request'> = { repo_id: repo, pr, target_epoch: 1, plan_id, expected_plan,
    kind: 'request', launcher: 'launcher', reviewer: randomUUID(), evidence_revision: 'S1',
    owner, responses: [], ...overrides }
  const assignment_ref = remember(f, proof)
  const { generation, restore_id } = owner
  return { generation, restore_id, target_epoch: proof.target_epoch, action: 'request', plan_id, expected_plan, assignment_ref }
}

export function completion(f: Fixtures, assignment_ref: string, review_request_id: string,
                           overrides: Partial<ProofOf<'result'>> = {}) {
  const { pr, plan_id, launcher, reviewer, target_epoch, evidence_revision, owner: { generation, restore_id } } =
    f.plans.records.get(assignment_ref) as ProofOf<'request'>
  const credential = randomUUID()
  f.launchers.set(credential, { ...f.state.identity, actor: launcher, role: 'plan_return', write: false,
    session: 'launch-process', grant: { pr, review_request_id, assignment_ref } })
  const result_ref = remember(f, { repo_id: repo, pr, target_epoch, plan_id, expected_plan: review_request_id,
    kind: 'result', launcher, reviewer, assignment_ref, review_request_id, evidence_revision,
    execution_id: randomUUID(), model: 'codex', read_only: true, fresh: true, complete: true,
    inputs_verified: true, verdict: 'approved', reason: 'verified', checked: ['plan'], unchecked: [],
    findings: [], questions: [], checks: [], suggestions: [], ...overrides })
  return { credential, body: { generation, restore_id, target_epoch, action: 'result', plan_id, expected_plan: review_request_id,
    review_request_id, result_ref } }
}

export function apply(f: Fixtures, pr: number, plan_id: string, approval_receipt: string, basis_receipt: string,
                      interval: Point[], from_receipt = approval_receipt) {
  const { target_epoch, evidence_revision } = interval.at(-1)!
  const applicability_ref = remember(f, { repo_id: repo, pr, target_epoch, plan_id, expected_plan: from_receipt,
    kind: 'apply', approval_receipt, from_receipt, basis_receipt, interval, evidence_revision, reason: 'within scope' })
  const { generation, restore_id } = f.owner(pr)
  return { generation, restore_id, action: 'apply', target_epoch, expected_plan: from_receipt,
    basis_receipt, plan_id, approval_receipt, applicability_ref }
}
