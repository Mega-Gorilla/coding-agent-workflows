import { Pool, type ClientConfig } from 'pg'
import type { Clock } from '../adapters/clock.js'
import { bindClock } from '../operations/time.js'
import { guard } from '../adapters/migrations.js'
import { service } from '../operations/service.js'
import { reader } from '../operations/browse.js'
import { guarded, type ReadOptions } from '../rules/read.js'
import type { Resolve } from '../rules/sources.js'
import { makeApi } from './index.js'

// 2A has no public production entry point. The launcher provides the actual
// credential and authority adapters. The HTTP client cannot select them.
export async function listen(config: ClientConfig, resolve: Resolve, read?: ReadOptions, clock?: Clock) {
  const pool = new Pool({ ...config, max: 4, connectionTimeoutMillis: 5000 })
  let available = true
  const run = service(pool, read ? guarded(resolve, read) : resolve)
  const api = await makeApi(input => available
    ? run(input)
    : Promise.resolve({ status: 503, data: { error: 'unavailable' } }),
    read && reader(pool, resolve, read, () => available))
  let release: (() => Promise<void>) | undefined
  let closing: Promise<void> | undefined
  function stop() {
    available = false
    return closing ??= api.close().finally(() => pool.end()).finally(() => release?.())
  }
  function lost() { void stop().catch(() => { process.exitCode = 1 }) }
  pool.on('error', lost)
  try {
    release = await guard(config, lost)
    // Both single-process and IPC launchers own trust and explicit recovery.
    if (!clock) throw new Error('Clock authority required')
    bindClock(pool, {
      maxAgeNs: clock.maxAgeNs,
      start: () => clock.start(),
      sample: epoch => clock.sample(epoch),
      current: epoch => available && clock.current(epoch),
    })
    if (!available) throw new Error('Database guard lost')
    const address = await api.listen({ host: '127.0.0.1', port: 0 })
    return { address, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
