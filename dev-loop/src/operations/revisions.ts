import { isDeepStrictEqual as same } from 'node:util'
import type { PoolClient } from 'pg'
import { Value } from 'typebox/value'
import { PositiveInt, type Input, type Sync } from '../contracts/index.js'
import { Amendment, checkTarget, requireSource, sameBranch, type Access, type Snapshot } from '../rules/sources.js'
import { isConditionMode } from '../rules/resync.js'
import { Fault } from './common.js'
import { decisions } from './decisions.js'

// The initial link stays immutable. A null delta means an explicit unlink.
export const effectiveLinks = `(
  SELECT p.repo_id,p.pr,p.issue,coalesce(d.role,p.role) AS role,p.source FROM issue_pr p
  LEFT JOIN LATERAL (
    SELECT c.links->>p.issue::text AS role, true AS changed
    FROM sync_changes c JOIN receipts r USING(repo_id,pr,receipt_id)
    WHERE c.repo_id=p.repo_id AND c.pr=p.pr AND c.links ? p.issue::text
    ORDER BY r.event_seq DESC LIMIT 1
  ) d ON true WHERE d.changed IS NULL OR d.role IS NOT NULL
) AS links`

type Basis = { receipt_id: string, target_epoch: number, event_seq: number, snapshot: Snapshot }
type Link = { issue: number, condition_version: string, role: string | null }
type Revision = {
  basis?: Basis, epoch: number, accepted: number, changed: boolean, pending: Set<number>, issues: Map<number, Link>
}
type Update = Extract<Sync, { change_ref: string }>

type AssignmentCheck = Pick<Input, 'repo_id' | 'pr'> & { op: 'claim' | 'release', body?: never }

export async function revision(db: PoolClient, input: Input | AssignmentCheck, access: Access): Promise<Revision> {
  const { snapshot } = access
  const scope = [input.repo_id, input.pr]
  const { rows: [basis] } = await db.query<Basis>(`
    SELECT r.receipt_id,r.target_epoch,r.event_seq,coalesce(c.snapshot,t.snapshot) AS snapshot
    FROM receipts r LEFT JOIN sync_changes c USING(repo_id,pr,receipt_id)
    LEFT JOIN targets t ON (t.repo_id,t.pr,t.sync_receipt,t.target_epoch)=(r.repo_id,r.pr,r.receipt_id,r.target_epoch)
    WHERE r.repo_id=$1 AND r.pr=$2 AND (c.receipt_id IS NOT NULL OR t.sync_receipt IS NOT NULL)
    ORDER BY r.event_seq DESC LIMIT 1`, scope)
  const { rows: [last] } = await db.query(`
    SELECT max(event_seq) FILTER (WHERE status=201) AS accepted,
      bool_or(details->>'error'='target_changed' AND event_seq>$3) AS held
    FROM receipts WHERE repo_id=$1 AND pr=$2
      AND operation NOT IN ('claim','reconnect','heartbeat','release','expire')`, [...scope, basis?.event_seq ?? 0])

  // PR first, then shared issues in the same order across PRs. Read versions
  // in a new statement after any wait. GET uses a read-only repeatable snapshot.
  const updating = input.body && 'change_ref' in input.body ? input.body : undefined
  const extra = updating ? Object.keys(access.changes.get(updating.change_ref)?.links ?? {}) : []
  const ids = [...Object.keys(snapshot.requirements), ...extra].map(Number)
  if (ids.some(n => !Value.Check(PositiveInt, n))) throw new Fault(503, 'unavailable')
  const related = `i.repo_id=$1 AND (i.issue=ANY($3::integer[]) OR EXISTS (
    SELECT 1 FROM issue_pr p WHERE p.repo_id=i.repo_id AND p.pr=$2 AND p.issue=i.issue))`
  const args = [...scope, ids]
  if (input.body || input.op === 'claim' || input.op === 'release')
    await db.query(`SELECT issue FROM issues i WHERE ${related} ORDER BY issue FOR UPDATE`, args)
  const { rows } = await db.query<Link>(`
    SELECT i.issue,i.condition_version,links.role FROM issues i LEFT JOIN ${effectiveLinks}
      ON links.repo_id=i.repo_id AND links.pr=$2 AND links.issue=i.issue WHERE ${related}`, args)
  const required = rows.filter(r => r.role === 'requirement')
  // Only a trusted removal observation lets a fresh reader obtain the
  // last confirmed basis. A missing requirement alone remains unavailable.
  const missing = required.some(r => !snapshot.requirements[r.issue] &&
    !(input.op === 'status' && access.removed_requirements?.includes(r.issue)))
  if ((!basis && !same(Object.fromEntries(required.map(r => [r.issue, r.condition_version])), snapshot.requirements))
      || (!updating && missing)) throw new Fault(503, 'unavailable')
  const pending = new Set(required.filter(r =>
    r.condition_version !== snapshot.requirements[r.issue]).map(r => r.issue))
  return { basis, epoch: basis?.target_epoch ?? 0, accepted: last.accepted ?? 0,
    changed: Boolean(basis && (last.held || !same(basis.snapshot, snapshot))),
    pending, issues: new Map(rows.map(r => [r.issue, r])) }
}

function whole({ source_revision, requirements, ...global }: Snapshot) {
  return { ...global, issues: Object.keys(requirements).sort() }
}

function conflict(): never { throw new Fault(409, 'conflict') }

export async function applyChange(db: PoolClient, access: Access, current: Revision, body: Update, receipt: string) {
  const { basis, epoch, issues } = current
  const { basis_receipt, change_ref } = body
  const { snapshot, pr, identity: { repo_id } } = access
  const scope = [repo_id, pr]
  const change = access.changes.get(change_ref)
  if (!change) throw new Fault(503, 'unavailable')
  const unassigned = access.identity.role === 'resync'
  const conditions = unassigned && isConditionMode(access.identity.resync_purpose)
  if (!conditions && change.condition_review !== undefined) conflict()
  if (unassigned) {
    const { open, unshared, running, reviewing, posting, send_unknown } = access.resync!
    if (!open || unshared || running || reviewing || posting || send_unknown || change.claim_receipt !== undefined)
      conflict()
    if (!conditions && (current.pending.size || change.issue_before !== undefined ||
        change.items.length || Object.keys(change.links).length)) conflict()
  } else if (!access.lease?.claim_receipt || change.claim_receipt !== access.lease.claim_receipt) conflict()
  if (!basis || basis_receipt !== basis.receipt_id || change.basis_receipt !== basis_receipt ||
      change.pr !== pr || change.repo_id !== repo_id || change.target_epoch !== epoch ||
      change.expected_seq !== current.accepted) conflict()
  const { observations, items, reason, links } = change
  if (!observations.length || !reason.trim() || !same(observations.at(-1)!.snapshot, snapshot)) conflict()

  // Only a single, isolated move may be made by the old branch's holder.
  const moves = observations.some(({ snapshot: { head } }) => !sameBranch(head, basis.snapshot.head))
  if (moves && (observations.length !== 1 || items.length || Object.keys(links).length ||
      Object.keys(change.issue_before ?? {}).length || current.pending.size ||
      !same(snapshot.base, basis.snapshot.base) || !same(snapshot.requirements, basis.snapshot.requirements) ||
      snapshot.criteria !== basis.snapshot.criteria || snapshot.decisions !== basis.snapshot.decisions)) conflict()

  // The adapter links each observation to its immediate predecessor. An
  // identical head at the endpoints cannot prove that nothing intervened.
  let prior = basis.snapshot
  let conditionsChanged = false
  const seen = new Set([prior.source_revision])
  const transitions: Snapshot[] = []
  for (const { before, snapshot: next } of observations) {
    checkTarget({ snapshot: next, checked_at: access.checked_at })
    if (before !== prior.source_revision || next.base.repo_id !== repo_id) conflict()
    if (seen.has(next.source_revision) && !(observations.length === 1 && same(prior, next))) conflict()
    // Compare the full Issue versions on every step, including a return to the old SHA.
    if (unassigned) {
      if (!sameBranch(next.head, prior.head) || !sameBranch(next.base, prior.base)) conflict()
      if (!same(next.requirements, prior.requirements) || next.criteria !== prior.criteria ||
          next.decisions !== prior.decisions) conditionsChanged = true
    }
    seen.add(next.source_revision)
    if (!same(whole(prior), whole(next))) transitions.push(next)
    prior = next
  }
  if (conditions && !conditionsChanged && !items.length) conflict()
  if (unassigned && !conditions && (conditionsChanged || !transitions.length)) conflict()
  if (!items.length && !Object.keys(links).length && same(basis.snapshot, snapshot)) conflict()
  const roles = new Map([...issues].map(([id, r]) => [String(id), r.role]))
  for (const [key, role] of Object.entries(links)) {
    if (!roles.has(key) || roles.get(key) === role || ![null, 'requirement', 'reference'].includes(role)) conflict()
    roles.set(key, role)
  }
  const required = [...roles].filter(([, role]) => role === 'requirement').map(([key]) => key)
  if (!same(required.sort(), Object.keys(snapshot.requirements).sort())) conflict()
  const target = {
    epoch: epoch + transitions.length,
    details: { basis_receipt, change_ref, sha: snapshot.head.sha, checked_at: access.checked_at },
    async save() {
      await db.query('INSERT INTO sync_changes VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [...scope, receipt, basis_receipt, change_ref, snapshot, reason, links])
      for (const [index, version] of transitions.entries()) {
        await db.query('INSERT INTO targets VALUES ($1,$2,$3,$4,$5)', [...scope, epoch + index + 1, version, receipt])
      }
    },
  }
  if (unassigned && !conditions) return target

  const trail = [basis.snapshot, ...observations.map(o => o.snapshot)]
  const versions = new Map<number, string>()
  for (const key of required) {
    const next = snapshot.requirements[key]
    const known = issues.get(Number(key))!.condition_version
    if (known === next) continue
    // A role can disappear and return within one sync. Only an observed gap
    // allows an independent issue history to supply the missing shared version.
    if (!trail.some(s => s.requirements[key] === known) &&
        !(trail.some(s => !s.requirements[key]) && change.issue_before?.[key] === known)) conflict()
    versions.set(Number(key), next)
  }
  const state = await decisions(db, access, epoch)
  const amended = new Set<string>()
  for (const amendment of items) {
    if (!Value.Check(Amendment, amendment)) throw new Fault(422, 'missing_source')
    const { decision_ref, ...intent } = amendment
    const { request_id, item_id, item_epoch, issue, condition_version } = intent
    const request = state.active.get(request_id)
    const item = request?.items.get(item_id)
    const key = request_id + '/' + item_id
    if (!item || request?.kind !== 'test' || item.item_epoch !== item_epoch ||
        request.expected_seq !== intent.expected_seq || state.used.has(decision_ref) || amended.has(key)) conflict()
    state.checkWrite(request, item)
    if (issue ? !condition_version || snapshot.requirements[issue] !== condition_version : condition_version) conflict()
    const sameSpec = item.definition === intent.definition && item.version === intent.version &&
      item.conditions === intent.conditions
    if (item.issue === (issue ?? null)) {
      if (!item.detached && sameSpec && item.condition_version === (condition_version ?? null)) conflict()
      // An orphan still depends on its own version even after the PR relinks.
      if (issue && !sameSpec && (condition_version === item.condition_version ||
          (!item.detached && condition_version === basis.snapshot.requirements[issue]))) conflict()
    }
    const declined = item.reply?.answer === 'decline' && item.reply.proposal_ref ? item.reply : undefined
    if (intent.corrects_receipt !== declined?.receipt_id ||
        declined && declined.proposal_ref !== intent.proposal_ref) conflict()
    requireSource(access, epoch, decision_ref, { action: 'revise', ...intent }, false)
    state.used.add(decision_ref)
    amended.add(key)
  }
  return {
    ...target,
    async save() {
      await target.save()
      for (const [id, role] of Object.entries(links)) {
        if (role) await db.query(`INSERT INTO issue_pr VALUES ($1,$2,$3,$4,'explicit') ON CONFLICT DO NOTHING`,
          [repo_id, id, pr, role])
      }
      for (const [id, version] of versions) {
        await db.query('UPDATE issues SET condition_version=$3 WHERE repo_id=$1 AND issue=$2', [repo_id, id, version])
      }
      for (const v of items) {
        const { request_id, item_id, item_epoch } = v
        const key = [...scope, request_id, item_id, item_epoch + 1]
        const item = state.active.get(request_id)!.items.get(item_id)!
        await db.query('INSERT INTO items VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
          [...key, item.required, v.definition, v.version, v.conditions, v.issue, v.condition_version])
        await db.query('INSERT INTO item_revisions VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
          [...key, item_epoch, receipt, v.proposal_ref, v.decision_ref, v.corrects_receipt, v.expected_seq])
      }
    } }
}
