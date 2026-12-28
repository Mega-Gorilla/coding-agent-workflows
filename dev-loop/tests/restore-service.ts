import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID as uuid } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { ClientConfig } from 'pg'
import { updates, type Answer, type Body, type Op, type Receipt, type Status } from '../src/contracts/index.js'
import type { BrowsePage } from '../src/contracts/browse.js'
import type { ReadOptions } from '../src/rules/read.js'
import type { Resolve } from '../src/rules/sources.js'
import { current, Fixtures, item, one, repo, request, token } from './fixtures.js'
import { approved, report } from './report-fixtures.js'

export const control = 601, corrected = 602, legacy = 603
type Version = 6 | 7
const env = { SystemRoot: process.env.SystemRoot, TEMP: process.env.DL_TMP, TMP: process.env.DL_TMP }
const prior = 'old-viewer', viewer = 'restored-viewer'
const errors: Record<number, string> = {
  401: 'unauthorized', 403: 'forbidden', 409: 'stale_owner', 503: 'unavailable',
}

function sources({ state, targets, decisions, plans, reviews, reports, launchers }: Fixtures) {
  return { state, targets, decisions, plans, reviews, reports, launchers }
}
type Client = ReturnType<typeof client>
function client(url: string, dist: string, control: number) {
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
  async function cli(...args: string[]) {
    const cmd = join(dist, 'src/cli/index.js')
    const { stdout, stderr } = await promisify(execFile)(process.execPath,
      [cmd, '--repo', repo, '--pr', String(control), '--op', ...args], {
        env: { ...env, DL_URL: url, DL_TOKEN: viewer }, timeout: 15_000, windowsHide: true,
      })
    assert.equal(stderr, '')
    return JSON.parse(stdout)
  }
  const call = (pr: number) => (op: Op, body?: Body, id?: string, who = token) => {
    const path = updates.find(u => u.op === op)!.path.replace(':id', id ?? '')
    return http(pr, path, who, 201, body)
  }
  return { http, cli, call, status: (pr = control) => http<Status>(pr, 'status') }
}

async function withApi(db: ClientConfig, version: Version, f: Fixtures, control: number,
                       run: (api: Client) => Promise<void>, permitted?: Set<number>,
                       grant: () => 'full' | ReadonlySet<string> = () => 'full') {
  const dist = version === 6 ? process.env.DL_OLD_DIST : join(import.meta.dirname, '..')
  assert.ok(dist && isAbsolute(dist))
  const load = (path: string) => import(pathToFileURL(join(dist, path)).href)
  const { listen }: typeof import('../src/api/server.js') = await load('src/api/server.js')
  const { Fault }: typeof import('../src/operations/common.js') = await load('src/operations/common.js')
  const allowed = (pr: number) => permitted ? permitted.has(pr) : pr === control || pr === corrected
  const resolve: Resolve = async (credential, repoId, pr) => {
    if (!allowed(pr)) throw new Fault(403, 'forbidden')
    return f.resolve(credential, repoId, pr)
  }
  function readOptions(): ReadOptions {
    const base = f.readOptions(process.env.TEMP!)
    return { root: base.root, resolve: async (credential, repoId) => ({
      ...await base.resolve(credential, repoId), pr: pr => allowed(pr) ? grant() : undefined,
      issue: () => false, research: () => false, file: () => false,
    }) }
  }
  const api = await listen(db, resolve, version === 7 ? readOptions() : undefined)
  try {
    await run(client(api.address, dist, control))
  } finally { await api.stop() }
}

const paths = (r: Receipt) => ['receipts/' + r.receipt_id, 'receipts?command_id=' + r.command_id]
const command = () => ({ ...current, command_id: uuid() })
function facts({ report, plan, reviews, allowed, blocked, ...history }: Status) { return history }

export class RestoreService {
  constructor(readonly pr = control) {}
  readonly fixtures = new Fixtures()
  private readonly fresh = { ...command(), ...request() }
  private replay!: Answer
  private accepted!: Receipt
  private declined!: Receipt
  private changed!: Receipt
  private original!: Answer
  private before!: Status
  private after!: Status

  async seed(db: ClientConfig, existing?: RestoreService) {
    const control = this.pr
    if (existing) {
      this.changed = existing.changed
      this.original = existing.original
    }
    const f = this.fixtures
    f.state.identity.expires = f.state.owner.expires = Date.UTC(2099, 0, 1)
    await withApi(db, 6, f, this.pr, async ({ call, status, http }) => {
      for (const pr of existing ? [control] : [control, corrected]) {
        await f.resolve(token, repo, pr) // Capture the original target revision before sync.
        const post = call(pr)
        await post('sync', { ...command(), target_epoch: 0 })
        const registration = await post('request', { ...command(), kind: 'decision', items: [one] })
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
        } else {
          this.changed = answer
          this.original = body
        }
      }
      await approved(f, call(control), status)
      this.before = await status()
      assert.equal(this.before.plan?.state, 'approved')
      assert.equal(this.before.reviews?.code.usable, true)
      assert.equal(this.before.reviews?.consistency.usable, true)
    })
  }

  async upgrade(db: ClientConfig) {
    const f = this.fixtures
    await withApi(db, 7, f, this.pr, async ({ call, status, http }) => {
      const upgraded = await status()
      assert.deepEqual(facts(upgraded), facts(this.before))
      assert.deepEqual(upgraded.plan, this.before.plan)
      assert.deepEqual(upgraded.reviews, this.before.reviews)
      for (const receipt of [this.declined, this.accepted])
        for (const path of paths(receipt)) assert.deepEqual(await http(control, path), receipt)
      const registered = await call(control)('report', report(f, upgraded))
      this.after = await status()
      assert.partialDeepStrictEqual(this.after.report, { report_id: registered.receipt_id, state: 'valid', usable: true })
    })
  }

  async correct(db: ClientConfig) {
    const f = this.fixtures
    await withApi(db, 7, f, this.pr, async ({ call, status }) => {
      const intent = { ...item, request_id: this.changed.request_id!, kind: 'decision', answer: 'decline',
        reason_code: 'user_declined', corrects_receipt: this.changed.receipt_id } as const
      const decision_ref = f.register({ repo_id: repo, pr: corrected, target_epoch: 1, ...intent })
      const r = await call(corrected)('answer', { ...command(), ...intent, decision_ref })
      const changed = await status(corrected)
      assert.deepEqual(changed.answers, [])
      assert.partialDeepStrictEqual(changed.declines, [{ ...intent, receipt_id: r.receipt_id }])
      assert.deepEqual(await status(), this.after)
    })
  }

  // Disposable, still at the original deployment ID. A duplicate must succeed
  // here and a new command must really be accepted, even after review.
  async positive(db: ClientConfig, version: Version) {
    await withApi(db, version, this.fixtures, this.pr, async ({ http }) => {
      assert.deepEqual(await http(control, 'answers', token, 200, this.replay), { ...this.accepted, duplicate: true })
      const created = await http(control, 'requests', token, 201, this.fresh)
      assert.partialDeepStrictEqual(created, { command_id: this.fresh.command_id, duplicate: false, outcome: 'accepted' })
    })
  }

  // Only on the disposable twin. Use a post-restore command so replay cannot
  // fail for a stale restore ID, a different owner, or a read-only role.
  async partialAccess(db: ClientConfig, restoreId: string) {
    const f = Object.assign(new Fixtures(), structuredClone(sources(this.fixtures)))
    f.state.identity.restore_id = f.state.owner.restore_id = restoreId
    let grant: 'full' | ReadonlySet<string> = 'full'
    await withApi(db, 7, f, control, async ({ http }) => {
      const history = () => http<BrowsePage>(control, 'history?kind=request&pr=' + control)
      const original = (await history()).items[0]
      const body = { ...this.fresh, restore_id: restoreId }
      const created = await http(control, 'requests', token, 201, body)
      grant = new Set([original.receipt_id])
      const page = await history()
      assert.equal(page.total, 1)
      assert.deepEqual(page.items.map(r => r.receipt_id), [original.receipt_id])
      assert.ok(!JSON.stringify(page).includes(created.receipt_id))
      for (const path of ['status', ...paths(created)]) await http(control, path, token, 403)
      await http(control, 'requests', token, 403, body)

      grant = 'full'
      assert.ok((await history()).items.some(r => r.receipt_id === created.receipt_id))
      await http(control, 'status')
      for (const path of paths(created)) assert.deepEqual(await http(control, path), created)
      assert.deepEqual(await http(control, 'requests', token, 200, body), { ...created, duplicate: true })
    }, new Set([control]), () => grant)
  }

  async verify(db: ClientConfig, version: Version, restoreId: string, held: boolean, permitted: Set<number>) {
    const control = this.pr
    assert.notEqual(restoreId, current.restore_id)
    const f = Object.assign(new Fixtures(), structuredClone(sources(this.fixtures)))
    f.launchers.clear()
    const reader = { ...f.state.identity, actor: 'reader', session: 'read', role: 'viewer', write: false } as const
    f.launchers.set(prior, reader)
    f.launchers.set(viewer, { ...reader, restore_id: restoreId })
    f.launchers.set('expired', { ...reader, restore_id: restoreId, expires: 0 })
    await withApi(db, version, f, control, async ({ http, cli }) => {
      // Keep the old owner, generation and body aligned. Only deployment changed.
      const stale = held ? 503 : 409
      await http(control, 'answers', token, stale, this.replay)
      await http(control, 'requests', token, stale, this.fresh)
      f.state.owner.restore_id = restoreId
      await http(control, 'status', 'expired', 401)
      await http(control, 'requests', viewer, held ? 503 : 403, { ...this.fresh, restore_id: restoreId })
      for (const path of ['status', ...paths(this.changed)]) await http(corrected, path, viewer, 403)
      await http(corrected, 'answers', viewer, 403, this.original)
      if (version === 6) await http(601, 'status', viewer, 403)
      const history = 'history?kind=answer&pr='
      const reads = ['status', ...paths(this.accepted), ...(version === 7 ? [history + control] : [])]
      for (const path of reads) {
        await http(control, path, prior, stale)
        if (held) await http(control, path, viewer, 503)
      }
      if (held) return
      const state = await http<Status>(control, 'status', viewer)
      const baseline = version === 6 ? this.before : this.after
      assert.deepEqual(facts(state), facts(baseline))
      assert.deepEqual(state.allowed, ['inspect'])
      assert.partialDeepStrictEqual(state.plan, { plan_id: baseline.plan!.plan_id, state: 'held', reason: 'assignment_changed' })
      for (const kind of ['code', 'consistency'] as const)
        assert.partialDeepStrictEqual(state.reviews?.[kind], { review_id: baseline.reviews![kind].review_id, usable: false })
      for (const receipt of [this.declined, this.accepted])
        for (const path of paths(receipt)) assert.deepEqual(await http(control, path, viewer), receipt)
      assert.deepEqual(await cli('status'), state)
      if (version === 6) return
      assert.partialDeepStrictEqual(state.report, { report_id: baseline.report.report_id,
        state: 'stale', reason: 'owner_changed', usable: false })
      const page = await http<BrowsePage>(control, history + control, viewer)
      assert.equal(page.total, 2)
      assert.partialDeepStrictEqual(page.items.find(r => r.receipt_id === this.declined.receipt_id),
        { state: 'superseded', successor_receipt: this.accepted.receipt_id })
      assert.partialDeepStrictEqual(page.items.find(r => r.receipt_id === this.accepted.receipt_id),
        { state: 'answered', corrects_receipt: this.declined.receipt_id })
      const hidden = await http<BrowsePage>(corrected, history + corrected, viewer)
      assert.equal(hidden.total, 0)
      assert.deepEqual(hidden.items, [])
    }, permitted)
  }
}
