import { isDeepStrictEqual as same } from 'node:util'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { Id, PositiveInt, RepoId, strict, TargetSnapshot } from '../contracts/index.js'
import { digest, Fault } from '../operations/common.js'
import type { Access } from './sources.js'
import type { ownerKey } from './plans.js'
import type { Post } from './reviews.js'

const target = { repo_id: RepoId, pr: PositiveInt, target_epoch: PositiveInt,
  head: TargetSnapshot.properties.head, base: TargetSnapshot.properties.base, merge_base: TargetSnapshot.properties.merge_base }
const requirement = { name: Id, version: Id }
const checks = strict({
  ...target, revision: Id, suite: strict(requirement), required: Type.Array(strict(requirement)),
  results: Type.Array(strict({ ...target, ...requirement, run_id: Id, result_version: Id, outcome: Id })),
})
export type Checks = Static<typeof checks>
export type Selection = { request_id: string, item_id: string }
export type Adoption = Selection & { item_epoch: number, receipt_id: string, decision_ref: string,
  measurement_receipt?: string, start_receipt?: string }
export type Resolution = { origin_id: string, finding_id: string, post: Post, ref: string, version: string,
  parts: { id: string, version: string }[], decision?: { source: string, version: string } }

// Only a trusted resolver supplies the manifest of a redacted, synthetic document.
// The content address binds a retry to the same edition, even across restarts.
type Target = ReturnType<typeof targetOf>
export type Bundle = Target & {
  version: string, content_hash: string, owner: NonNullable<ReturnType<typeof ownerKey>>, previous_id: string | null,
  basis_receipt: string, plan_id: string, approval_receipt: string, expected_plan: string,
  code: Post, consistency: Post, resolutions: Resolution[], optional: Selection[],
  answers: Adoption[], closures: string[], checks: Checks
}
export type ReportSources = {
  records: Map<string, Bundle>
  revoked: Set<string>
  // One current observation per PR. A changed result, withdrawal or replacement
  // advances revision permanently. Unavailable observations have no entry.
  checks: Map<number, Checks>
}

export function readBundle(a: Access, ref: string, saved = false) {
  const sources = a.reports
  if (!sources) throw new Fault(503, 'report_unavailable')
  const b = sources.records.get(ref)
  if (b && digest(b) !== ref) throw new Fault(503, 'report_unavailable')
  if (!b || b.repo_id !== a.identity.repo_id || b.pr !== a.pr) {
    if (saved) throw new Fault(503, 'report_unavailable')
    throw new Fault(422, 'invalid_report')
  }
  return b
}

export function targetOf(a: Access, target_epoch: number) {
  const { head, base, merge_base } = a.snapshot
  return { repo_id: a.identity.repo_id, pr: a.pr, target_epoch, head, base, merge_base }
}

export function checkRuns(a: Access, epoch: number) {
  const data = a.reports?.checks.get(a.pr)
  if (!Value.Check(checks, data)) throw new Fault(503, 'checks_unavailable')
  const { revision, required, suite, results, ...scope } = data
  const requiredByName = new Map([...required, suite].map(r => [r.name, r.version]))
  if (!same(scope, targetOf(a, epoch)) || requiredByName.size !== required.length + 1 ||
      results.length !== requiredByName.size || new Set(results.map(r => r.run_id)).size !== results.length)
    throw new Fault(409, 'checks_incomplete')
  for (const { name, version, outcome, run_id, result_version, ...target } of results) {
    if (outcome !== 'pass' || !same(target, scope) || requiredByName.get(name) !== version)
      throw new Fault(409, 'checks_incomplete')
    requiredByName.delete(name)
  }
  return data
}

export function sameChecks(left: Checks, right: Checks) {
  if (!Value.Check(checks, left)) return false
  const { required, results, ...scope } = left
  const { required: needs, results: runs, ...expected } = right
  return required.length === needs.length && results.length === runs.length && same(scope, expected) &&
    same(new Set(required), new Set(needs)) && same(new Set(results), new Set(runs))
}

const selection = strict({ request_id: Id, item_id: Id })
export function validManifest(b: Bundle) {
  return Value.Check(Id, b.version) && typeof b.content_hash === 'string' && /^[a-f0-9]{64}$/.test(b.content_hash) &&
    Array.isArray(b.optional) && b.optional.every(i => Value.Check(selection, i))
}
