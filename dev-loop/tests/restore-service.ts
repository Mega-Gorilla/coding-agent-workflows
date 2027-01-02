import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ClientConfig } from 'pg'
import { updates, type Answer, type Body, type Op, type Receipt, type Status } from '../src/contracts/index.js'
import type { BrowsePage } from '../src/contracts/browse.js'
import type { ReadOptions } from '../src/rules/read.js'
import type { Resolve } from '../src/rules/sources.js'
import { current, Fixtures, item, one, repo, request, token } from './fixtures.js'
import { testClock } from './postgres.js'
import { approved, report } from './report-fixtures.js'

export const control = 601, corrected = 602
type Version = 7 | 8
const prior = 'old-viewer', viewer = 'restored-viewer'
const errors: Record<number, string> = {
  401: 'unauthorized', 403: 'forbidden', 409: 'stale_owner', 503: 'unavailable',
}

function sources({ state, targets, decisions, plans, reviews, reports, launchers }: Fixtures) {
  return { state, targets, decisions, plans, reviews, reports, launchers }
}
// Only the pinned 007 server and its proof builder use a synthetic owner.
function legacyOwner(f: Fixtures, restore_id = current.restore_id) {
  const { actor, session, device } = f.state.identity
  return { actor, session, device, restore_id, generation: current.generation }
}
type Client = ReturnType<typeof client>
function client(url: string) {
  async function http<T = Receipt>(pr: number, path: string, credential = token, code = 200, body?: Body) {
    const target = path.startsWith('history?') ? path : 'pulls/' + pr + '/' + path
    const response = await fetch(url + '/v1/repos/' + repo + '/' + target, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body), redirect: 'error',
      headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    })
    const data = await response.json()
    assert.equal(response.status, code, path + ' returned HTTP ' + response.status)
    if (code >= 400) assert.deepEqual(data, { error: errors[code] })
    return data as T
  }
  const call = (pr: number) => (op: Op, body?: Body, id?: string, who = token) => {
    const path = updates.find(u => u.op === op)!.path.replace(':id', id ?? '')
    return http(pr, path, who, 201, body)
  }
  return { http, call, status: (pr = control) => http<Status>(pr, 'status') }
}

export function legacyDist(version: Version) {
  const key = version === 7 ? 'DL_OLD_DIST' : 'DL_008_DIST'
  const dist = process.env[key]
  assert.ok(dist && isAbsolute(dist), 'Set ' + key + ' to the separate 00' + version + ' build')
  return dist
}

async function withApi(db: ClientConfig, version: Version, f: Fixtures,
                       run?: (api: Client) => Promise<void>, permitted = new Set([control, corrected])) {
  const { listen }: typeof import('../src/api/server.js') =
    await import(pathToFileURL(join(legacyDist(version), 'src/api/server.js')).href)
  const base = f.readOptions(process.env.DL_TMP!)
  const read: ReadOptions = { root: base.root, resolve: async (credential, repoId) => ({
    ...await base.resolve(credential, repoId), pr: pr => permitted.has(pr) ? 'full' : undefined,
    issue: () => false, research: () => false, file: () => false,
  }) }
  const resolve: Resolve = version === 8 ? f.resolve : async (...args) => {
    const { access, stillCurrent } = await f.resolve(...args)
    const owner = { ...legacyOwner(f, access.identity.restore_id), expires: f.state.identity.expires }
    return { access: { ...access, owner }, stillCurrent }
  }
  // The wrong-version probe must fail the migration guard before opening a clock on 007.
  const api = version === 8 && run
    ? await listen(db, resolve, read, await testClock(db))
    : await listen(db, resolve, read)
  try {
    assert.ok(run, 'Wrong API started')
    await run(client(api.address))
  } finally { await api.stop() }
}

export async function rejectApi(db: ClientConfig, version: Version, installed: Version | 9) {
  await assert.rejects(withApi(db, version, new Fixtures()),
    version < installed ? /Migration history mismatch/ : /Migration required/)
}

const paths = (r: Receipt) => ['receipts/' + r.receipt_id, 'receipts?command_id=' + r.command_id]
const command = () => ({ ...current, command_id: uuid() })
function facts({ report, plan, reviews, owner, generation, allowed, blocked, ...history }: Status) { return history }
// These fixtures have no changes since sync. Only the 008 API exposes the observed revision.
function expectedHistory(baseline: Status, version: Version) {
  const history = facts(baseline)
  return version === 8 ? { ...history, observed_revision: baseline.basis_revision } : history
}
function invalidated(state: Status, baseline: Status, version: Version) {
  assert.deepEqual(facts(state), expectedHistory(baseline, version))
  assert.deepEqual(state.allowed, ['inspect'])
  assert.partialDeepStrictEqual(state.plan, { plan_id: baseline.plan!.plan_id, state: 'held', reason: 'assignment_changed' })
  for (const kind of ['code', 'consistency'] as const)
    assert.partialDeepStrictEqual(state.reviews?.[kind], { review_id: baseline.reviews![kind].review_id, usable: false })
  assert.partialDeepStrictEqual(state.report, { report_id: baseline.report.report_id,
    state: 'stale', reason: 'owner_changed', usable: false })
}

export class RestoreService {
  readonly fixtures = new Fixtures()
  private readonly fresh = { ...command(), ...request() }
  private replay!: Answer
  private accepted!: Receipt
  private declined!: Receipt
  private changed!: Receipt
  private registered!: Receipt
  private after!: Status
  private declinedPR!: Status

  async seed(db: ClientConfig) {
    const f = new class extends Fixtures { override owner() { return legacyOwner(this) } }()
    f.state.identity.expires = Date.UTC(2099, 0, 1)
    await withApi(db, 7, f, async ({ call, status, http }) => {
      for (const pr of [control, corrected]) {
        await f.resolve(token, repo, pr) // Capture the original target revision before sync.
        const post = call(pr)
        await post('sync', { ...command(), target_epoch: 0 })
        // The effective decline remains optional so that the release exercise has no required wait.
        const registration = await post('request', { ...command(), kind: 'decision',
          items: [{ ...one, required: pr === control }] })
        const key = { ...item, request_id: registration.request_id!, kind: 'decision' } as const
        const scope = { repo_id: repo, pr, target_epoch: 1 }
        if (pr === control) {
          const decline = { ...key, answer: 'decline', reason_code: 'user_declined' } as const
          const decision_ref = f.register({ ...scope, ...decline })
          this.declined = await post('answer', { ...command(), ...decline, decision_ref })
          assert.equal((await status()).declines[0].receipt_id, this.declined.receipt_id)
        }
        const intent = { ...key, answer: 'acknowledge', ...(pr === control &&
          { corrects_receipt: this.declined.receipt_id }) } as const
        const body = { ...command(), ...intent, decision_ref: f.register({ ...scope, ...intent }) }
        const answer = await post('answer', body)
        assert.partialDeepStrictEqual((await status(pr)).answers, [{ ...intent, receipt_id: answer.receipt_id }])
        for (const path of paths(answer)) assert.deepEqual(await http(pr, path), answer)
        if (pr === control) {
          this.replay = body
          this.accepted = answer
        } else this.changed = answer
      }
      await approved(f, call(control), status)
      const ready = await status()
      assert.equal(ready.plan?.state, 'approved')
      assert.equal(ready.reviews?.code.usable, true)
      assert.equal(ready.reviews?.consistency.usable, true)
      this.registered = await call(control)('report', report(f, ready))
      this.after = await status()
      assert.partialDeepStrictEqual(this.after.report,
        { report_id: this.registered.receipt_id, state: 'valid', usable: true })

      // Keep an effective decline on a different PR from the usable report.
      const intent = { ...item, request_id: this.changed.request_id!, kind: 'decision', answer: 'decline',
        reason_code: 'user_declined', corrects_receipt: this.changed.receipt_id } as const
      const decision_ref = f.register({ repo_id: repo, pr: corrected, target_epoch: 1, ...intent })
      const r = await call(corrected)('answer', { ...command(), ...intent, decision_ref })
      this.declinedPR = await status(corrected)
      assert.deepEqual(this.declinedPR.answers, [])
      assert.partialDeepStrictEqual(this.declinedPR.declines, [{ ...intent, receipt_id: r.receipt_id }])
      assert.deepEqual(await status(), this.after)
    })
    Object.assign(this.fixtures, structuredClone(sources(f)))
  }

  async migrated(db: ClientConfig) {
    await withApi(db, 8, this.fixtures, async ({ http, status }) => {
      const state = await status(), declined = await status(corrected)
      for (const s of [state, declined]) assert.partialDeepStrictEqual(s, { owner: null, generation: 0 })
      invalidated(state, this.after, 8)
      assert.deepEqual(facts(declined), expectedHistory(this.declinedPR, 8))
      assert.deepEqual(declined.allowed, ['inspect'])
      for (const receipt of [this.declined, this.accepted, this.registered])
        for (const path of paths(receipt)) assert.deepEqual(await http(control, path), receipt)
      assert.deepEqual(await http(control, 'answers', token, 200, this.replay), { ...this.accepted, duplicate: true })
    })
  }

  async reclaimed(db: ClientConfig, restore_id: string, claim_receipt: string, rebound: string) {
    const f = this.fixtures, owner = uuid()
    f.launchers.set(owner, { ...f.state.identity, restore_id, claim: { pr: corrected, generation: 5, claim_receipt } })
    await withApi(db, 8, f, async ({ http }) => {
      const state = await http<Status>(corrected, 'status', owner)
      assert.deepEqual(facts(state), expectedHistory(this.declinedPR, 8))
      assert.partialDeepStrictEqual(state, { owner: f.state.identity.actor, generation: 5,
        requests: [{ items: [{ required: false, state: 'declined' }] }] })
      assert.deepEqual(state.blockers, [])
      assert.deepEqual(state.allowed, ['inspect', 'sync', 'request', 'start', 'result', 'answer'])
      assert.ok(state.blocked.includes('merge'))
      await http(corrected, 'requests', f.token(corrected), 409, { ...this.fresh, generation: 3 })
      // Even a matching deployment, actor and command generation cannot renew the old claim.
      await http(corrected, 'requests', rebound, 409, { ...this.fresh, generation: 5, restore_id })
    })
  }

  async verify(db: ClientConfig, version: Version, restoreId: string, held: boolean, permitted: Set<number>) {
    assert.notEqual(restoreId, current.restore_id)
    const f = Object.assign(new Fixtures(), structuredClone(sources(this.fixtures)))
    f.launchers.clear()
    const reader = { ...f.state.identity, actor: 'reader', session: 'read', role: 'viewer', write: false } as const
    f.launchers.set(prior, reader)
    f.launchers.set(viewer, { ...reader, restore_id: restoreId })
    f.launchers.set('expired', { ...reader, restore_id: restoreId, expires: 0 })
    await withApi(db, version, f, async ({ http }) => {
      // Keep the old owner, generation and body aligned. Only deployment changed.
      const stale = held ? 503 : 409
      if (version === 8) {
        await http(control, 'answers', token, stale, this.replay)
        await http(control, 'requests', token, stale, this.fresh)
      }
      await http(control, 'status', 'expired', 401)
      if (version === 7) {
        for (const path of ['status', ...paths(this.changed)]) await http(corrected, path, viewer, 403)
      }
      const history = 'history?kind=answer&pr='
      for (const path of ['status', ...paths(this.accepted), history + control]) {
        await http(control, path, prior, stale)
        if (held) await http(control, path, viewer, 503)
      }
      if (held) return
      const state = await http<Status>(control, 'status', viewer)
      invalidated(state, this.after, version)
      if (version === 8) assert.partialDeepStrictEqual(state, { owner: null, generation: 0 })
      for (const receipt of [this.declined, this.accepted])
        for (const path of paths(receipt)) assert.deepEqual(await http(control, path, viewer), receipt)
      const page = await http<BrowsePage>(control, history + control, viewer)
      assert.equal(page.total, 2)
      assert.partialDeepStrictEqual(page.items.find(r => r.receipt_id === this.declined.receipt_id),
        { state: 'superseded', successor_receipt: this.accepted.receipt_id })
      assert.partialDeepStrictEqual(page.items.find(r => r.receipt_id === this.accepted.receipt_id),
        { state: 'answered', corrects_receipt: this.declined.receipt_id })
      if (version === 7) {
        const hidden = await http<BrowsePage>(corrected, history + corrected, viewer)
        assert.equal(hidden.total, 0)
        assert.deepEqual(hidden.items, [])
      }
    }, permitted)
  }
}
