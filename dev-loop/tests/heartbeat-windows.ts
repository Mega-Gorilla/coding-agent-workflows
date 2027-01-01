import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { constants, setPriority } from 'node:os'
import { isAbsolute } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { migrate } from '../src/adapters/migrations.js'
import { implementationSession, type SessionConnection } from '../src/cli/session-heartbeat.js'
import type { Receipt } from '../src/contracts/index.js'
import { service } from '../src/operations/service.js'
import { claimToken, current, Fixtures, initial, repo, request, syncToken } from './fixtures.js'
import { heartbeatSession } from './heartbeat.js'
import { appServer } from './heartbeat-server.js'
import { cluster, testPool } from './postgres.js'

// Explicit Windows run only. Use the real DB and scheduler clocks throughout.
test('H1/H2: waiting, leaving a loaded thread and losing the connection', async t => {
  const exe = process.env.DL_CODEX_EXE
  assert.ok(process.platform === 'win32' && exe && isAbsolute(exe), 'Set DL_CODEX_EXE to an absolute Windows path')
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL)
  const pg = await cluster()
  const pool = testPool({ ...pg.app, max: 1, idleTimeoutMillis: 0, statement_timeout: 5000 })
  t.after(async () => {
    try { await pool.end() } finally { await pg.close() }
  })
  await migrate(pg.migrator)
  const server = await appServer(t, pg.root, exe)
  const origin = performance.now()
  const elapsed = () => Math.round(performance.now() - origin)
  const log = (event: string, data: object = {}) => t.diagnostic(JSON.stringify({ event, ms: elapsed(), ...data }))
  const off = server.connection.onNotification(message => {
    const { method, params } = message as { method?: string, params?: { threadId?: string, status?: { type?: string } } }
    if (params?.threadId !== server.a) return
    if (method === 'thread/closed') log('A closed')
    if (method === 'thread/status/changed' && params.status?.type === 'notLoaded') log('A notLoaded')
  })
  const clients = new Map<string, ReturnType<typeof implementationSession>>()
  const unsubscribes: boolean[] = []
  const reads = new Map<string, number>()
  let maxReadMs = 0, unsubscribed = false
  const connection: SessionConnection = {
    ...server.connection,
    async request(method, params, signal) {
      const start = performance.now()
      if (method === 'thread/unsubscribe') {
        unsubscribes.push(params.threadId === server.a && clients.get(server.a)?.stopped === true)
        log('unsubscribe sent', { stopped: unsubscribes.at(-1) })
      }
      const result = await server.connection.request(method, params, signal)
      if (method === 'thread/read') {
        reads.set(params.threadId, (reads.get(params.threadId) ?? 0) + 1)
        maxReadMs = Math.max(maxReadMs, performance.now() - start)
      } else if ((result as { status?: string })?.status === 'unsubscribed') {
        unsubscribed = true
        log('unsubscribed')
      }
      return result
    },
  }

  async function start(threadId: string, pr: number) {
    const f = new Fixtures(), scope = { repo_id: repo, pr }
    f.state.identity.session = randomUUID()
    const client = implementationSession(connection, threadId, f.state.identity.session)
    clients.set(threadId, client)
    const send = service(pool, f.resolve)
    const sync = await send({ ...scope, token: syncToken, op: 'sync', body: { ...initial, command_id: randomUUID() } })
    assert.equal(sync.status, 201)
    const { access } = await f.resolve(claimToken, repo, pr)
    const claim = await f.claim(pool, pr)
    const pending = await send({ ...scope, token: claim.token, op: 'request',
      body: { ...current, ...request(), command_id: randomUUID() } })
    assert.equal(pending.status, 201)
    const { port, status } = heartbeatSession(pool, f, pr, claim, { ...access, sync: sync.data as Receipt })
    const { requests, blockers } = await status()
    assert.equal(requests[0].items[0].state, 'unanswered')
    assert.equal(blockers[0].code, 'unanswered')
    const observe = port.observe
    const sends: string[] = []
    let active = 0, peak = 0
    port.observe = async signal => {
      peak = Math.max(peak, ++active)
      const view = await observe(signal)
      return { ...view, async send(input, valid) {
        sends.push(input.op)
        try { return await view.send(input, valid) } finally { active-- }
      } }
    }
    await client.start(port)
    assert.equal(client.stopped, false)
    async function check(beats: number) {
      assert.equal(peak, 1)
      assert.equal(active, 0)
      assert.equal(reads.get(threadId), 1 + beats * 2)
      assert.deepEqual(sends, Array.from({ length: beats }, () => ['status', 'heartbeat']).flat())
      assert.partialDeepStrictEqual(await status(), { requests, blockers, generation: claim.generation,
        owner: f.state.identity.actor })
      const { rows: [row] } = await pool.query(`
        SELECT to_json(last_heartbeat_at) AS last, to_json(lease_expires_at) AS deadline,
          ARRAY(SELECT operation || ':' || status FROM receipts WHERE repo_id=$1 AND pr=$2 ORDER BY event_seq) AS events
        FROM assignments WHERE repo_id=$1 AND pr=$2 AND claim_receipt=$3 AND generation=$4 AND session=$5
          AND released_at IS NULL AND lease_expires_at=last_heartbeat_at+interval '300 seconds'`,
        [repo, pr, claim.receipt_id, claim.generation, f.state.identity.session])
      assert.ok(row)
      assert.deepEqual(row.events, ['sync:201', 'claim:201', 'request:201', ...Array(beats).fill('heartbeat:201')])
      return { last: row.last, deadline: row.deadline, peak, beats, reads: reads.get(threadId),
        sinceClaimMs: Date.parse(row.last) - Date.parse(claim.last_heartbeat_at!) }
    }
    return { client, check }
  }

  try {
    const a = await start(server.a, 60)
    log('A waiting')
    await wait(335_000)
    const before = await a.check(11)
    assert.ok(before.sinceClaimMs > 300_000)
    assert.equal(a.client.stopped, false)
    log('A renewed', { ...before, maxReadMs })

    // Only the implementation client ends A. Observe the server's grace period
    // without opening, resuming or subscribing to the released thread.
    const leaving = a.client.end()
    assert.equal(a.client.stopped, true)
    await leaving
    assert.equal(a.client.reason, 'ended')
    assert.equal(a.client.uncertain, false)
    assert.deepEqual(unsubscribes, [true])
    assert.equal(unsubscribed, true)
    for (const delay of [0, 30_000]) {
      if (delay) await wait(delay)
      await server.idle(server.a)
      await server.idle(server.b)
      log('A and B still idle')
    }

    // B has a distinct claim and a fresh sender. Lose the real transport
    // while that sender is active, then observe it past its next tick.
    const b = await start(server.b, 61)
    await wait(34_000)
    assert.deepEqual(await a.check(11), before)
    log('A unchanged', { extraSends: 0, extraReceipts: 0 })
    const live = await b.check(1)
    assert.equal(b.client.stopped, false)
    log('B renewed', live)
    assert.equal(await server.close(), 0)
    assert.equal(b.client.stopped, true)
    assert.equal(b.client.reason, 'unobservable')
    assert.equal(b.client.uncertain, false)
    log('B lost connection')
    await wait(31_000)
    assert.deepEqual(await b.check(1), live)
    assert.deepEqual(unsubscribes, [true])
    log('B unchanged after EOF', { extraSends: 0, extraReceipts: 0, maxReadMs })
  } finally {
    off()
    for (const client of clients.values()) await client.end()
  }
})
