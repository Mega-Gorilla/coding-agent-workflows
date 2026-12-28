import { hrtime } from 'node:process'
import type { Pool, PoolClient } from 'pg'
import type { Clock } from '../adapters/clock.js'
import { Fault } from './common.js'

// A pool cannot supply its own fallback time. All pools for this DB share an authority.
const clocks = new WeakMap<Pool, Clock | (() => Promise<Clock>)>()
export function bindClock(pool: Pool, clock: Clock | (() => Promise<Clock>)) {
  clocks.set(pool, clock)
  return pool
}

const unavailable = () => new Fault(503, 'unavailable')

// Preserve PostgreSQL's fractional microseconds in its JSON timestamps.
function micros(timestamp: string) {
  const ms = Date.parse(timestamp)
  if (!Number.isFinite(ms)) throw unavailable()
  const fraction = /\.(\d+)/.exec(timestamp)?.[1] ?? ''
  return BigInt(ms) * 1000n + BigInt(fraction.padEnd(6, '0').slice(3, 6))
}

export class Attempt {
  private validUntil?: bigint
  private entered = false
  private constructor(private clock?: Clock, private epoch = '') {}

  static async begin(pool: Pool) {
    // Pin even a failed start before resolving credentials. Authentication errors
    // retain priority, but recovery cannot upgrade this request afterwards.
    try {
      const source = clocks.get(pool)
      const clock = typeof source === 'function' ? await source() : source
      if (clock) return new Attempt(clock, await clock.start())
    } catch { /* unavailable */ }
    return new Attempt()
  }

  // After an uncertain COMMIT the receipt lookup has its own sampling budget.
  // Keep the original clock generation so a hold/resume still cancels it.
  forLookup() {
    return new Attempt(this.clock, this.epoch)
  }

  diagnostic(error: Fault) {
    // A miss or conflict can bypass the commit check after a lock wait.
    if (this.entered && (error.status === 404 || error.status === 409) &&
        !this.clock?.current(this.epoch)) return unavailable()
    return error
  }

  check() {
    if (!this.clock?.current(this.epoch) ||
        this.validUntil !== undefined && hrtime.bigint() >= this.validUntil) throw unavailable()
  }

  async enter(db: PoolClient) {
    this.check()
    const { rows: [gate] } = await db.query('SELECT pg_try_advisory_xact_lock_shared(984203) AS ready')
    if (!gate.ready) throw unavailable()
    this.check()
    this.entered = true
  }

  async sample() {
    this.check()
    const start = hrtime.bigint()
    const at = await this.clock!.sample(this.epoch).catch(() => { throw unavailable() })
    this.check()
    return { at, start }
  }

  // The IPC budget includes synchronous validation after the reply arrives.
  async finalSample() {
    const stamp = await this.sample()
    const budget = this.clock?.maxAgeNs
    if (budget !== undefined) this.limit(stamp.start + budget)
    return stamp
  }

  // The monotonic interval can only disqualify a reply. It never authorizes work.
  confirm(stamp: Stamp, deadline: string, writing = false, offset = 0n) {
    this.check()
    const left = micros(deadline) - offset - stamp.at
    if (left <= 0n && writing) throw new Fault(409, 'stale_owner')
    // The last synchronous authorization pass and a read-only COMMIT can take
    // us over a boundary too. Keep the earliest limit across the whole page.
    this.limit(stamp.start + left * 1000n)
  }

  private limit(until: bigint) {
    if (this.validUntil === undefined || until < this.validUntil) this.validUntil = until
    this.check()
  }
}

export type Stamp = Awaited<ReturnType<Attempt['sample']>>

export function checkDisplay(time: Attempt, stamp: Stamp, lease: { state: string, lease_expires_at: string | null }) {
  if (lease.state === 'active' || lease.state === 'unknown')
    time.confirm(stamp, lease.lease_expires_at!, false, lease.state === 'active' ? 210_000_000n : 0n)
}
