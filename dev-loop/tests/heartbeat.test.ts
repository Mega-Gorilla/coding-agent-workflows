import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { startHeartbeat, type HeartbeatPort } from '../src/cli/heartbeat.js'
import { implementationSession, type SessionConnection } from '../src/cli/session-heartbeat.js'
import { manualClock } from './heartbeat.js'

type View = Awaited<ReturnType<HeartbeatPort['observe']>>
type Send = View['send']

function setup() {
  const timer = manualClock(), calls: string[] = [], ids = new Set<string>()
  const holder = { repo_id: '1', pr: 2, head_repo_id: '3', head_ref: 'refs/heads/work', actor: 'dev',
    device: 'pc', session: 's', agent: 'codex', restore_id: 'orig', generation: 7, claim_receipt: randomUUID() }
  const basis = { target_epoch: 1, basis_revision: 'A', basis_receipt: 'a' }
  const status = { status: 200, owner: 'dev', generation: 7, state: 'active' }
  const reply: Send = async input => input.op === 'status' ? status : {
    status: 201, generation: 7, receipt_id: randomUUID(), duplicate: false,
    ...input.op === 'heartbeat' && { last_heartbeat_at: '2026-12-01T10:00Z', lease_expires_at: '2026-12-01T10:05Z' },
  }
  const view: View = { holder, open: true, basis, observed_revision: 'A', send: reply }
  const port: HeartbeatPort = { holder, confirmed: () => basis, alive: () => true,
    observe: async () => ({ ...view, send: async (input, valid) => {
      calls.push(input.op)
      if (input.op !== 'status') ids.add(input.command_id)
      return view.send(input, valid)
    } }),
  }
  return { port, view, timer, calls, status, reply, ids }
}

function fixture() {
  const f = setup()
  return { ...f, watch: startHeartbeat(f.port, 'acquired', f.timer.clock) }
}

function sessionFixture() {
  const f = setup()
  const transport = new AbortController()
  let notify: ((message: unknown) => void) | undefined
  let releases = 0
  const connection: SessionConnection = {
    closed: transport.signal,
    onNotification(listener) { notify = listener; return () => { notify = undefined } },
    async request(method, params) {
      if (method === 'thread/unsubscribe') { releases++; return { status: 'unsubscribed' } }
      assert.deepEqual(params, { threadId: 'A', includeTurns: false })
      return { thread: { id: 'A', status: { type: 'active', activeFlags: ['waitingOnUserInput'] } } }
    },
  }
  const client = implementationSession(connection, 'A', f.port.holder.session)
  const start = () => client.start(f.port, 'acquired', f.timer.clock)
  return { ...f, start, client, connection, transport, get releases() { return releases },
    close(threadId: string) { notify?.({ method: 'thread/closed', params: { threadId } }) } }
}

test('H2: bind before starting, ignore another thread and stop on a lost or invalid observation', async () => {
  for (const failure of ['binding', 'closed', 'disconnected', 'wrong thread', 'notLoaded', 'error']) {
    const f = sessionFixture()
    if (failure === 'binding') {
      f.port.holder.session = 'different'
      await assert.rejects(f.start(), /wrong implementation session/)
    } else {
      await f.start()
      f.close('B')
      await f.timer.step()
      assert.deepEqual(f.calls.splice(0), ['status', 'heartbeat'])
      if (failure === 'closed') f.close('A')
      else if (failure === 'disconnected') f.transport.abort()
      else f.connection.request = async () => {
        if (failure === 'error') throw new Error('read unavailable')
        return { thread: { id: failure === 'wrong thread' ? 'B' : 'A',
          status: { type: failure === 'notLoaded' ? 'notLoaded' : 'idle' } } }
      }
      await f.timer.step()
      assert.equal(f.client.reason, failure === 'closed' ? 'ended' : 'unobservable')
    }
    assert.equal(f.timer.scheduled, false)
    assert.deepEqual(f.calls, [])
    await f.client.end()
  }
})

test('H2: cancellation and a late success cannot restart a pending session check', async t => {
  let timeout: AbortController
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 5000)
    timeout = new AbortController()
    return timeout.signal
  })
  for (const during of ['start', 'timeout', 'closed']) {
    const f = sessionFixture()
    if (during !== 'start') await f.start()
    const request = f.connection.request
    let deliver!: (v: unknown) => void
    const delayed = new Promise(resolve => { deliver = resolve })
    f.connection.request = (method, params, signal) => method === 'thread/read'
      ? delayed : request(method, params, signal)
    const done = during === 'start' ? assert.rejects(f.start()) : f.timer.step()
    await Promise.resolve()
    if (during === 'timeout') timeout!.abort()
    else if (during === 'closed') f.close('A')
    else await f.client.end()
    await done
    deliver({ thread: { id: 'A', status: { type: 'idle' } } })
    await f.timer.step()
    assert.equal(f.client.stopped, true)
    assert.deepEqual(f.calls, [])
    await Promise.all([f.client.end(), f.client.end()])
    assert.equal(f.releases, 1)
  }
})

test('H3: only an API outage allows reconnect on the same implementation session', async () => {
  const f = sessionFixture()
  await f.start()
  f.view.send = async (input, valid) => input.op === 'heartbeat' ? { status: 503 } : f.reply(input, valid)
  await f.timer.step()
  assert.equal(f.client.stopped, false)
  f.view.send = f.reply
  await f.timer.step()
  assert.deepEqual(f.calls, ['status', 'heartbeat', 'status', 'reconnect', 'heartbeat'])
  await f.client.end()
  assert.equal(f.client.uncertain, true) // The first heartbeat still has no receipt.
})

test('H1/H2: one watcher per claim, eleven serial updates, session loss is terminal', async () => {
  const { port, timer, watch, calls, ids } = fixture()
  assert.throws(() => startHeartbeat(port, 'acquired', timer.clock), /duplicate/)
  for (let i = 0; i < 11; i++) await timer.step()
  assert.deepEqual(calls, Array(11).fill(['status', 'heartbeat']).flat())
  assert.equal(ids.size, 11)
  port.alive = () => false
  await timer.step()
  assert.equal(watch.stopped, true)
  assert.equal(timer.scheduled, false)
  port.alive = () => true
  await timer.step()
  assert.equal(calls.length, 22)
})

test('H2/H5: no update on uncertain presence, wrong holder, closed PR or unconfirmed sync', async () => {
  const cases: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.port.alive = () => { throw new Error('unknown') } },
    f => { f.view.open = false },
    f => { f.view.observed_revision = 'B' },
    f => { f.view.basis = { ...f.view.basis, basis_receipt: 'other' } },
    ...['session', 'device', 'agent', 'restore_id', 'claim_receipt', 'head_ref'].map(key =>
      ({ view }: ReturnType<typeof fixture>) => { view.holder = { ...view.holder, [key]: 'other' } }),
  ]
  for (const change of cases) {
    const f = fixture()
    change(f)
    await f.timer.step()
    assert.equal(f.watch.stopped, true)
    assert.deepEqual(f.calls, [])
  }
})

test('H3/H4: recheck after a short outage, unknown state, missed slots or inconclusive reply', async () => {
  const recovery = ['status', 'reconnect', 'heartbeat']
  for (const failure of [{ status: 503 }, { status: 200, duplicate: true },
    { status: 200, duplicate: true, error: 'conflict' }, undefined]) {
    const { timer, view, calls, watch, ids, reply, status } = fixture()
    view.send = async input => {
      if (input.op === 'status') return status
      if (!failure) throw new Error('response lost')
      return failure
    }
    await timer.step()
    assert.ok(watch.reason)
    view.send = reply
    await timer.step()
    assert.equal(watch.reason, undefined)
    assert.deepEqual(calls.splice(0), ['status', 'heartbeat', ...recovery])
    assert.equal(ids.size, 3)
    await timer.step(120_000)
    assert.deepEqual(calls.splice(0), recovery)
    status.state = 'unknown'
    await timer.step()
    assert.deepEqual(calls.splice(0), recovery)
    await watch.stop()
  }
})

test('H3: no renewal on replayed reconnect, expiry or rejection after a successful recheck', async () => {
  const { timer, view, calls, watch, status, reply } = fixture()
  status.state = 'unknown'
  view.send = async input => input.op === 'status' ? status : { status: 200, duplicate: true }
  await timer.step()
  assert.deepEqual(calls.splice(0), ['status', 'reconnect'])
  view.send = async (input, valid) => input.op === 'heartbeat'
    ? { status: 409, error: 'stale_owner' } : reply(input, valid)
  await timer.step()
  assert.deepEqual(calls.splice(0), ['status', 'reconnect', 'heartbeat'])
  assert.equal(watch.stopped, true)
  for (const state of ['expired', 'free']) {
    const f = fixture()
    f.status.state = state
    await f.timer.step()
    assert.deepEqual(f.calls, ['status'])
    assert.equal(f.watch.stopped, true)
  }
})

test('H4: only a current refusal can stop the sender', async () => {
  for (const when of ['current', 'deadline', 'aborted']) {
    const { timer, port, watch, calls } = fixture()
    const observe = port.observe
    port.observe = async () => {
      if (when === 'deadline') timer.clock.now = () => 60_000
      if (when === 'aborted') await timer.step(29_999) // Isolate abort before the deadline.
      throw Object.assign(new Error('refused'), { status: 403 })
    }
    await timer.step()
    assert.equal(watch.reason, when === 'current' ? 'observation_refused' : 'timeout')
    port.observe = observe
    await timer.step()
    assert.deepEqual(calls, when === 'current' ? [] : ['status', 'reconnect', 'heartbeat'])
    await watch.stop()
  }
})

test('H4: timeout and stop invalidate late results without overlapping a still pending call', async () => {
  for (const stop of [true, false]) {
    const { timer, port, view, calls, watch, reply } = fixture()
    let enter!: (check: () => boolean) => void, done!: () => void
    const entered = new Promise<() => boolean>(resolve => { enter = resolve })
    const finish = new Promise<void>(resolve => { done = resolve })
    view.send = async (input, valid) => {
      enter(valid)
      await finish
      return reply(input, valid)
    }
    const first = timer.step()
    const valid = await entered
    assert.ok(valid())
    const drain = stop ? watch.stop() : timer.step()
    assert.equal(valid(), false)
    await timer.step()
    assert.throws(() => startHeartbeat(port, 'acquired', timer.clock), /duplicate/)
    assert.deepEqual(calls.splice(0), ['status'])
    done()
    await Promise.all([first, drain])
    await timer.step()
    assert.deepEqual(calls, stop ? [] : ['status', 'reconnect', 'heartbeat'])
    await watch.stop()
  }
})
