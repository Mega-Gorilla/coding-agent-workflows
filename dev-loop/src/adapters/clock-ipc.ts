import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Authority, Clock } from './clock.js'

const timeout = 5000
const maxAgeNs = BigInt(timeout) * 1_000_000n
const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)

type Frame = { channel: 'clock', op?: unknown, id?: unknown, epoch?: unknown, at?: unknown }
type Request = { channel: 'clock', op: 'sample', id: string, epoch: string }
type Response = { op: 'state', epoch?: string } | { op: 'unavailable', id: string }
  | { op: 'sample', id: string, epoch: string, at: string }

function frame(message: unknown): message is Frame {
  return !!message && typeof message === 'object' && 'channel' in message && message.channel === 'clock'
}

// Only the launcher has a connection to the clock. Children cannot set its
// time, change trust, or request a restart through this channel.
export function serveClock(child: ChildProcess, clock: Authority) {
  function disconnect() { if (child.connected) child.disconnect() }
  function send(reply: Response) {
    if (!child.connected) return
    try { child.send({ channel: 'clock', ...reply }, error => { if (error) disconnect() }) }
    catch { disconnect() }
  }
  const unsubscribe = clock.onChange(epoch => send({ op: 'state', epoch }))
  child.once('disconnect', unsubscribe)
  child.on('message', async message => {
    if (!frame(message) || !uuid(message.id) || !child.connected) return
    const { op, id } = message
    try {
      if (op === 'sample' && uuid(message.epoch)) {
        const epoch = message.epoch
        const at = await clock.sample(epoch)
        if (clock.current(epoch)) return send({ op, id, epoch, at: at.toString() })
      }
    } catch { /* Never send a database error over IPC. */ }
    send({ op: 'unavailable', id })
  })
}

interface Parent {
  connected: boolean
  send?(message: Request, done: (error: Error | null) => void): boolean
  on(event: 'message', listener: (message: unknown) => void): void
  once(event: 'disconnect', listener: () => void): void
}

export function childClock(parent: Parent = process): Clock {
  let active: string | undefined
  const pending = new Map<string, (reply?: Frame) => void>()
  const current = (epoch: string) => parent.connected && active !== undefined && active === epoch
  function change(epoch?: string) {
    active = epoch
    for (const finish of pending.values()) finish()
  }
  parent.once('disconnect', () => change())
  parent.on('message', message => {
    if (!frame(message)) return
    if (message.op === 'state') change(uuid(message.epoch) ? message.epoch : undefined)
    else if (uuid(message.id)) pending.get(message.id)?.(message)
  })

  // Pin admission before sending anything. An attempt arriving during a hold
  // must not cross a resume while waiting for its first IPC response.
  async function start() {
    if (!parent.connected || !active) throw new Error('Clock unavailable')
    return active
  }

  function sample(epoch: string) {
    return new Promise<bigint>((resolve, reject) => {
      const id = randomUUID()
      const limit = process.hrtime.bigint() + maxAgeNs
      const timer = setTimeout(finish, timeout)
      function finish(reply?: Frame) {
        // Consume exactly once, including failures, late replies and holds.
        if (!pending.delete(id)) return
        clearTimeout(timer)
        if (current(epoch) && process.hrtime.bigint() < limit && reply?.op === 'sample' &&
            reply.epoch === epoch && typeof reply.at === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(reply.at)) {
          const value = BigInt(reply.at)
          if (value <= 9223372036854775807n) return resolve(value)
        }
        reject(new Error('Clock unavailable'))
      }
      pending.set(id, finish)
      if (!parent.send || !current(epoch)) return finish()
      try { parent.send({ channel: 'clock', op: 'sample', id, epoch }, error => { if (error) finish() }) }
      catch { finish() }
    })
  }
  return { start, sample, current, maxAgeNs }
}
