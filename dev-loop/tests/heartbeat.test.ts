import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { startHeartbeat, type HeartbeatPort } from '../src/cli/heartbeat.js'
import { manualClock } from './heartbeat.js'

type View = Awaited<ReturnType<HeartbeatPort['observe']>>
type Send = View['send']

function fixture() {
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
  const watch = startHeartbeat(port, 'acquired', timer.clock)
  return { port, view, watch, timer, calls, status, reply, ids }
}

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
