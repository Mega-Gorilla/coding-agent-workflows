import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Identity } from '../src/rules/access.js'
import type { PlanSources } from '../src/rules/plans.js'
import { replyChange, type Post, type Proof, type ReviewSources } from '../src/rules/reviews.js'
import { sameChecks, type Checks, type ReportSources } from '../src/rules/reports.js'
import { Fault } from '../src/operations/common.js'
import type { ReadOptions } from '../src/rules/read.js'
import type { Access, Amendment, ChangeSet, Decision, Resolve, Snapshot, UserDecision } from '../src/rules/sources.js'
import type { Registration, Status } from '../src/contracts/index.js'

export const repo = '9007199254740993'
export const token = 'synthetic-session'
export const current = { restore_id: 'initial', generation: 7, target_epoch: 1 }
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
  decisions = new Map<string, UserDecision>()
  readable = true
  reachable = true
  comment = ''
  // Synthetic upstream history, separate from the API. Never reuse a revision
  // when the source is lost or when the same content comes back.
  readonly targets = new Map<number, Snapshot>()
  readonly state: Omit<Access, 'decisions' | 'snapshot' | 'changes'> & { snapshot: Omit<Snapshot, 'source_revision'> } = {
    pr: 1,
    identity: { actor: 'dev', device: 'pc', session: 's', role: 'implementer', repo_id: repo,
      write: true, expires: Date.now() + 600_000, restore_id: 'initial' },
    owner: { actor: 'dev', device: 'pc', session: 's', expires: Date.now() + 600_000, ...current },
    snapshot: {
      base: { repo_id: repo, ref: 'refs/heads/dev-loop', sha: 'a'.repeat(40) },
      head: { repo_id: '3', ref: 'refs/heads/feature', sha: 'b'.repeat(40) },
      merge_base: 'c'.repeat(40), criteria: 'c1', decisions: 'd1', requirements: {},
    },
    checked_at: new Date().toISOString(),
  }
  register(value: UserDecision) {
    const ref = randomUUID()
    this.decisions.set(ref, structuredClone(value))
    return ref
  }
  readonly changes = new Map<string, ChangeSet>()
  private readonly previous = new Map<string, string>()

  private observeTarget(pr: number) {
    const prior = this.targets.get(pr)
    if (!prior || !isDeepStrictEqual(prior, { ...this.state.snapshot, source_revision: prior.source_revision })) {
      const source_revision = randomUUID()
      if (prior) this.previous.set(source_revision, prior.source_revision)
      this.targets.set(pr, { ...structuredClone(this.state.snapshot), source_revision })
    }
    return this.targets.get(pr)!
  }

  amend(pr: number, status: Status, items: Amendment[], trail?: Snapshot[], links: ChangeSet['links'] = {}) {
    const { basis_receipt, target_epoch, accepted_seq: expected_seq } = status
    const change_ref = randomUUID()
    const latest = this.observeTarget(pr)
    const observations = (trail ?? [latest]).map(snapshot => ({
      before: snapshot.source_revision === status.basis_revision
        ? status.basis_revision : this.previous.get(snapshot.source_revision) ?? '', snapshot,
    }))
    this.changes.set(change_ref, structuredClone({ repo_id: repo, pr, basis_receipt, target_epoch,
      expected_seq, observations, items, links, reason: 'confirmed scope of change' }))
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
      const principal = () => credential === token ? this.state.identity : this.launchers.get(credential)
      const identity = structuredClone(principal())
      if (!identity) throw new Fault(401, 'unauthorized')
      if (!this.reachable) throw new Fault(503, 'unavailable')
      if (!this.readable || repoId !== repo) throw new Fault(403, 'forbidden')
      return { identity, pr: () => 'full', issue: () => true, research: () => true, file: () => true,
        stillCurrent: () => this.readable && this.reachable && isDeepStrictEqual(identity, principal()) }
    } }
  }

  resolve: Resolve = async (credential, repoId, pr) => {
    if (credential !== token && !this.launchers.has(credential)) throw new Fault(401, 'unauthorized')
    if (!this.reachable) throw new Fault(503, 'unavailable')
    if (!this.readable || repoId !== repo) throw new Fault(403, 'forbidden')
    this.observeTarget(pr)
    this.observeReports(pr)
    const observe = () => ({ ...this.state, pr, plans: this.plans, reviews: this.reviews, reports: this.reports,
      planOwnerAuthorized: this.state.identity.write && this.state.identity.role === 'implementer',
      identity: credential === token ? this.state.identity : this.launchers.get(credential)!,
      snapshot: { ...this.state.snapshot, source_revision: this.targets.get(pr)!.source_revision },
      changes: new Map([...this.changes].filter(([, d]) => d.repo_id === repoId && d.pr === pr)),
      decisions: new Map([...this.decisions].filter(([, d]) => d.repo_id === repoId && d.pr === pr)) })
    const access = structuredClone(observe())
    return { access, stillCurrent: () => (credential === token || this.launchers.has(credential)) &&
      this.readable && this.reachable && isDeepStrictEqual(access, observe()) }
  }
}
