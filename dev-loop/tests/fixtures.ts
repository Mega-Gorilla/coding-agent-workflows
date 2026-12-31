import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import type { Identity } from '../src/rules/access.js'
import type { PlanSources } from '../src/rules/plans.js'
import { replyChange, type Post, type Proof, type ReviewSources } from '../src/rules/reviews.js'
import { sameChecks, type Checks, type ReportSources } from '../src/rules/reports.js'
import { Fault } from '../src/operations/common.js'
import { assignment, type Handoff, type Transfer } from '../src/operations/assignments.js'
import type { ReadOptions } from '../src/rules/read.js'
import type { Access, Amendment, ChangeSet, Decision, Resolve, Snapshot, UserDecision } from '../src/rules/sources.js'
import type { Registration, Status } from '../src/contracts/index.js'

export const repo = '9007199254740993'
export const token = 'synthetic-session'
export const syncToken = 'synthetic-sync'
export const claimToken = 'synthetic-claim'
export const initial = { restore_id: 'initial', generation: 0, target_epoch: 0 }
export const current = { restore_id: 'initial', generation: 1, target_epoch: 1 }

// Keep the two instants exactly 300 seconds apart, including microseconds.
export async function age(db: Pool | PoolClient, pr: number, seconds: number) {
  const result = await db.query(`
    WITH beat AS (SELECT clock_timestamp() - $3 * interval '1 second' AS at)
    UPDATE assignments SET last_heartbeat_at=at, lease_expires_at=at+interval '300 seconds'
    FROM beat WHERE repo_id=$1 AND pr=$2 AND released_at IS NULL`, [repo, pr, seconds])
  assert.equal(result.rowCount, 1)
}

// Synthetic observer, separate from the claimant. Read both PRs in one snapshot.
export async function transfer(db: Pool, pr: number, target = pr): Promise<Transfer> {
  const { rows: [r] } = await db.query(`
    WITH basis AS (
      SELECT DISTINCT ON (r.pr) r.pr,r.receipt_id,r.target_epoch,t.snapshot
      FROM receipts r JOIN targets t USING(repo_id,pr,target_epoch)
      LEFT JOIN sync_changes c USING(repo_id,pr,receipt_id)
      WHERE r.repo_id=$1 AND r.pr IN ($2,$3) AND (r.receipt_id=t.sync_receipt OR c.receipt_id IS NOT NULL)
      ORDER BY r.pr,r.event_seq DESC
    )
    SELECT a.generation::int,a.claim_receipt,a.head_repo_id,a.head_ref,a.restore_id,
      to_json(a.lease_expires_at) AS deadline,now()>=a.lease_expires_at AS expired,
      s.snapshot #>> '{head,sha}' AS sha,b.receipt_id AS basis,d.receipt_id AS destination,
      d.target_epoch,d.snapshot->'head' AS head,
      p.generation::int + CASE WHEN now()>=n.lease_expires_at THEN 1 ELSE 0 END AS observed
    FROM assignments a JOIN targets s USING(repo_id,pr) JOIN basis b ON b.pr=a.pr
    JOIN pulls p ON p.repo_id=a.repo_id AND p.pr=$3 JOIN basis d ON d.pr=p.pr
    LEFT JOIN assignments n ON n.repo_id=p.repo_id AND n.pr=p.pr AND n.released_at IS NULL
    WHERE a.repo_id=$1 AND a.pr=$2 AND a.released_at IS NULL AND s.target_epoch>=a.target_epoch
      AND s.snapshot #>> '{head,repo_id}'=a.head_repo_id AND s.snapshot #>> '{head,ref}'=a.head_ref
    ORDER BY s.target_epoch DESC LIMIT 1`, [repo, pr, target])
  assert.ok(r)
  const { actor, agent, device, session, restore_id } = new Fixtures().state.identity
  return { repo_id: repo, pr, generation: r.generation, sha: r.sha, expired: r.expired,
    binding: { claim_receipt: r.claim_receipt, restore_id: r.restore_id, basis_receipt: r.basis,
      head_repo_id: r.head_repo_id, head_ref: r.head_ref, lease_expires_at: r.deadline,
      target: { repo_id: repo, pr: target, generation: r.observed, restore_id, actor, agent: agent!, device, session,
        target_epoch: r.target_epoch, basis_receipt: r.destination, head_repo_id: r.head.repo_id, head_ref: r.head.ref } },
    stopped: true, running: false, reviewing: false, posting: false, send_unknown: false, work: 'clean' }
}

export const item = { item_id: 'V1', item_epoch: 1 }
export const one = { item_id: 'V1', definition: 'checkout', version: '1', conditions: 'windows', required: true }
export const two = { ...one, item_id: 'V2' }
export const request = (items: Registration['items'] = [one]) => ({ kind: 'test' as const, items })
export const decision = (pr: number, request_id: string, measurement_receipt: string): Decision => ({
  repo_id: repo, pr, request_id, ...item, kind: 'test', target_epoch: 1, answer: 'accept_measurement',
  measurement_receipt,
})
export function answer(choice: Decision, ref: string) {
  const { repo_id, pr, ...fields } = choice
  return { ...current, ...fields, decision_ref: ref }
}

// Only the parent test process can register a decision. Values are captured
// after IDs have been returned by the real API, never inferred from a request.
export class Fixtures {
  readonly reports: ReportSources = { records: new Map(), revoked: new Set(), checks: new Map() }
  readonly reviews: ReviewSources = { records: new Map(), replies: new Map(), posts: new Map(), decisions: new Map(),
    changedReplies: new Map() }
  readonly plans: PlanSources = { records: new Map(), trails: new Map(), decisions: new Map(),
    replacedDecisions: [] }
  readonly launchers = new Map<string, Identity>()
  readonly resync = new Map<number, Access['resync']>()
  readonly claims = new Map<string, NonNullable<Identity['claim']>>()
  private readonly credentials = new Map<number, string>()
  decisions = new Map<string, UserDecision>()
  readable = true
  reachable = true
  comment = ''
  // Synthetic upstream history, separate from the API. Never reuse a revision
  // when the source is lost or when the same content comes back.
  readonly targets = new Map<number, Snapshot>()
  readonly state: Omit<Access, 'decisions' | 'snapshot' | 'changes'> & { snapshot: Omit<Snapshot, 'source_revision'> } = {
    pr: 1,
    identity: { actor: 'dev', agent: 'codex', device: 'pc', session: 's', role: 'implementer', repo_id: repo,
      write: true, expires: Date.now() + 600_000, restore_id: 'initial' },
    snapshot: {
      base: { repo_id: repo, ref: 'refs/heads/dev-loop', sha: 'a'.repeat(40) },
      head: { repo_id: '3', ref: 'refs/heads/feature-{pr}', sha: 'b'.repeat(40) },
      merge_base: 'c'.repeat(40), criteria: 'c1', decisions: 'd1', requirements: {},
    },
    checked_at: new Date().toISOString(),
  }

  // Bootstrap credentials stay separate. Each successful claim issues a new
  // credential, so replaying an earlier one keeps its original claim receipt.
  token(pr: number) { return this.credentials.get(pr) ?? token }
  bind(pr: number, generation: number, claim_receipt: string, credential: string = randomUUID()) {
    const claim = { pr, generation, claim_receipt }
    if (this.claims.has(credential)) assert.deepEqual(this.claims.get(credential), claim)
    this.claims.set(credential, claim)
    this.credentials.set(pr, credential)
    return credential
  }
  async tryClaim(pool: Pool, pr: number, generation: number, handoffs: Handoff[],
                 command_id: string = randomUUID(), target_epoch = 1, basis_receipt?: string) {
    const { access, stillCurrent } = await this.resolve(claimToken, repo, pr)
    const { identity, snapshot, checked_at } = access
    return assignment(pool, { op: 'claim', repo_id: repo, pr, generation, target_epoch,
      command_id, restore_id: identity.restore_id }, { identity, agent: identity.agent!, pr,
      snapshot, checked_at, decisions: access.decisions, reviews: access.reviews,
      stillCurrent, clockTrusted: true, open: true, blockers: [], handoffs, basis_receipt })
  }

  async claim(pool: Pool, pr: number, generation = 0, target_epoch = 1, handoffs: Handoff[] = [], basis_receipt?: string) {
    const result = await this.tryClaim(pool, pr, generation, handoffs, undefined, target_epoch, basis_receipt)
    assert.equal(result.status, 201, JSON.stringify(result))
    assert.equal(result.generation, generation + 1)
    assert.ok(result.receipt_id)
    const { generation: issued, receipt_id } = result
    return { ...result, generation: issued, receipt_id, token: this.bind(pr, issued, receipt_id) }
  }

  owner(pr: number) {
    const { actor, device, session, restore_id } = this.state.identity
    const { generation } = this.claims.get(this.token(pr))!
    return { actor, device, session, restore_id, generation }
  }

  private principal(credential: string): Identity | undefined {
    const { identity } = this.state
    if (credential === token) return identity
    if (credential === syncToken) return { ...identity, bootstrap: 'sync' }
    if (credential === claimToken) return { ...identity, bootstrap: 'claim' }
    const claim = this.claims.get(credential)
    return claim ? { ...identity, claim } : this.launchers.get(credential)
  }

  register(value: UserDecision) {
    const ref = randomUUID()
    this.decisions.set(ref, structuredClone(value))
    return ref
  }
  readonly changes = new Map<string, ChangeSet>()
  private readonly previous = new Map<string, string>()

  private snapshot(pr: number) {
    const { head } = this.state.snapshot
    return { ...this.state.snapshot, head: { ...head, ref: head.ref.replace('{pr}', repo + '-' + pr) } }
  }

  private observeTarget(pr: number) {
    const prior = this.targets.get(pr)
    const snapshot = this.snapshot(pr)
    if (!prior || !isDeepStrictEqual(prior, { ...snapshot, source_revision: prior.source_revision })) {
      const source_revision = randomUUID()
      if (prior) this.previous.set(source_revision, prior.source_revision)
      this.targets.set(pr, { ...structuredClone(snapshot), source_revision })
    }
    return this.targets.get(pr)!
  }

  amend(pr: number, status: Status, items: Amendment[], trail?: Snapshot[], links: ChangeSet['links'] = {}) {
    const { basis_receipt, target_epoch, accepted_seq: expected_seq } = status
    const change_ref = randomUUID()
    const claim_receipt = this.claims.get(this.token(pr))?.claim_receipt
    const latest = this.observeTarget(pr)
    const observations = (trail ?? [latest]).map(snapshot => ({
      before: snapshot.source_revision === status.basis_revision
        ? status.basis_revision : this.previous.get(snapshot.source_revision) ?? '', snapshot,
    }))
    this.changes.set(change_ref, structuredClone({ repo_id: repo, pr, basis_receipt, target_epoch,
      claim_receipt, expected_seq, observations, items, links, reason: 'confirmed scope of change' }))
    return { basis_receipt, change_ref }
  }

  // Publisher-side observations survive API restarts. A transient outage
  // removes only the current observation, not the last confirmed edition.
  readonly originalPosts = new Map<string, Post>()
  readonly originalReplies = new Map<string, Proof<'assignment'>['responses'][number]>()
  readonly invalidated = new Set<string>()
  readonly lastChecks = new Map<number, Checks>()
  readonly lastDecisions: PlanSources['decisions'] = new Map()
  observeReports(pr: number) {
    for (const [source, current] of this.plans.decisions) {
      const prior = this.lastDecisions.get(source)
      if (prior && !isDeepStrictEqual(prior, current)) this.plans.replacedDecisions.push(prior)
      this.lastDecisions.set(source, structuredClone(current))
    }
    // The first observation can come from a restored publisher (including
    // pre-007 reviews), without another verification or a new publication.
    for (const [id, p] of this.reviews.posts) {
      if (p.state === 'removed' || p.state === 'changed') this.invalidated.add(id)
      if (p.state === 'matched' && p.original.pr === pr && !this.originalPosts.has(id))
        this.originalPosts.set(id, structuredClone(p.original))
    }
    for (const record of this.reviews.records.values()) {
      if (record.type !== 'assignment' || record.pr !== pr) continue
      for (const reply of record.responses)
        if (!this.originalReplies.has(reply.ref)) this.originalReplies.set(reply.ref, structuredClone(reply))
    }
    for (const [id, original] of this.originalPosts) {
      if (original.pr !== pr) continue
      const p = this.reviews.posts.get(id)
      if (p?.state === 'matched' &&
          (!isDeepStrictEqual(p.original, original) || !isDeepStrictEqual(p.observed, original)))
        this.invalidated.add(id)
      if (this.invalidated.has(id) && p?.state !== 'removed' &&
          !(p?.state === 'matched' && !isDeepStrictEqual(p.original, p.observed)))
        this.reviews.posts.set(id, { state: 'changed' })
    }
    for (const reply of this.originalReplies.values()) {
      if (reply.pr !== pr) continue
      const change = replyChange(this.reviews, reply)
      if (change) this.reviews.changedReplies.set(reply.ref, change)
    }
    const now = this.reports.checks.get(pr), previous = this.lastChecks.get(pr)
    if (now) {
      if (previous && !sameChecks(now, previous)) now.revision = randomUUID()
      this.lastChecks.set(pr, structuredClone(now))
    }
  }

  readOptions(root: string): ReadOptions {
    return { root, resolve: async (credential, repoId) => {
      const principal = () => this.principal(credential)
      const identity = structuredClone(principal())
      if (!identity) throw new Fault(401, 'unauthorized')
      if (!this.reachable) throw new Fault(503, 'unavailable')
      if (!this.readable || repoId !== repo) throw new Fault(403, 'forbidden')
      return { identity, pr: () => 'full', issue: () => true, research: () => true, file: () => true,
        stillCurrent: () => this.readable && this.reachable && isDeepStrictEqual(identity, principal()) }
    } }
  }

  resolve: Resolve = async (credential, repoId, pr) => {
    if (!this.principal(credential)) throw new Fault(401, 'unauthorized')
    if (!this.reachable) throw new Fault(503, 'unavailable')
    if (!this.readable || repoId !== repo) throw new Fault(403, 'forbidden')
    this.observeTarget(pr)
    this.observeReports(pr)
    const observe = () => ({ ...this.state, pr, plans: this.plans, reviews: this.reviews, reports: this.reports,
      resync: this.resync.get(pr),
      planOwnerAuthorized: this.state.identity.write && this.state.identity.role === 'implementer',
      identity: this.principal(credential)!,
      snapshot: { ...this.snapshot(pr), source_revision: this.targets.get(pr)!.source_revision },
      changes: new Map([...this.changes].filter(([, d]) => d.repo_id === repoId && d.pr === pr)),
      decisions: new Map([...this.decisions].filter(([, d]) => d.repo_id === repoId && d.pr === pr)) })
    const access = structuredClone(observe())
    return { access, stillCurrent: () => this.readable && this.reachable && isDeepStrictEqual(access, observe()) }
  }
}
