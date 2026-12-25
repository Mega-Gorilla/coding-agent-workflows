import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Fault } from '../src/operations/common.js'
import type { Access, Decision, Resolve, Snapshot } from '../src/rules/sources.js'
import type { Answer, RequestBody } from '../src/contracts/index.js'

export const repo = '9007199254740993'
export const token = 'synthetic-session'
export const current = { restore_id: 'initial', generation: 7, target_epoch: 1 }
export const item = { item_id: 'V1', item_epoch: 1 }
export const one = { item_id: 'V1', definition: 'checkout', version: '1', conditions: 'windows', required: true }
export const two = { ...one, item_id: 'V2' }
export const request = (items: RequestBody['items'] = [one]) => ({ kind: 'test' as const, items })
export const decision = (pr: number, request_id: string, measurement_receipt: string): Decision => ({
  repo_id: repo, pr, request_id, ...item, kind: 'test', target_epoch: 1, answer: 'accept_measurement',
  measurement_receipt,
})
export function answer(choice: Decision, ref: string): Omit<Answer,'command_id'> {
  const { repo_id, pr, ...fields } = choice
  return { ...current, ...fields, decision_ref: ref }
}

// Only the parent test process can register a decision. Values are captured
// after IDs have been returned by the real API, never inferred from a request.
export class Fixtures {
  decisions = new Map<string, Decision>()
  readable = true
  reachable = true
  comment = ''
  // Synthetic upstream history, separate from the API. Never reuse a revision
  // when the source is lost or when the same content comes back.
  readonly targets = new Map<number, Snapshot>()
  readonly state: Omit<Access, 'decisions' | 'snapshot'> & { snapshot: Omit<Snapshot, 'source_revision'> } = {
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
  register(value: Decision) {
    const ref = randomUUID()
    this.decisions.set(ref, structuredClone(value))
    return ref
  }
  resolve: Resolve = async (credential, repoId, pr) => {
    if (credential !== token) throw new Fault(401, 'unauthorized')
    if (!this.reachable) throw new Fault(503, 'unavailable')
    if (!this.readable || repoId !== repo) throw new Fault(403, 'forbidden')
    const prior = this.targets.get(pr)
    if (!prior || !isDeepStrictEqual(prior, { ...this.state.snapshot, source_revision: prior.source_revision })) {
      this.targets.set(pr, { ...structuredClone(this.state.snapshot), source_revision: randomUUID() })
    }
    const observe = () => ({ ...this.state, pr,
      snapshot: { ...this.state.snapshot, source_revision: this.targets.get(pr)!.source_revision },
      decisions: new Map([...this.decisions].filter(([, d]) => d.repo_id === repoId && d.pr === pr)) })
    const access = structuredClone(observe())
    return { access, stillCurrent: () => this.readable && this.reachable && isDeepStrictEqual(access, observe()) }
  }
}
