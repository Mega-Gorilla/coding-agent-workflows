import { startHeartbeat, type HeartbeatPort, type Scheduler } from './heartbeat.js'

// One connection owned by the implementation client. The transport correlates
// request ids and returns the result only. Never subscribe or resume to probe.
export type SessionConnection = {
  closed: AbortSignal
  onNotification(listener: (message: unknown) => void): () => void
  request(method: 'thread/read' | 'thread/unsubscribe', params: { threadId: string, includeTurns?: false },
          signal: AbortSignal): Promise<unknown>
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? Reflect.get(value, key) : undefined
}

function usable(status: unknown) {
  const type = field(status, 'type')
  return type === 'idle' || type === 'active'
}

const observationMs = 5000

// A blocked transport must not keep a watcher alive even if it ignores abort.
async function request(connection: SessionConnection, threadId: string, signal: AbortSignal, read: boolean) {
  signal.throwIfAborted()
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason) })
  signal.addEventListener('abort', abort, { once: true })
  try {
    const result = await Promise.race([cancelled, read
      ? connection.request('thread/read', { threadId, includeTurns: false }, signal)
      : connection.request('thread/unsubscribe', { threadId }, signal)])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

// Bind before claiming. The launcher supplies its own session id, not the
// Codex sessionId shared by several threads in the same tree.
export function implementationSession(connection: SessionConnection, threadId: string, session: string) {
  if (!threadId || !session) throw new Error('missing implementation session')
  const lifetime = new AbortController()
  let watcher: ReturnType<typeof startHeartbeat> | undefined
  let started = false
  let reason: 'ended' | 'unobservable' | undefined
  let uncertain = false
  let drained: Promise<void> | undefined
  let closing: Promise<void> | undefined

  function invalidate(why: 'ended' | 'unobservable') {
    if (reason) return
    reason = why
    lifetime.abort()
    drained = watcher?.stop()
    detach?.()
    connection.closed.removeEventListener('abort', lost)
  }
  const lost = () => invalidate('unobservable')
  let detach: (() => void) | undefined
  connection.closed.addEventListener('abort', lost, { once: true })
  detach = connection.onNotification(message => {
    const params = field(message, 'params')
    if (field(params, 'threadId') !== threadId) return
    const method = field(message, 'method')
    if (method === 'thread/closed') invalidate('ended')
    if (method === 'thread/status/changed' && !usable(field(params, 'status'))) lost()
  })
  if (reason) detach()
  if (connection.closed.aborted) lost()

  async function check(signal: AbortSignal) {
    try {
      const deadline = performance.now() + observationMs
      const read = AbortSignal.any([signal, lifetime.signal, connection.closed, AbortSignal.timeout(observationMs)])
      const thread = field(await request(connection, threadId, read, true), 'thread')
      read.throwIfAborted()
      if (performance.now() >= deadline || field(thread, 'id') !== threadId || !usable(field(thread, 'status')))
        throw new Error('invalid observation')
    } catch {
      lost()
      throw new Error('session unavailable')
    }
  }

  async function start(port: HeartbeatPort, mode: 'acquired' | 'resume' = 'acquired', clock?: Scheduler) {
    if (started || reason) throw new Error('inactive or duplicate implementation session')
    const holder = { ...port.holder }
    if (holder.session !== session || holder.agent !== 'codex') throw new Error('wrong implementation session')
    started = true
    await check(lifetime.signal)
    lifetime.signal.throwIfAborted()
    watcher = startHeartbeat({
      holder, confirmed: () => port.confirmed(),
      alive: () => !reason && !connection.closed.aborted && port.alive(),
      async observe(signal) {
        await check(signal)
        lifetime.signal.throwIfAborted()
        const view = await port.observe(signal)
        return { ...view, async send(input, valid) {
          if (input.op === 'status') return view.send(input, valid)
          // A different command's success cannot settle a lost reply.
          const prior = uncertain
          uncertain = true
          const result = await view.send(input, valid)
          // A refusal without a receipt may be from the lookup after a lost COMMIT reply.
          if (result.receipt_id && [200, 201, 409].includes(result.status)) uncertain = prior
          return result
        } }
      },
    }, mode, clock)
  }

  function end() {
    if (closing) return closing
    // Install the one teardown before abort handlers can re-enter end().
    closing = Promise.resolve().then(async () => {
      const signal = AbortSignal.any([connection.closed, AbortSignal.timeout(observationMs)])
      const unsubscribed = request(connection, threadId, signal, false).catch(() => undefined)
      await Promise.all([drained, unsubscribed])
    })
    invalidate('ended')
    return closing
  }

  return {
    start, end,
    get stopped() { return !!reason || !!watcher?.stopped },
    get reason() { return reason ?? watcher?.reason },
    get uncertain() { return uncertain },
  }
}
