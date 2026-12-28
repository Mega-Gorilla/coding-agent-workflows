import { randomUUID } from 'node:crypto'
import { Client, type ClientConfig } from 'pg'
import { Fault } from '../operations/common.js'

export interface Clock {
  readonly maxAgeNs?: bigint
  start(): Promise<string>
  sample(epoch: string): Promise<bigint>
  current(epoch: string): boolean
}

export interface Authority extends Clock {
  hold(): void
  onChange(listener: (epoch?: string) => void): () => void
  resume(): Promise<boolean>
  close(): Promise<void>
}

const unavailable = () => new Fault(503, 'unavailable')
const timestamp = '(extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS at'

export async function openClock(config: ClientConfig, options: {
  trusted: () => boolean, now?: (dbTime: bigint) => bigint, lost?: () => void
}): Promise<Authority> {
  const db = new Client({ ...config, application_name: 'dev-loop-clock',
    connectionTimeoutMillis: 5000, statement_timeout: 4000, query_timeout: 5000 })
  const listeners = new Set<(epoch?: string) => void>()
  let epoch = randomUUID()
  let ready = false
  let high: bigint | undefined
  let restore: string | undefined
  let closing: Promise<void> | undefined
  let queue = Promise.resolve()

  // Serialize the SELECT and its observation together, including recovery.
  function serial<T>(work: () => Promise<T>) {
    const result = queue.then(work)
    queue = result.then(() => {}, () => {})
    return result
  }

  function transition(open: boolean) {
    ready = open
    epoch = randomUUID() // Also invalidate a recovery already in flight.
    for (const listener of listeners) listener(ready ? epoch : undefined)
  }

  function hold() { transition(false) }

  function onChange(listener: (epoch?: string) => void) {
    listeners.add(listener)
    listener(ready ? epoch : undefined)
    return () => listeners.delete(listener)
  }

  function close() {
    if (!closing) {
      closing = db.end()
      hold()
    }
    return closing
  }

  function lost() {
    if (closing) return
    void close()
    options.lost?.()
  }

  function trusted() {
    try { return options.trusted() === true } catch { return false }
  }

  function current(id: string) {
    if (!ready || id !== epoch) return false
    if (!trusted()) hold()
    return id === epoch
  }

  async function start() {
    if (!current(epoch)) throw unavailable()
    return epoch
  }

  // Even a fixed test clock must complete the real query on the live session.
  function micros(value: string) {
    const at = options.now ? options.now(BigInt(value)) : BigInt(value)
    if (typeof at !== 'bigint' || at < 0n || at > 9223372036854775807n) throw unavailable()
    return at
  }

  function sample(id: string) {
    return serial(async () => {
      if (!current(id)) throw unavailable()
      try {
        const { rows: [row] } = await db.query<{ at: string }>(`SELECT ${timestamp}`)
        const at = micros(row.at)
        if (!current(id) || high === undefined || at < high) throw unavailable()
        high = at
        return at
      } catch {
        if (id === epoch) hold()
        throw unavailable()
      }
    })
  }

  async function recovery() {
    try {
      await db.query('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY')
      const { rows: [gate] } = await db.query('SELECT pg_try_advisory_xact_lock(984203) AS drained')
      if (gate.drained !== true) return
      // Take a fresh snapshot after the last old writer has committed or rolled back.
      // A new session or deployment has no usable upper bound for its open leases.
      const { rows: [state] } = await db.query<{
        restore_id: string, hold: boolean, deadline: string | null, at: string
      }>(`
        SELECT restore_id, hold, ${timestamp},
          CASE WHEN restore_id IS DISTINCT FROM $1::text THEN (
            SELECT (extract(epoch FROM max(lease_expires_at)) * 1000000)::bigint::text
            FROM public.assignments WHERE released_at IS NULL
          ) END AS deadline
        FROM public.deployment WHERE singleton`, [restore])
      if (state?.hold !== false || !state.restore_id) return
      const at = micros(state.at)
      if (high !== undefined && at < high) return
      if (state.deadline !== null && at <= BigInt(state.deadline)) return
      return { at, restore: state.restore_id }
    } finally {
      // Recovery is read-only. Never reuse a session with uncertain lock state.
      await db.query('ROLLBACK').catch(error => { lost(); throw error })
    }
  }

  // Only an explicit recovery notification can reopen admission after a hold.
  async function resume() {
    if (ready) return current(epoch)
    const id = epoch
    if (closing || !trusted()) return false
    return serial(async () => {
      if (id !== epoch) return false
      const state = await recovery().catch(() => undefined)
      if (!state || !trusted() || id !== epoch) return false
      high = state.at
      restore = state.restore
      transition(true)
      return ready
    })
  }

  db.on('error', lost).on('end', lost)
  try {
    await db.connect()
    const { rows: [gate] } = await db.query('SELECT pg_try_advisory_lock(984202) AS acquired')
    if (gate.acquired !== true) throw unavailable()
    await resume()
    if (closing) throw unavailable()
    return { start, sample, current, hold, resume, close, onChange }
  } catch {
    await close()
    throw unavailable()
  }
}
