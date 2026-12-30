import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'

// A launch is bound to one successful claim. The port holds the credential;
// the loop cannot claim, release, sync a target or unblock business actions.
type Scope = { repo_id: string, pr: number }
type Holder = Scope & {
  head_repo_id: string, head_ref: string, actor: string, agent: string,
  device: string, session: string, generation: number, claim_receipt: string, restore_id: string
}
type Basis = { target_epoch: number, basis_receipt: string, basis_revision: string }
type Command = Scope & ({ op: 'status' } | {
  op: 'heartbeat' | 'reconnect', generation: number, restore_id: string, target_epoch: number, command_id: string
})
type Reply = {
  status: number, duplicate?: boolean, error?: string, owner?: string | null, generation?: number,
  state?: string, receipt_id?: string, last_heartbeat_at?: string, lease_expires_at?: string
}
export type HeartbeatPort = {
  holder: Holder
  alive: () => boolean
  // Only the launcher can confirm a sync receipt for this claim.
  confirmed: () => Basis
  observe: (signal: AbortSignal) => Promise<{
    holder: Holder, open: boolean, basis: Basis, observed_revision: string,
    send: (input: Command, valid: () => boolean) => Promise<Reply>
  }>
}
export type Scheduler = { now: () => number, every: (ms: number, tick: () => Promise<void>) => () => void }
const local: Scheduler = {
  now: () => performance.now(),
  every(ms, tick) {
    const timer = setInterval(tick, ms)
    return () => clearInterval(timer)
  },
}
const period = 30_000
const watching = new Set<string>()
class Stop extends Error {}
class Hold extends Error {}

function accepted(reply: Reply, generation: number) {
  if (reply.status === 200 && reply.duplicate === true) throw new Hold('duplicate')
  if (reply.status !== 201 || reply.generation !== generation || reply.duplicate !== false ||
      !reply.receipt_id || reply.error !== undefined) throw new Stop('invalid_receipt')
}

// Use 'acquired' only immediately after a fresh claim. For a delayed start
// or restart on the same claim, use 'resume' to recheck it immediately.
// Call stop() on session loss, and await it before release. A pending call
// keeps the slot until it actually settles, even if abort was ignored.
export function startHeartbeat(port: HeartbeatPort, mode: 'acquired' | 'resume' = 'acquired', clock = local) {
  const holder = { ...port.holder }
  const { repo_id, pr, generation, restore_id, claim_receipt } = holder
  if (!claim_receipt || watching.has(claim_receipt)) throw new Error('invalid or duplicate watcher')
  let basis = { ...port.confirmed() }
  let reconnect = mode === 'resume'
  let last = clock.now()
  let pending: Promise<void> | undefined
  let active: AbortController | undefined
  let cancel: (() => void) | undefined
  let stopped = false
  let reason: string | undefined
  function stop(why: string) {
    if (stopped) return
    stopped = true
    reason = why
    cancel?.()
    active?.abort()
    if (!pending) watching.delete(claim_receipt)
  }
  function live() {
    if (stopped) return false
    try { if (port.alive() === true) return true } catch { /* observation lost */ }
    stop('session_ended')
    return false
  }
  async function run(signal: AbortSignal, valid: () => boolean) {
    async function call(op: Command['op']) {
      if (!valid()) throw new Hold('timeout')
      const view = await port.observe(signal)
      if (!valid()) throw new Hold('timeout')
      if (view.open !== true || !same(view.holder, holder)) throw new Stop('binding_changed')
      const target = { ...view.basis }
      if (!target.basis_receipt || !target.basis_revision || target.basis_revision !== view.observed_revision ||
          !same(target, port.confirmed())) throw new Stop('sync_required')
      if (!same(target, basis)) {
        if (op !== 'status') throw new Hold('sync_changed')
        basis = target
        reconnect = true
      }
      const input: Command = op === 'status' ? { repo_id, pr, op } :
        { repo_id, pr, op, generation, restore_id, target_epoch: target.target_epoch, command_id: randomUUID() }
      const current = () => valid() && same(target, port.confirmed())
      const result = await view.send(input, current)
      if (!current()) throw new Hold('recheck')
      if (result.status === 503) throw new Hold('unavailable')
      if ([400, 401, 403, 409].includes(result.status)) throw new Stop(result.error ?? 'refused')
      return result
    }

    const status = await call('status')
    if (status.status !== 200 || status.error !== undefined || status.owner !== holder.actor ||
        status.generation !== generation || (status.state !== 'active' && status.state !== 'unknown'))
      throw new Stop('not_current')
    if (reconnect || status.state === 'unknown') accepted(await call('reconnect'), generation)
    const beat = await call('heartbeat')
    accepted(beat, generation)
    if (!beat.last_heartbeat_at || !beat.lease_expires_at ||
        !(Date.parse(beat.lease_expires_at) > Date.parse(beat.last_heartbeat_at))) throw new Stop('invalid_deadline')
    reconnect = false
    reason = undefined
  }

  function tick(): Promise<void> {
    if (!live()) return Promise.resolve()
    const now = clock.now()
    if (now - last >= 2 * period) reconnect = true
    last = now
    if (pending) {
      reconnect = true
      reason = 'timeout'
      active?.abort()
      return Promise.resolve()
    }
    active = new AbortController()
    const { signal } = active
    const inTime = () => !signal.aborted && clock.now() < now + period
    pending = Promise.resolve().then(() => run(signal, () => live() && inTime())).catch(error => {
      if (stopped) return
      if (!inTime()) error = new Hold('timeout')
      if (error instanceof Stop) return stop(error.message)
      if (error && [400, 401, 403, 404, 409].includes(error.status)) return stop('observation_refused')
      reconnect = true
      reason = error instanceof Hold ? error.message : 'unavailable'
    }).finally(() => {
      pending = undefined
      active = undefined
      if (stopped) watching.delete(claim_receipt)
    })
    return pending
  }

  if (live()) {
    watching.add(claim_receipt)
    cancel = clock.every(period, tick)
    if (reconnect) void tick()
  }
  return {
    get stopped() { return stopped },
    get reason() { return reason },
    async stop() { stop('stopped'); await pending },
  }
}
