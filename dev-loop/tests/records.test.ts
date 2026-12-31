import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool, type PoolClient } from 'pg'
import { assignment } from '../src/operations/assignments.js'
import { reader } from '../src/operations/browse.js'
import { migrate } from '../src/adapters/migrations.js'
import { makeApi } from '../src/api/index.js'
import { updates, type Receipt, type Status } from '../src/contracts/index.js'
import { History } from '../src/operations/history.js'
import { service, syncConditions } from '../src/operations/service.js'
import { Fixtures, age, answer, current, decision, initial, item, one, repo, request, syncToken, token, transfer, two } from './fixtures.js'
import { cluster, testClock, testPool } from './postgres.js'
import { conditions } from './resync.js'

test('PR-scoped records', async t => {
  const pg = await cluster()
  const admin = new Pool(pg.admin)
  const pool = testPool({ ...pg.app, max: 2 })
  const fixture = new Fixtures()
  const api = await makeApi(service(pool, fixture.resolve))
  t.after(async () => {
    try { await api.close(); await pool.end(); await admin.end() }
    finally { await pg.close() }
  })
  await migrate(pg.migrator)

  function calls(pr: number) {
    const send = (path: string, payload?: object, credential = fixture.token(pr)) => api.inject({
      url: '/v1/repos/' + repo + '/pulls/' + pr + '/' + path,
      method: payload ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + credential }, payload,
    })
    async function call<T>(path: string, payload?: object, expected = payload ? 201 : 200, credential?: string) {
      const res = await send(path, payload, credential)
      assert.equal(res.statusCode, expected, path + ' ' + res.body)
      return res.json<T>()
    }
    const post = (path: string, body: object, code?: number, credential?: string) =>
      call<Receipt>(path, { command_id: randomUUID(), ...current, ...body }, code, credential)
    const start = (request_id: string, item_id = 'V1') =>
      post('measurements/start', { ...item, item_id, request_id })
    const path = (start: Receipt) => 'measurements/' + start.measurement_id + '/result'
    async function measure(req: Receipt, which = 'V1', result = 'pass') {
      return post(path(await start(req.request_id!, which)), { result })
    }
    return {
      post, call, start, path, measure,
      submit: (path: string, body: object) => send(path, { command_id: randomUUID(), ...current, ...body }),
      async sync() {
        const receipt = await post('targets/sync', initial, 201, syncToken)
        await fixture.claim(pool, pr)
        return receipt
      },
      status: () => call<Status>('status'),
      accept: (req: Receipt, m: Receipt) => {
        const ref = decision(pr, req.request_id!, m.receipt_id)
        return post('answers', answer(ref, fixture.register(ref)))
      },
    }
  }

  for (const [origin, later, pr] of [['A', 'B', 11], ['B', 'A', 12]] as const) {
    await t.test('A: ' + origin + ' then ' + later + ', only V1 shared', async () => {
      const c = calls(pr)
      await c.sync()
      const first = await c.post('requests', origin === 'B' ? request([one, two]) : request())
      const m = await c.measure(first)
      assert.equal((await c.status()).answers.length, 0)
      await c.accept(first, m)
      const second = await c.post('requests', later === 'B' ? request([one, two]) : request())
      assert.equal((await c.status()).blockers.length, 2)
      await c.accept(second, m)
      const state = await c.status()
      assert.equal(state.answers.length, 2)
      for (const reply of state.answers) {
        assert.equal(reply.answer, 'accept_measurement')
        assert.equal(reply.measurement_receipt, m.receipt_id)
        assert.equal(reply.origin_request, first.request_id)
      }
      const b = origin === 'B' ? first : second
      assert.deepEqual(state.blockers.map(x => x.source), [b.request_id + '/V2'])
      const actual = await admin.query('SELECT count(*) FROM measurements WHERE repo_id=$1 AND pr=$2', [repo, pr])
      assert.equal(actual.rows[0].count, '1')
    })
  }

  await t.test('A/L: only requirements can supply an item condition, missing data keeps it linked', async () => {
    const c = calls(13)
    await admin.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,13)', [repo])
    await admin.query("INSERT INTO issues VALUES ($1,98,'v1'),($1,81,'v2')", [repo])
    await admin.query(`INSERT INTO issue_pr VALUES
      ($1,98,13,'requirement','explicit'),($1,81,13,'reference','explicit')`, [repo])
    fixture.state.snapshot.requirements = { 98: 'v1' }
    try {
      await c.sync()
      const origin = await c.post('requests', request([{ ...one, issue: 98 }]))
      await c.accept(origin, await c.measure(origin))
      await c.post('requests', request([{ ...one, issue: 81 }]), 422)
      await admin.query("UPDATE issues SET condition_version='v3' WHERE issue=81")
      assert.equal((await c.status()).answers.length, 1)
    } finally {
      fixture.state.snapshot.requirements = {}
    }
    await c.call('status', undefined, 503)
    await c.post('requests', request(), 503)
    try {
      fixture.state.snapshot.requirements = { 98: 'v2' }
      assert.equal((await c.post('requests', request(), 409)).error, 'target_changed')
      fixture.state.snapshot.requirements = { 98: 'v1' }
      const held = await c.status()
      assert.equal(held.answers.length, 0)
      assert.equal(held.blockers[0].code, 'target_changed')
    } finally {
      fixture.state.snapshot.requirements = {}
    }
  })

  await t.test('L: a shared issue holds only unchecked dependencies and preserves reference links', async t => {
    const writer = calls(16), peer = calls(17), ref = calls(18)
    const history = new History(pool, process.env.DL_TMP!)
    const roles = async () => (await history.links(fixture.state.identity, repo, { issue: 116 }))
      .map(row => [row.pr, row.role])
    await ref.sync()
    const simple = await ref.post('requests', request())
    const retained = await ref.accept(simple, await ref.measure(simple))
    await admin.query("INSERT INTO issues VALUES ($1,116,'v1')", [repo])
    await admin.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,16),($1,17)', [repo])
    await admin.query(`INSERT INTO issue_pr VALUES
      ($1,116,16,'requirement','explicit'),($1,116,17,'requirement','explicit')`, [repo])
    const reference = fixture.amend(18, await ref.status(), [], undefined, { 116: 'reference' })
    assert.equal((await ref.post('targets/sync', reference)).target_epoch, 1)
    assert.deepEqual(await roles(), [[16, 'requirement'], [17, 'requirement'], [18, 'reference']])
    const dependent = request([{ ...one, issue: 116 }])
    await ref.post('requests', dependent, 422)
    try {
      fixture.state.snapshot.requirements = { 116: 'v1' }
      await writer.sync()
      await peer.sync()
      const req = await peer.post('requests', dependent)
      const original = await peer.accept(req, await peer.measure(req))
      const independent = await peer.post('requests', request())
      const before = await writer.status()

      // H2. Queue an exclusive turn on the reader connection after projection,
      // before its fresh snapshot. Commit through a separate writer pool.
      const readers = testPool({ ...pg.app, max: 1 })
      t.after(() => readers.end())
      const options = fixture.readOptions(process.env.DL_TMP!)
      const view = await options.resolve(token, repo)
      const search = reader(readers, fixture.resolve, { ...options, resolve: async () => view })
      const answers = async (pr = 17) => {
        const page = await search({ repo_id: repo, token, op: 'history', query: { pr, kind: 'answer', state: 'answered' } })
        assert.ok('items' in page)
        return page.items.map(r => r.receipt_id).sort()
      }
      assert.deepEqual(await answers(), [original.receipt_id])
      const locked = new Promise<PoolClient>((resolve, reject) => {
        view.excerpt = () => {
          delete view.excerpt
          readers.connect().then(resolve, reject)
          return undefined
        }
      })
      const interrupted = answers()
      const connection = await Promise.race([locked, interrupted.then(() => assert.fail('missed the race'))])
      try {
        fixture.state.snapshot.requirements = { 116: 'v2' }
        const update = fixture.amend(16, before, [])
        assert.equal((await writer.post('targets/sync', update)).target_epoch, 1)
      } finally {
        fixture.state.snapshot.requirements = { 116: 'v1' }
        connection.release()
      }
      await assert.rejects(interrupted, { code: 'unavailable' })
      assert.deepEqual(await answers(), [])

      // No write on behalf of the peer. Its own upstream view still says v1.
      fixture.state.snapshot.requirements = { 116: 'v1' }
      const held = await peer.status()
      assert.equal(held.accepted_seq, independent.event_seq)
      assert.ok(held.blockers.some(b => b.code === 'issue_changed' && b.source === '116' && b.until === 'recheck_issue'))
      assert.deepEqual(held.answers, [])
      const blocked = { ...item, request_id: req.request_id, command_id: randomUUID() }
      const rejected = await peer.post('measurements/start', blocked, 409)
      assert.equal(rejected.error, 'issue_changed')
      const other = await peer.accept(independent, await peer.measure(independent))
      const pending = await peer.status()
      assert.deepEqual(pending.answers.map(a => a.receipt_id), [other.receipt_id])
      assert.deepEqual(await answers(), [other.receipt_id])
      // The adapter reports no waiting work, but the database still holds V1.
      const { access, stillCurrent } = await fixture.resolve(fixture.token(17), repo, 17)
      const release = await assignment(pool, { repo_id: repo, pr: 17, op: 'release', ...current,
        command_id: randomUUID() }, { ...access, agent: access.identity.agent!, stillCurrent,
        clockTrusted: true, open: true, blockers: [], handoffs: [], release: { shared: true, stopped: true,
          required_wait: false, unshared: false, running: false, reviewing: false, posting: false } })
      assert.equal(release.error, 'conflict')
      assert.equal((await peer.status()).owner, pending.owner)
      fixture.state.snapshot.requirements = {}
      assert.equal((await ref.status()).answers[0].receipt_id, retained.receipt_id)
      assert.deepEqual(await answers(18), [retained.receipt_id])

      // Explicitly confirming no impact keeps both original item definitions and proofs.
      fixture.state.snapshot.requirements = { 116: 'v2' }
      const checked = await peer.post('targets/sync', fixture.amend(17, pending, []))
      assert.equal(checked.target_epoch, 1)
      assert.deepEqual(await peer.post('measurements/start', blocked, 200), { ...rejected, duplicate: true })
      const resumed = await peer.status()
      assert.deepEqual(resumed.blockers, [])
      assert.deepEqual(resumed.answers.map(x => x.receipt_id).sort(), [original.receipt_id, other.receipt_id].sort())
      assert.deepEqual(await answers(), [original.receipt_id, other.receipt_id].sort())
      assert.ok(resumed.requests.every(r => r.items[0].item_epoch === 1))
      await peer.start(req.request_id!)

      fixture.state.snapshot.requirements = {}
      await peer.call('status', undefined, 503)
      // Start with no cached status. Only a confirmed unlink can expose the
      // pending basis. Nothing is applied until the explicit sync.
      fixture.state.removed_requirements = [116]
      const pendingRemoval = await peer.status()
      assert.equal(pendingRemoval.basis_receipt, checked.receipt_id)
      assert.ok(pendingRemoval.blockers.some(b => b.code === 'target_changed'))
      assert.deepEqual(pendingRemoval.allowed, ['inspect', 'sync'])
      assert.deepEqual(pendingRemoval.answers, [])
      await peer.post('requests', request(), 503)
      const remove = fixture.amend(17, pendingRemoval, [], undefined, { 116: null })
      assert.equal((await peer.post('targets/sync', remove)).target_epoch, 2)
      delete fixture.state.removed_requirements
      assert.ok((await peer.status()).blockers.some(b => b.code === 'issue_changed'))
      await peer.post('measurements/start', { ...item, request_id: req.request_id, target_epoch: 2 }, 409)
      assert.deepEqual(await roles(), [[16, 'requirement'], [18, 'reference']])
      // Restoring a link cannot silently re-bind an orphaned test.
      const orphan = await peer.status()
      fixture.state.snapshot.requirements = { 116: 'v3' }
      const restore = (from?: string) => {
        const link = fixture.amend(17, orphan, [], undefined, { 116: 'requirement' })
        if (from) fixture.changes.get(link.change_ref)!.issue_before = { 116: from }
        return { ...link, target_epoch: 2 }
      }
      // Only the adapter can prove the v2 -> v3 change while the link was absent.
      await peer.post('targets/sync', restore(), 409)
      await peer.post('targets/sync', restore('v1'), 409)
      assert.deepEqual(await roles(), [[16, 'requirement'], [18, 'reference']])
      assert.equal((await peer.post('targets/sync', restore('v2'))).target_epoch, 3)
      const restored = await peer.status()
      assert.ok(restored.blockers.some(b => b.code === 'issue_changed'))
      await peer.post('measurements/start', { ...item, request_id: req.request_id, target_epoch: 3 }, 409)
      const change = { ...item, request_id: req.request_id!, expected_seq: restored.requests[0].expected_seq,
        proposal_ref: randomUUID(), definition: one.definition, version: one.version, conditions: 'changed while unlinked',
        issue: 116, condition_version: 'v3' }
      const decision_ref = fixture.register({ ...change, action: 'revise', repo_id: repo, pr: 17, target_epoch: 3 })
      const rebind = fixture.amend(17, restored, [{ ...change, decision_ref }])
      await peer.post('targets/sync', { ...rebind, target_epoch: 3 })
      await peer.post('measurements/start', { ...item, request_id: req.request_id, target_epoch: 3, item_epoch: 2 })
      fixture.state.snapshot.requirements = {}
      const prior = await ref.status()
      fixture.state.snapshot.requirements = { 116: 'v3' }
      const promote = fixture.amend(18, prior, [], undefined, { 116: 'requirement' })
      assert.equal((await ref.post('targets/sync', promote)).target_epoch, 2)
      await ref.post('requests', { ...dependent, target_epoch: 2 })
      assert.deepEqual(await roles(), [[16, 'requirement'], [17, 'requirement'], [18, 'requirement']])

      // Writer saw the unlink, not v3. The net role is unchanged at sync.
      fixture.state.snapshot.requirements = {}
      fixture.state.removed_requirements = [116]
      const pendingReturn = await writer.status()
      const gap = fixture.targets.get(16)!
      delete fixture.state.removed_requirements
      fixture.state.snapshot.requirements = { 116: 'v4' }
      await writer.status()
      const trail = [gap, fixture.targets.get(16)!]
      await writer.post('targets/sync', fixture.amend(16, pendingReturn, [], trail), 409)
      const back = fixture.amend(16, pendingReturn, [], trail)
      fixture.changes.get(back.change_ref)!.issue_before = { 116: 'v3' }
      assert.equal((await writer.post('targets/sync', back)).target_epoch, 3)
    } finally {
      delete fixture.state.removed_requirements
      fixture.state.snapshot.requirements = {}
    }
  })

  await t.test('D2/D3: unassigned sync holds only unchecked dependencies and needs an explicit unlink', async () => {
    const writer = calls(60), peer = calls(61), ref = calls(62)
    const sync = syncConditions(pool, fixture.resolve, 'free_conditions')
    const cursors = async () => (await pool.query(`SELECT pr,next_seq,generation FROM pulls
      WHERE repo_id=$1 AND pr IN (60,61,62) ORDER BY pr`, [repo])).rows
    await writer.post('targets/sync', initial, 201, syncToken)
    await admin.query("INSERT INTO issues VALUES ($1,118,'v1')", [repo])
    await admin.query('INSERT INTO pulls (repo_id,pr) VALUES ($1,61),($1,62)', [repo])
    await admin.query(`INSERT INTO issue_pr VALUES
      ($1,118,61,'requirement','explicit'),($1,118,62,'reference','explicit')`, [repo])
    await ref.sync()
    const simple = await ref.post('requests', request())
    await ref.accept(simple, await ref.measure(simple))
    const reference = await ref.status(), initialBasis = await writer.status()
    try {
      fixture.state.snapshot.requirements = { 118: 'v1' }
      await peer.sync()
      const dependent = await peer.post('requests', request([{ ...one, issue: 118 }]))
      await peer.accept(dependent, await peer.measure(dependent))
      const independent = await peer.post('requests', request())
      const retained = await peer.accept(independent, await peer.measure(independent))
      const original = await peer.status(), untouched = await cursors()
      const add = conditions(fixture, 60, initialBasis, undefined, undefined, { links: { 118: 'requirement' } })
      assert.partialDeepStrictEqual(await sync(add), { status: 201, data: { target_epoch: 2 } })
      const linked = await writer.status()
      fixture.state.snapshot.requirements = { 118: 'v2' }
      for (const condition_review of [undefined, { ref: randomUUID(), items: 'revised' as const }]) {
        const incomplete = conditions(fixture, 60, linked, undefined, undefined, { condition_review })
        assert.deepEqual(await sync(incomplete), { status: 503, data: { error: 'unavailable' } })
      }
      const confirmed = conditions(fixture, 60, linked)
      const updated = await sync(confirmed)
      assert.partialDeepStrictEqual(updated, { status: 201, data: { target_epoch: 2, event_seq: linked.accepted_seq + 1 } })
      const checked = await writer.status()
      assert.equal(checked.basis_receipt, (updated.data as Receipt).receipt_id)
      fixture.state.snapshot.requirements = { 118: 'v1' }
      const held = await peer.status()
      assert.deepEqual(held.answers.map(a => a.receipt_id), [retained.receipt_id])
      assert.ok(held.blockers.some(b => b.code === 'issue_changed' && b.source === '118'))
      fixture.state.snapshot.requirements = {}
      assert.deepEqual(await ref.status(), reference)
      assert.deepEqual((await cursors()).slice(1), untouched.slice(1))

      // The second PR explicitly confirms no item changes along v1 → v2 → v3.
      fixture.state.snapshot.requirements = { 118: 'v1' }
      await age(admin, 61, 300)
      const basis = await peer.status(), proof = await transfer(admin, 61)
      fixture.state.snapshot.requirements = { 118: 'v2' }
      const middle = (await fixture.resolve(token, repo, 61)).access.snapshot
      fixture.state.snapshot.requirements = { 118: 'v3' }
      const last = (await fixture.resolve(token, repo, 61)).access.snapshot
      const catchUp = conditions(fixture, 61, basis, proof, [middle, last])
      const result = await syncConditions(pool, fixture.resolve, 'expired_conditions')(catchUp)
      assert.partialDeepStrictEqual(result, { status: 201, data: { target_epoch: 1 } })
      const resumed = await peer.status()
      assert.deepEqual(resumed.answers, original.answers)
      assert.deepEqual(resumed.requests, original.requests)
      assert.deepEqual(resumed.blockers, [])

      // Replaying the first PR's v2 receipt cannot change v3 or write to any of the three PRs.
      const beforeReplay = await cursors()
      fixture.state.snapshot.requirements = {}
      assert.deepEqual(await sync(confirmed), { status: 200, data: { ...updated.data, duplicate: true } })
      assert.deepEqual(await cursors(), beforeReplay)
      const shared = await pool.query('SELECT condition_version FROM issues WHERE repo_id=$1 AND issue=118', [repo])
      assert.deepEqual(shared.rows, [{ condition_version: 'v3' }])

      await writer.call('status', undefined, 503)
      assert.equal((await sync(conditions(fixture, 60, checked))).status, 409)
      fixture.state.removed_requirements = [118]
      const pending = await writer.status()
      assert.equal(pending.basis_receipt, checked.basis_receipt)
      const unlink = conditions(fixture, 60, pending, undefined, undefined, { links: { 118: null } })
      assert.partialDeepStrictEqual(await sync(unlink), { status: 201, data: { target_epoch: 3 } })
      delete fixture.state.removed_requirements
      assert.deepEqual((await writer.status()).blockers, [])
    } finally {
      delete fixture.state.recovery
      delete fixture.state.removed_requirements
      fixture.state.snapshot.requirements = {}
    }
  })

  await t.test('L: shared issue changes require a new version and a continuous path through the DB version', async () => {
    const a = calls(19), b = calls(20)
    await admin.query("INSERT INTO issues VALUES ($1,117,'v1')", [repo])
    await admin.query('INSERT INTO pulls (repo_id, pr) VALUES ($1,19),($1,20)', [repo])
    await admin.query(`INSERT INTO issue_pr VALUES
      ($1,117,19,'requirement','explicit'),($1,117,20,'requirement','explicit')`, [repo])
    try {
      fixture.state.snapshot.requirements = { 117: 'v1' }
      await a.sync()
      await b.sync()
      const req = await a.post('requests', request([{ ...one, issue: 117 }]))
      const basis = await a.status()
      const change = (condition_version: string) => {
        const edit = { ...item, issue: 117, condition_version, request_id: req.request_id!,
          expected_seq: req.event_seq, definition: one.definition, version: one.version,
          conditions: 'changed', proposal_ref: randomUUID() }
        const decision_ref = fixture.register({ ...edit, action: 'revise', repo_id: repo, pr: 19, target_epoch: 1 })
        return fixture.amend(19, basis, [{ ...edit, decision_ref }])
      }
      await a.post('targets/sync', change('v1'), 409)
      assert.deepEqual(await a.status(), basis)
      fixture.state.snapshot.requirements = { 117: 'v2' }
      await a.post('targets/sync', change('v2'))
      const confirmed = await a.status()
      const catchingUp = await b.status()
      const middle = fixture.targets.get(20)!
      fixture.state.snapshot.requirements = { 117: 'v3' }
      await b.status()
      const latest = fixture.targets.get(20)!
      await b.post('targets/sync', fixture.amend(20, catchingUp, [], [latest]), 409)
      await b.post('targets/sync', fixture.amend(20, catchingUp, [], [middle, latest]))
      assert.deepEqual((await b.status()).blockers, [])

      // A has not observed v3. Its independent v2 -> v4 trail cannot overwrite it.
      fixture.state.snapshot.requirements = { 117: 'v4' }
      await a.post('targets/sync', fixture.amend(19, confirmed, []), 409)
      const { rows } = await admin.query('SELECT condition_version FROM issues WHERE repo_id=$1 AND issue=117', [repo])
      assert.deepEqual(rows, [{ condition_version: 'v3' }])
    } finally { fixture.state.snapshot.requirements = {} }
  })

  await t.test('A: an incomplete observation cannot leave a partial sync', async () => {
    const c = calls(14)
    const original = fixture.state.snapshot
    try {
      for (const invalid of [{ merge_base: '' }, { head: { ...original.head, sha: 'bad' } },
                             { criteria: ' ' }, { base: { ...original.base, ref: 'main' } }]) {
        fixture.state.snapshot = { ...original, ...invalid }
        await c.post('targets/sync', initial, 503, syncToken)
      }
    } finally { fixture.state.snapshot = original }
    assert.equal((await admin.query('SELECT FROM pulls WHERE pr=14')).rowCount, 0)
    assert.equal((await c.sync()).event_seq, 1)
  })

  await t.test('A: observing A -> B -> A via status alone holds the old answer without writing', async () => {
    const c = calls(15)
    await c.sync()
    const origin = await c.post('requests', request())
    const accepted = await c.accept(origin, await c.measure(origin))
    const a = await c.status()
    assert.equal(a.answers.length, 1)
    const head = fixture.state.snapshot.head
    try {
      head.sha = 'e'.repeat(40)
      assert.equal((await c.status()).blockers[0].code, 'target_changed')
    } finally { head.sha = a.head.sha }
    const held = await c.status()
    assert.equal(held.answers.length, 0)
    assert.equal(held.blockers[0].code, 'target_changed')
    assert.deepEqual(await c.call('receipts/' + accepted.receipt_id), accepted)
    assert.equal((await c.post('requests', request(), 409)).event_seq, accepted.event_seq + 1)
    fixture.decisions.delete(accepted.decision_ref!)
    assert.deepEqual(await c.status(), held)
  })

  await t.test('A: separate measurement checks from proof of user intent', async () => {
    const c = calls(21), other = calls(22)
    await c.sync()
    await other.sync()
    const origin = await c.post('requests', request([one, two]))
    const success = await c.measure(origin)
    await c.accept(origin, success)
    const foreign = await other.measure(await other.post('requests', request()))
    const v2 = await c.measure(origin, 'V2')
    const failed = await c.measure(origin, 'V1', 'fail')
    const old = await c.measure(await c.post('requests', request([{ ...one, version: '0' }])))
    const dest = await c.post('requests', request())
    const before = await c.status()
    for (const source of [undefined, 'unknown', foreign.receipt_id, v2.receipt_id,
                          failed.receipt_id, old.receipt_id, success.start_receipt]) {
      const intent = decision(21, dest.request_id!, source!)
      const result = await c.post('answers', answer(intent, fixture.register(intent)), 422)
      assert.equal(result.error, 'missing_source')
      assert.deepEqual(await c.status(), before)
    }
    const wanted = decision(21, dest.request_id!, success.receipt_id)
    const wrong = fixture.register({ ...wanted, request_id: origin.request_id! })
    for (const ref of [wrong, 'forged']) {
      const body = { ...answer(wanted, ref), command_id: randomUUID() }
      const refused = await c.post('answers', body, 422)
      assert.equal(refused.error, 'missing_decision')
      assert.deepEqual(await c.post('answers', body, 200), { ...refused, duplicate: true })
      assert.deepEqual(await c.status(), before)
    }
    const accepted = await c.accept(dest, success)
    const after = await c.status()
    assert.equal(after.answers.length, before.answers.length + 1)
    assert.ok(after.blockers.every(b => !b.source.startsWith(dest.request_id!)))
    // Only the receipt changes. The replacement also passed, but was never chosen.
    const replacement = await c.measure(dest)
    assert.deepEqual(await c.call('receipts/' + accepted.receipt_id), accepted)
    await admin.query('UPDATE receipts SET details = details || $1::jsonb WHERE pr=21 AND receipt_id=$2',
      [{ measurement_receipt: replacement.receipt_id }, accepted.receipt_id])
    await c.call('receipts/' + accepted.receipt_id, undefined, 503)
    await c.post('answers', { ...answer(wanted, accepted.decision_ref!), command_id: accepted.command_id }, 503)
  })

  await t.test('A: missing proof blocks the affected answer but leaves independent work available', async () => {
    const pr = 26, c = calls(pr)
    await c.sync()
    const a = await c.post('requests', request([one, two]))
    const b = await c.post('requests', request())
    const wanted = decision(pr, a.request_id!, (await c.measure(a)).receipt_id)
    const body = answer(wanted, fixture.register(wanted))
    const accepted = await c.post('answers', body)
    const pending = await c.start(b.request_id!)
    fixture.decisions.delete(body.decision_ref)
    await c.call('status', undefined, 503)
    await c.call('receipts/' + accepted.receipt_id, undefined, 503)
    await c.post('answers', { ...body, command_id: accepted.command_id }, 503)
    const correction = { ...wanted, corrects_receipt: accepted.receipt_id }
    await c.post('answers', answer(correction, fixture.register(correction)), 503)
    await c.post(c.path(pending), { result: 'pass' })
    await c.start(b.request_id!)
    await c.post('requests', request())
    await c.start(a.request_id!, 'V2')
  })

  await t.test('A: ID changes carry only refusals, and a withdrawal closes exactly one request', async () => {
    const pr = 23, c = calls(pr), scope = { repo_id: repo, pr, target_epoch: 1 }
    await c.sync()
    const a = await c.post('requests', request([one, two]))
    const start = await c.start(a.request_id!, 'V2')
    const source = await c.measure(a)
    const v1 = await c.accept(a, source)
    const v2 = { request_id: a.request_id!, item_id: 'V2', item_epoch: 1 }
    const no = { ...v2, kind: 'test', answer: 'decline', reason_code: 'user_declined' } as const
    const d = await c.post('answers', { ...no, decision_ref: fixture.register({ ...scope, ...no }) })
    const old = decision(pr, a.request_id!, source.receipt_id)
    await c.post('answers', { ...answer(old, v1.decision_ref!), command_id: v1.command_id }, 200)
    assert.equal((await c.status()).declines[0].receipt_id, d.receipt_id)
    const issue = (from: Receipt, expected_seq: number) => {
      const link = { corrects_receipt: from.receipt_id, expected_seq }
      return { ...request([one, two]), ...link, decision_ref: fixture.register({
        ...scope, ...link, action: 'reissue', request_id: from.request_id!,
      }) }
    }
    await c.post('requests', issue(a, v1.event_seq), 409)
    const correction = { ...issue(a, d.event_seq), command_id: randomUUID() }
    await c.post('requests', { ...correction, command_id: randomUUID(),
      items: [one, { ...two, required: false }] }, 409)
    const b = await c.post('requests', correction)
    // A/V1 was not carried forward. Losing it prevents disclosure of the old
    // receipt but doesn't block B. The decision that closed A is still needed.
    fixture.decisions.delete(v1.decision_ref!)
    await c.call('receipts/' + v1.receipt_id, undefined, 503)
    assert.equal((await c.status()).declines[0].receipt_id, d.receipt_id)
    const search = reader(pool, fixture.resolve, fixture.readOptions(process.env.DL_TMP!))
    const visible = await search({ repo_id: repo, token, op: 'history', query: { pr, kind: 'answer' } })
    assert.ok('items' in visible)
    assert.deepEqual(visible.items.map(row => row.receipt_id), [d.receipt_id])
    const x = await c.post('requests', issue(b, b.event_seq))
    const state = await c.status()
    assert.deepEqual(state.answers, [])
    assert.deepEqual(state.declines, [{ ...no, request_id: x.request_id, origin_request: a.request_id,
      decision_ref: d.decision_ref, receipt_id: d.receipt_id }])
    assert.deepEqual(state.closures.map(r => r.successor_id), [b.request_id, x.request_id])
    assert.equal(state.requests[0].expected_seq, x.event_seq)
    await c.post(c.path(start), { result: 'pass' }, 409)
    await c.post('measurements/start', v2, 409)
    const yes = { ...no, request_id: x.request_id!, corrects_receipt: d.receipt_id }
    await c.post('answers', { ...yes, decision_ref: d.decision_ref }, 409)
    const updated = await c.post('answers', { ...yes, decision_ref: fixture.register({ ...scope, ...yes }) })
    const close = { action: 'withdraw', corrects_receipt: x.receipt_id, expected_seq: updated.event_seq } as const
    const intent = { ...scope, ...close, request_id: x.request_id! }
    const withdrawal = { ...close, decision_ref: fixture.register(intent) }
    await c.post('requests', { ...withdrawal, decision_ref: 'unknown' }, 422)
    const other = await c.post('requests', request([{ ...one, required: false }]))
    // X still depends on the first reissue in A -> B -> X.
    const reissue = fixture.decisions.get(correction.decision_ref)!
    fixture.decisions.delete(correction.decision_ref)
    await c.post('measurements/start', { ...item, request_id: x.request_id }, 503)
    await c.start(other.request_id!)
    fixture.decisions.set(correction.decision_ref, reissue)
    const closed = await c.post('requests', withdrawal)
    const after = await c.status()
    assert.deepEqual(after.requests.map(r => r.request_id), [other.request_id])
    assert.deepEqual([after.declines, after.answers, after.blockers], [[], [], []])
    assert.equal(after.closures.at(-1)?.action, 'withdraw')
    await c.post('requests', withdrawal, 409)
    await c.post('requests', issue(x, updated.event_seq), 409)
    await c.post('answers', { ...yes, decision_ref: fixture.register({ ...scope, ...yes }) }, 409)
    assert.deepEqual(await c.call('receipts/' + d.receipt_id), d)
    assert.deepEqual(await c.post('requests', correction, 200), { ...b, duplicate: true })
    assert.deepEqual(await c.status(), after)
    await admin.query('DELETE FROM request_closures WHERE pr=$1 AND receipt_id=$2', [pr, b.receipt_id])
    await c.call('status', undefined, 503)
    await c.post('requests', correction, 503)
    await admin.query('INSERT INTO request_closures VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [repo, pr, a.request_id, b.request_id, b.receipt_id, correction.decision_ref, d.event_seq])
    fixture.decisions.delete(withdrawal.decision_ref)
    await c.call('receipts/' + closed.receipt_id, undefined, 503)
    await c.call('status', undefined, 503)
    fixture.decisions.set(withdrawal.decision_ref, intent)
    assert.deepEqual(await c.call('receipts/' + closed.receipt_id), closed)
    await admin.query("UPDATE receipts SET details = details - 'action' WHERE pr=$1 AND receipt_id=$2",
      [pr, closed.receipt_id])
    await c.call('receipts/' + closed.receipt_id, undefined, 503)
    await c.post('requests', { ...withdrawal, command_id: closed.command_id }, 503)
  })

  await t.test('A: a carried refusal needs its own source and a decision addressed to the new ID', async () => {
    const pr = 25, c = calls(pr), scope = { repo_id: repo, pr, target_epoch: 1 }
    await c.sync()
    const a = await c.post('requests', request([{ ...one, required: false }]))
    const m = await c.measure(a)
    const no = { ...item, request_id: a.request_id!, kind: 'test', answer: 'decline',
      reason_code: 'user_declined' } as const
    const d = await c.post('answers', { ...no, decision_ref: fixture.register({ ...scope, ...no }) })
    const link = { corrects_receipt: a.receipt_id, expected_seq: d.event_seq }
    const b = await c.post('requests', { ...request([{ ...one, required: false }]), ...link,
      decision_ref: fixture.register({ ...scope, ...link, action: 'reissue', request_id: a.request_id! }) })
    const held = await c.status()
    assert.equal(held.declines[0].receipt_id, d.receipt_id)
    assert.deepEqual(held.blockers, [])
    const yes = { ...decision(pr, b.request_id!, m.receipt_id), corrects_receipt: d.receipt_id }
    const wrong = fixture.register({ ...yes, request_id: a.request_id! })
    await c.post('answers', answer(yes, wrong), 422)
    await c.post('answers', answer(yes, fixture.register(decision(pr, b.request_id!, m.receipt_id))), 422)
    assert.deepEqual(await c.status(), held)
    await c.post('answers', answer(yes, fixture.register(yes)))
    assert.deepEqual((await c.status()).declines, [])
    fixture.decisions.delete(d.decision_ref!)
    await c.call('status', undefined, 503)
  })

  await t.test('R: only one correction or withdrawal can use the same starting state', async () => {
    const pr = 24, c = calls(pr), scope = { repo_id: repo, pr, target_epoch: 1 }
    await c.sync()
    for (const withdraw of [false, true]) {
      const a = await c.post('requests', request())
      const m = await c.measure(a)
      const intent = { ...item, request_id: a.request_id!, kind: 'test', answer: 'decline',
        reason_code: 'user_declined' } as const
      const d = await c.post('answers', { ...intent, decision_ref: fixture.register({ ...scope, ...intent }) })
      const replace = { ...decision(pr, a.request_id!, m.receipt_id), corrects_receipt: d.receipt_id }
      const close = { action: 'withdraw', corrects_receipt: a.receipt_id, expected_seq: d.event_seq } as const
      const retry = { ...intent, corrects_receipt: d.receipt_id }
      const results = await Promise.all([
        c.submit('answers', answer(replace, fixture.register(replace))),
        withdraw ? c.submit('requests', { ...close, decision_ref: fixture.register({
          ...scope, ...close, request_id: a.request_id!,
        }) }) : c.submit('answers', { ...retry, decision_ref: fixture.register({ ...scope, ...retry }) }),
      ])
      assert.deepEqual(results.map(r => r.statusCode).sort(), [201, 409])
      const winner = results.find(r => r.statusCode === 201)!.json<Receipt>()
      const status = await c.status()
      const effective = [...status.answers, ...status.declines, ...status.closures]
        .filter(r => r.request_id === a.request_id)
      assert.deepEqual(effective.map(r => r.receipt_id), [winner.receipt_id])
    }
  })

  await t.test('R: competing amendments and measurement starts must recheck the same basis', async () => {
    const pr = 27, c = calls(pr)
    await c.sync()
    const request_id = (await c.post('requests', request())).request_id!
    for (const competeWithStart of [false, true]) {
      const before = await c.status()
      const { expected_seq, items: [{ item_epoch }] } = before.requests[0]
      const dest = { ...item, request_id, item_epoch }
      const propose = (conditions: string) => {
        const edit = { ...dest, expected_seq, conditions, definition: one.definition, version: one.version,
          proposal_ref: randomUUID() }
        const decision_ref = fixture.register({ ...edit, action: 'revise', repo_id: repo, pr, target_epoch: 1 })
        return fixture.amend(pr, before, [{ ...edit, decision_ref }])
      }
      const first = propose('new-' + item_epoch)
      const second = competeWithStart ? dest : propose('alternative')
      const both = await Promise.all([c.submit('targets/sync', first),
        c.submit(competeWithStart ? 'measurements/start' : 'targets/sync', second)])
      assert.deepEqual(both.map(r => r.statusCode).sort(), [201, 409])
      const winner = both.find(r => r.statusCode === 201)!.json<Receipt>()
      const after = await c.status()
      const amended = winner.operation === 'sync'
      assert.equal(after.basis_receipt, amended ? winner.receipt_id : before.basis_receipt)
      assert.equal(after.accepted_seq, winner.event_seq)
      assert.equal(after.requests[0].expected_seq, winner.event_seq)
      assert.equal(after.requests[0].items[0].item_epoch, item_epoch + Number(amended))
      assert.equal((await admin.query('SELECT FROM item_revisions WHERE pr=$1 AND prior_epoch=$2',
        [pr, item_epoch])).rowCount, Number(amended))
      assert.equal((await admin.query('SELECT FROM measurements WHERE pr=$1', [pr])).rowCount, Number(!amended))
    }
  })

  await t.test('R: retries, competing submissions, original failure and a new execution', async () => {
    const c = calls(31)
    await c.sync()
    const body = { ...request(), command_id: randomUUID() }
    const submit = () => c.submit('requests', body)
    const both = await Promise.all([submit(), submit()])
    assert.deepEqual(both.map(r => r.statusCode).sort(), [200, 201])
    const [first, dupe] = both.map(r => r.json<Receipt>())
    assert.equal(first.receipt_id, dupe.receipt_id)
    assert.equal(first.event_seq, dupe.event_seq)
    const mismatch = await c.post('requests', { ...body, items: [two] }, 409)
    assert.equal(mismatch.error, 'conflict')
    const failed = await c.measure(first, 'V1', 'fail')
    const passed = await c.measure(first)
    assert.notEqual(passed.measurement_id, failed.measurement_id)
    const path = c.path(failed)
    await c.post(path, { result: 'pass' }, 409)
    const replay = await c.post(path, { command_id: failed.command_id, result: 'fail' }, 200)
    assert.deepEqual(replay, { ...failed, duplicate: true })
    assert.equal((await c.status()).blockers.length, 1)
  })

  await t.test('R: an unbound command gets no receipt before sync or after a claim', async () => {
    const c = calls(33)
    await c.post('targets/sync', { target_epoch: 1 }, 409)
    const body = { ...request(), command_id: randomUUID() }
    const denied = await c.post('requests', body, 409, token)
    assert.deepEqual(denied, { error: 'stale_owner' })
    await c.call('receipts?command_id=' + body.command_id, undefined, 404)
    await c.sync()
    assert.deepEqual(await c.post('requests', body, 409, token), denied)
    await c.call('receipts?command_id=' + body.command_id, undefined, 404)
    assert.equal((await c.status()).blockers.length, 0)
    await c.post('requests', body)
  })

  await t.test('R: rollback after the receipt insert and recover a lost COMMIT response', async t => {
    const c = calls(32)
    await c.sync()
    const body = { ...request(), command_id: randomUUID() }
    await admin.query('ALTER TABLE items ADD CONSTRAINT injected CHECK (pr <> 32)')
    try {
      await c.post('requests', body, 503)
      for (const name of ['requests', 'receipts', 'items']) {
        const { rows: [count] } = await admin.query('SELECT count(*) AS n FROM ' + name + ' WHERE pr=32')
        assert.equal(count.n, name === 'receipts' ? '2' : '0')
      }
    } finally {
      await admin.query('ALTER TABLE items DROP CONSTRAINT injected')
    }

    const isolated = testPool({ ...pg.app, max: 1 })
    t.after(() => isolated.end())
    const db = await isolated.connect()
    const pid = (await db.query('SELECT pg_backend_pid() AS id')).rows[0].id
    const query = db.query
    let dropped = false
    t.mock.method(db, 'query', async (...args: unknown[]) => {
      const value = await Reflect.apply(query, db, args)
      if (args[0] === 'COMMIT') {
        dropped = true
        const now = process.hrtime.bigint
        t.mock.method(process.hrtime, 'bigint', () => now() + 301_000_000_000n)
        throw new Error('lost response')
      }
      return value
    })
    db.release()
    const saved = await service(isolated, fixture.resolve)({ op: 'request', repo_id: repo, pr: 32,
      token: fixture.token(32), body: { ...current, ...body } })
    assert.ok(dropped)
    assert.equal(saved.status, 200)
    assert.notEqual((await isolated.query('SELECT pg_backend_pid() AS id')).rows[0].id, pid)
    const stored = await c.call<Receipt>('receipts?command_id=' + body.command_id)
    assert.deepEqual(saved.data, { ...stored, duplicate: true })
    assert.equal(stored.event_seq, 3)
    assert.equal((await c.status()).blockers.length, 1)
  })

  await t.test('B2: every registered update requires the current claim or a dedicated credential', async () => {
    const pr = 43, c = calls(pr)
    await c.sync()
    const previous = fixture.token(pr)
    const plan = { expected_plan: 'p', plan_id: 'p' }
    const cases: [typeof updates[number]['op'], object, 'dedicated'?][] = [
      ['sync', {}], ['request', request()], ['start', { ...item, request_id: 'q' }], ['result', { result: 'pass' }],
      ['answer', { ...item, request_id: 'q', kind: 'decision', answer: 'acknowledge', decision_ref: 'd' }],
      ['plan', { action: 'register', expected_plan: null, previous_plan_id: null, basis_receipt: 'b', plan_ref: 'p' }],
      ['plan', { ...plan, action: 'request', assignment_ref: 'a' }],
      ['plan', { ...plan, action: 'apply', basis_receipt: 'b', approval_receipt: 'r', applicability_ref: 'a' }],
      ['plan', { ...plan, action: 'result', review_request_id: 'q', result_ref: 'r' }, 'dedicated'],
      ['report', { expected_report: null, expected_plan: 'p', basis_receipt: 'b', code_review_id: 'c',
        consistency_review_id: 'v', report_ref: 'r' }],
      ['review_start', { expected_review: null, expected_plan: 'p', basis_receipt: 'b', assignment_ref: 'a', kind: 'code' }],
      ['review_interrupt', { mode: 'cancel' }],
      ['review_interrupt', { mode: 'ended', attempt_id: 'a', termination_ref: 'e' }, 'dedicated'],
      ['review_launch', { attempt_id: 'a', launch_ref: 'l' }, 'dedicated'],
      ['review_result', { attempt_id: 'a', result_ref: 'r' }, 'dedicated'],
    ]
    assert.deepEqual(new Set(cases.map(([op]) => op)), new Set(updates.map(u => u.op)))
    for (const [op, body, dedicated] of cases) {
      const path = updates.find(u => u.op === op)!.path.replace(':id', 'id')
      const denied = await c.post(path, body, dedicated ? 403 : 409, dedicated ? previous : token)
      assert.deepEqual(denied, { error: dedicated ? 'forbidden' : 'stale_owner' })
    }
    assert.equal((await admin.query('SELECT FROM receipts WHERE pr=43')).rowCount, 2)
    const { generation } = await c.status()
    await age(admin, pr, 300)
    const free = await c.status()
    const next = await fixture.claim(pool, pr, free.generation, free.target_epoch, [await transfer(admin, pr)])
    const { access: { identity } } = await fixture.resolve(next.token, repo, pr)
    const body = { ...request(), generation: next.generation, command_id: randomUUID() }
    for (const mismatch of [{ session: 'other' }, { agent: 'other' }, { claim: { ...identity.claim!, pr: 44 } },
      { claim: { ...identity.claim!, generation } }, { claim: { ...identity.claim!, claim_receipt: randomUUID() } }]) {
      const credential = randomUUID()
      fixture.launchers.set(credential, { ...identity, ...mismatch })
      assert.deepEqual(await c.post('requests', body, 409, credential), { error: 'stale_owner' })
    }
    assert.deepEqual(await c.post('requests', body, 409, previous), { error: 'stale_owner' })
    assert.deepEqual(await c.post('requests', { ...body, generation }, 409), { error: 'stale_owner' })
    assert.equal((await c.post('requests', body)).event_seq, 5)
  })

  await t.test('P: recheck permission and generation after an actual row-lock wait', async t => {
    const c = calls(40)
    await c.sync()
    const basis = await c.status()
    const { criteria } = fixture.state.snapshot
    const blocker = await admin.connect()
    try {
      for (const revoke of ['generation', 'permission', 'sync permission']) {
        await blocker.query('BEGIN')
        await blocker.query('SELECT FROM pulls WHERE pr=40 FOR UPDATE')
        if (revoke === 'sync permission') fixture.state.snapshot.criteria = 'new criteria'
        const pending = revoke === 'sync permission'
          ? c.post('targets/sync', fixture.amend(40, basis, []), 403)
          : c.post('requests', request(), revoke === 'generation' ? 409 : 403)
        await t.waitFor(async () => {
          const waiters = await blocker.query('SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))')
          assert.ok(waiters.rowCount)
        })
        if (revoke === 'generation') await age(blocker, 40, 300)
        else fixture.readable = false
        await blocker.query('COMMIT')
        await pending
        if (revoke === 'generation') await age(blocker, 40, 0)
        fixture.readable = true
      }
      assert.equal((await blocker.query('SELECT FROM requests WHERE pr=40')).rowCount, 0)
      assert.equal((await blocker.query('SELECT FROM sync_changes WHERE pr=40')).rowCount, 0)
      assert.equal((await c.status()).basis_receipt, basis.basis_receipt)
    } finally {
      fixture.state.snapshot.criteria = criteria
      fixture.readable = true
      await blocker.query('ROLLBACK')
      blocker.release()
    }
  })

  await t.test('P: ownership expiring during receipt insertion rolls back only new writes', async t => {
    const c = calls(42)
    const sync = await c.sync()
    const blocker = await admin.connect()
    try {
      await blocker.query('BEGIN; LOCK TABLE receipts IN SHARE MODE')
      const denied = c.post('requests', request(), 409)
      await t.waitFor(async () => {
        assert.ok((await blocker.query(`SELECT FROM pg_stat_activity
          WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount)
      })
      await age(blocker, 42, 300)
      await blocker.query('COMMIT')
      assert.equal((await denied).error, 'stale_owner')
      assert.equal((await admin.query('SELECT FROM requests WHERE pr=42')).rowCount, 0)
      assert.equal((await admin.query('SELECT FROM receipts WHERE pr=42')).rowCount, 2)
      const retry = await c.post('targets/sync', { ...initial, command_id: sync.command_id }, 200, syncToken)
      assert.deepEqual(retry, { ...sync, duplicate: true })
    } finally {
      await blocker.query('ROLLBACK')
      blocker.release()
    }
  })

  await t.test('P: identity, live permissions, restoration and unchanged comments', async () => {
    const c = calls(41)
    const sync = await c.sync()
    const actor = fixture.state.identity
    const original = await c.status()
    fixture.comment = 'edited normally'
    assert.deepEqual(await c.status(), original)
    actor.role = 'viewer'
    await c.post('requests', request(), 403)
    const clock = await testClock(pg.app)
    clock.hold()
    await c.post('requests', request(), 403)
    assert.ok(await clock.resume())
    actor.role = 'implementer'
    actor.device = 'pc2'
    await c.post('requests', request(), 409)
    actor.device = 'pc'
    await c.post('requests', { ...request(), generation: current.generation + 1 }, 409)
    await c.post('requests', { ...request(), restore_id: 'old' }, 409)
    for (const [code, set] of [
      [403, () => { fixture.readable = false }],
      [503, () => { fixture.reachable = false }],
      [401, () => { actor.expires = 0 }],
    ] as const) {
      const expires = actor.expires
      set()
      const view = await c.call('receipts/' + sync.receipt_id, undefined, code)
      const replay = await c.post('targets/sync', { ...initial, command_id: sync.command_id }, code, syncToken)
      for (const data of [view, replay]) assert.deepEqual(Object.keys(data as object), ['error'])
      fixture.readable = fixture.reachable = true
      actor.expires = expires
    }
    assert.deepEqual(await c.status(), original)
    fixture.state.snapshot.head.sha = 'e'.repeat(40)
    assert.equal((await c.post('requests', request(), 409)).error, 'target_changed')
    fixture.state.snapshot.head.sha = original.head.sha
    assert.equal((await c.status()).blockers[0].code, 'target_changed')
  })
})
